import type { Adapter } from "./core/adapter.js";
import { goAdapter } from "./adapters/go/index.js";
import { pythonAdapter } from "./adapters/python/index.js";
import { typescriptAdapter } from "./adapters/typescript/index.js";

/**
 * The one place that names languages. Order matters: the first adapter whose
 * claims() accepts a file owns it.
 */
export const adapters: readonly Adapter[] = [typescriptAdapter, pythonAdapter, goAdapter];
