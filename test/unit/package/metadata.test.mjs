import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = rel => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json"));

/**
 * The npm page is what most people see first, so these fields are part of the
 * release: a missing one is a broken publish, not a cosmetic detail.
 */
test("the npm page metadata is complete", () => {
  assert.equal(manifest.license, "MIT", "license field");
  assert.deepEqual(
    manifest.repository,
    { type: "git", url: "git+https://github.com/Its-amanjha/blastradius.git" },
    "repository field",
  );
  assert.equal(manifest.homepage, "https://github.com/Its-amanjha/blastradius#readme", "homepage field");
  assert.equal(manifest.bugs, "https://github.com/Its-amanjha/blastradius/issues", "bugs field");
  assert.equal(manifest.author, "Aman Kumar Jha", "author field");
});

test("keywords are 6 to 10 plain words", () => {
  const keywords = manifest.keywords;
  assert.ok(Array.isArray(keywords), "keywords should be an array");
  assert.ok(
    keywords.length >= 6 && keywords.length <= 10,
    `keywords should have 6 to 10 entries, got ${keywords.length}`,
  );
  for (const keyword of keywords) {
    assert.equal(typeof keyword, "string", `keyword is not a string: ${JSON.stringify(keyword)}`);
    assert.match(keyword, /^[a-z0-9][a-z0-9-]*$/, `keyword is not a plain word: ${JSON.stringify(keyword)}`);
  }
  assert.equal(new Set(keywords).size, keywords.length, "keywords should not repeat");
});

test("the license field matches the LICENSE file", () => {
  assert.ok(existsSync(new URL("../../../LICENSE", import.meta.url)), "LICENSE is missing from the repo");
  assert.match(read("LICENSE"), /^MIT License\b/, "LICENSE is not the MIT license the field claims");
});

test("the version stays a plain semver for the owner to bump", () => {
  assert.match(manifest.version ?? "", /^\d+\.\d+\.\d+$/, `version should be x.y.z, got ${JSON.stringify(manifest.version)}`);
});
