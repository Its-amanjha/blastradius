// Runs every test/unit/**/*.test.mjs with node:test. Node 20 has no glob support in
// `node --test`, so the files are found here and passed explicitly.
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function find(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name === "fixtures") continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) find(p, out);
    else if (name.endsWith(".test.mjs")) out.push(p);
  }
  return out;
}

const files = find(path.join("test", "unit"));
if (files.length === 0) {
  console.error("no test files found under test/unit");
  process.exit(1);
}
const r = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
