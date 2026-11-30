// Sends queued customer emails (and a shop-only test) via Gmail SMTP.
// Callable only with EMAIL_DISPATCH_SECRET or the service role key.
// Never accepts an arbitrary destination address from the caller.

import { createClient } from "npm:@supabase/supabase-js@2";

const SHOP_EMAIL = "turquoisenz@gmail.com";
const SIGN_OFF = "Café Turquoise\n81 Devon Street West, New Plymouth\n06 757 8921";

function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (legacy) return legacy;
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, string>;
      const candidate = parsed.service_role || parsed.default || Object.values(parsed)[0] || "";
      if (candidate && !candidate.startsWith("sb_publishable_")) return candidate;
    } catch {
      /* ignore */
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

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type SmtpBuf = { data: string };

async function readLine(conn: Deno.Conn, buf: SmtpBuf): Promise<string> {
  while (!buf.data.includes("\n")) {
    const chunk = new Uint8Array(1024);
    const n = await conn.read(chunk);
    if (n === null) throw new Error("SMTP connection closed");
    buf.data += new TextDecoder().decode(chunk.subarray(0, n));
  }
  const i = buf.data.indexOf("\n");
  const line = buf.data.slice(0, i).replace(/\r$/, "");
  buf.data = buf.data.slice(i + 1);
  return line;
}

async function readReply(conn: Deno.Conn, buf: SmtpBuf): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  while (true) {
    const line = await readLine(conn, buf);
    lines.push(line);
    if (line.length >= 4 && line[3] === " ") {
      const code = parseInt(line.slice(0, 3), 10);
      if (!Number.isFinite(code)) throw new Error("Bad SMTP reply");
      return { code, text: lines.join("\n") };
    }
    if (line.length < 3) throw new Error("Bad SMTP reply");
  }
}

async function smtpCmd(
  conn: Deno.Conn,
  buf: SmtpBuf,
  command: string,
  expect: number,
): Promise<void> {
  await conn.write(new TextEncoder().encode(command + "\r\n"));
  const reply = await readReply(conn, buf);
  if (reply.code !== expect) {
    throw new Error(`SMTP unexpected ${reply.code} (wanted ${expect})`);
  }
}

function b64(s: string): string {
  return btoa(s);
}

function rfc2047(subject: string): string {
  if (/^[\x20-\x7e]+$/.test(subject)) return subject;
  const bytes = new TextEncoder().encode(subject);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `=?UTF-8?B?${btoa(bin)}?=`;
}

function quotedPrintable(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  return lines.map((line) => {
    const bytes = new TextEncoder().encode(line);
    let out = "";
    let col = 0;
    const emit = (token: string) => {
      if (col + token.length > 75) {
        out += "=\r\n";
        col = 0;
      }
      out += token;
      col += token.length;
    };
    for (const b of bytes) {
      if (b === 9 || (b >= 32 && b <= 126 && b !== 61)) emit(String.fromCharCode(b));
      else emit("=" + b.toString(16).toUpperCase().padStart(2, "0"));
    }
    return out.replace(/[ \t]$/, (m) => "=" + m.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  }).join("\r\n");
}

async function sendSmtp(to: string, subject: string, body: string): Promise<void> {
  const user = (Deno.env.get("GMAIL_USER") || "").trim();
  const pass = Deno.env.get("GMAIL_APP_PASSWORD") || "";
  if (!user || !pass) throw new Error("Gmail SMTP is not configured");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new Error("Invalid recipient");
  }

  const conn = await Deno.connectTls({ hostname: "smtp.gmail.com", port: 465 });
  const buf: SmtpBuf = { data: "" };
  try {
    const greet = await readReply(conn, buf);
    if (greet.code !== 220) throw new Error(`SMTP greeting ${greet.code}`);
    await smtpCmd(conn, buf, "EHLO cafe-turquoise", 250);
    // AUTH PLAIN: \0user\0pass — do not log this command
    const plain = b64(`\u0000${user}\u0000${pass}`);
    await conn.write(new TextEncoder().encode(`AUTH PLAIN ${plain}\r\n`));
    const auth = await readReply(conn, buf);
    if (auth.code !== 235) throw new Error(`SMTP auth failed (${auth.code})`);
    await smtpCmd(conn, buf, `MAIL FROM:<${user}>`, 250);
    await smtpCmd(conn, buf, `RCPT TO:<${to}>`, 250);
    await smtpCmd(conn, buf, "DATA", 354);
    const date = new Date().toUTCString();
    const mid = `<${crypto.randomUUID()}@gmail.com>`;
    const from = `${rfc2047("Café Turquoise")} <${SHOP_EMAIL}>`;
    const payload =
      `From: ${from}\r\n` +
      `To: ${to}\r\n` +
      `Reply-To: ${SHOP_EMAIL}\r\n` +
      `Message-ID: ${mid}\r\n` +
      `Subject: ${rfc2047(subject)}\r\n` +
      `Date: ${date}\r\n` +
      `MIME-Version: 1.0\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\n` +
      `Content-Transfer-Encoding: quoted-printable\r\n` +
      `\r\n` +
      `${quotedPrintable(body)}\r\n.\r\n`;
    await conn.write(new TextEncoder().encode(payload));
    const dataReply = await readReply(conn, buf);
    if (dataReply.code !== 250) throw new Error(`SMTP data failed (${dataReply.code})`);
    try {
      await smtpCmd(conn, buf, "QUIT", 221);
    } catch {
      /* ignore */
    }
  } finally {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
  }
}

type Notif = {
  id: number;
  kind: string;
  to_email: string;
  subject: string;
  body: string;
};

async function drain(supabase: ReturnType<typeof createClient>, limit = 10): Promise<{ sent: number; failed: number }> {
  const { data, error } = await supabase.rpc("claim_pending_customer_emails", { max_n: limit });
  if (error) throw new Error(error.message || "Failed to claim emails");
  const rows = (data || []) as Notif[];
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const to = String(row.to_email || "").trim().toLowerCase();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      await supabase.rpc("mark_customer_email_result", {
        p_id: row.id,
        p_status: "skipped",
        p_error: "No valid recipient",
      });
      continue;
    }
    try {
      await sendSmtp(to, row.subject, row.body);
      await supabase.rpc("mark_customer_email_result", { p_id: row.id, p_status: "sent", p_error: null });
      sent++;
      console.log(`sent kind=${row.kind} id=${row.id}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "send failed";
      await supabase.rpc("mark_customer_email_result", { p_id: row.id, p_status: "failed", p_error: msg.slice(0, 500) });
      failed++;
      console.log(`failed kind=${row.kind} id=${row.id} err=${msg.slice(0, 120)}`);
    }
  }
  return { sent, failed };
}


async function ensureVaultDispatchSecret(): Promise<void> {
  const url = Deno.env.get("SUPABASE_DB_URL") || "";
  const secret = Deno.env.get("EMAIL_DISPATCH_SECRET") || "";
  if (!url || !secret) return;
  try {
    const postgres = (await import("npm:postgres@3.4.5")).default;
    const sql = postgres(url, { max: 1, idle_timeout: 5, connect_timeout: 8 });
    try {
      const rows = await sql<{ id: string }[]>`
        select id from vault.secrets where name = 'email_dispatch_secret'
      `;
      if (rows.length) {
        await sql`
          select vault.update_secret(
            ${rows[0].id}::uuid,
            ${secret}::text,
            'email_dispatch_secret'::text,
            'Dispatch header for send-customer-emails'::text
          )
        `;
      } else {
        await sql`
          select vault.create_secret(
            ${secret}::text,
            'email_dispatch_secret'::text,
            'Dispatch header for send-customer-emails'::text
          )
        `;
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : "vault upsert failed";
    console.log(`vault dispatch secret upsert skipped: ${msg.slice(0, 120)}`);
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isAuthorized(req)) return json({ error: "Unauthorized" }, 401);

  const gmailUser = (Deno.env.get("GMAIL_USER") || "").trim();
  const gmailPass = Deno.env.get("GMAIL_APP_PASSWORD") || "";
  if (!gmailUser || !gmailPass) return json({ error: "Gmail is not configured" }, 503);

  await ensureVaultDispatchSecret();

  let body: Record<string, unknown> = {};
  try {
    const raw = await req.text();
    if (raw) body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  // Ops / health alerts are hard-coded to the shop address only. Any provided "to" is ignored.
  if (body && body.health_alert === true) {
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 180) : "";
    const text = typeof body.body === "string" ? body.body.slice(0, 8000) : "";
    if (!subject || !text) return json({ error: "Missing alert content" }, 400);
    if (!/^Cafe Turquoise ordering/i.test(subject) && !/^Café Turquoise ordering/i.test(subject)) {
      return json({ error: "Invalid alert subject" }, 400);
    }
    try {
      await sendSmtp(SHOP_EMAIL, subject, text);
      console.log("sent shop health alert");
      return json({ ok: true, alert: true, to: SHOP_EMAIL });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "send failed";
      console.log(`shop health alert failed: ${msg.slice(0, 160)}`);
      return json({ ok: false, alert: true, error: msg }, 500);
    }
  }

  // Test mail is hard-coded to the shop address only. Any provided "to" is ignored.
  if (body && body.test === true) {
    const subject = "Café Turquoise: test email";
    const text =
      "This is a test email from the Café Turquoise online systems.\n\n" +
      "If you received this, outgoing Gmail SMTP is working.\n\n" +
      SIGN_OFF;
    try {
      await sendSmtp(SHOP_EMAIL, subject, text);
      console.log("sent shop test email");
      return json({ ok: true, test: true, to: SHOP_EMAIL });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "send failed";
      console.log(`shop test email failed: ${msg.slice(0, 160)}`);
      return json({ ok: false, test: true, error: msg }, 500);
    }
  }

  const sbUrl = Deno.env.get("SUPABASE_URL") || "";
  const sbKey = serviceKey();
  if (!sbUrl || !sbKey) return json({ error: "Not configured" }, 503);
  const supabase = createClient(sbUrl, sbKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const result = await drain(supabase);
    return json({ ok: true, ...result });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "drain failed";
    console.log(`drain error: ${msg.slice(0, 160)}`);
    return json({ ok: false, error: msg }, 500);
  }
});
