import { Octokit } from '@octokit/rest';
import { setTimeout as sleep } from 'node:timers/promises';
import logger from '../utils/logger.js';
import { clampTimerMs } from '../utils/process.js';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
export const DEFAULT_REQUEST_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
// Never sleep longer than this for a rate limit reset; fail the run instead
export const MAX_RETRY_DELAY_MS = 60000;
// GitHub asks clients to wait at least a minute after a secondary rate limit
// response that carries neither retry-after nor x-ratelimit-* headers
export const SECONDARY_RATE_LIMIT_DELAY_MS = 60000;

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD']);

// Capped at the timer limit: AbortSignal.timeout fires after 1ms beyond it, which
// would abort every request at once. Whole milliseconds only, ignoring
// surrounding whitespace, as GITHUB_REQUEST_RETRIES: Number() reads "0x10" as
// 16 and "1.5" as 1.5, a deadline that aborts every request before GitHub
// answers, so any other form keeps the default. This also keeps fractional
// delays away from AbortSignal.timeout, which throws a RangeError for them and
// would fail every GitHub request.
export function getRequestTimeoutMs() {
  const text = String(process.env.GITHUB_REQUEST_TIMEOUT_MS ?? '').trim();
  const value = Number(text);
  return /^\d+$/.test(text) && value > 0 ? clampTimerMs(value) : DEFAULT_REQUEST_TIMEOUT_MS;
}

// Plain whole digits only, ignoring surrounding whitespace (a systemd
// Environment= or env-file line). Number() reads a blank or whitespace-only
// value as 0, which would silently turn retries off instead of keeping the
// default, and accepts forms such as "0x10" or "1e3" nobody means as a count.
export function getRequestRetries() {
  const text = String(process.env.GITHUB_REQUEST_RETRIES ?? '').trim();
  const value = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(value)
    ? value
    : DEFAULT_REQUEST_RETRIES;
}

// A secondary (abuse) limit may arrive as a 403 without any rate limit
// headers; only the error message then tells it apart from a permission error
function isSecondaryRateLimit(error) {
  return (error.status === 403 || error.status === 429)
    && /secondary rate limit|abuse detection/i.test(String(error.message || ''));
}

function isRateLimited(error) {
  const headers = error.response?.headers || {};
  if (error.graphqlRateLimited) return true;
  if (error.status === 429) return true;
  if (isSecondaryRateLimit(error)) return true;
  return error.status === 403
    && (headers['retry-after'] !== undefined || headers['x-ratelimit-remaining'] === '0');
}

// GraphQL reads are POSTs to /graphql. A document that never names a mutation
// or subscription is read-only; matching the word anywhere (comments, field
// names) only errs towards not retrying.
export function isIdempotentRequest(request) {
  const { method, url, query } = typeof request === 'string' ? { method: request } : request || {};
  if (IDEMPOTENT_METHODS.has(String(method).toUpperCase())) return true;
  return url === '/graphql' && typeof query === 'string' && !/\b(mutation|subscription)\b/.test(query);
}

// Retry-After is either a number of seconds or an HTTP-date (RFC 9110). A date
// would otherwise read as NaN and fall back to a backoff of a second or two,
// retrying long before the server allows it. Unparseable values return NaN.
export function parseRetryAfterMs(value, now = Date.now()) {
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return /[a-z]/i.test(text) && Number.isFinite(date) ? date - now : NaN;
}

// GraphQL reports a spent rate limit as a 200 whose body carries a RATE_LIMITED
// error. The graphql layer only throws it after the request hook returns, so the
// hook has to recognize it itself. Returns an error to retry on, or null.
export function graphqlRateLimitError(response) {
  const errors = response?.data?.errors;
  if (!Array.isArray(errors) || !errors.some(e => e?.type === 'RATE_LIMITED')) return null;
  const error = new Error(errors.find(e => e?.type === 'RATE_LIMITED').message || 'GraphQL rate limit exceeded');
  return Object.assign(error, { status: response.status, response, graphqlRateLimited: true });
}

// Rate-limited requests were rejected before being processed, so any method is
// safe to retry. 5xx and network/timeout failures may have been applied server
// side, so only idempotent reads are retried to avoid duplicate issues/commits.
// `request` is the request options (or just its method).
// The exponential backoff is capped at MAX_RETRY_DELAY_MS: with a large
// GITHUB_REQUEST_RETRIES it would otherwise grow to hours, and past the timer
// limit (~24.8 days) Node fires it after 1ms, retrying in a tight loop.
export function getRetryDelayMs(error, request, attempt, baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS) {
  const backoff = Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);

  if (isRateLimited(error)) {
    const headers = error.response?.headers || {};
    // GitHub asks for at least a minute whenever a rate-limited response gives
    // no usable retry-after or x-ratelimit-reset, whatever its message says: a
    // plain 429 or a GraphQL RATE_LIMITED retried after the 1-2s backoff is
    // refused again, spending every retry, and repeated early retries can
    // extend the limit or get the integration banned
    const fallback = Math.max(backoff, SECONDARY_RATE_LIMIT_DELAY_MS);
    let delay = fallback;
    if (headers['retry-after'] !== undefined) {
      delay = parseRetryAfterMs(headers['retry-after']);
    } else if (headers['x-ratelimit-remaining'] === '0' && headers['x-ratelimit-reset'] !== undefined) {
      // Every response carries x-ratelimit-reset; it only applies once the
      // primary limit is spent, not to a secondary limit with quota left
      delay = Number(headers['x-ratelimit-reset']) * 1000 - Date.now();
    }
    if (!Number.isFinite(delay)) delay = fallback;
    return delay > MAX_RETRY_DELAY_MS ? null : Math.max(delay, 0);
  }

  const transient = error.status === undefined || error.status >= 500;
  if (transient && isIdempotentRequest(request)) {
    // A 503 during maintenance or overload may say when to come back; retrying
    // on the short backoff would spend every attempt before then. A wait past
    // the cap fails the request, as a distant rate limit reset does.
    const retryAfter = error.response?.headers?.['retry-after'];
    const delay = retryAfter === undefined ? NaN : parseRetryAfterMs(retryAfter);
    if (!Number.isFinite(delay)) return backoff;
    return delay > MAX_RETRY_DELAY_MS ? null : Math.max(delay, 0);
  }

  return null;
}

// The signal for one attempt: the per-attempt deadline, combined with the
// caller's cancellation signal when there is one. Using the caller's signal
// alone would drop the deadline, so a stalled connection on a cancellable
// request would hang until the caller gave up, if ever. Node releases without
// AbortSignal.any (before 18.17 / 20.3) get the same behavior from a fallback.
export function attemptSignal(callerSignal, timeoutMs) {
  if (!callerSignal) return AbortSignal.timeout(timeoutMs);
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
  }
  return fallbackAttemptSignal(callerSignal, timeoutMs);
}

// Cleanup for fallback signals, run by releaseAttemptSignal when the attempt ends
const attemptCleanups = new WeakMap();

// AbortSignal.any without AbortSignal.any: a controller aborted by an unref'd
// deadline timer (with the same TimeoutError AbortSignal.timeout uses) or by
// the caller, whichever comes first
export function fallbackAttemptSignal(callerSignal, timeoutMs) {
  const controller = new AbortController();
  const { signal } = controller;
  if (callerSignal.aborted) {
    controller.abort(callerSignal.reason);
    return signal;
  }

  const onCallerAbort = () => controller.abort(callerSignal.reason);
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();
  const cleanup = () => {
    clearTimeout(timer);
    callerSignal.removeEventListener('abort', onCallerAbort);
    attemptCleanups.delete(signal);
  };

  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  signal.addEventListener('abort', cleanup, { once: true });
  attemptCleanups.set(signal, cleanup);
  return signal;
}

// Clear a finished attempt's deadline timer and its listener on the caller's
// signal, so a long-lived caller signal does not collect one per request.
// A no-op for signals that need no cleanup.
export function releaseAttemptSignal(signal) {
  attemptCleanups.get(signal)?.();
}

// Every GitHub API call gets an abort deadline (per attempt) so a stalled
// connection cannot keep a scheduled execution (and the scheduler's overlap
// guard) stuck, and transient failures are retried with bounded backoff
export function createOctokit(options = {}) {
  const { retry = {}, ...octokitOptions } = options;
  const octokit = new Octokit(octokitOptions);
  const timeoutMs = getRequestTimeoutMs();
  const retries = retry.retries ?? getRequestRetries();
  const baseDelayMs = retry.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;

  octokit.hook.wrap('request', async (request, requestOptions) => {
    // Inner hooks are bound to this same options object, so the per-attempt
    // signal must be set on it in place rather than on a copy
    requestOptions.request = requestOptions.request || {};
    const callerSignal = requestOptions.request.signal;

    for (let attempt = 0; ; attempt++) {
      callerSignal?.throwIfAborted();
      const signal = attemptSignal(callerSignal, timeoutMs);
      requestOptions.request.signal = signal;

      let response;
      let failure;
      try {
        response = await request(requestOptions);
        failure = graphqlRateLimitError(response);
        if (!failure) return response;
      } catch (error) {
        failure = error;
      } finally {
        releaseAttemptSignal(signal);
      }

      // Cancellation is not a transient network failure. Stop before planning
      // another attempt, including when the transport wraps the abort error.
      callerSignal?.throwIfAborted();
      const delay = attempt < retries
        ? getRetryDelayMs(failure, requestOptions, attempt, baseDelayMs)
        : null;
      if (delay === null) {
        // A GraphQL response goes back as is, so the caller gets GitHub's own error
        if (response) return response;
        throw failure;
      }

      logger.warn('GitHub request failed, retrying', {
        method: requestOptions.method,
        url: requestOptions.url,
        status: failure.status,
        attempt: attempt + 1,
        delayMs: delay
      });
      // Clear the backoff timer immediately if the caller cancels while waiting.
      await sleep(delay, undefined, { signal: callerSignal });
    }
  });

  return octokit;
}
