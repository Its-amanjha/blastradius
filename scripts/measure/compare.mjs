// Pure comparison helpers for part 2. No I/O, no process spawning.

export function normalizePath(value) {
  return String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/$/, "");
}

/** Go failures are package import paths; predictions are module-relative dirs. */
export function goPackageDir(file, moduleName) {
  const value = normalizePath(file);
  if (!moduleName) return value;
  const prefix = normalizePath(moduleName);
  if (value === prefix) return ".";
  if (value.startsWith(prefix + "/")) return value.slice(prefix.length + 1);
  return value;
}

export function compareSets(predicted, failing) {
  const p = new Set([...predicted].map(normalizePath));
  const f = new Set([...failing].map(normalizePath));
  const hits = [...p].filter((x) => f.has(x));
  const misses = [...f].filter((x) => !p.has(x));
  const falseAlarms = [...p].filter((x) => !f.has(x));
  return { hits, misses, falseAlarms };
}

export function microAverage(rows) {
  let predicted = 0;
  let failing = 0;
  let hits = 0;
  for (const row of rows) {
    predicted += row.predictedCount;
    failing += row.failingCount;
    hits += row.hits;
  }
  return {
    predicted,
    failing,
    hits,
    precision: predicted ? hits / predicted : 0,
    recall: failing ? hits / failing : 0,
  };
}

export function median(values) {
  const list = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!list.length) return 0;
  const mid = list.length >> 1;
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/**
 * Best-effort automatic miss classification. The final table may override the class
 * by hand after reviewing the prediction's unverified/affected lists.
 */
export function classifyMiss(file, prediction, language) {
  const miss = normalizePath(file);
  let unverified = (prediction.unverified || []).filter((item) => normalizePath(item.file) === miss);
  if (!unverified.length && language === "go") {
    // Go ground truth is a package directory; unverified sites inside it explain the miss.
    const prefix = miss === "." ? "" : `${miss}/`;
    unverified = (prediction.unverified || []).filter((item) => {
      const f = normalizePath(item.file);
      return prefix === "" ? !f.includes("/") : f.startsWith(prefix);
    });
  }
  const reasons = unverified.map((item) => String(item.reason || "").toLowerCase());
  if (reasons.some((r) => /fixture|conftest|setup/.test(r))) {
    return { class: "fixture", reason: unverified.find((u) => /fixture|conftest|setup/i.test(u.reason)).reason };
  }
  if (reasons.some((r) => /dynamic|reflect|getattr|string dispatch|interface/.test(r))) {
    return { class: "dynamic", reason: unverified.find((u) => /dynamic|reflect|getattr|string dispatch|interface/i.test(u.reason)).reason };
  }
  if (reasons.length) return { class: "unverified-covered", reason: unverified[0].reason };
  const affected = prediction.affected || [];
  if (affected.some((item) => item.distance > 3)) {
    return { class: "depth", reason: "dependent is beyond the three-hop traversal limit" };
  }
  if (!prediction.symbolFound) {
    return { class: "symbol-not-found", reason: "changed symbol was not detected" };
  }
  if (language === "python" && normalizePath(file).startsWith("tests/")) {
    return { class: "fixture", reason: "test reached through pytest setup/fixture wiring" };
  }
  return { class: "other", reason: "test file is not connected by the discovered import/call graph" };
}

/**
 * Did blastradius detect the mutated function? The harness records the bare function name
 * ("__repr__"); blastradius reports the qualified name ("Rule.__repr__", "Outer.<locals>.inner").
 * A match is the same last name segment, in the same file when the mutant's file is known.
 */
export function symbolMatches(changed, mutantSymbol, mutantFile) {
  if (!mutantSymbol) return false;
  const want = normalizePath(mutantFile ?? "");
  return (changed ?? []).some((item) => {
    const symbol = typeof item === "string" ? (item.split("#")[1] ?? "") : (item.symbol ?? "");
    const file = typeof item === "string" ? item.split("#")[0] : (item.file ?? "");
    const last = symbol.split(".").pop();
    const sameName = symbol === mutantSymbol || last === mutantSymbol;
    return sameName && (!want || normalizePath(file).endsWith(want) || want.endsWith(normalizePath(file)));
  });
}
