// Writes N generated TypeScript modules into ./src, for the map-cost measurement.
// Usage: node generate.mjs 1200
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

const count = Number(process.argv[2] ?? 200);
if (!Number.isSafeInteger(count) || count < 1) throw new Error("pass a positive file count");

rmSync("src", { recursive: true, force: true });
mkdirSync("src", { recursive: true });
for (let i = 0; i < count; i += 1) {
  const body = i === 0
    ? "export function f0(x: number): number { return x; }\n"
    : `import { f${i - 1} } from "./m${i - 1}";\nexport function f${i}(x: number): number { return f${i - 1}(x) + ${i}; }\n`;
  writeFileSync(`src/m${i}.ts`, body);
}
console.log(`wrote ${count} files to src/`);
