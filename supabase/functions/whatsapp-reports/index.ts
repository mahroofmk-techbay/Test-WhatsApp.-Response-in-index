import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const WHATSAPP_TOKEN =
  Deno.env.get("WA_ACCESS_TOKEN") ??
  Deno.env.get("WHATSAPP_TOKEN") ??
  Deno.env.get("ACCESS_TOKEN") ??
  Deno.env.get("META_ACCESS_TOKEN") ??
  Deno.env.get("WHATSAPP_ACCESS_TOKEN") ??
  "";

const WHATSAPP_PHONE_NUMBER_ID =
  Deno.env.get("WA_PHONE_NUMBER_ID") ??
  Deno.env.get("WHATSAPP_PHONE_NUMBER_ID") ??
  Deno.env.get("PHONE_NUMBER_ID") ??
  Deno.env.get("META_PHONE_NUMBER_ID") ??
  "";

const WHATSAPP_VERIFY_TOKEN =
  Deno.env.get("WA_VERIFY_TOKEN") ??
  Deno.env.get("WHATSAPP_VERIFY_TOKEN") ??
  Deno.env.get("VERIFY_TOKEN") ??
  "";

interface BranchRow {
  branch_id: string;
  branch_name: string;
}

interface BranchUserRow {
  client_id: string;
  wa_phone: string;
  display_name?: string;
  role: string;
  branch_id: string;
  branch_name?: string;
  is_active: boolean;
}

interface BillRow {
  branch_id?: string | null;
  final_total?: number | string | null;
  total_amount?: number | string | null;
  credit_due?: number | string | null;
  payment_method?: string | null;
  created_at?: string | null;
  status?: string | null;
}

interface ProductRow {
  name: string;
  stock: number | string;
  branch_id?: string | null;
}

function normalizePhone(raw: unknown): string {
  return String(raw ?? "").replace(/\D/g, "");
}

function toNum(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function parseReportCommand(text: string): { cmd: "today" | "month" | "stock"; branchQuery: string } | null {
  const clean = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!clean) return null;

  const parts = clean.split(" ");
  const cmd = parts[0];
  if (cmd !== "today" && cmd !== "month" && cmd !== "stock") {
    return null;
  }

  const branchQuery = parts.slice(1).join(" ").trim();
  return { cmd, branchQuery };
}

function resolveBranchForOwner(branches: BranchRow[], branchQuery: string): BranchRow | null {
  if (!branchQuery) return null;
  const q = branchQuery.toLowerCase();

  return (
    branches.find(
      (b) =>
        String(b.branch_name || "").toLowerCase() === q ||
        String(b.branch_id || "").toLowerCase() === q
    ) ??
    branches.find(
      (b) =>
        String(b.branch_name || "").toLowerCase().includes(q) ||
        String(b.branch_id || "").toLowerCase().includes(q)
    ) ??
    null
  );
}

function getDatePrefix(cmd: "today" | "month" | "stock"): string | null {
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const yyyy = nowIst.getUTCFullYear();
  const mm = String(nowIst.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(nowIst.getUTCDate()).padStart(2, "0");

  if (cmd === "today") return `${yyyy}-${mm}-${dd}`;
  if (cmd === "month") return `${yyyy}-${mm}`;
  return null;
}

async function sbFetch<T>(path: string): Promise<T[]> {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase GET ${path} failed (${res.status}): ${errText}`);
  }

  return (await res.json()) as T[];
}

async function sendWhatsAppText(toPhone: string, bodyText: string): Promise<void> {
  if (!WHATSAPP_TOKEN || !WHATSAPP_PHONE_NUMBER_ID) {
    console.error(
      "ENV MISSING -> token:",
      Boolean(WHATSAPP_TOKEN),
      "phoneId:",
      Boolean(WHATSAPP_PHONE_NUMBER_ID)
    );
    return;
  }

  const cleanTo = normalizePhone(toPhone);
  const url = `https://graph.facebook.com/v21.0/${WHATSAPP_PHONE_NUMBER_ID}/messages`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: cleanTo,
      type: "text",
      text: {
        preview_url: false,
        body: bodyText,
      },
    }),
  });

  const respText = await res.text();
  if (!res.ok) {
    console.error(`WhatsApp send error (${res.status}):`, respText);
  }
}

async function handleReportMessage(fromPhone: string, messageText: string): Promise<void> {
  const phone = normalizePhone(fromPhone);
  const parsed = parseReportCommand(messageText);
  if (!parsed) return;

  const { cmd, branchQuery } = parsed;
  const last10 = phone.length >= 10 ? phone.slice(-10) : phone;

  const users = await sbFetch<BranchUserRow>(
    `whatsapp_branch_users?is_active=eq.true&or=(wa_phone.eq.${encodeURIComponent(phone)},wa_phone.eq.${encodeURIComponent("91" + last10)},wa_phone.eq.${encodeURIComponent(last10)})&select=*`
  );

  if (!users.length) {
    await sendWhatsAppText(phone, `Number ${phone} is not registered for branch reports.`);
    return;
  }

  const user = users[0];
  const clientId = user.client_id;

  const branches = await sbFetch<BranchRow>(
    `branches?client_id=eq.${encodeURIComponent(clientId)}&select=branch_id,branch_name`
  );

  const branchNameById = new Map<string, string>(
    branches.map((b) => [String(b.branch_id), String(b.branch_name || b.branch_id)])
  );

  let targetBranch: BranchRow | null = null;

  if (user.role === "branch_manager") {
    targetBranch = {
      branch_id: user.branch_id,
      branch_name: user.branch_name || branchNameById.get(user.branch_id) || user.branch_id,
    };
  } else if (user.role === "owner" && branchQuery) {
    const matched = resolveBranchForOwner(branches, branchQuery);
    if (!matched) {
      const available = branches.map((b) => b.branch_name).join(", ");
      await sendWhatsAppText(
        phone,
        `Branch "${branchQuery}" not found. Available: ${available || "None"}`
      );
      return;
    }
    targetBranch = matched;
  }

  if (cmd === "stock") {
    let prodQuery = `products?client_id=eq.${encodeURIComponent(clientId)}&stock=lte.5&order=name.asc&select=name,stock,branch_id`;
    if (targetBranch) {
      prodQuery += `&branch_id=eq.${encodeURIComponent(targetBranch.branch_id)}`;
    }

    const lowStock = await sbFetch<ProductRow>(prodQuery);
    const header = targetBranch
      ? `*Low Stock (<= 5) — ${targetBranch.branch_name}*`
      : `*Low Stock (<= 5) — All Branches*`;

    if (!lowStock.length) {
      await sendWhatsAppText(phone, `${header}\nNo items with stock <= 5.`);
      return;
    }

    const lines = lowStock.map((p) => {
      const bLabel = targetBranch
        ? ""
        : ` [${branchNameById.get(String(p.branch_id || "")) || p.branch_id || "General"}]`;
      return `• ${p.name}${bLabel}: *${toNum(p.stock)}*`;
    });

    await sendWhatsAppText(phone, `${header}\n\n${lines.join("\n")}`);
    return;
  }

  const prefix = getDatePrefix(cmd)!;
  let billsQuery = `bills?client_id=eq.${encodeURIComponent(clientId)}&created_at=like.${encodeURIComponent(`${prefix}*`)}&select=*`;
  if (targetBranch) {
    billsQuery += `&branch_id=eq.${encodeURIComponent(targetBranch.branch_id)}`;
  }

  const rawBills = await sbFetch<BillRow>(billsQuery);
  const bills = rawBills.filter((b) => {
    const st = String(b.status || "COMPLETED").toUpperCase();
    return st !== "DRAFT" && st !== "CANCELLED" && st !== "VOID" && st !== "RETURNED";
  });

  const periodTitle = cmd === "today" ? `Today (${prefix})` : `Month (${prefix})`;

  if (targetBranch) {
    let total = 0;
    let cash = 0;
    let upi = 0;
    let credit = 0;

    for (const b of bills) {
      const amt = toNum(b.final_total ?? b.total_amount ?? 0);
      total += amt;

      const mode = String(b.payment_method || "").toLowerCase();
      if (mode === "cash") cash += amt;
      else if (mode === "upi") upi += amt;
      else if (mode === "credit") credit += toNum(b.credit_due ?? amt);
    }

    const msg =
      `*${periodTitle} Report — ${targetBranch.branch_name}*\n` +
      `• Bills: *${bills.length}*\n` +
      `• *Total Sales: ${total.toFixed(2)}*\n` +
      `• Cash: ${cash.toFixed(2)} | UPI: ${upi.toFixed(2)} | Credit Due: ${credit.toFixed(2)}`;

    await sendWhatsAppText(phone, msg);
    return;
  }

  const perBranch = new Map<string, { name: string; count: number; total: number }>();
  for (const b of branches) {
    perBranch.set(String(b.branch_id), {
      name: String(b.branch_name || b.branch_id),
      count: 0,
      total: 0,
    });
  }

  let grandTotal = 0;
  for (const b of bills) {
    const bId = String(b.branch_id || "UNASSIGNED");
    const amt = toNum(b.final_total ?? b.total_amount ?? 0);
    grandTotal += amt;

    if (!perBranch.has(bId)) {
      perBranch.set(bId, {
        name: branchNameById.get(bId) || bId,
        count: 0,
        total: 0,
      });
    }
    const entry = perBranch.get(bId)!;
    entry.count += 1;
    entry.total += amt;
  }

  const breakdownLines = Array.from(perBranch.values()).map(
    (x) => `• *${x.name}*: ${x.count} bills — *${x.total.toFixed(2)}*`
  );

  const msg =
    `*${periodTitle} Report — All Branches*\n` +
    `• Total Bills: *${bills.length}*\n` +
    `• *Grand Total: ${grandTotal.toFixed(2)}*\n\n` +
    `*By Branch:*\n${breakdownLines.join("\n") || "No bills found."}`;

  await sendWhatsAppText(phone, msg);
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") ?? "";

    if (mode === "subscribe" && (!WHATSAPP_VERIFY_TOKEN || token === WHATSAPP_VERIFY_TOKEN)) {
      return new Response(challenge, { status: 200 });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method === "POST") {
    try {
      const payload = await req.json();
      const entries = Array.isArray(payload?.entry) ? payload.entry : [];

      for (const entry of entries) {
        const changes = Array.isArray(entry?.changes) ? entry.changes : [];
        for (const change of changes) {
          const value = change?.value;
          const messages = Array.isArray(value?.messages) ? value.messages : [];

          for (const msg of messages) {
            if (msg?.type !== "text") continue;
            const fromPhone = String(msg?.from ?? "");
            const textBody = String(msg?.text?.body ?? "");
            if (!fromPhone || !textBody) continue;

            try {
              await handleReportMessage(fromPhone, textBody);
            } catch (err) {
              console.error("Report command error:", err);
              await sendWhatsAppText(
                fromPhone,
                `Error: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          }
        }
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      console.error("Webhook POST error:", err);
      return new Response(JSON.stringify({ ok: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  return new Response("Method Not Allowed", { status: 405 });
});
