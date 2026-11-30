// Runs every test/unit/**/*.test.mjs with node:test. Node 20 has no glob support in
// `node --test`, so the files are found here and passed explicitly.
// On GitHub Actions, failed tests are also reported as annotations (visible without logs).
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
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

const onGitHub = process.env.GITHUB_ACTIONS === "true";
const junit = onGitHub ? path.join(mkdtempSync(path.join(tmpdir(), "br-junit-")), "junit.xml") : null;
const reporters = junit
  ? ["--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${junit}`]
  : [];
const r = spawnSync(process.execPath, ["--test", ...reporters, ...process.argv.slice(2), ...files], { stdio: "inherit" });

if (junit && r.status !== 0) {
  const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const clean = (s) => decode(s).replace(/\r?\n/g, " | ").replace(/::/g, ": :").slice(0, 900);
  let xml = "";
  try {
    xml = readFileSync(junit, "utf8");
  } catch {
    // no report: nothing to annotate
  }
  let n = 0;
  // Passing tests are self-closing (<testcase .../>); failing ones wrap a <failure>.
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = /\bname="([^"]*)"/.exec(m[1])?.[1] ?? "(unnamed test)";
    const failure = /<failure\b[^>]*?(?:message="([^"]*)")?[^>]*>([\s\S]*?)<\/failure>/.exec(m[2] ?? "");
    if (!failure) continue;
    const detail = failure[1] || failure[2] || "";
    console.log(`::error title=${clean(name).slice(0, 200)}::${clean(detail)}`);
    if (++n >= 40) break;
  }
}
process.exit(r.status ?? 1);
