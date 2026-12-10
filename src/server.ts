import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { config } from "./config.ts";
import { stripe } from "./clients.ts";
import { startSignup, completeSignup } from "./signup.ts";
import { updateCardAndPay } from "./card-update.ts";
import { handleStripeEvent } from "./events.ts";
import { ensurePrice } from "./prices.ts";

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, data: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(data, null, 2) : String(data));
}

// Refuse a request with a missing or blank value. Each charge is keyed on the attempt ID.
function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw Object.assign(new Error(`${name} is required`), { status: 400 });
  return value;
}

const page = () =>
  readFileSync(new URL("../public/index.html", import.meta.url), "utf8")
    .replaceAll("{{GR4VY_ID}}", config.gr4vy.id)
    .replaceAll("{{GR4VY_ENVIRONMENT}}", config.gr4vy.server);

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, page(), "text/html");

    if (req.method === "POST" && url.pathname === "/webhooks/stripe") {
      if (!config.stripe.webhookSecret) return send(res, 500, { error: "STRIPE_WEBHOOK_SECRET not set" });
      let event;
      try {
        event = stripe.webhooks.constructEvent(
          await body(req),
          req.headers["stripe-signature"] as string,
          config.stripe.webhookSecret,
        );
      } catch {
        return send(res, 400, { error: "invalid signature" });
      }
      send(res, 200, { received: true }); // acknowledge first, then process
      handleStripeEvent(event).then(console.log, (error) => console.error(event.id, error));
      return;
    }

    let json: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        json = JSON.parse((await body(req)).toString() || "{}");
      } catch {
        return send(res, 400, { error: "invalid JSON" });
      }
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        return send(res, 400, { error: "expected a JSON object" });
      }
    }
    if (req.method === "POST" && url.pathname === "/api/signup") {
      const price = await ensurePrice(1999);
      return send(res, 200, await startSignup({ email: required(json.email, "email"), priceId: price }));
    }
    if (req.method === "POST" && url.pathname === "/api/signup/complete") {
      const result = await completeSignup({
        subscriptionId: required(json.subscriptionId, "subscriptionId"),
        paymentMethod: { method: "checkout-session", id: required(json.checkoutSessionId, "checkoutSessionId") },
        attemptId: required(json.attemptId, "attemptId"),
      });
      return send(res, 200, { status: result.status, transaction: result.transaction.id, approvalUrl: result.approvalUrl });
    }
    if (req.method === "POST" && url.pathname === "/api/card-update") {
      const result = await updateCardAndPay({
        subscriptionId: required(json.subscriptionId, "subscriptionId"),
        paymentMethod: { method: "checkout-session", id: required(json.checkoutSessionId, "checkoutSessionId") },
        attemptId: required(json.attemptId, "attemptId"),
      });
      return send(res, 200, { status: result.status, transaction: result.transaction.id, invoice: result.invoice.status, approvalUrl: result.approvalUrl });
    }
    send(res, 404, { error: "not found" });
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    if (status >= 500) console.error(error);
    send(res, status, { error: (error as Error).message });
  }
  // A sample for one machine: it listens on localhost only, and its routes don't authenticate the caller.
}).listen(config.port, "127.0.0.1", () => console.log(`Listening on http://localhost:${config.port}`));
