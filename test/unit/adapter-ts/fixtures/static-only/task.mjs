import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "executed"), "application loaded");
throw new Error("Application source was executed");
export function task() { return 1; }
