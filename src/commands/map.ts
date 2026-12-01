import { once } from "node:events";
import { analysisControls } from "./budget.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Adapter, AdapterContext, FileDiff } from "../core/adapter.js";
import { analyzeGraph } from "../core/analyze.js";
import type { ChangedSymbol } from "../core/model.js";
import { adapters } from "../registry.js";

/**
 * The map asks for every declaration. A single hunk at line 1 only yields the
 * first declaration of a file, so expand the hunk set to every source line and
 * keep one result per declaration.
 */
function withAllDeclarations(adapter: Adapter): Adapter {
  return {
    ...adapter,
    async changedSymbols(diffs: FileDiff[], ctx: AdapterContext): Promise<ChangedSymbol[]> {
      const expanded: FileDiff[] = diffs.map((diff) => {
        const file = diff.status === "deleted" ? (diff.oldFile ?? diff.file) : diff.file;
        let lines = diff.hunks.reduce((sum, hunk) => sum + Math.max(hunk.newLines, hunk.oldLines), 0);
        try {
          lines = readFileSync(path.join(ctx.root, file), "utf8").split(/\r?\n/).length;
        } catch { /* keep the diff's own span */ }
        const count = Math.min(Math.max(lines, 1), 4000);
        return {
          ...diff,
          hunks: Array.from({ length: count }, (_, index) => ({
            oldStart: index + 1, oldLines: 1, newStart: index + 1, newLines: 1,
          })),
        };
      });
      const found = await adapter.changedSymbols(expanded, ctx);
      return [...new Map(found.map((symbol) => [symbol.id, symbol])).values()];
    },
  };
}

export async function runMap(json: boolean): Promise<number> {
  const { report, graph } = await analyzeGraph({
    ...analysisControls(), graphOnly: true,
    root: process.cwd(), mode: { kind: "map" }, runnerGateOpen: false,
  }, adapters.map(withAllDeclarations));
  if (json) await writeGraph({ ...graph, warnings: report.warnings });
  else {
    process.stdout.write(`${graph.nodes.length} nodes, ${graph.edges.length} links\n`);
    for (const edge of graph.edges) process.stdout.write(`${edge.from} ${edge.kind} ${edge.to}\n`);
    for (const warning of report.warnings) process.stderr.write(warning + "\n");
  }
  return 0;
}


async function writeGraph(graph: Record<string, readonly unknown[]>): Promise<void> {
  const write = async (text: string) => {
    if (!process.stdout.write(text)) await once(process.stdout, "drain");
  };
  await write("{\n");
  const properties = Object.entries(graph);
  for (const [index, [key, entries]] of properties.entries()) {
    let chunk = "  " + JSON.stringify(key) + ": [";
    for (const [item, entry] of entries.entries()) {
      const json = JSON.stringify(entry, null, 2).replaceAll("\n", "\n    ");
      chunk += (item ? ",\n" : "\n") + "    " + json;
      if (chunk.length > 64 * 1024) { await write(chunk); chunk = ""; }
    }
    chunk += (entries.length ? "\n  ]" : "]") + (index + 1 < properties.length ? ",\n" : "\n");
    await write(chunk);
  }
  await write("}\n");
}
