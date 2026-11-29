import { mapCommand } from "./output.js";

export async function runMap(json: boolean): Promise<number> {
  const { report, graph } = await mapCommand();
  if (json) process.stdout.write(JSON.stringify({ ...graph, warnings: report.warnings }, null, 2) + "\n");
  else {
    process.stdout.write(`${graph.nodes.length} nodes, ${graph.edges.length} links\n`);
    for (const edge of graph.edges) process.stdout.write(`${edge.from} ${edge.kind} ${edge.to}\n`);
    for (const warning of report.warnings) process.stderr.write(warning + "\n");
  }
  return 0;
}
