#!/usr/bin/env node
/**
 * Packaging gate: the tarball npm would publish has to be enough to run the tool.
 *
 *   npm run build is done for you (skip with --no-build)
 *   metadata fields    -> the npm page, checked before anything is packed
 *   npm pack           -> the exact tarball a release would upload
 *   npm publish --dry-run -> the release command itself, without a registry write
 *   tar listing        -> every runtime asset must be inside, nothing else
 *   npm install -g in a throwaway prefix -> the installed copy is what we exercise
 *   blastradius --version / br doctor / br changed --json on three fixtures
 *
 * The Go run happens with the install folder made read-only, so the `brgo` helper
 * has to be built into the user cache: an installed package may sit in a read-only
 * prefix (shared CI image, Nix store, container layer).
 *
 * Everything lives in a temp dir and is removed afterwards. No network access is
 * needed beyond npm's own dependency resolution for the install step.
 *
 * Usage: node scripts/package-check.mjs [--no-build] [--keep]
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(path.join(repo, "package.json"), "utf8"));
const schema = JSON.parse(readFileSync(path.join(repo, "schema", "report.schema.json"), "utf8"));
const validate = new Ajv2020({ allErrors: true }).compile(schema);
const isWindows = process.platform === "win32";
const flags = new Set(process.argv.slice(2));
const keep = flags.has("--keep");

let failures = 0;
const step = title => console.log(`\n== ${title}`);
const pass = msg => console.log(`  ok    ${msg}`);
const fail = msg => { failures += 1; console.log(`  FAIL  ${msg}`); };
const note = msg => console.log(`  ..    ${msg}`);

/** Run a child process with an argument array. Never a shell by default. */
function run(exe, args, options = {}) {
  const result = spawnSync(exe, args, { encoding: "utf8", timeout: 900_000, ...options });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? String(result.error.message) : "",
  };
}

/** npm's own JS entry, so Windows never has to start a .cmd shim. */
function npmEntry() {
  const candidates = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(path.dirname(process.execPath)), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find(existsSync) ?? null;
}

function npm(args, options = {}) {
  const entry = npmEntry();
  if (entry) return run(process.execPath, [entry, ...args], { cwd: repo, ...options });
  return run("npm", args, { cwd: repo, shell: isWindows, ...options });
}

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

function sha1File(file) {
  return createHash("sha1").update(readFileSync(file)).digest("hex");
}

/** Content snapshot of a tree, so a read-only install can be proven untouched. */
function snapshot(dir) {
  const map = new Map();
  for (const rel of walk(dir)) map.set(rel, sha1File(path.join(dir, rel)));
  return map;
}

function sameSnapshot(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, hash] of a) if (b.get(key) !== hash) return false;
  return true;
}

/** What the published package must contain: every runtime asset, nothing else. */
function expectedPackageFiles() {
  const files = new Set(["package.json", "README.md", "LICENSE", "schema/report.schema.json", "helpers/py/br_ast.py"]);
  for (const rel of walk(path.join(repo, "dist"))) files.add(`dist/${rel}`);
  for (const rel of walk(path.join(repo, "helpers", "go"))) {
    if (rel === "testdata" || rel.startsWith("testdata/")) continue;
    if (rel.endsWith("_test.go")) continue;
    if (!rel.endsWith(".go") && rel !== "go.mod") continue;
    files.add(`helpers/go/${rel}`);
  }
  return files;
}

/** Paths that must never ship: tests, fixtures and documentation of the dev tree. */
const FORBIDDEN = [
  /^package\/(test|tests)\//,
  /\.test\.mjs$/,
  /_test\.go$/,
  /^package\/helpers\/go\/testdata\//,
  /^package\/(docs|fixtures)\//,
  /^package\/\.github\//,
  /^package\/docs\/agents\//,
  /\.tsbuildinfo$/,
  /^package\/src\//,
];

/** The npm page metadata. A missing field is a broken publish, so each one is required. */
const METADATA = {
  license: "MIT",
  repository: { type: "git", url: "git+https://github.com/Its-amanjha/blastradius.git" },
  homepage: "https://github.com/Its-amanjha/blastradius#readme",
  bugs: "https://github.com/Its-amanjha/blastradius/issues",
  author: "Aman Kumar Jha",
};

function checkMetadata() {
  step("package metadata (the npm page)");
  for (const [field, expected] of Object.entries(METADATA)) {
    const actual = manifest[field];
    if (JSON.stringify(actual) === JSON.stringify(expected)) pass(`${field}: ${JSON.stringify(expected)}`);
    else fail(`${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  const keywords = manifest.keywords;
  if (!Array.isArray(keywords)) {
    fail(`keywords is ${JSON.stringify(keywords)}, expected 6 to 10 plain words`);
    return;
  }
  const bad = keywords.filter(word => typeof word !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(word));
  if (keywords.length < 6 || keywords.length > 10) fail(`keywords has ${keywords.length} entries, expected 6 to 10`);
  else if (bad.length > 0) fail(`keywords has entries that are not plain words: ${JSON.stringify(bad)}`);
  else if (new Set(keywords).size !== keywords.length) fail("keywords repeats an entry");
  else pass(`keywords: ${keywords.length} plain words (${keywords.join(", ")})`);
  if (/^\d+\.\d+\.\d+$/.test(manifest.version ?? "")) pass(`version: ${manifest.version}`);
  else fail(`version is ${JSON.stringify(manifest.version)}, expected x.y.z`);
}

/** Read the archive itself when tar is available, so the list is the real archive. */
function tarListing(tgz) {
  const result = run("tar", ["-tzf", tgz]);
  if (!result.ok) return null;
  return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

function git(cwd, ...args) {
  const result = run("git", args, { cwd });
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.error}`);
  return result.stdout;
}

/** One fixture copy as its own git repo plus one edit from its expected-results key. */
function prepareFixture(work, name) {
  const dir = path.join(work, "fixtures", name);
  mkdirSync(path.dirname(dir), { recursive: true });
  cpSync(path.join(repo, "test", "fixtures", name), dir, { recursive: true });
  git(dir, "init", "-q");
  appendFileSync(path.join(dir, ".git", "info", "exclude"), "\n.blastradius/\n");
  git(dir, "add", ".");
  git(dir, "-c", "user.name=Package Check", "-c", "user.email=package-check@example.test", "commit", "-qm", "fixture");

  const key = JSON.parse(readFileSync(path.join(dir, "expected.json"), "utf8"));
  const scenario = key.scenarios[0];
  const file = path.join(dir, scenario.change.file);
  const source = readFileSync(file, "utf8");
  const edited = key.language === "go" ? source.replace(/\breturn sum\b/, "return sum + 1")
    : key.language === "python" ? source.replace(/(def \w+\([^\n]+)\):/, "$1, extra=0):")
      : source.replace(/(return [^\n;]+)(;)/, "/* package check */ $1$2");
  if (edited === source) throw new Error(`${name}: could not edit ${scenario.change.file}`);
  writeFileSync(file, edited);
  return { dir, key, scenario };
}

/** Where npm put the installed package, and the shim that starts it. */
function installedPaths(prefix) {
  const modules = isWindows
    ? path.join(prefix, "node_modules")
    : path.join(prefix, "lib", "node_modules");
  const binDir = isWindows ? prefix : path.join(prefix, "bin");
  return { packageDir: path.join(modules, manifest.name), binDir };
}

function runInstalled(prefix, bin, args, options = {}) {
  const shim = path.join(installedPaths(prefix).binDir, isWindows ? `${bin}.cmd` : bin);
  if (!existsSync(shim)) throw new Error(`installed command missing: ${shim}`);
  if (!isWindows) return run(shim, args, options);
  // cmd.exe, because npm's shim for a bin is a .cmd; every argument stays in its own slot.
  return run(process.env.ComSpec ?? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    ["/d", "/c", shim, ...args], options);
}

/** Deny writes on a tree while leaving it readable; returns a restore function. */
function makeReadOnly(dir) {
  const probe = path.join(dir, `.write-probe-${process.pid}`);
  const restore = isWindows ? denyWritesWindows(dir) : denyWritesPosix(dir);
  let writable = false;
  try {
    writeFileSync(probe, "probe");
    writable = true;
  } catch {
    writable = false;
  }
  rmSync(probe, { force: true });
  if (writable) {
    restore();
    throw new Error(`the install folder is still writable: ${dir}`);
  }
  return restore;
}

function denyWritesWindows(dir) {
  const who = run("whoami").stdout.trim();
  if (!who) throw new Error("whoami failed, cannot make the install folder read-only");
  const denied = run("icacls", [dir, "/deny", `${who}:(OI)(CI)(WD,AD,DE,DC)`]);
  if (!denied.ok) throw new Error(`icacls deny failed: ${denied.stderr || denied.error}`);
  return () => { run("icacls", [dir, "/remove:d", who]); };
}

function denyWritesPosix(dir) {
  const entries = walk(dir);
  for (const rel of entries) run("chmod", ["a-w", path.join(dir, ...rel.split("/"))]);
  run("chmod", ["a-w", dir]);
  return () => {
    run("chmod", ["u+w", dir]);
    for (const rel of entries) run("chmod", ["u+w", path.join(dir, ...rel.split("/"))]);
  };
}

// ---------------------------------------------------------------- main check

const work = mkdtempSync(path.join(os.tmpdir(), "br-package-check-"));
let restoreInstall = null;

function brgoCacheDir() {
  const base = isWindows
    ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
    : path.join(os.homedir(), ".cache");
  return path.join(base, "blastradius", "bin");
}

/** `br changed --json` from the installed copy, validated against the schema. */
function changedReport(prefix, fixture) {
  const began = Date.now();
  const result = runInstalled(prefix, "br", ["changed", "--json"], { cwd: fixture.dir });
  const ms = Date.now() - began;
  if (!result.ok) {
    const detail = (result.stderr || result.error).trim().split("\n").slice(0, 6).join(" | ");
    fail(`${fixture.key.language}: installed 'br changed --json' exited ${result.status}: ${detail}`);
    return null;
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    fail(`${fixture.key.language}: 'br changed --json' did not print JSON: ${result.stdout.slice(0, 200)}`);
    return null;
  }
  if (!validate(report)) {
    fail(`${fixture.key.language}: report is not schema-valid: ${JSON.stringify(validate.errors?.slice(0, 3))}`);
    return null;
  }
  pass(`${fixture.key.language}: br changed --json in ${ms} ms, schema-valid, ${report.affected.length} affected, ${report.tests.length} tests`);
  if (!report.changed.some(node => node.symbol === fixture.scenario.change.symbol)) {
    fail(`${fixture.key.language}: changed symbols do not include ${fixture.scenario.change.symbol}`);
  }
  if (report.affected.length === 0) fail(`${fixture.key.language}: affected is empty, the analysis did nothing`);
  if (report.changedFiles.length !== 1 || report.changedFiles[0] !== fixture.scenario.change.file) {
    fail(`${fixture.key.language}: changedFiles is ${JSON.stringify(report.changedFiles)}`);
  }
  const top = report.affected[0];
  if (top) note(`${fixture.key.language}: top risk ${top.risk} ${top.id} "${top.why}"`);
  if (report.warnings.length > 0) note(`${fixture.key.language}: warnings ${JSON.stringify(report.warnings)}`);
  return report;
}

try {
  step("build");
  if (flags.has("--no-build")) {
    note("skipped (--no-build), using the existing dist/");
  } else {
    const tsc = path.join(repo, "node_modules", "typescript", "bin", "tsc");
    const built = run(process.execPath, [tsc, "-p", path.join(repo, "tsconfig.json")], { cwd: repo });
    if (!built.ok) throw new Error(`tsc failed:\n${built.stdout}${built.stderr}`);
    pass("tsc -p tsconfig.json");
  }

  checkMetadata();

  step("npm publish --dry-run");
  // --dry-run stops before any registry write and never needs a login, so this stays
  // offline: it only proves the release command itself exits zero.
  const dryRun = npm(["publish", "--dry-run"]);
  const dryLines = (dryRun.stdout + dryRun.stderr).trim().split(/\r?\n/).filter(Boolean);
  const corrected = dryLines.filter(line => /was invalid and removed|auto-corrected/.test(line));
  if (corrected.length) fail(`npm publish would rewrite package.json: ${corrected.join(" | ")}`);
  if (!dryRun.ok) {
    fail(`npm publish --dry-run exited ${dryRun.status}: ${dryLines.slice(-3).join(" | ")}`);
  } else if (!new RegExp(`\\+ ${manifest.name}@${manifest.version.replace(/\./g, "\\.")}\\b`).test(dryRun.stdout)) {
    fail(`npm publish --dry-run did not report ${manifest.name}@${manifest.version}: ${dryLines.slice(-3).join(" | ")}`);
  } else {
    pass(`npm publish --dry-run exits 0 and reports ${manifest.name}@${manifest.version}`);
    note(dryLines.slice(-1)[0] ?? "");
  }

  step("npm pack");
  const packDir = path.join(work, "pack");
  mkdirSync(packDir, { recursive: true });
  const packed = npm(["pack", "--pack-destination", packDir, "--json"]);
  if (!packed.ok) throw new Error(`npm pack failed: ${packed.stderr || packed.error}`);
  const packedInfo = JSON.parse(packed.stdout)[0];
  const tgz = path.join(packDir, packedInfo.filename);
  const bytes = statSync(tgz).size;
  pass(`${packedInfo.filename}  ${(bytes / 1024).toFixed(1)} KiB packed, ${((packedInfo.unpackedSize ?? 0) / 1024).toFixed(1)} KiB unpacked, ${packedInfo.entryCount} entries`);

  const listing = tarListing(tgz) ?? packedInfo.files.map(file => `package/${file.path}`);
  const actual = new Set(listing.filter(line => !line.endsWith("/")).map(line => line.replace(/^package\//, "")));
  const expected = expectedPackageFiles();

  step(`tarball contents (${actual.size} files)`);
  for (const rel of [...actual].sort()) console.log(`  ${rel}`);

  step("required and forbidden files");
  const missing = [...expected].filter(rel => !actual.has(rel)).sort();
  if (missing.length === 0) pass(`all ${expected.size} required files are in the tarball`);
  for (const rel of missing) fail(`missing from the tarball: ${rel}`);
  const extra = [...actual].filter(rel => !expected.has(rel)).sort();
  if (extra.length === 0) pass("no file outside the runtime set");
  for (const rel of extra) fail(`unexpected file in the tarball: ${rel}`);
  const forbidden = [...actual].filter(rel => FORBIDDEN.some(pattern => pattern.test(`package/${rel}`)));
  if (forbidden.length === 0) pass("no tests, fixtures or docs");
  for (const rel of forbidden) fail(`forbidden file in the tarball: ${rel}`);

  step("install the tarball into a throwaway prefix");
  const prefix = path.join(work, "prefix");
  const installOptions = { cwd: work };
  const installed = npm(["install", "-g", "--prefix", prefix, tgz, "--prefer-offline", "--no-audit", "--no-fund"], installOptions);
  if (!installed.ok) throw new Error(`npm install -g failed: ${(installed.stderr || installed.error).trim().split("\n").slice(-6).join("\n")}`);
  const paths = installedPaths(prefix);
  pass(`installed into ${paths.packageDir}`);
  for (const rel of ["helpers/py/br_ast.py", "helpers/go/go.mod", "schema/report.schema.json"]) {
    if (existsSync(path.join(paths.packageDir, ...rel.split("/")))) pass(`${rel} is next to the installed code`);
    else fail(`${rel} is missing from the installed package`);
  }

  step("the installed commands");
  const version = runInstalled(prefix, "blastradius", ["--version"], { cwd: work });
  if (version.ok && version.stdout.trim() === manifest.version) pass(`blastradius --version -> ${version.stdout.trim()}`);
  else fail(`blastradius --version exited ${version.status} with ${JSON.stringify(version.stdout.trim())} (expected ${manifest.version})`);
  const short = runInstalled(prefix, "br", ["--version"], { cwd: work });
  if (short.ok && short.stdout.trim() === manifest.version) pass(`br --version -> ${short.stdout.trim()}`);
  else fail(`br --version exited ${short.status}`);
  const doctor = runInstalled(prefix, "br", ["doctor"], { cwd: work });
  if (doctor.ok && /environment/.test(doctor.stdout)) pass("br doctor finds an environment");
  else fail(`br doctor exited ${doctor.status}: ${(doctor.stderr || doctor.stdout).slice(0, 300)}`);
  const help = runInstalled(prefix, "br", ["--help"], { cwd: work });
  if (help.ok && /changed/.test(help.stdout) && /doctor/.test(help.stdout)) pass("br --help lists the commands");
  else fail(`br --help exited ${help.status}: ${(help.stderr || help.stdout).slice(0, 300)}`);

  step("br changed from the installed copy: typescript and python");
  changedReport(prefix, prepareFixture(work, "ts-checkout"));
  changedReport(prefix, prepareFixture(work, "py-checkout"));

  step("br changed from the installed copy: go, with the install folder read-only");
  const goFixture = prepareFixture(work, "go-checkout");
  const before = snapshot(paths.packageDir);
  // Drop the cached helper build for these exact helper sources, so the run has to
  // compile brgo again; that compile is the write that must not land in the install folder.
  const { helperSourcesHash } = await import(pathToFileURL(path.join(repo, "dist", "adapters", "go", "brgo.js")).href);
  const helperHash = helperSourcesHash(path.join(paths.packageDir, "helpers", "go"));
  const cache = brgoCacheDir();
  const cachedPrefix = `brgo-${helperHash}-`;
  const cached = existsSync(cache) ? readdirSync(cache).filter(name => name.startsWith(cachedPrefix)) : [];
  for (const name of cached) rmSync(path.join(cache, name), { force: true });
  note(`removed ${cached.length} cached brgo build(s) for helper hash ${helperHash.slice(0, 12)}`);
  restoreInstall = makeReadOnly(paths.packageDir);
  note(`${paths.packageDir} accepts no writes for this run`);
  const goReport = changedReport(prefix, goFixture);
  const rebuilt = existsSync(cache) ? readdirSync(cache).filter(name => name.startsWith(cachedPrefix)) : [];
  if (rebuilt.length > 0) pass(`brgo built into the user cache: ${rebuilt.join(", ")}`);
  else fail(`no brgo binary appeared in ${cache} (present: ${JSON.stringify(existsSync(cache) ? readdirSync(cache) : [])})`);
  restoreInstall();
  restoreInstall = null;
  const after = snapshot(paths.packageDir);
  if (sameSnapshot(before, after)) pass("the installed package is byte-identical after the read-only run");
  else fail(`the installed package changed while read-only: ${[...after.keys()].filter(key => before.get(key) !== after.get(key)).join(", ")}`);
  if (goReport && goReport.affected.length > 0) pass(`go report is complete under a read-only install (${goReport.affected.length} affected)`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (restoreInstall) {
    try { restoreInstall(); } catch { /* the temp tree is removed anyway */ }
  }
  if (keep) note(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}

console.log(`\n${failures === 0 ? "PASS" : "FAIL"}  package check: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
