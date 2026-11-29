import { placeOrder } from "../../../api/orders.js";

/**
 * Next.js App Router entry point. The entry label "POST /api/checkout" is derived from the
 * directory (`src/app` stripped, `route.ts` dropped). It reaches `placeOrder` at 1 hop.
 */
export async function POST(request: Request): Promise<Response> {
  const body = (await request.json()) as { items: Array<{ cents: number; qty: number }> };
  const total = placeOrder(body.items);
  return new Response(JSON.stringify({ total }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
