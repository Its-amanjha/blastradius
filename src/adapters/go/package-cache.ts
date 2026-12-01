import path from "node:path";
import type { Cache } from "../../core/cache.js";
import { callBrgo, type BrgoPackageResult, type BrgoRequest, type BrgoResponse } from "./brgo.js";
import { relPosix, type GoListPackage } from "./list.js";

const namespace = "go-package-scan@2";

/** Reuse scans only when the package and its in-request dependency closure match. */
export function scanPackages(exe: string, request: BrgoRequest, listed: GoListPackage[],
  hashes: ReadonlyMap<string, string>, cache: Cache, version: string, env: NodeJS.ProcessEnv,
  digest: (value: unknown) => string, timeoutMs?: number): BrgoResponse {
  const inputs = new Map(request.packages.map(pkg => [pkg.importPath, pkg]));
  const imports = new Map(listed.map(pkg => [pkg.ImportPath,
    [...(pkg.Imports ?? []), ...(pkg.TestImports ?? []), ...(pkg.XTestImports ?? [])]]));
  const closure = (root: string) => {
    const seen = new Set([root]);
    for (const id of seen) for (const dep of imports.get(id) ?? []) if (inputs.has(dep)) seen.add(dep);
    return [...seen].sort();
  };
  const keys = new Map<string, string>();
  const hits = new Map<string, BrgoPackageResult>();
  const scan = new Set<string>();
  for (const pkg of request.packages) {
    const deps = closure(pkg.importPath);
    const files = deps.flatMap(id => {
      const input = inputs.get(id)!;
      return [...input.goFiles, ...input.testGoFiles, ...input.xTestGoFiles].map(name => {
        const file = relPosix(request.root, path.join(input.dir, name));
        return [file, hashes.get(file)] as const;
      });
    });
    if (files.every(([, hash]) => hash !== undefined)) {
      const key = digest([version, request.root, request.modulePath, request.signatureTypes ? "types" : "body",
        deps.map(id => inputs.get(id)), files]);
      keys.set(pkg.importPath, key);
      const hit = cache.get(namespace, pkg.importPath, key) as BrgoPackageResult[] | undefined;
      const expected = pkg.xTestGoFiles.length ? [pkg.importPath, pkg.importPath + "_test"] : [pkg.importPath];
      const matching = Array.isArray(hit) ? expected.map(id => hit.find(item => item?.importPath === id &&
        Array.isArray(item.decls) && Array.isArray(item.refs))) : [];
      if (matching.length === expected.length && matching.every(item => item !== undefined)) {
        for (const item of matching) hits.set(item!.importPath, item!);
        continue;
      }
    }
    for (const dep of deps) scan.add(dep);
  }
  const result = scan.size ? callBrgo(exe, {
    ...request, packages: request.packages.filter(pkg => scan.has(pkg.importPath)),
  }, env, timeoutMs) : { helper: "brgo", version: 1, go: "", packages: [] };
  const results = new Map(result.packages.map(pkg => [pkg.importPath, pkg]));
  for (const [id, key] of keys) {
    const pkg = results.get(id);
    if (!pkg) continue;
    const external = results.get(id + "_test");
    cache.set(namespace, id, key, external ? [pkg, external] : [pkg]);
  }
  for (const pkg of result.packages) hits.set(pkg.importPath, pkg);
  return { ...result, packages: [...hits.values()].sort((a, b) => a.importPath < b.importPath ? -1 :
    a.importPath > b.importPath ? 1 : 0) };
}
