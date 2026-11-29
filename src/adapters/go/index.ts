import type { Adapter } from "../../core/adapter.js";
import { resolveGo } from "./toolchain.js";

/**
 * Go adapter. M1 scope: file claiming and toolchain detection only.
 * Graph building (M4) plugs `go list` and the brgo helper (helpers/go) in here.
 */

function notYet(method: string): never {
  throw new Error(`go adapter: ${method} is not implemented yet (M4)`);
}

export const goAdapter: Adapter = {
  id: "go",
  claims: (p) => p.endsWith(".go"),
  async capabilities() {
    const { toolchain, notes } = resolveGo();
    if (!toolchain) {
      return {
        fidelity: "low",
        toolchain: null,
        available: false,
        degradedReason: `go unavailable (${notes.join("; ")}). Install Go 1.21+ or set BLASTRADIUS_GO. Parse-only fallback will be used.`,
      };
    }
    return {
      fidelity: "high",
      toolchain: `${toolchain.version} (${toolchain.exe})`,
      available: true,
      degradedReason: toolchain.onPath ? null : `go is not on PATH; using ${toolchain.exe}. Add its folder to PATH to silence this.`,
    };
  },
  moduleGraph: async () => notYet("moduleGraph"),
  changedSymbols: async () => notYet("changedSymbols"),
  resolveUses: async () => notYet("resolveUses"),
  testSelector: async () => notYet("testSelector"),
};
