/** Lives in a directory whose name contains a space, and is called by `calculateTotal`. */
export function roundCents(value: number): number {
  return Math.round(value);
}
