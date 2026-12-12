import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://ibqdujwkwgqptajgpjll.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlicWR1andrd2dxcHRhamdwamxsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2Nzk3ODMsImV4cCI6MjExMTI1NTc4M30.KmPNvy8aEnL3GyYS03lS0dW7slnRMaddIN0B0N_qw30";
const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || SUPABASE_ANON_KEY;
const BOT_NUMBER = "8848100980";

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

function getPeriodStartIso(period: "today" | "month" | "year"): string {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (period === "month") start.setDate(1);
  else if (period === "year") start.setMonth(0, 1);
  return start.toISOString();
}

function summarizeBills(bills: any[]) {
  let total = 0, cash = 0, credit = 0, card = 0, upi = 0;
  for (const b of bills || []) {
    const amt = Number(b.final_total ?? b.total_amount ?? b.subtotal ?? 0);
    const due = Number(b.credit_due ?? 0);
    const method = String(b.payment_method || "").toLowerCase().trim();
    total += amt;

    if (due > 0 || method.includes("credit")) {
      credit += due > 0 ? due : amt;
      const paidPart = Math.max(0, amt - (due > 0 ? due : amt));
      if (paidPart > 0) {
        if (method.includes("upi")) upi += paidPart;
        else if (method.includes("card")) card += paidPart;
        else cash += paidPart;
      }
    } else if (method.includes("upi")) {
      upi += amt;
    } else if (method.includes("card")) {
      card += amt;
    } else {
      cash += amt;
    }
  }
  return { total, cash, credit, card, upi };
}

function extractProductQtyFromBills(bills: any[]) {
  const qtyMap = new Map<string, number>();
  const lineRegex =
    /^\s*[-•*]?\s*(.+?)\s*(?:[x×*]\s*|[-–:]\s*|\(\s*)(\d+(?:\.\d+)?)\s*(?:pcs?|nos?|kg|g|ml|l|box|pack|qty)?\s*\)?\s*(?:@|=|₹|rs)?/i;

  for (const b of bills || []) {
    const text = String(b.bill_text || "");
    if (!text.trim()) continue;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const m = line.match(lineRegex);
      if (m) {
        const name = m[1].replace(/^[\d.)\s-]+/, "").trim();
        const qty = Number(m[2]);
        if (
          name &&
          !Number.isNaN(qty) &&
          qty > 0 &&
          !/^(total|subtotal|sub total|discount|tax|gst|cash|upi|card|credit|paid|balance|due|bill\s*no|date|phone|customer)$/i.test(name)
        ) {
          qtyMap.set(name, (qtyMap.get(name) || 0) + qty);
        }
      }
    }
  }
  return Array.from(qtyMap.entries());
}

async function resolveBillingClientId(senderPhone: string): Promise<string | null> {
  const cleanPhone = String(senderPhone || "").trim();
  if (!cleanPhone) return null;

  const { data: chatClient } = await sb
    .from("chat_clients")
    .select("*")
    .eq("phone_number", cleanPhone)
    .maybeSingle();

  if (chatClient) {
    const linkedId = chatClient.billing_client_id || chatClient.workspace_id || chatClient.pos_client_id;
    if (linkedId) return String(linkedId).trim();
  }

  const { data: workspaces } = await sb
    .from("client_workspaces")
    .select("*")
    .eq("is_active", true)
    .limit(200);

  if (Array.isArray(workspaces)) {
    const match = workspaces.find((w: any) => {
      const wPhone = String(w.phone_number ?? w.phone ?? w.mobile ?? "").trim();
      const wCid = String(w.client_id ?? "").trim();
      return wPhone === cleanPhone || wCid === cleanPhone;
    });
    if (match && match.client_id) return String(match.client_id).trim();
  }

  const { data: directBills } = await sb
    .from("bills")
    .select("client_id")
    .eq("client_id", cleanPhone)
    .limit(1);

  if (directBills && directBills.length > 0) return cleanPhone;
  return null;
}

async function fetchClientBillsByPhone(senderPhone: string, period: "today" | "month" | "year") {
  const billingClientId = await resolveBillingClientId(senderPhone);
  if (!billingClientId) return { found: false, billingClientId: null, bills: [] };

  const startIso = getPeriodStartIso(period);
  const { data, error } = await sb
    .from("bills")
    .select("*")
    .eq("client_id", billingClientId)
    .gte("created_at", startIso)
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);
  return { found: true, billingClientId, bills: data || [] };
}

async function buildPosCommandReply(senderPhone: string, rawMsg: string): Promise<string | null> {
  const cmd = String(rawMsg || "").trim().toLowerCase().replace(/\s+/g, " ");
  const validCmds = [
    "today", "month", "year",
    "customer today", "customer month",
    "product today", "product month"
  ];
  if (!validCmds.includes(cmd)) return null;

  if (cmd === "today" || cmd === "month" || cmd === "year") {
    const heading = cmd === "today" ? "TODAY SALE" : cmd === "month" ? "MONTH SALE" : "YEAR SALE";
    const res = await fetchClientBillsByPhone(senderPhone, cmd);
    if (!res.found) return `ℹ️ Phone ${senderPhone} is not linked to a Techbay Billing account.`;
    const s = summarizeBills(res.bills);
    return [
      `📊 ${heading} (${res.billingClientId})`,
      `Total Sale: ₹${s.total.toFixed(2)}`,
      `Cash: ₹${s.cash.toFixed(2)}`,
      `Credit: ₹${s.credit.toFixed(2)}`,
      `Card: ₹${s.card.toFixed(2)}`,
      `UPI: ₹${s.upi.toFixed(2)}`
    ].join("\n");
  }

  if (cmd === "customer today" || cmd === "customer month") {
    const isToday = cmd === "customer today";
    const heading = isToday ? "CUSTOMER TODAY" : "CUSTOMER MONTH";
    const res = await fetchClientBillsByPhone(senderPhone, isToday ? "today" : "month");
    if (!res.found) return `ℹ️ Phone ${senderPhone} is not linked to a Techbay Billing account.`;
    if (!res.bills.length) return `👤 ${heading} (${res.billingClientId})\nNo bills found.`;

    const custMap = new Map<string, number>();
    for (const b of res.bills) {
      const cust = String(b.customer_name || "Walk-in Customer").trim();
      const amt = Number(b.final_total ?? b.total_amount ?? b.subtotal ?? 0);
      custMap.set(cust, (custMap.get(cust) || 0) + amt);
    }

    const lines = [`👤 ${heading} (${res.billingClientId})`];
    for (const [cust, amt] of custMap.entries()) {
      lines.push(`• ${cust} — ₹${amt.toFixed(2)}`);
    }
    return lines.join("\n");
  }

  if (cmd === "product today" || cmd === "product month") {
    const isToday = cmd === "product today";
    const heading = isToday ? "PRODUCT TODAY" : "PRODUCT MONTH";
    const res = await fetchClientBillsByPhone(senderPhone, isToday ? "today" : "month");
    if (!res.found) return `ℹ️ Phone ${senderPhone} is not linked to a Techbay Billing account.`;
    const products = extractProductQtyFromBills(res.bills);
    if (!products.length) return `📦 ${heading} (${res.billingClientId})\nNo item quantities found in bill text.`;

    const lines = [`📦 ${heading} (${res.billingClientId})`];
    for (const [prod, qty] of products) {
      lines.push(`• ${prod}: Qty ${qty}`);
    }
    return lines.join("\n");
  }

  return null;
}

Deno.serve(async (req) => {
  try {
    const payload = await req.json();
    const record = payload?.record;

    if (!record) {
      return new Response(JSON.stringify({ ok: true, skipped: "no record" }), { status: 200 });
    }

    if (
      record.receiver_phone !== BOT_NUMBER ||
      record.sender_phone === BOT_NUMBER ||
      record.msg_type !== "text"
    ) {
      return new Response(JSON.stringify({ ok: true, skipped: "not a user command to bot" }), { status: 200 });
    }

    const replyText = await buildPosCommandReply(record.sender_phone, record.content);
    if (!replyText) {
      return new Response(JSON.stringify({ ok: true, skipped: "unrecognized command" }), { status: 200 });
    }

    const { error } = await sb.from("chat_messages").insert({
      sender_phone: BOT_NUMBER,
      receiver_phone: record.sender_phone,
      msg_type: "text",
      content: replyText,
      status: "sent"
    });

    if (error) throw new Error(error.message);

    return new Response(JSON.stringify({ ok: true, replied: true }), { status: 200 });
  } catch (err: any) {
    return new Response(JSON.stringify({ ok: false, error: err.message || String(err) }), {
      status: 500
    });
  }
});
