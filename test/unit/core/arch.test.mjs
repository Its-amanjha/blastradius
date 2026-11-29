import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// PRD §5.1: traversal, ranking, rendering and the core contain zero language-specific code.
const src = fileURLToPath(new URL("../../../src", import.meta.url));
const GUARDED = ["core", "render"];
const LANGUAGE_LITERAL = /["'`](typescript|javascript|python|go|golang)["'`]/i;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("core/ and render/ never import an adapter or name a language", () => {
  const offenders = [];
  for (const area of GUARDED) {
    for (const file of files(path.join(src, area))) {
      const text = readFileSync(file, "utf8");
      const rel = path.relative(src, file);
      if (/from\s+["'][^"']*adapters\//.test(text)) offenders.push(`${rel}: imports an adapter`);
      const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      const m = LANGUAGE_LITERAL.exec(code);
      if (m) offenders.push(`${rel}: language literal ${m[0]}`);
    }
  }
  assert.deepEqual(offenders, []);
});
