// Café Turquoise ordering health monitor.
// Checks the public Data API (PostgREST), place_order, and payment functions
// every 5 minutes (via pg_cron). Emails the shop Gmail only after two
// consecutive failures, with a 3-hour reminder, and a recovery mail.
// Not callable by the public: requires EMAIL_DISPATCH_SECRET or service role.
// Never logs secrets. Recipients are hard-coded to the shop address.

import { createClient } from "npm:@supabase/supabase-js@2";

const SHOP_EMAIL = "turquoisenz@gmail.com";
const FAIL = "Sorry, the health check could not finish.";
const CHECK_MS = 8000;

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

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function isAuthorized(req: Request): boolean {
  const dispatch = Deno.env.get("EMAIL_DISPATCH_SECRET") || "";
  const headerSecret = req.headers.get("x-email-dispatch-secret") || "";
  if (dispatch && headerSecret && timingSafeEqual(headerSecret, dispatch)) return true;
  const service = serviceKey();
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const apikey = req.headers.get("apikey") || "";
  if (service && bearer && timingSafeEqual(bearer, service)) return true;
  if (service && apikey && timingSafeEqual(apikey, service)) return true;
  return false;
}

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function nzStamp(d = new Date()): string {
  return new Intl.DateTimeFormat("en-NZ", {
    timeZone: "Pacific/Auckland",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(d);
}

type Check = { name: string; ok: boolean; detail: string; status?: number };

function snippet(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 180);
}

function looksWedged(status: number, text: string): boolean {
  if (status === 503 || status === 529 || status === 504) return true;
  if (/PGRST002|schema cache|Could not query the database/i.test(text)) return true;
  return false;
}

async function fetchCheck(
  name: string,
  url: string,
  init: RequestInit,
  accept: (status: number, text: string) => string | null,
): Promise<Check> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), CHECK_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    const text = await res.text().catch(() => "");
    const reason = accept(res.status, text);
    if (reason) return { name, ok: false, detail: reason, status: res.status };
    return { name, ok: true, detail: "ok (" + res.status + ")", status: res.status };
  } catch (e) {
    const msg = e instanceof Error ? e.name === "AbortError" ? "timed out" : e.message : "request failed";
    return { name, ok: false, detail: snippet(msg) };
  } finally {
    clearTimeout(t);
  }
}

function restHeaders(anon: string): HeadersInit {
  return { apikey: anon, "Content-Type": "application/json" };
}

async function runChecks(base: string, anon: string, failUrl?: string): Promise<{ checks: Check[]; accepting: boolean | null }> {
  const rest = base + "/rest/v1";
  const fn = base + "/functions/v1";
  const dataUrl = failUrl === "data_api"
    ? rest + "/__health_monitor_missing"
    : rest + "/shop_settings?select=accepting_orders&limit=1";

  const dataP = fetchCheck("data_api", dataUrl, { method: "GET", headers: restHeaders(anon) }, (status, text) => {
    if (looksWedged(status, text)) return "Data API did not answer (" + status + "): " + snippet(text || "PGRST002/unavailable");
    if (status < 200 || status >= 300) return "Data API unexpected " + status + ": " + snippet(text);
    try {
      const rows = JSON.parse(text);
      if (!Array.isArray(rows)) return "Data API returned an unexpected body.";
    } catch {
      return "Data API returned a non-JSON body.";
    }
    return null;
  });

  const placeP = fetchCheck(
    "place_order",
    rest + "/rpc/place_order",
    { method: "POST", headers: restHeaders(anon), body: JSON.stringify({ payload: {} }) },
    (status, text) => {
      if (looksWedged(status, text)) return "place_order is unreachable (" + status + "): " + snippet(text || "PGRST002/unavailable");
      // A successful insert would be a serious bug in this probe — never accept 2xx.
      if (status >= 200 && status < 300) return "place_order unexpectedly accepted an empty order.";
      // Normal validation / bad input is what we want (typically 400).
      if (status >= 400 && status < 500) return null;
      return "place_order unexpected " + status + ": " + snippet(text);
    },
  );

  const piP = fetchCheck(
    "create_payment_intent",
    fn + "/create-payment-intent",
    { method: "POST", headers: restHeaders(anon), body: "{}" },
    (status, text) => {
      if (status >= 500 || looksWedged(status, text)) return "create-payment-intent failed (" + status + "): " + snippet(text);
      if (status >= 400 && status < 500) return null;
      return "create-payment-intent unexpected " + status + ": " + snippet(text);
    },
  );

  const hookP = fetchCheck(
    "stripe_webhook",
    fn + "/stripe-webhook",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    (status, text) => {
      if (status >= 500 || looksWedged(status, text)) return "stripe-webhook failed (" + status + "): " + snippet(text);
      if (status >= 400 && status < 500) return null;
      return "stripe-webhook unexpected " + status + ": " + snippet(text);
    },
  );

  const [data, place, pi, hook] = await Promise.all([dataP, placeP, piP, hookP]);
  let accepting: boolean | null = null;
  if (data.ok && failUrl !== "data_api") {
    try {
      const res = await fetch(rest + "/shop_settings?select=accepting_orders&limit=1", { headers: restHeaders(anon) });
      const rows = await res.json();
      if (Array.isArray(rows) && rows[0] && typeof rows[0].accepting_orders === "boolean") {
        accepting = rows[0].accepting_orders;
      }
    } catch {
      /* info only */
    }
  }
  // The first data check already fetched shop_settings when healthy; avoid a second trip when possible.
  // (accepting is re-read above only if we didn't keep the body). Cheap; leave as info.

  return { checks: [data, place, pi, hook], accepting };
}

async function sendAlert(subject: string, body: string): Promise<boolean> {
  const dispatch = Deno.env.get("EMAIL_DISPATCH_SECRET") || "";
  const sbUrl = Deno.env.get("SUPABASE_URL") || "";
  const service = serviceKey();
  if (!sbUrl) return false;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (dispatch) headers["x-email-dispatch-secret"] = dispatch;
  else if (service) {
    headers.Authorization = "Bearer " + service;
    headers.apikey = service;
  } else return false;
  const res = await fetch(sbUrl + "/functions/v1/send-customer-emails", {
    method: "POST",
    headers,
    body: JSON.stringify({ health_alert: true, subject, body }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    console.log("health alert send failed", res.status, snippet(t));
    return false;
  }
  return true;
}

function failBody(checks: Check[], when: string, accepting: boolean | null, kind: "down" | "reminder"): string {
  const failed = checks.filter((c) => !c.ok);
  const lines = [
    kind === "reminder"
      ? "Café Turquoise ordering is still down."
      : "Café Turquoise ordering looks down.",
    "",
    "Checked at " + when + " (Pacific/Auckland).",
    "",
    "What failed:",
  ];
  for (const c of failed) {
    lines.push("- " + c.name + ": " + c.detail);
  }
  const ok = checks.filter((c) => c.ok);
  if (ok.length) {
    lines.push("");
    lines.push("Still ok: " + ok.map((c) => c.name).join(", ") + ".");
  }
  if (accepting === false) {
    lines.push("");
    lines.push("Note: the shop is set to not accept online orders. That is not why this alert was sent.");
  }
  lines.push("");
  lines.push("This check runs every 5 minutes. You will get at most one reminder every 3 hours until it recovers.");
  lines.push("");
  lines.push("Café Turquoise");
  lines.push("81 Devon Street West, New Plymouth");
  lines.push("06 757 8921");
  return lines.join("\n");
}

function recoveredBody(when: string, downSince: string | null): string {
  const lines = [
    "Café Turquoise ordering is working again.",
    "",
    "Recovered at " + when + " (Pacific/Auckland).",
  ];
  if (downSince) lines.push("It had been failing since " + downSince + ".");
  lines.push("");
  lines.push("The public Data API, place_order, create-payment-intent and stripe-webhook all answered normally.");
  lines.push("");
  lines.push("Café Turquoise");
  lines.push("81 Devon Street West, New Plymouth");
  lines.push("06 757 8921");
  return lines.join("\n");
}

type State = {
  last_ok: boolean | null;
  consecutive_failures: number;
  down_since: string | null;
  last_alert_at: string | null;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200 });
  if (req.method !== "POST") return json(405, { message: "Method not allowed." });
  if (!isAuthorized(req)) return json(401, { message: "Unauthorized" });

  let body: Record<string, unknown> = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json(400, { message: "Invalid JSON." });
  }

  const sbUrl = Deno.env.get("SUPABASE_URL") || "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const sbKey = serviceKey();
  if (!sbUrl || !anon || !sbKey) return json(503, { message: FAIL });

  const supabase = createClient(sbUrl, sbKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const when = nzStamp();
  const testAlert = body.test_alert === true;
  const failOne = typeof body.fail_check === "string" ? String(body.fail_check) : (testAlert ? "data_api" : "");

  try {
    const { checks, accepting } = await runChecks(sbUrl, anon, failOne || undefined);
    // If we already fetched shop_settings in the data check, parse accepting from that when possible.
    let accept = accepting;
    const dataOk = checks.find((c) => c.name === "data_api")?.ok;
    if (accept == null && dataOk) {
      /* leave null if we couldn't read it */
    }
    const allOk = checks.every((c) => c.ok) && !testAlert;
    const failed = checks.filter((c) => !c.ok);

    if (testAlert) {
      const subject = "Cafe Turquoise ordering is DOWN";
      const text = failBody(checks, when, accept, "down") +
        "\n\nThis was a one-off test alert. The monitor was not left in a down state.";
      const emailed = await sendAlert(subject, text);
      console.log("sent health test alert", emailed ? "ok" : "send-failed");
      return json(emailed ? 200 : 500, {
        ok: emailed,
        test: true,
        to: SHOP_EMAIL,
        checks,
        emailed,
      });
    }

    const { data: stateRows, error: stErr } = await supabase.rpc("ordering_health_get");
    if (stErr) {
      console.log("health state rpc failed", stErr.code);
      return json(500, { message: FAIL });
    }
    const prev: State = (stateRows || {
      last_ok: null,
      consecutive_failures: 0,
      down_since: null,
      last_alert_at: null,
    }) as State;

    let consecutive = Number(prev.consecutive_failures || 0);
    let downSince = prev.down_since;
    let lastAlert = prev.last_alert_at;
    let emailKind: string | null = null;
    let emailed = false;

    if (allOk) {
      if (consecutive >= 2 && lastAlert) {
        emailed = await sendAlert(
          "Cafe Turquoise ordering has recovered",
          recoveredBody(when, downSince ? nzStamp(new Date(downSince)) : null),
        );
        emailKind = "recovered";
      }
      consecutive = 0;
      downSince = null;
      lastAlert = null;
    } else {
      consecutive = consecutive + 1;
      if (!downSince) downSince = new Date().toISOString();
      if (consecutive >= 2) {
        const last = lastAlert ? new Date(lastAlert).getTime() : 0;
        const hours = last ? (Date.now() - last) / 3600000 : 99;
        if (!lastAlert) {
          emailed = await sendAlert("Cafe Turquoise ordering is DOWN", failBody(checks, when, accept, "down"));
          emailKind = "down";
          lastAlert = new Date().toISOString();
        } else if (hours >= 3) {
          emailed = await sendAlert("Cafe Turquoise ordering is DOWN", failBody(checks, when, accept, "reminder"));
          emailKind = "reminder";
          lastAlert = new Date().toISOString();
        }
      }
    }

    const lastError = failed.length ? failed.map((c) => c.name + ": " + c.detail).join(" | ").slice(0, 1000) : null;
    const { error: upErr } = await supabase.rpc("ordering_health_put", {
      payload: {
        last_ok: allOk,
        consecutive_failures: consecutive,
        down_since: downSince,
        last_alert_at: lastAlert,
        last_recovery_at: emailKind === "recovered" ? new Date().toISOString() : undefined,
        last_error: lastError,
        last_checks: checks,
        accepting_orders: accept,
        last_email_kind: emailKind,
      },
    });
    if (upErr) console.log("health state write failed", upErr.code);

    return json(200, {
      ok: allOk,
      checks,
      accepting_orders: accept,
      consecutive_failures: consecutive,
      emailed,
      email_kind: emailKind,
      at: when,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : FAIL;
    console.log("health run failed", snippet(msg));
    return json(500, { message: FAIL });
  }
});
