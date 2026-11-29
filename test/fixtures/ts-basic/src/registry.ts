/**
 * A call through a computed key (`obj[key]()`). No target can be proven, so the call site
 * belongs in `Can't prove` and must produce NO edge.
 */
export function dispatch(key: string, n: number): number {
  const handlers: Record<string, (value: number) => number> = {
    double: (value) => value * 2,
    identity: (value) => value,
  };
  return handlers[key]!(n);
}
