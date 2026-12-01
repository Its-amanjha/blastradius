export const language = "typescript";
export const claims = (file: string): boolean =>
  /\.[cm]?[jt]s$|\.[jt]sx$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file);
// A test file is a sibling `test.<ext>` (this repository's own convention, and date-fns'), a
// `*.test.*` / `*.spec.*` file, or any file under `__tests__/` or `e2e/`. The runner's
// denominator (`src/runners/paths.ts isJsTestFile`) must use exactly this rule, because it counts
// the "Y" in "Tests to run: X of Y".
export const isTestFile = (file: string): boolean =>
  /\.[cm]?[jt]sx?$/i.test(file) &&
  (/(?:^|\/)(?:__tests__|e2e)\//.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file) ||
    /(?:^|\/)test\.[cm]?[jt]sx?$/i.test(file));
