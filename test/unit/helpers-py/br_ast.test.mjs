import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../../../helpers/py/br_ast.py", import.meta.url));
/** The version the helper announces, read from the helper itself so the two cannot drift. */
const HELPER_VERSION = Number(/^VERSION = (\d+)$/m.exec(readFileSync(helper, "utf8"))[1]);

/**
 * BLASTRADIUS_PYTHON first, on Windows `py -3` then `python`, elsewhere
 * `python3` then `python`. A candidate that exits non-zero (e.g. the Microsoft Store
 * stub) is skipped, never executed for real work.
 */
function resolvePython() {
  const candidates = [];
  if (process.env.BLASTRADIUS_PYTHON) candidates.push([process.env.BLASTRADIUS_PYTHON, []]);
  if (process.platform === "win32") candidates.push(["py", ["-3"]]);
  candidates.push(["python", []]);
  candidates.push(["python3", []]);

  for (const [cmd, prefix] of candidates) {
    const probe = spawnSync(
      cmd,
      [...prefix, "-I", "-S", "-c", "import sys;print(sys.version_info[0])"],
      { encoding: "utf8" },
    );
    if (probe.status !== 0 || !probe.stdout) continue;
    if (Number(probe.stdout.trim()) < 3) continue;
    return { cmd, prefix };
  }
  return null;
}

const python = resolvePython();
const skip = python ? false : "no usable python interpreter on PATH";

function runHelper(payload) {
  const result = spawnSync(
    python.cmd,
    [...python.prefix, "-I", "-S", helper],
    { input: JSON.stringify(payload), encoding: "utf8" },
  );
  assert.equal(result.status, 0, `helper failed: ${result.stderr}`);
  return result.stdout;
}

const root = mkdtempSync(path.join(tmpdir(), "br-ast-"));
mkdirSync(path.join(root, "shop"), { recursive: true });

writeFileSync(
  path.join(root, "shop", "cart.py"),
  [
    "from pricing import rate",
    "from . import helpers",
    "from legacy import *",
    "",
    "router = APIRouter()",
    "",
    "__all__ = ['total']",
    "",
    "",
    "class Cart:",
    "    @property",
    "    def total(self):",
    "        return calculate_total(self.items)",
    "",
    "",
    "if __name__ == '__main__':",
    "    main()",
    "",
  ].join("\n"),
);
writeFileSync(path.join(root, "bad.py"), "def broken(:\n");
writeFileSync(path.join(root, "empty.py"), "");

after(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("br_ast helper emits the C3 document for tiny files", { skip }, () => {
  const stdout = runHelper({
    root,
    files: ["shop/cart.py", "bad.py", "empty.py"],
  });
  const document = JSON.parse(stdout);

  assert.equal(document.helper, "br_ast");
  assert.equal(document.version, HELPER_VERSION);
  assert.match(document.python, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(
    document.files.map((entry) => entry.file),
    ["bad.py", "empty.py", "shop/cart.py"],
  );

  const cart = document.files[2];
  assert.equal(cart.error, null);
  const decls = new Map(cart.decls.map((decl) => [decl.qualname, decl]));
  assert.equal(decls.get("Cart").kind, "class");
  const total = decls.get("Cart.total");
  assert.equal(total.kind, "method");
  assert.deepEqual(total.decorators, ["property"]);
  assert.deepEqual(total.params, ["self"]);
  assert.equal(total.signature, "total(self)");
  assert.equal(total.line, 12);

  assert.equal(cart.imports[0].module, "pricing");
  assert.deepEqual(cart.imports[0].names, [{ name: "rate", asname: null }]);
  assert.equal(cart.imports[1].module, null);
  assert.equal(cart.imports[1].level, 1);
  assert.equal(cart.imports[2].star, true);
  assert.equal(cart.imports[2].scope, "module");

  const call = cart.calls.find((c) => c.callee === "calculate_total");
  assert.deepEqual(
    { line: call.line, scope: call.scope, callee: call.callee },
    { line: 13, scope: "Cart.total", callee: "calculate_total" },
  );
  assert.deepEqual(call.args, [{ text: "self.items", dotted: "self.items" }]);
  assert.deepEqual(call.keywords, {});
  assert.deepEqual(cart.assigns, [{ line: 5, name: "router", value: "APIRouter" }]);
  assert.deepEqual(cart.dunderAll, ["total"]);
  assert.equal(cart.dunderAllLine, 7);
  assert.equal(cart.mainBlock, true);
  assert.deepEqual(
    cart.dynamic.map((item) => [item.line, item.reason]),
    [[3, "star-import"]],
  );

  const bad = document.files[0];
  assert.notEqual(bad.error, null);
  assert.equal(bad.error.line, 1);
  assert.ok(bad.error.msg.length > 0);
  assert.deepEqual(bad.decls, []);
  assert.deepEqual(bad.calls, []);

  const empty = document.files[1];
  assert.equal(empty.error, null);
  assert.deepEqual(empty.decls, []);
  assert.equal(empty.mainBlock, false);
});

test("br_ast output is byte-identical across runs", { skip }, () => {
  const payload = { root, files: ["shop/cart.py", "bad.py", "empty.py"] };
  assert.equal(runHelper(payload), runHelper(payload));
});
