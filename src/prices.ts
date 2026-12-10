import { stripe } from "./clients.ts";

// A monthly test price per amount, found again by lookup key on later runs.
export async function ensurePrice(unitAmount: number, currency = "usd"): Promise<string> {
  const lookupKey = `gr4vy-example-monthly-${currency}-${unitAmount}`;
  const existing = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1 });
  if (existing.data[0]) return existing.data[0].id;
  const price = await stripe.prices.create({
    unit_amount: unitAmount,
    currency,
    recurring: { interval: "month" },
    lookup_key: lookupKey,
    product_data: { name: `Example plan (${unitAmount})` },
  });
  return price.id;
}
