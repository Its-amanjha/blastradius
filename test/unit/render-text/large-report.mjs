/** Deterministic stand-in for a large real report: long paths, many entries. */
export function largeReport() {
  const affected = Array.from({ length: 30 }, (_, index) => ({
    id: `pkgs/core/src/a/very/long/directory/name/module${index}/index.ts#doSomethingWithAnExtremelyLongName${index}`,
    parent: "pkgs/core/src/toDate/index.ts#toDate",
    symbol: `doSomethingWithAnExtremelyLongName${index}`,
    file: `pkgs/core/src/a/very/long/directory/name/module${index}/index.ts`,
    line: 123 + index,
    kind: "function",
    language: "typescript",
    granularity: "symbol",
    distance: (index % 3) + 1,
    risk: index % 3 === 0 ? "high" : index % 3 === 1 ? "med" : "low",
    confidence: "resolved",
    why: `calls a very long function name that keeps going and going ${index}`,
    via: [`POST /a/very/long/route/name/${index}`],
    viaAt: { file: `pkgs/core/src/routes/very/long/path/route${index}.ts`, line: 7 + index },
  }));
  const unverified = Array.from({ length: 30 }, (_, index) => ({
    file: `pkgs/core/src/a/very/long/directory/name/module${index}/worker.ts`,
    line: 40 + index,
    reason: `dispatch through a very long registry key that cannot be resolved statically ${index}`,
    language: "typescript",
  }));
  const tests = Array.from({ length: 30 }, (_, index) => ({
    file: `pkgs/core/src/a/very/long/directory/name/module${index}/test.ts`,
    reason:
      index === 0
        ? "covers pkgs/core/src/toDate/index.ts:49"
        : `tests doSomethingWithAnExtremelyLongName${index}`,
    confidence: "resolved",
    language: "typescript",
    command: `pnpm vitest run pkgs/core/src/module${index}/test.ts`,
    validated: "none",
    sources: index === 0 ? ["coverage"] : ["graph"],
  }));
  return {
    tool: "blastradius",
    version: "0.1.0",
    source: { root: "C:/big/project", sha: "a1b2c3d", dirty: true, ref: "HEAD", languages: ["typescript"] },
    changedFiles: ["pkgs/core/src/toDate/index.ts"],
    changed: [],
    affected,
    tests,
    unverified,
    warnings: [],
    stats: { files: 2070, symbols: 3000, links: 6671, ms: 6802, testsTotal: 10, testsTotalSource: "glob" },
  };
}
