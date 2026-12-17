import { MAX_ISSUE_TITLE_LENGTH } from '../config/loader.js';

// Config validation counts a title without its placeholders, since a value such
// as ${repo} may be shorter than its name. Filled in, a value can be longer
// (${timestamp} is 24 characters, a random title list entry has no limit), and
// GitHub rejects every issue whose title is over the limit, so the rendered
// title is cut to fit and ends with an ellipsis to show it was shortened.
// Counted in code points, like the loader, so an emoji is never split.
export function fitIssueTitle(title, max = MAX_ISSUE_TITLE_LENGTH) {
  const chars = [...String(title)];
  if (chars.length <= max) return String(title);
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}
