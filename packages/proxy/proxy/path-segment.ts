// API Gateway hands Core the path decoded once already. Core then parses it as a
// URL and decodes each segment again.
const CHANGES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing drops them
  /[/\\?#\u0000-\u001f]|%[0-9a-f]{2}| $|^\.\.?$/i;

/**
 * Whether a deployed Core would read a path segment, given here decoded, as
 * another ID or another route.
 */
export const changesOnTheWay = (segment: string) => CHANGES.test(segment);
