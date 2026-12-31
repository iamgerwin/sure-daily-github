// A value written into a command line the user is told to copy and run. A
// path with a space, quote or shell metacharacter, printed bare, splits into
// several words or expands when pasted, so the command reads another file.
// Plain paths are left as they are; anything else is single-quoted for POSIX
// shells, with each embedded single quote written as '\''.
const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shellQuote(value) {
  const text = String(value ?? '');
  if (SAFE_WORD.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
