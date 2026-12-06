// Linear-time text helpers for RTK filters.
//
// Tool output is attacker-shaped and can be megabytes long, and RTK runs
// synchronously on the request path, so a regex that backtracks on it blocks
// the whole event loop. `/\n+$/` is one: on a long run of newlines followed by
// anything else it rescans the run from every start position (quadratic).

/** Remove trailing "\n" characters (only "\n", like `.replace(/\n+$/, "")`). */
export function trimTrailingNewlines(text) {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end--;
  return end === text.length ? text : text.slice(0, end);
}
