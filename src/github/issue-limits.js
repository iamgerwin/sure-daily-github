// GitHub rejects an issue whose title is over 256 characters or whose body is
// over 65,536 with a 422. Titles and bodies are rendered from configured
// templates and title lists, so one long entry would otherwise fail that
// repository's issue on every run. Lengths are counted in UTF-16 code units,
// which is never fewer than the characters GitHub counts.
export const MAX_ISSUE_TITLE_CHARS = 256;
export const MAX_ISSUE_BODY_CHARS = 65536;

const TITLE_ELLIPSIS = '...';
const BODY_TRUNCATION_NOTE = '\n\n... (truncated to fit GitHub\'s issue size limit)';

const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

// Index at or before limit where text can be cut without splitting a
// user-perceived character: a ZWJ emoji sequence, a flag, a letter with its
// combining marks, or (at minimum) a surrogate pair
function graphemeBoundary(text, limit) {
  if (limit >= text.length) return text.length;
  if (graphemes) return graphemes.segment(text).containing(limit).index;
  return /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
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
