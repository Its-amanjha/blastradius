import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { run, runCommand } from "../../../dist/core/proc.js";

const cli = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const fixtures = fileURLToPath(new URL("../../fixtures/", import.meta.url));
const schema = JSON.parse(readFileSync(new URL("../../../schema/report.schema.json", import.meta.url), "utf8"));

export const validate = new Ajv2020().compile(schema);
export const names = ["ts-basic", "ts-checkout", "py-basic", "py-checkout", "go-basic", "go-checkout"];

export function br(root, ...args) {
  return run(process.execPath, [cli, ...args], { cwd: root, timeoutMs: 180000 });
}

export function fixture(t, name) {
  const root = mkdtempSync(path.join(os.tmpdir(), `br cli ${name} `));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(path.join(fixtures, name), root, { recursive: true });
  const git = (...args) => {
    const result = runCommand("git", args, { cwd: root });
    assert.ok(result.ok, result.stderr || result.error);
  };
  git("init", "-q");
  appendFileSync(path.join(root, ".git", "info", "exclude"), "\n.blastradius/\n");
  git("add", ".");
  git("-c", "user.name=Fixture Test", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const key = JSON.parse(readFileSync(path.join(root, "expected.json"), "utf8"));
  const scenario = key.scenarios[0];
  const declaration = key.nodes.find((node) =>
    node.id === `${scenario.change.file}#${scenario.change.symbol}`);
  return {
    root,
    key,
    scenario,
    line: scenario.change.line ?? declaration?.line ?? 1,
  };
}

export function affectedKeys(report) {
  return report.affected.map((item) => [item.id, item.distance, item.risk]).sort();
}

/** Fixtures in a language whose toolchain is absent are skipped (degraded mode has no symbols). */
export async function toolchainSkip(name) {
  if (name.startsWith("py-")) {
    const { resolvePython } = await import("../../../dist/adapters/python/toolchain.js");
    return resolvePython().toolchain ? false : "python toolchain unavailable";
  }
  if (name.startsWith("go-")) {
    const { resolveGo } = await import("../../../dist/adapters/go/toolchain.js");
    return resolveGo().toolchain ? false : "go toolchain unavailable";
  }
  return false;
}
