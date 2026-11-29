/**
 * Escapes a string for both HTML text and double-quoted attribute context.
 *
 * Every value that comes from a report (file names, symbols, reasons, commands,
 * entry labels) must pass through this before it is interpolated into the
 * generated document. File names are attacker-controllable in the analysed
 * repository, so this is the single trust boundary of the HTML renderer.
 */
const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
}
