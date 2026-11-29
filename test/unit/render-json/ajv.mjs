/**
 * Loads ajv (draft 2020-12) when it is present, returns null otherwise.
 *
 * WP-09 is not allowed to edit package.json, so `ajv@8` is installed by the orchestrator
 * (see docs/agents/reports/WP-09.md, "Open questions"). Until then every test that needs a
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
  "ajv is not installed yet (WP-09 cannot edit package.json; see the report's Open questions)";
