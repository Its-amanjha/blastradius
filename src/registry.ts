import type { Adapter } from "./core/adapter.js";
import { goAdapter } from "./adapters/go/index.js";
import { pythonAdapter } from "./adapters/python/index.js";

/**
 * The one place that names languages (PRD §5.1). Order matters: the first adapter whose
 * claims() accepts a file owns it. The TypeScript adapter is registered when it lands (M2).
 */
export const adapters: readonly Adapter[] = [pythonAdapter, goAdapter];
