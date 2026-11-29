/** Lives in a directory whose name contains a space, and is imported by `src/lib/format.ts`. */
export function padCents(value: number): string {
  return value.toFixed(2);
}
