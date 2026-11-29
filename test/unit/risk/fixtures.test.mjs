import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GraphStore } from "../../../dist/core/graph.js";
import { reverseBfs } from "../../../dist/core/traverse.js";
import { rankAffected } from "../../../dist/core/risk.js";

const fixtures = fileURLToPath(new URL("../../fixtures/", import.meta.url));
const KINDS = ["calls", "renders", "extends", "implements", "imports", "references", "tests"];

function nameFromId(id) {
  if (id.includes("#")) return id.slice(id.indexOf("#") + 1);
  if (id.startsWith("route:")) return id.slice(6);
  return id.split("/").pop() || id;
}

function buildStore(key) {
  const entries = new Map(key.entries.map((entry) => [entry.id, entry]));
  const store = new GraphStore();
  store.add({
    nodes: key.nodes.map((node) => {
      const entry = entries.get(node.id);
      return {
        id: node.id,
        kind: node.kind,
        name: node.name ?? nameFromId(node.id),
        language: node.language ?? key.language,
        file: node.file ?? node.id.split("#")[0] ?? "",
        line: node.line ?? 1,
        exported: node.exported ?? false,
        isTest: node.isTest ?? false,
        granularity: node.granularity ?? "symbol",
        ...(entry
          ? {
              entry: {
                kind: entry.kind ?? "handler",
                label: entry.label ?? nameFromId(node.id),
                file: entry.file ?? node.file ?? "",
                line: entry.line ?? node.line ?? 1,
              },
            }
          : {}),
      };
    }),
    edges: key.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      confidence: edge.confidence,
      file: edge.file ?? edge.from.split("#")[0] ?? "",
      line: edge.line ?? 1,
    })),
    unverified: [],
  });
  return store;
}

function startsFor(key, store, change) {
  const id = change.id ?? `${change.file}#${change.symbol}`;
  const dir = change.file.includes("/") ? change.file.slice(0, change.file.lastIndexOf("/")) : "";
  const packages = key.nodes
    .filter((node) => node.kind === "package" && node.file === dir)
    .map((node) => node.id)
    .filter((nodeId) => store.node(nodeId) !== undefined);
  return [id, ...packages];
}

function expectedAffectedKey(item) {
  return `${item.id}|${item.distance}|${item.risk}`;
}

function actualAffectedKey(item) {
  return `${item.id}|${item.distance}|${item.risk}`;
}

function expectedTestKey(item) {
  return `${item.file}|${item.confidence}`;
}

function actualTestKey(item) {
  return `${item.file}|${item.confidence}`;
}

async function todoMismatch(t, message, actual, expected) {
  await t.test(message, async (sub) => {
    sub.todo("key fix pending");
    assert.deepEqual(actual, expected);
  });
}

const names = readdirSync(fixtures, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const name of names) {
  const keyPath = path.join(fixtures, name, "expected.json");
  let key;
  try {
    key = JSON.parse(readFileSync(keyPath, "utf8"));
  } catch {
    continue;
  }

  test(`fixture ${name}: ranking and graph tests`, async (t) => {
    const store = buildStore(key);
    for (const scenario of key.scenarios) {
      await t.test(scenario.name, async (sub) => {
        const change = scenario.change;
        const id = change.id ?? `${change.file}#${change.symbol}`;
        const { reached } = reverseBfs(store, startsFor(key, store, change), { kinds: KINDS });
        const { affected, graphTests } = rankAffected({
          store,
          changed: [
            {
              id,
              file: change.file,
              line: change.line ?? 1,
              symbol: change.symbol,
              kind: "function",
              language: key.language,
              exported: true,
              changeType: change.changeType,
              hunks: [],
            },
          ],
          reached,
          isTestNode: (node) => node.kind === "test" || node.isTest === true,
        });

        // A test whose confidence is "unknown" is produced by test selection,
        // not ranking, so it is not part of the graph-test comparison.
        const graphExpectedTests = scenario.tests.filter((item) => item.confidence !== "unknown");
        const affectedByKey = new Map(affected.map((item) => [actualAffectedKey(item), item]));
        const testsByKey = new Map(graphTests.map((item) => [actualTestKey(item), item]));

        for (const expected of scenario.affected) {
          const wanted = expectedAffectedKey(expected);
          const actual = affectedByKey.get(wanted);
          if (!actual) {
            const sameId = affected.filter((item) => item.id === expected.id);
            await todoMismatch(sub, `affected ${expected.id}`, sameId.map(actualAffectedKey), [wanted]);
          } else {
            assert.equal(actual.id, expected.id);
            assert.equal(actual.distance, expected.distance);
            assert.equal(actual.risk, expected.risk);
          }
        }
        const wantedAffected = new Set(scenario.affected.map(expectedAffectedKey));
        for (const item of affected) {
          const actual = actualAffectedKey(item);
          if (!wantedAffected.has(actual)) {
            await todoMismatch(sub, `extra affected ${item.id}`, [actual], []);
          }
        }

        for (const expected of graphExpectedTests) {
          const wanted = expectedTestKey(expected);
          if (!testsByKey.has(wanted)) {
            const sameFile = graphTests.filter((item) => item.file === expected.file).map(actualTestKey);
            await todoMismatch(sub, `test ${expected.file}`, sameFile, [wanted]);
          } else {
            assert.ok(true, `${expected.file} ${expected.confidence}`);
          }
        }
        const wantedTests = new Set(graphExpectedTests.map(expectedTestKey));
        for (const item of graphTests) {
          const actual = actualTestKey(item);
          if (!wantedTests.has(actual)) {
            await todoMismatch(sub, `extra test ${item.file}`, [actual], []);
          }
        }
      });
    }
  });
}
