import { createClient } from "npm:@supabase/supabase-js@2";
import Stripe from "npm:stripe@17.7.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function serviceKey(): string {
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

function fail() {
  return json(500, { message: "Sorry, that didn't go through. Please try again, or call us on 06 757 8921." });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { message: "Method not allowed." });

  try {
    const payload = await req.json().catch(() => null);
    if (!payload || typeof payload !== "object") return json(400, { message: "Invalid request." });

    const requestId = typeof payload.request_id === "string" ? payload.request_id.trim() : "";
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    const ref = typeof payload.ref === "string" ? payload.ref.trim() : "";
    if (!requestId || (!id && !ref)) {
      return json(400, { message: "Missing order details." });
    }

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    const sbUrl = Deno.env.get("SUPABASE_URL");
    const sbKey = serviceKey();
    if (!stripeKey || !sbUrl || !sbKey) {
      return json(503, { message: "Online payments are not configured yet. Please pay at the counter, or call us on 06 757 8921." });
    }

    const supabase = createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } });
    let q = supabase
      .from("orders")
      .select("id, ref, request_id, email, email_receipt, payment_method, payment_status, payment_ref, status, total_cents, order_items(id, line_cents)")
      .eq("request_id", requestId);
    q = id ? q.eq("id", id) : q.eq("ref", ref);
    const { data: order, error } = await q.maybeSingle();
    if (error) {
      console.error("order lookup failed", error.code, error.message);
      return fail();
    }
    if (!order) return json(404, { message: "Order not found." });
    if (order.payment_method !== "online") return json(400, { message: "This order is not an online payment." });
    if (order.payment_status === "paid") return json(409, { message: "This order is already paid." });
    if (order.status === "cancelled") return json(400, { message: "This order was cancelled." });

    const items = Array.isArray(order.order_items) ? order.order_items : [];
    if (!items.length) return json(400, { message: "This order has no items." });
    const summed = items.reduce((s: number, it: { line_cents: number }) => s + Number(it.line_cents || 0), 0);
    const amount = Number(order.total_cents);
    if (!Number.isInteger(amount) || amount < 50) {
      return json(400, { message: "This order total can’t be paid online. Please pay at the counter, or call us on 06 757 8921." });
    }
    if (summed !== amount) {
      console.error("order total mismatch", order.id);
      return fail();
    }

    const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });
    let intent: Stripe.PaymentIntent | null = null;

    if (typeof order.payment_ref === "string" && order.payment_ref.startsWith("pi_")) {
      try {
        const existing = await stripe.paymentIntents.retrieve(order.payment_ref);
        if (existing.status === "succeeded") {
          return json(409, { message: "This order is already paid." });
        }
        const reusable = existing.status === "requires_payment_method" ||
          existing.status === "requires_confirmation" ||
          existing.status === "requires_action";
        if (reusable && existing.amount === amount && existing.currency === "nzd" && existing.client_secret) {
          intent = existing;
        } else if (existing.status !== "processing" && existing.status !== "succeeded") {
          try { await stripe.paymentIntents.cancel(existing.id); } catch { /* create a new one */ }
        }
      } catch {
        /* create a new one */
      }
    }

    if (!intent) {
      intent = await stripe.paymentIntents.create({
        amount,
        currency: "nzd",
        automatic_payment_methods: { enabled: true },
        description: "Café Turquoise order",
        receipt_email: order.email_receipt === false ? undefined : (order.email || undefined),
        metadata: {
          order_id: order.id,
          order_ref: order.ref,
          request_id: requestId,
        },
      });
      const { error: upErr } = await supabase.from("orders").update({ payment_ref: intent.id }).eq("id", order.id);
      if (upErr || !intent.client_secret) return fail();
    }

    const body: Record<string, unknown> = {
      client_secret: intent.client_secret,
      id: intent.id,
      amount,
      currency: "nzd",
      ref: order.ref,
    };
    const pk = (Deno.env.get("STRIPE_PUBLISHABLE_KEY") || "").trim();
    if (pk.startsWith("pk_")) body.publishable_key = pk;
    return json(200, body);
  } catch {
    return fail();
  }
});
