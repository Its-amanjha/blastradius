// Parse machine-readable test output into a common failingTests shape.
import fs from "node:fs";
import path from "node:path";
import { toPosix } from "./glob.mjs";

function relative(root, candidate) {
  if (!candidate) return "";
  const normalized = candidate.replace(/\\/g, "/");
  const rootNormalized = root.replace(/\\/g, "/");
  if (normalized.startsWith(rootNormalized + "/")) return normalized.slice(rootNormalized.length + 1);
  return normalized.replace(/^[A-Za-z]:\//, "").replace(/^C\/Users\/[^/]+\//, "");
}

/** The longest `a/b/c` prefix of a pytest classname that is a real `.py` file under root. */
function existingModule(root, classname) {
  const segments = classname.split("/");
  for (let k = segments.length; k > 0; k -= 1) {
    const candidate = segments.slice(0, k).join("/") + ".py";
    if (fs.existsSync(path.join(root, candidate))) return candidate;
  }
  return null;
}

export function parseVitestJson(jsonText, root = process.cwd()) {
  const data = JSON.parse(jsonText);
  const failingTests = [];
  let totalTests = 0;
  for (const suite of data.testResults || []) {
    const file = relative(root, suite.name);
    for (const assertion of suite.assertionResults || []) {
      totalTests += 1;
      if (assertion.status === "failed") {
        failingTests.push({ file, name: assertion.fullName || assertion.title || "" });
      }
    }
  }
  return { totalTests, failingTests };
}

function attributes(tag) {
  const out = {};
  const re = /([:\w-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(tag))) out[m[1]] = m[2].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  return out;
}

export function parseJUnitXml(xmlText, root = process.cwd()) {
  const failingTests = [];
  // Per file: did any test case run (pass or fail)? A file where every case was skipped never ran.
  const ran = new Map();
  let totalTests = 0;
  const suiteAttrs = /<testsuite\b([^>]*)>/.exec(xmlText);
  if (suiteAttrs) totalTests = Number(attributes(suiteAttrs[1]).tests || 0) || 0;
  const re = /<testcase\b([^>]*?)\/\s*>|<testcase\b([^>]*?)>([\s\S]*?)<\/testcase>/g;
  let m;
  while ((m = re.exec(xmlText))) {
    const attrs = attributes(m[1] || m[2] || "");
    const body = m[3] || "";
    const failed = /<failure\b/.test(body) || /<error\b/.test(body);
    const classname = (attrs.classname || "").replace(/\./g, "/");
    let file = attrs.file;
    // `tests.test_debug.TestDebugRepr` is class `TestDebugRepr` in `tests/test_debug.py`: drop
    // trailing segments until a file exists, else keep the plain mapping.
    if (!file && classname) file = existingModule(root, classname) ?? `${classname}.py`;
    if (!file && /^tests[./]/.test(attrs.name || "")) file = `${attrs.name.replace(/\./g, "/")}.py`;
    if (failed) failingTests.push({ file: relative(root, file), name: attrs.name || "" });
    const key = relative(root, file);
    if (key) ran.set(key, (ran.get(key) ?? false) || !/<skipped\b/.test(body));
  }
  if (!suiteAttrs) {
    totalTests = (xmlText.match(/<testcase\b/g) || []).length;
  }
  const skippedFiles = [...ran].filter(([, didRun]) => !didRun).map(([file]) => file).sort();
  return { totalTests, failingTests, skippedFiles };
}

export function parseGoJson(stdout, root = process.cwd()) {
  const failing = new Map();
  const passed = new Set();
  const buildFailures = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const testId = `${event.Package || ""}::${event.Test || ""}`;
    if (event.Action === "fail" && event.Test) {
      failing.set(testId, { file: relative(root, event.Package || ""), name: event.Test });
    } else if (event.Action === "pass" && event.Test) {
      passed.add(testId);
    }
    if (/build failed/i.test(event.Output || "")) {
      buildFailures.push(event.Output.trim());
    }
  }
  for (const id of passed) failing.delete(id);
  return {
    totalTests: passed.size + failing.size,
    failingTests: [...failing.values()],
    buildFailures,
  };
}

export function parseResult(kind, text, root) {
  if (kind === "vitest") return parseVitestJson(text, root);
  if (kind === "pytest") return parseJUnitXml(text, root);
  if (kind === "go") return parseGoJson(text, root);
  throw new Error(`unknown result kind: ${kind}`);
}

export function testKey(test) {
  return `${test.file}::${test.name}`;
}

export function readResultFile(kind, file, root) {
  return parseResult(kind, fs.readFileSync(file, "utf8"), root);
}
