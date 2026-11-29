// Plain JS Express-style registration. Name-only entry detection (PRD §5.3): nothing here is
// typed, so the label is a guess while the handler identifier still resolves by import.
import { legacyCheckout } from "../api/legacy-orders.js";

/**
 * @param {{ post: (path: string, handler: unknown) => unknown }} app
 */
export function registerRoutes(app) {
  app.post("/api/legacy", legacyCheckout);
}
