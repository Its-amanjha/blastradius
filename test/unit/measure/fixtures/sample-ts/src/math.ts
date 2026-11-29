export function add(a: number, b: number): number {
  const sum = a + b;
  if (sum > 10) {
    console.log("big");
  }
  return sum;
}

export function isPositive(value: number): boolean {
  return value >= 0;
}

export function classify(value: number): string {
  let label = "small";
  label = value <= 0 ? "nonpositive" : "positive";
  return label;
}
