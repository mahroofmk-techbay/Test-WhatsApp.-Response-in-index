import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const VERIFY_TOKEN = Deno.env.get("WA_VERIFY_TOKEN") ?? "";
const WA_TOKEN = Deno.env.get("WA_ACCESS_TOKEN") ?? "";
const WA_PHONE_ID = Deno.env.get("WA_PHONE_NUMBER_ID") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

interface Subscriber {
  phone_number?: string | null;
  client_id?: string | null;
  owner_id?: string | null;
  is_active?: boolean | null;
}

async function sendWhatsAppText(
  to: string,
  body: string
): Promise<{ ok: boolean; status: number; detail: string }> {
  if (!WA_TOKEN || !WA_PHONE_ID) {
    return {
      ok: false,
      status: 500,
      detail: "Missing WA_ACCESS_TOKEN or WA_PHONE_NUMBER_ID secret",
    };
  }

  try {
    const res = await fetch(
      `https://graph.facebook.com/v20.0/${WA_PHONE_ID}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${WA_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "text",
          text: { body },
        }),
      }
    );

    const text = await res.text();
    if (!res.ok) {
      console.error("WhatsApp send failed:", res.status, text);
      return { ok: false, status: res.status, detail: text };
    }
    return { ok: true, status: res.status, detail: text };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("WhatsApp fetch error:", msg);
    return { ok: false, status: 500, detail: msg };
  }
}

function getTodayIST(): string {
  const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function isNonDraftBill(status: unknown): boolean {
  return String(status ?? "").trim().toUpperCase() !== "DRAFT";
}

async function resolveClientIds(sub: Subscriber): Promise<string[]> {
  const ids = new Set<string>();

  if (sub.owner_id && String(sub.owner_id).trim() !== "") {
    const { data: branches, error } = await supabase
      .from("client_workspaces")
      .select("client_id")
      .eq("owner_id", sub.owner_id)
      .eq("role", "branch");

    if (!error && Array.isArray(branches)) {
      for (const b of branches) {
        if (b.client_id && String(b.client_id).trim() !== "") {
          ids.add(String(b.client_id).trim());
        }
      }
    }
  }

  if (ids.size === 0 && sub.client_id && String(sub.client_id).trim() !== "") {
    ids.add(String(sub.client_id).trim());
  }

  return Array.from(ids);
}

function formatMenu(): string {
  return [
    "*TechBay POS WhatsApp Reports*",
    "Reply with a keyword:",
    "• *TODAY* - Today's sales & bill count",
    "• *MONTH* - This month's sales summary",
    "• *STOCK* - Low stock items (<= 5)",
    "• *CREDIT* - Pending credit bills",
  ].join("\n");
}

async function generateReport(command: string, sub: Subscriber): Promise<string> {
  const cmd = command.trim().toUpperCase();
  const today = getTodayIST();
  const monthPrefix = today.slice(0, 7);

  if (
    cmd === "" ||
    cmd === "HELP" ||
    cmd === "MENU" ||
    cmd === "REPORT" ||
    cmd === "HI" ||
    cmd === "HELLO"
  ) {
    return formatMenu();
  }

  const clientIds = await resolveClientIds(sub);

  if (cmd === "TODAY" || cmd === "SALES") {
    let query = supabase
      .from("bills")
      .select("final_total, payment_method, status, created_at, client_id");

    if (clientIds.length > 0) {
      query = query.in("client_id", clientIds);
    }

    const { data, error } = await query;
    if (error) {
      return `Error fetching TODAY report: ${error.message}`;
    }

    const rows = (data ?? []).filter(
      (b) =>
        isNonDraftBill(b.status) &&
        String(b.created_at ?? "").trim().startsWith(today)
    );

    const total = rows.reduce((sum, b) => sum + Number(b.final_total ?? 0), 0);
    const cash = rows
      .filter((b) => String(b.payment_method ?? "").trim().toLowerCase() === "cash")
      .reduce((sum, b) => sum + Number(b.final_total ?? 0), 0);
    const upi = rows
      .filter((b) => String(b.payment_method ?? "").trim().toLowerCase() === "upi")
      .reduce((sum, b) => sum + Number(b.final_total ?? 0), 0);

    return [
      `*Today's Sales Report (${today})*`,
      `Bills: ${rows.length}`,
      `Total Sales: INR ${total.toFixed(2)}`,
      `Cash: INR ${cash.toFixed(2)} | UPI: INR ${upi.toFixed(2)}`,
    ].join("\n");
  }

  if (cmd === "MONTH") {
    let query = supabase
      .from("bills")
      .select("final_total, status, created_at, client_id");

    if (clientIds.length > 0) {
      query = query.in("client_id", clientIds);
    }

    const { data, error } = await query;
    if (error) {
      return `Error fetching MONTH report: ${error.message}`;
    }

    const rows = (data ?? []).filter(
      (b) =>
        isNonDraftBill(b.status) &&
        String(b.created_at ?? "").trim().startsWith(monthPrefix)
    );

    const total = rows.reduce((sum, b) => sum + Number(b.final_total ?? 0), 0);
    return [
      `*Monthly Report (${monthPrefix})*`,
      `Total Bills: ${rows.length}`,
      `Gross Sales: INR ${total.toFixed(2)}`,
    ].join("\n");
  }

  if (cmd === "STOCK") {
    let query = supabase
      .from("products")
      .select("name, stock, client_id")
      .lte("stock", 5)
      .order("stock", { ascending: true })
      .limit(15);

    if (clientIds.length > 0) {
      query = query.in("client_id", clientIds);
    }

    const { data, error } = await query;
    if (error) {
      return `Error fetching STOCK report: ${error.message}`;
    }

    const list = (data ?? [])
      .map((p) => `• ${p.name ?? "Item"}: ${Number(p.stock ?? 0)}`)
      .join("\n");

    return `*Low Stock Alert (<= 5)*\n${list || "All items well stocked."}`;
  }

  if (cmd === "CREDIT") {
    let query = supabase
      .from("bills")
      .select("customer_name, credit_due, status, client_id")
      .gt("credit_due", 0);

    if (clientIds.length > 0) {
      query = query.in("client_id", clientIds);
    }

    const { data, error } = await query;
    if (error) {
      return `Error fetching CREDIT report: ${error.message}`;
    }

    const rows = (data ?? []).filter((b) => isNonDraftBill(b.status));
    const dueSum = rows.reduce((sum, b) => sum + Number(b.credit_due ?? 0), 0);
    const list = rows
      .slice(0, 10)
      .map(
        (b) =>
          `• ${b.customer_name || "Customer"}: INR ${Number(b.credit_due ?? 0).toFixed(2)}`
      )
      .join("\n");

    return `*Pending Credit (INR ${dueSum.toFixed(2)})*\n${list || "No pending credit."}`;
  }

  return `Unknown command "${command}". Reply *REPORT* to see available commands.`;
}

function extractIncomingMessage(payload: Record<string, unknown>): {
  fromPhone: string;
  textBody: string;
} {
  // Supports direct Supabase Test payload: {"from": "919037900980", "body": "TODAY"}
  if (typeof payload.from === "string" || typeof payload.body === "string") {
    return {
      fromPhone: String(payload.from ?? "").trim(),
      textBody: String(payload.body ?? "").trim(),
    };
  }

  // Supports standard Meta WhatsApp webhook payload
  const entry = Array.isArray(payload.entry) ? payload.entry[0] : undefined;
  const changes =
    entry && typeof entry === "object" && Array.isArray((entry as Record<string, unknown>).changes)
      ? ((entry as Record<string, unknown>).changes as Array<Record<string, unknown>>)[0]
      : undefined;
  const value =
    changes && typeof changes === "object"
      ? (changes.value as Record<string, unknown> | undefined)
      : undefined;
  const messages =
    value && Array.isArray(value.messages)
      ? (value.messages as Array<Record<string, unknown>>)[0]
      : undefined;

  if (!messages || messages.type !== "text") {
    return { fromPhone: "", textBody: "" };
  }

  const textObj =
    typeof messages.text === "object" && messages.text !== null
      ? (messages.text as Record<string, unknown>)
      : {};

  return {
    fromPhone: String(messages.from ?? "").trim(),
    textBody: String(textObj.body ?? "").trim(),
  };
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge");
    if (mode === "subscribe" && token === VERIFY_TOKEN && challenge) {
      return new Response(challenge, { status: 200 });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method === "POST") {
    try {
      const payload = (await req.json()) as Record<string, unknown>;
      const { fromPhone, textBody } = extractIncomingMessage(payload);

      if (!fromPhone) {
        return new Response(
          JSON.stringify({ ok: true, ignored: "No text message or sender" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const { data: sub, error: subError } = await supabase
        .from("whatsapp_subscribers")
        .select("phone_number, client_id, owner_id, is_active")
        .eq("phone_number", fromPhone)
        .eq("is_active", true)
        .maybeSingle();

      if (subError) {
        return new Response(
          JSON.stringify({ ok: false, step: "subscriber_lookup", error: subError.message }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (!sub) {
        const sent = await sendWhatsAppText(
          fromPhone,
          `Number ${fromPhone} is not an active subscriber in TechBay POS.`
        );
        return new Response(
          JSON.stringify({ ok: false, step: "inactive_subscriber", sent }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const reply = await generateReport(textBody, sub);
      const sent = await sendWhatsAppText(fromPhone, reply);

      return new Response(
        JSON.stringify({
          ok: sent.ok,
          fromPhone,
          command: textBody,
          replyPreview: reply,
          metaSendStatus: sent.status,
          metaResponse: sent.detail,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("Webhook POST error:", msg);
      return new Response(
        JSON.stringify({ ok: false, step: "post_handler", error: msg }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  return new Response("Method Not Allowed", { status: 405 });
});
