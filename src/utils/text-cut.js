// String length and slice() count UTF-16 code units, so cutting at a fixed
// length can split a surrogate pair (an emoji, many CJK extension characters)
// and leave half of it at the cut. A lone surrogate is not valid Unicode: it
// is written to an engine's stdin as U+FFFD and JSON.stringify spells it as a
// literal "\udXXX" escape inside the prompt. These cuts drop the orphaned half
// instead, so the kept text may be one code unit shorter than max.

const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;

// The first `max` code units, without a high surrogate left at the end
export function headChars(text, max) {
  if (text.length <= max) return text;
  const end = max > 0 && isHigh(text.charCodeAt(max - 1)) && isLow(text.charCodeAt(max)) ? max - 1 : max;
  return text.slice(0, Math.max(end, 0));
}

// The last `max` code units, without a low surrogate left at the start
export function tailChars(text, max) {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const start = text.length - max;
  const from = isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1)) ? start + 1 : start;
  return text.slice(from);
}
