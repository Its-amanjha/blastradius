/**
 * TTY colour decision (PRD §4.1, CONTRACTS §C5).
 *
 * Pure: reads only the options it is given, never `process` or the filesystem.
 */

export interface ColorOptions {
  isTTY: boolean;
  env: Record<string, string | undefined>;
}

/**
 * NO_COLOR (any value, including the empty string) always wins. Without a TTY
 * there is no colour. On a TTY colour is on by default; FORCE_COLOR=1 is the
 * explicit way to ask for it and therefore also returns true.
 */
export function shouldUseColor({ isTTY, env }: ColorOptions): boolean {
  if (env.NO_COLOR !== undefined) return false;
  if (!isTTY) return false;
  return true;
}
