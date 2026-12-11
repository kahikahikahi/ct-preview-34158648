import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17.7.0";

function serviceKey(): string {
  // Legacy service_role JWT is the most compatible with supabase-js Authorization.
  // Prefer it so admin reads are not accidentally made with a publishable/secret-key mismatch.
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (legacy) return legacy;
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, string>;
      const candidate = parsed.service_role || parsed.default || Object.values(parsed)[0] || "";
      if (candidate && !candidate.startsWith("sb_publishable_") && candidate !== (Deno.env.get("SUPABASE_ANON_KEY") || "")) {
        return candidate;
      }
    } catch {
      /* fall through */
    }
  }
  return "";
}

// This Stripe account is shared with the cafe's other online ordering system, whose
// events reach this endpoint too. Its order_id values are plain numbers, not our UUIDs.
// Only treat an id as ours when it is a UUID; anything else is not our order, so we
// acknowledge it with a 200 instead of failing (a failing update made Stripe retry and
// eventually disable the endpoint).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function ourOrderId(v: string | null | undefined): string | null {
  return v && UUID_RE.test(v) ? v : null;
}

function orderIdFrom(session: Stripe.Checkout.Session): string | null {
  return ourOrderId(session.metadata?.order_id) || ourOrderId(session.client_reference_id);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
  const webhookSecret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  const sbUrl = Deno.env.get("SUPABASE_URL");
  const sbKey = serviceKey();
  if (!stripeKey || !webhookSecret || !sbUrl || !sbKey) {
    return new Response("Not configured", { status: 503 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) return new Response("Missing signature", { status: 400 });

  const raw = await req.text();
  const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(raw, signature, webhookSecret);
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }

  const supabase = createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } });

  try {
    async function markPaid(orderId: string, paymentRef?: string) {
      const patch: Record<string, string> = { payment_status: "paid" };
      if (paymentRef) patch.payment_ref = paymentRef;
      const { error } = await supabase.from("orders").update(patch).eq("id", orderId).neq("payment_status", "paid").neq("status", "cancelled");
      return error;
    }

    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object as Stripe.PaymentIntent;
      let orderId = ourOrderId(pi.metadata?.order_id);
      // Only look up by payment_ref when the payment carries no order_id of any kind;
      // a payment from the other ordering system is not ours.
      if (!orderId && !pi.metadata?.order_id && pi.id) {
        const { data } = await supabase.from("orders").select("id").eq("payment_ref", pi.id).maybeSingle();
        orderId = data?.id || null;
      }
      if (!orderId) return new Response("ok", { status: 200 });
      const error = await markPaid(orderId, pi.id);
      if (error) {
        console.error("stripe-webhook markPaid failed", event.id, error.code, error.message);
        return new Response("Update failed", { status: 500 });
      }
    } else if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const orderId = orderIdFrom(session);
      if (!orderId) return new Response("ok", { status: 200 });
      // Cards usually arrive as paid; ignore unpaid completed (async methods wait for a later event)
      if (session.payment_status && session.payment_status !== "paid") {
        return new Response("ok", { status: 200 });
      }
      const error = await markPaid(orderId, session.id);
      if (error) {
        console.error("stripe-webhook markPaid failed", event.id, error.code, error.message);
        return new Response("Update failed", { status: 500 });
      }
    } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const orderId = orderIdFrom(session);
      if (!orderId) return new Response("ok", { status: 200 });
      const { error } = await supabase
        .from("orders")
        .update({ payment_status: "failed" })
        .eq("id", orderId)
        .eq("payment_status", "unpaid");
      if (error) {
        console.error("stripe-webhook mark failed error", event.id, error.code, error.message);
        return new Response("Update failed", { status: 500 });
      }
    }
  } catch (e) {
    console.error("stripe-webhook handler error", event.id, e instanceof Error ? e.message : "unknown");
    return new Response("Handler error", { status: 500 });
  }

  // Drain the email outbox (order receipts just queued by the paid trigger).
  // Fire-and-forget so Stripe still gets a quick 200.
  const emailUrl = `${sbUrl}/functions/v1/send-customer-emails`;
  fetch(emailUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${sbKey}`,
      apikey: sbKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ drain: true }),
  }).catch(() => {});

  return new Response("ok", { status: 200 });
});
