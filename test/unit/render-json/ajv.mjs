/**
 * Loads ajv (draft 2020-12) when it is present, returns null otherwise.
 *
 * `ajv@8` is a pinned devDependency. If it is missing, every test that needs a
 * schema validator skips with a reason instead of failing.
 */

export async function loadAjv() {
  let Ajv2020;
  try {
    const mod = await import("ajv/dist/2020.js");
    Ajv2020 = mod.default ?? mod;
  } catch {
    return null;
  }
  try {
    return new Ajv2020({ strict: true, allErrors: true });
  } catch {
    return null;
  }
}

export const AJV_MISSING =
  "ajv is not installed (run npm ci)";
