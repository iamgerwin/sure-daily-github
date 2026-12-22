// GitHub rejects an issue whose title is over 256 characters or whose body is
// over 65,536 with a 422. Titles and bodies are rendered from configured
// templates and title lists, so one long entry would otherwise fail that
// repository's issue on every run. Lengths are counted in UTF-16 code units,
// which is never fewer than the characters GitHub counts.
import { headChars } from '../utils/text-cut.js';

export const MAX_ISSUE_TITLE_CHARS = 256;
export const MAX_ISSUE_BODY_CHARS = 65536;

const TITLE_ELLIPSIS = '...';
const BODY_TRUNCATION_NOTE = '\n\n... (truncated to fit GitHub\'s issue size limit)';

// The longest real grapheme clusters (ZWJ family emoji with skin tones) are
// under 32 code units. A cluster spanning the cut that starts further back
// than this is degenerate (a base letter with hundreds of combining marks),
// and backing off to its start could drop the whole text; it is cut on a
// code-point boundary instead.
const MAX_GRAPHEME_BACKOFF = 32;

const defaultSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

// Index at or before limit where text can be cut without splitting a
// user-perceived character: a ZWJ emoji sequence, a flag, a letter with its
// combining marks, or (at minimum, and without Intl.Segmenter) a surrogate pair
export function graphemeBoundary(text, limit, segmenter = defaultSegmenter) {
  if (limit >= text.length) return text.length;
  if (limit <= 0) return 0;
  const codePointCut = headChars(text, limit).length;
  if (!segmenter) return codePointCut;
  const clusterStart = segmenter.segment(text).containing(limit).index;
  return limit - clusterStart > MAX_GRAPHEME_BACKOFF ? codePointCut : clusterStart;
}

// Cuts text longer than max so that text plus suffix fits, on a grapheme
// boundary so no character is left broken before the suffix
function fitText(text, max, suffix) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const cut = text.slice(0, graphemeBoundary(text, Math.max(0, max - suffix.length)));
  return `${cut.trimEnd()}${suffix}`;
}

export function fitIssueTitle(title, max = MAX_ISSUE_TITLE_CHARS) {
  return fitText(title, max, TITLE_ELLIPSIS);
}

export function fitIssueBody(body, max = MAX_ISSUE_BODY_CHARS) {
  return fitText(body, max, BODY_TRUNCATION_NOTE);
}
