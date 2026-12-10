import Stripe from "stripe";
import { Gr4vy, withToken } from "@gr4vy/sdk";
import { config } from "./config.ts";

export const stripe = new Stripe(config.stripe.secretKey);

export const gr4vy = new Gr4vy({
  id: config.gr4vy.id,
  server: config.gr4vy.server,
  merchantAccountId: config.gr4vy.merchantAccountId,
  bearerAuth: withToken({ privateKey: config.gr4vy.privateKey }),
});
