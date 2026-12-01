import assert from "node:assert/strict";
import { test } from "node:test";
import { workingChanges } from "../../../dist/core/git.js";

test("Git overlaps status and diff, then retries if the pinned HEAD moved", async () => {
  const oldSha = "a".repeat(40);
  const newSha = "b".repeat(40);
  const commands = [];
  const pending = new Map();
  const output = stdout => ({ ok: true, status: 0, stdout, stderr: "" });
  const execute = Object.assign((_dir, args) => {
    commands.push(args);
    return output("");
  }, {
    asynchronous(_dir, args) {
      commands.push(args);
      return new Promise(resolve => pending.set(args[0], resolve));
    },
  });

  const changes = workingChanges(".", oldSha, "HEAD", execute);
  assert.deepEqual([...pending.keys()], ["status", "diff"]);
  assert.ok(commands[1].includes(oldSha));
  pending.get("diff")(output(""));
  pending.get("status")(output(`# branch.oid ${newSha}\0`));
  assert.deepEqual(await changes, { state: { sha: newSha, dirty: false, untracked: [] }, diffs: [] });
  assert.equal(commands.length, 3);
  assert.ok(commands[2].includes(newSha));
});

test("large warm diffs ask Git for literal paths from status, including both sides of a rename", async () => {
  const sha = "a".repeat(40);
  const calls = [];
  const execute = Object.assign(() => { throw new Error("unexpected synchronous Git command"); }, {
    async asynchronous(_root, args) {
      calls.push(args);
      const header = `# branch.oid ${sha}\0`;
      const tracked = "1 .M N... 100644 100644 100644 aaa aaa some [name].ts\0";
      const rename = "2 R. N... 100644 100644 100644 aaa aaa R100 new.ts\0old.ts\0";
      return { ok: true, status: 0, stdout: args[0] === "status" ? header + tracked + rename : "", stderr: "" };
    },
  });
  await workingChanges(".", sha, "HEAD", execute, false, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].slice(-3), [":(literal)some [name].ts", ":(literal)new.ts", ":(literal)old.ts"]);
});
