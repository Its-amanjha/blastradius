import type { Adapter } from "../../core/adapter.js";
import { resolvePython } from "./toolchain.js";

/**
 * Python adapter. M1 scope: file claiming and toolchain detection only.
 * Graph building (M3) plugs the stdlib AST helper (helpers/py/br_ast.py) in here.
 */

function notYet(method: string): never {
  throw new Error(`python adapter: ${method} is not implemented yet (M3)`);
}

export const pythonAdapter: Adapter = {
  id: "python",
  claims: (p) => p.endsWith(".py"),
  async capabilities() {
    const { toolchain, notes } = resolvePython();
    if (!toolchain) {
      return {
        fidelity: "low",
        toolchain: null,
        available: false,
        degradedReason: `python unavailable: ${notes.join("; ")}. Install Python 3.9+ or set BLASTRADIUS_PYTHON.`,
      };
    }
    const store = toolchain.store ? ", Microsoft Store install" : "";
    return {
      fidelity: "medium",
      toolchain: `python ${toolchain.version} via '${toolchain.label}' (${toolchain.interpreter}${store})`,
      available: true,
      degradedReason: null,
    };
  },
  moduleGraph: async () => notYet("moduleGraph"),
  changedSymbols: async () => notYet("changedSymbols"),
  resolveUses: async () => notYet("resolveUses"),
  testSelector: async () => notYet("testSelector"),
};
