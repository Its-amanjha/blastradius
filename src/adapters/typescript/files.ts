export const language = "typescript";
export const claims = (file: string): boolean =>
  /\.[cm]?[jt]s$|\.[jt]sx$/i.test(file) && !/\.d\.[cm]?ts$/i.test(file);
export const isTestFile = (file: string): boolean =>
  /(?:^|\/)(?:__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test\.[cm]?[jt]sx?$/i.test(file);
