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
