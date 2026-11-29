// Playwright-style e2e spec. The import is omitted and the two globals are declared instead, so
// the fixture type-checks with no @playwright/test installed. It reaches the route by URL STRING
// only, which is why the test edge is `unknown` (Can't prove), not `resolved`.
declare const test: (name: string, fn: () => Promise<void>) => void;
declare const expect: (actual: unknown) => { toBe(expected: unknown): void };

test("checkout returns a total", async () => {
  const response = await fetch("http://localhost:3000/api/checkout", {
    method: "POST",
    body: JSON.stringify({ items: [{ cents: 250, qty: 2 }] }),
  });
  expect(response.status).toBe(200);
});
