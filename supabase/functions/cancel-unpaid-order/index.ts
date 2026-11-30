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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json(405, { message: "Method not allowed." });

  try {
    const payload = await req.json().catch(() => null);
    if (!payload || typeof payload !== "object") return json(400, { message: "Invalid request." });

    const requestId = typeof payload.request_id === "string" ? payload.request_id.trim() : "";
    const id = typeof payload.id === "string" ? payload.id.trim() : "";
    const ref = typeof payload.ref === "string" ? payload.ref.trim() : "";
    if (!UUID.test(requestId) || (!id && !ref) || (id && !UUID.test(id))) {
      return json(400, { message: "Missing order details." });
    }

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    const sbUrl = Deno.env.get("SUPABASE_URL");
    const sbKey = serviceKey();
    if (!stripeKey || !sbUrl || !sbKey) return fail();

    const supabase = createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } });
    let q = supabase
      .from("orders")
      .select("id, ref, request_id, payment_method, payment_status, payment_ref, status")
      .eq("request_id", requestId);
    q = id ? q.eq("id", id) : q.eq("ref", ref);
    if (id && ref) q = q.eq("ref", ref);
    const { data: order, error } = await q.maybeSingle();
    if (error) {
      console.error("cancel lookup failed", error.code);
      return fail();
    }
    if (!order) return json(404, { message: "Order not found." });
    if (order.payment_status === "paid") return json(409, { message: "This order is already paid." });
    if (order.payment_method !== "online") return json(400, { message: "This order is not an online payment." });
    if (order.status !== "cancelled" && order.status !== "new") {
      return json(400, { message: "This order can’t be cancelled." });
    }

    const stripe = new Stripe(stripeKey, { apiVersion: "2024-06-20" });
    if (typeof order.payment_ref === "string" && order.payment_ref.startsWith("pi_")) {
      try {
        const existing = await stripe.paymentIntents.retrieve(order.payment_ref);
        if (existing.status === "succeeded") {
          return json(409, { message: "This order is already paid." });
        }
        if (existing.status === "processing") {
          return json(409, { message: "This payment is still processing." });
        }
        if (existing.status !== "canceled") {
          await stripe.paymentIntents.cancel(existing.id);
        }
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String((err as { code?: string }).code) : "";
        if (code !== "resource_missing") {
          console.error("pi cancel failed");
          return fail();
        }
      }
    }

    if (order.status !== "cancelled") {
      const { data: cancelled, error: cErr } = await supabase.rpc("cancel_unpaid_order", {
        payload: { request_id: requestId, id: order.id, ref: order.ref },
      });
      if (cErr) {
        const msg = String(cErr.message || "");
        if (/already paid/i.test(msg)) return json(409, { message: "This order is already paid." });
        if (/not found/i.test(msg)) return json(404, { message: "Order not found." });
        if (/can.?t be cancelled|not an online/i.test(msg)) return json(400, { message: "This order can’t be cancelled." });
        console.error("cancel rpc failed", cErr.code);
        return fail();
      }
      if (!cancelled || cancelled.ok !== true) return fail();
    }

    return json(200, { ok: true, ref: order.ref });
  } catch {
    return fail();
  }
});
