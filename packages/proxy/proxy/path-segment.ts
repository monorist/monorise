// API Gateway hands Core the path decoded once already. Core then parses it as a
// URL and decodes each segment again.
const CHANGES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing drops them
  /[/\\?#\u0000-\u001f]|%[0-9a-f]{2}| $|^\.\.?$/i;

/**
 * Whether a deployed Core would read a path segment, given here decoded, as
 * another ID or another route. A `%` that starts no escape, as in `50%`, comes
 * out the same, though Core refuses any `%` in a new entity's ID.
 */
export const changesOnTheWay = (segment: string) => CHANGES.test(segment);
