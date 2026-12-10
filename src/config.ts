import { readFileSync } from "node:fs";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}

export const config = {
  gr4vy: {
    id: required("GR4VY_ID"),
    server: (process.env.GR4VY_SERVER ?? "sandbox") as "sandbox" | "production",
    merchantAccountId: process.env.GR4VY_MERCHANT_ACCOUNT_ID ?? "default",
    // Sandbox testing only: pin one connection (for example the Card Simulator) instead of Flow routing.
    paymentServiceId: process.env.GR4VY_PAYMENT_SERVICE_ID || undefined,
    privateKey: readFileSync(required("GR4VY_PRIVATE_KEY_PATH"), "utf8"),
  },
  stripe: {
    secretKey: required("STRIPE_SECRET_KEY"),
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    customPaymentMethodType: required("STRIPE_CUSTOM_PAYMENT_METHOD_TYPE"),
  },
  port: Number(process.env.PORT ?? 4242),
};
