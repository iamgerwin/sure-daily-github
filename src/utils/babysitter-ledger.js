import fs from 'fs';
import path from 'path';
import { readLedgerObject, ledgerFilePath } from './ledger-file.js';

// SDG_BABYSITTER_STATE_FILE, a relative value anchored to the project root
export const babysitterLedgerFilePath = () => ledgerFilePath('SDG_BABYSITTER_STATE_FILE', 'data/babysitter-state.json');

// Terminal states: the comment is never processed again. Its reply may still be
// pending (replyPending), in which case only the delivery is retried.
export const SETTLED_STATES = ['addressed', 'deferred', 'wontfix', 'noted'];
// A fix was pushed but its reply has not been attempted yet (a crash between
// push and reply leaves this); the next run delivers the reply only
export const PUSHED_STATE = 'pushed';
// A failing comment is retried on later runs until it has failed this many times
export const MAX_ATTEMPTS = 2;
// A reply that keeps failing is dropped after this many delivery attempts
export const MAX_DELIVERY_ATTEMPTS = 10;

function emptyLedger() {
  return { version: 1, comments: {}, prs: {}, deliveries: {}, pushIntents: {}, cursor: null };
}

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

// A delivery is walked by its comment keys on every retry, settle and failure;
// one without a keys array would throw there and abort every later scan
const isDelivery = (value) => isObject(value)
  && Array.isArray(value.keys) && value.keys.every(key => typeof key === 'string');

// The records of a pending-work section (deliveries, push intents) that later
// code can read, and how many were dropped. A record that is not an object, or
// a delivery without its keys, comes from a hand edit or a damaged file and can
// never be completed; kept, it would be retried (and throw) on every scan.
// Comment records are not filtered this way: dropping one would answer its
// comment a second time.
function wellFormed(section, isRecord = isObject) {
  if (!isObject(section)) return { records: {}, dropped: 0 };
  const entries = Object.entries(section);
  const records = Object.fromEntries(entries.filter(([, value]) => isRecord(value)));
  return { records, dropped: entries.length - Object.keys(records).length };
}

// Per-comment memory for babysit: which review comments were handled, how, and
// with which reply/commit, so a comment is answered exactly once across runs
export class BabysitterLedger {
  constructor(options = {}) {
    this.filePath = options.filePath || babysitterLedgerFilePath();
    this.data = this.load();
  }

  // A missing, unreadable or non-object file starts an empty ledger. The shared
  // reader copies a broken file to `.bak` first and says whether that worked,
  // since the next save replaces the only record of which comments were answered.
  load() {
    const parsed = readLedgerObject(this.filePath, 'babysitter ledger');
    if (!parsed) return emptyLedger();
    const sections = {
      deliveries: wellFormed(parsed.deliveries, isDelivery),
      pushIntents: wellFormed(parsed.pushIntents)
    };
    const dropped = Object.entries(sections)
      .filter(([, section]) => section.dropped > 0)
      .map(([name, section]) => `${name}: ${section.dropped}`);
    if (dropped.length) {
      console.error(`Dropped malformed babysitter ledger records (${dropped.join(', ')}) from ${this.filePath}; the next save removes them`);
    }
    return {
      version: 1,
      // An array passes a typeof check, but JSON.stringify drops the string keys
      // written to it, so every record would vanish on save and be redone
      comments: isObject(parsed.comments) ? parsed.comments : {},
      prs: isObject(parsed.prs) ? parsed.prs : {},
      deliveries: sections.deliveries.records,
      pushIntents: sections.pushIntents.records,
      cursor: isObject(parsed.cursor) ? parsed.cursor : null
    };
  }

  // Write-then-rename so a crash mid-write cannot leave truncated JSON behind.
  // Throws: losing this record would make the next run reply a second time.
  save() {
    const tmpFile = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmpFile, JSON.stringify(this.data, null, 2));
      fs.renameSync(tmpFile, this.filePath);
    } catch (error) {
      try { fs.rmSync(tmpFile, { force: true }); } catch (_) {}
      throw new Error(`Failed to save babysitter ledger: ${error.message}`);
    }
  }

  static prKey(owner, repo, number) {
    return `${owner}/${repo}#${number}`.toLowerCase();
  }

  // Review comments, reviews, and issue comments use separate id spaces, so the
  // comment id carries its kind (e.g. "review_comment:123")
  static commentKey(owner, repo, number, commentId) {
    return `${BabysitterLedger.prKey(owner, repo, number)}/${commentId}`;
  }

  getComment(key) {
    return this.data.comments[key] || null;
  }

  // The comment record a delivery may update, or null. A record that is not an
  // object (a hand edit or damaged file) is kept as written, which already
  // stops its comment from being processed again, but writing a field onto it
  // throws: after a reply was posted, settling its delivery would then fail,
  // the delivery would stay pending, and every later scan would post the
  // same reply again. Such a record is skipped instead.
  deliveryComment(key) {
    const entry = this.getComment(key);
    return isObject(entry) ? entry : null;
  }

  shouldProcess(key) {
    const entry = this.getComment(key);
    if (!entry) return true;
    return entry.state === 'failed' && (entry.attempts || 0) < MAX_ATTEMPTS;
  }

  recordOutcome(key, { state, pr, headSha = null, action = null, replyId = null, commitSha = null, reasoning = null, replyPending = false, now = new Date() }, { save = true } = {}) {
    if (!SETTLED_STATES.includes(state) && state !== PUSHED_STATE) {
      throw new Error(`Invalid babysitter ledger state: ${state}`);
    }
    const previous = this.getComment(key);
    this.data.comments[key] = {
      state,
      pr,
      headSha,
      action,
      replyId,
      commitSha,
      reasoning,
      ...(replyPending ? { replyPending: true } : {}),
      attempts: (previous?.attempts || 0) + 1,
      updatedAt: now.toISOString()
    };
    if (save) this.save();
    return this.data.comments[key];
  }

  // Replies (inline or summary) not yet posted. Each one lists the comment keys
  // it settles and the state each settles to, so it can be retried on its own.
  // One save, which also persists any entries written with { save: false }.
  addDeliveries(deliveries, { now = new Date() } = {}) {
    for (const { id, ...delivery } of deliveries) {
      this.data.deliveries[id] = { attempts: 0, createdAt: now.toISOString(), ...delivery };
      for (const key of delivery.keys) {
        const entry = this.deliveryComment(key);
        if (entry && entry.state !== PUSHED_STATE) entry.replyPending = true;
      }
    }
    this.save();
  }

  getDeliveries() {
    return Object.entries(this.data.deliveries).map(([id, delivery]) => ({ id, ...delivery }));
  }

  completeDelivery(id, replyId, { note = null } = {}) {
    const delivery = this.data.deliveries[id];
    if (!delivery) return;
    for (const key of delivery.keys) {
      const entry = this.deliveryComment(key);
      if (!entry) continue;
      if (entry.state === PUSHED_STATE) entry.state = delivery.states?.[key] || 'addressed';
      delete entry.replyPending;
      if (replyId !== null) entry.replyId = replyId;
      if (note) entry.note = note;
    }
    delete this.data.deliveries[id];
    this.save();
  }

  // A pushed fix whose reply failed is settled as addressed with its reply
  // still pending. Returns the delivery; `exhausted` once it is dropped.
  failDelivery(id, error, { now = new Date() } = {}) {
    const delivery = this.data.deliveries[id];
    if (!delivery) return null;
    delivery.attempts = (delivery.attempts || 0) + 1;
    delivery.error = String(error ?? 'unknown error');
    delivery.updatedAt = now.toISOString();
    for (const key of delivery.keys) {
      const entry = this.deliveryComment(key);
      if (!entry) continue;
      if (entry.state === PUSHED_STATE) entry.state = delivery.states?.[key] || 'addressed';
      entry.replyPending = true;
    }
    const exhausted = delivery.attempts >= MAX_DELIVERY_ATTEMPTS;
    if (exhausted) {
      this.completeDelivery(id, null, { note: `reply abandoned after ${delivery.attempts} attempts: ${delivery.error}` });
    } else {
      this.save();
    }
    return { ...delivery, exhausted };
  }

  // Returns the entry; `exhausted` is true once it will not be retried again
  recordFailure(key, { pr, headSha = null, action = null, error, replyId = null, now = new Date() }, { save = true } = {}) {
    const previous = this.getComment(key);
    const attempts = (previous?.attempts || 0) + 1;
    this.data.comments[key] = {
      state: 'failed',
      pr,
      headSha,
      action,
      replyId: replyId ?? previous?.replyId ?? null,
      commitSha: null,
      error: String(error ?? 'unknown error'),
      attempts,
      updatedAt: now.toISOString()
    };
    if (save) this.save();
    return { ...this.data.comments[key], exhausted: attempts >= MAX_ATTEMPTS };
  }

  // Records the reply posted when a failure is given up on
  setReplyId(key, replyId) {
    const entry = this.getComment(key);
    if (!entry) return;
    entry.replyId = replyId;
    this.save();
  }

  getPr(prKey) {
    return this.data.prs[prKey] || null;
  }

  markForkNotified(prKey, { replyId = null, now = new Date() } = {}) {
    this.data.prs[prKey] = { ...(this.getPr(prKey) || {}), forkNotice: { replyId, at: now.toISOString() } };
    this.save();
  }

  // Records that a run was interrupted while handling this PR. Its comments
  // were not charged an attempt, so they are simply picked up again.
  markInterrupted(prKey, { signal = null, now = new Date() } = {}) {
    this.data.prs[prKey] = { ...(this.getPr(prKey) || {}), interrupted: { signal, at: now.toISOString() } };
    this.save();
  }

  // Written before the remote push and removed in the same save that records
  // its outcomes. One left behind means the run died around the push: if the
  // branch head is `expectedSha` the push landed and the stored outcomes are
  // applied, otherwise the comments are simply still pending.
  recordPushIntent(prKey, intent, { now = new Date() } = {}) {
    this.data.pushIntents[prKey] = { ...intent, createdAt: now.toISOString() };
    this.save();
  }

  // The push errored, but the server may have accepted it with only the
  // response lost. The intent stays; `notLanded` holds the outcomes (with the
  // charged failures) to apply if the next run finds the push did not land.
  markPushUnconfirmed(prKey, { error, settled, failures }) {
    const intent = this.data.pushIntents[prKey];
    if (!intent) return;
    intent.notLanded = { error: String(error ?? 'unknown error'), settled, failures };
    this.save();
  }

  getPushIntent(prKey) {
    return this.data.pushIntents[prKey] || null;
  }

  getPushIntents() {
    return Object.entries(this.data.pushIntents).map(([prKey, intent]) => ({ prKey, ...intent }));
  }

  clearPushIntent(prKey, { save = true } = {}) {
    if (!this.data.pushIntents[prKey]) return;
    delete this.data.pushIntents[prKey];
    if (save) this.save();
  }

  // Round-robin position across scans: the last PR visited, as { repo, number }
  getCursor() {
    return this.data.cursor;
  }

  setCursor(cursor) {
    this.data.cursor = cursor;
    this.save();
  }
}
