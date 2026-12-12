import express from "express";
import Database from "better-sqlite3";
import crypto from "node:crypto";
import nodemailer from "nodemailer";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

// NOTE: no AI SDKs or keys anywhere. Claude (the customer's own plan) does all thinking via MCP.
const PORT = process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const db = new Database(process.env.DB_PATH || "rentwise.db");
db.exec(`
create table if not exists landlords(id integer primary key, key text unique, name text, upi_id text);
create table if not exists tenancies(id integer primary key, landlord_id int, token text unique, property text,
  tenant_name text, tenant_email text, tenant_phone text, rent real, due_day int, deposit real, start_date text,
  agreement text, msg_before text, msg_due text, msg_overdue text, accepted_at text);
create table if not exists dues(id integer primary key, tenancy_id int, month text, amount real, due_date text,
  status text default 'pending', utr text, paid_at text, last_nudge text, unique(tenancy_id, month));
create table if not exists nudges(id integer primary key, due_id int, kind text, channel text, body text, sent_at text);
`);

const mailer = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null;
const rid = () => crypto.randomBytes(16).toString("hex");
const today = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n).toLocaleString("en-IN");
const dueDate = (month, day) => `${month}-${String(Math.min(day, 28)).padStart(2, "0")}`;
const statusOf = (d) => (d.status === "paid" ? "paid" : d.status === "submitted" ? "submitted" : d.due_date < today() ? "overdue" : "pending");

const DEFAULT_MSG = {
  msg_before: "Hi {tenant}, a friendly reminder that rent of {amount} for {month} is due in 3 days. Pay here: {link}",
  msg_due: "Hi {tenant}, rent of {amount} for {month} is due today. Pay here: {link}",
  msg_overdue: "Hi {tenant}, rent of {amount} for {month} is overdue. Please pay at your earliest: {link}",
};
const COLS = ["property", "tenant_name", "tenant_email", "tenant_phone", "rent", "due_day", "deposit", "start_date", "agreement", "msg_before", "msg_due", "msg_overdue"];
const NUM = ["rent", "due_day", "deposit"];

function ensureDues(t) {
  let [y, m] = t.start_date.slice(0, 7).split("-").map(Number);
  const [cy, cm] = today().slice(0, 7).split("-").map(Number);
  while (y < cy || (y === cy && m <= cm)) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    db.prepare("insert or ignore into dues(tenancy_id,month,amount,due_date) values(?,?,?,?)").run(t.id, month, t.rent, dueDate(month, t.due_day));
    if (++m > 12) { m = 1; y++; }
  }
}
function updateTenancy(id, f) {
  const sets = COLS.filter((c) => f[c] !== undefined && f[c] !== "");
  if (sets.length) db.prepare(`update tenancies set ${sets.map((c) => c + "=?").join(",")} where id=?`).run(...sets.map((c) => (NUM.includes(c) ? Number(f[c]) : f[c])), id);
  const t = db.prepare("select * from tenancies where id=?").get(id);
  for (const d of db.prepare("select * from dues where tenancy_id=? and status='pending'").all(id))
    db.prepare("update dues set amount=?, due_date=? where id=?").run(t.rent, dueDate(d.month, t.due_day), d.id);
  ensureDues(t);
  return t;
}
function createTenancy(L, f) {
  const token = rid();
  const v = { ...DEFAULT_MSG, ...Object.fromEntries(Object.entries(f).filter(([, x]) => x !== undefined)) };
  const r = db.prepare(`insert into tenancies(landlord_id,token,property,tenant_name,tenant_email,tenant_phone,rent,due_day,deposit,start_date,agreement,msg_before,msg_due,msg_overdue)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(L.id, token, v.property, v.tenant_name, v.tenant_email || "", v.tenant_phone || "", v.rent, v.due_day, v.deposit || 0, v.start_date, v.agreement || "", v.msg_before, v.msg_due, v.msg_overdue);
  const t = db.prepare("select * from tenancies where id=?").get(r.lastInsertRowid);
  ensureDues(t);
  return t;
}

// ---------- Nudges: plain templates, zero AI at send time ----------
const fill = (tpl, t, d) => tpl.replaceAll("{tenant}", t.tenant_name).replaceAll("{amount}", inr(d.amount)).replaceAll("{month}", d.month).replaceAll("{property}", t.property).replaceAll("{link}", `${BASE}/t/${t.token}`);
async function sendNudge(t, d, kind) {
  const body = fill(t["msg_" + kind], t, d);
  let channel = "outbox";
  if (mailer && t.tenant_email) {
    try { await mailer.sendMail({ from: process.env.MAIL_FROM, to: t.tenant_email, subject: `Rent for ${d.month}`, text: body }); channel = "email"; }
    catch (e) { console.error("mail failed", e.message); }
  }
  db.prepare("insert into nudges(due_id,kind,channel,body,sent_at) values(?,?,?,?,?)").run(d.id, kind, channel, body, new Date().toISOString().slice(0, 16).replace("T", " "));
  db.prepare("update dues set last_nudge=? where id=?").run(today(), d.id);
}
async function runNudges() {
  for (const t of db.prepare("select * from tenancies").all()) {
    ensureDues(t);
    for (const d of db.prepare("select * from dues where tenancy_id=? and status='pending' and (last_nudge is null or last_nudge<?)").all(t.id, today())) {
      const diff = Math.round((Date.parse(today()) - Date.parse(d.due_date)) / 864e5);
      const kind = diff === -3 ? "before" : diff === 0 ? "due" : diff > 0 && (diff - 1) % 3 === 0 ? "overdue" : null;
      if (kind) await sendNudge(t, d, kind);
    }
  }
}
setInterval(() => runNudges().catch(console.error), 3600e3);
setTimeout(() => runNudges().catch(console.error), 5000);

// ---------- MCP server (one URL per landlord: the URL is the credential) ----------
const txt = (s) => ({ content: [{ type: "text", text: typeof s === "string" ? s : JSON.stringify(s, null, 2) }] });
function buildMcp(L) {
  const s = new McpServer({ name: "rentwise", version: "1.0.0" });
  const fields = {
    property: z.string().describe("Property name or address, e.g. 'Flat 4B, Green Heights'"),
    tenant_name: z.string(),
    tenant_email: z.string().optional(),
    tenant_phone: z.string().optional(),
    rent: z.number().describe("Monthly rent in INR"),
    due_day: z.number().int().min(1).max(28).describe("Day of month rent is due"),
    deposit: z.number().optional(),
    start_date: z.string().describe("YYYY-MM-DD; dues are generated from this month onward"),
    agreement: z.string().optional().describe("Plain-language rental agreement DRAFT written by Claude, for review"),
    msg_before: z.string().optional().describe("Reminder sent 3 days before due. Placeholders: {tenant} {amount} {month} {property} {link}"),
    msg_due: z.string().optional().describe("Reminder sent on the due date. Same placeholders."),
    msg_overdue: z.string().optional().describe("Reminder sent every 3 days while overdue. Same placeholders."),
  };
  s.tool("create_tenancy", "Create a tenancy: tenant, rent schedule, agreement draft and reminder messages. Returns the tenant pay link and landlord dashboard link.",
    { ...fields, landlord_upi: z.string().describe("Landlord's UPI ID where rent should be paid") }, async (a) => {
      db.prepare("update landlords set upi_id=? where id=?").run(a.landlord_upi, L.id);
      const { landlord_upi, ...rest } = a;
      const t = createTenancy(L, rest);
      return txt(`Created tenancy #${t.id}.\nTenant pay link (share with ${t.tenant_name}): ${BASE}/t/${t.token}\nLandlord dashboard (review and edit): ${BASE}/app/${L.key}`);
    });
  s.tool("update_tenancy", "Change rent, due day, contact details, agreement or reminder wording of an existing tenancy.",
    { tenancy_id: z.number().int(), ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])) }, async ({ tenancy_id, ...f }) => {
      const own = db.prepare("select id from tenancies where id=? and landlord_id=?").get(tenancy_id, L.id);
      if (!own) return txt("No such tenancy.");
      updateTenancy(tenancy_id, f);
      return txt(`Updated tenancy #${tenancy_id}. Pending dues were recalculated.`);
    });
  s.tool("list_dues", "List rent dues with status (paid, submitted, pending, overdue). Use it to answer 'who do I need to chase?'.",
    { status: z.enum(["paid", "submitted", "pending", "overdue"]).optional(), month: z.string().optional().describe("YYYY-MM") }, async ({ status, month }) => {
      const rows = db.prepare("select d.id due_id, t.id tenancy_id, t.tenant_name, t.property, d.month, d.amount, d.due_date, d.status, d.utr from dues d join tenancies t on t.id=d.tenancy_id where t.landlord_id=? order by d.due_date desc limit 200").all(L.id)
        .map((d) => ({ ...d, status: statusOf(d) })).filter((d) => (!status || d.status === status) && (!month || d.month === month));
      return txt(rows.length ? rows : "No dues match.");
    });
  s.tool("mark_paid", "Mark a rent due as paid (e.g. tenant paid in cash). Defaults to the tenant's oldest unpaid month.",
    { tenant_name: z.string(), month: z.string().optional().describe("YYYY-MM") }, async ({ tenant_name, month }) => {
      const t = db.prepare("select * from tenancies where landlord_id=? and lower(tenant_name) like ?").get(L.id, `%${tenant_name.toLowerCase()}%`);
      if (!t) return txt("No tenant matches that name.");
      ensureDues(t);
      const d = month ? db.prepare("select * from dues where tenancy_id=? and month=?").get(t.id, month) : db.prepare("select * from dues where tenancy_id=? and status!='paid' order by month limit 1").get(t.id);
      if (!d) return txt("Nothing unpaid for that tenant.");
      db.prepare("update dues set status='paid', paid_at=? where id=?").run(today(), d.id);
      return txt(`Marked ${t.tenant_name}'s ${d.month} rent (${inr(d.amount)}) as paid.`);
    });
  return s;
}

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use((req, res, next) => { res.set("X-Robots-Tag", "noindex, nofollow"); next(); });

app.post("/mcp/:key", async (req, res) => {
  const L = db.prepare("select * from landlords where key=?").get(req.params.key);
  if (!L) return res.status(404).json({ error: "Unknown connector key" });
  const server = buildMcp(L);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all("/mcp/:key", (req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST" }, id: null }));

// ---------- Pages ----------
const CSS = `
:root{--bg:#eef2f5;--fg:#13202c;--mut:#5d6b78;--card:#fff;--line:#d9e1e8;--acc:#1b4dd8;--acc-fg:#fff;--ok:#0b7a53;--warn:#a15c00;--bad:#c4271c}
@media(prefers-color-scheme:dark){:root{--bg:#0e151c;--fg:#e8eef3;--mut:#93a2af;--card:#16212b;--line:#263543;--acc:#6f95ff;--acc-fg:#08101a;--ok:#4cc79a;--warn:#f0b04a;--bad:#ff7d72}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 "Avenir Next","Segoe UI",system-ui,sans-serif}
main{max-width:860px;margin:0 auto;padding:28px 18px 80px}h1{font-size:2.3rem;line-height:1.1;letter-spacing:-.03em;margin:.2em 0 .4em}h2{font-size:1.15rem;margin:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin:16px 0}.mut{color:var(--mut)}
table{width:100%;border-collapse:collapse}td,th{padding:9px 6px;border-top:1px solid var(--line);text-align:left;vertical-align:middle;font-size:.95rem}th{border:0;color:var(--mut);font-weight:600}
.table-wrap{overflow-x:auto}
.pill{display:inline-block;padding:1px 10px;border-radius:99px;font-size:.82rem;font-weight:600;border:1px solid currentColor}.paid{color:var(--ok)}.pending,.submitted{color:var(--warn)}.overdue{color:var(--bad)}
button,.btn{font:inherit;font-weight:600;background:var(--acc);color:var(--acc-fg);border:0;border-radius:8px;padding:9px 16px;cursor:pointer;text-decoration:none;display:inline-block}
button.ghost{background:transparent;color:var(--acc);border:1px solid var(--line);padding:4px 10px;font-size:.88rem}
input,textarea{font:inherit;width:100%;padding:9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}label{display:block;font-weight:600;font-size:.9rem;margin:12px 0 4px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}@media(max-width:600px){.grid{grid-template-columns:1fr}h1{font-size:1.8rem}}
code{background:var(--bg);padding:2px 6px;border-radius:5px;word-break:break-all}details summary{cursor:pointer;font-weight:600;color:var(--acc)}
:focus-visible{outline:3px solid var(--acc);outline-offset:2px}form.inline{display:inline}
`;
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;

app.get("/", (req, res) => res.send(page("Rentwise", `
<h1>Tell Claude about your tenant once.<br>Rent collection runs itself.</h1>
<p class="mut">Claude writes the agreement and the reminder messages. Rentwise hosts the tenant's pay link, tracks who has paid, and sends the reminders every month.</p>
<div class="card"><form method="post" action="/signup"><label for="n">Your name</label><input id="n" name="name" required placeholder="Ravi Kumar"><p><button>Create my account</button></p></form></div>
<div class="card"><h2>How it works</h2><p>1. Create your account and copy your Claude connector link.<br>2. In Claude, add it as a custom connector.<br>3. Ask Claude: "Add Priya as a tenant in Flat 4B at ₹18,000, due on the 5th, and write a friendly agreement and reminders."<br>4. Review it on your dashboard. Priya gets a pay link.</p></div>`)));

app.post("/signup", (req, res) => {
  const key = rid();
  db.prepare("insert into landlords(key,name) values(?,?)").run(key, String(req.body.name || "Landlord").slice(0, 80));
  res.redirect(`/app/${key}`);
});

const landlordOf = (k) => db.prepare("select * from landlords where key=?").get(k);
const back = (req, res) => res.redirect(`/app/${req.params.key}`);

app.get("/app/:key", (req, res) => {
  const L = landlordOf(req.params.key);
  if (!L) return res.status(404).send(page("Not found", "<h1>Link not found</h1>"));
  const ts = db.prepare("select * from tenancies where landlord_id=?").all(L.id);
  const k = L.key;
  const cards = ts.map((t) => {
    ensureDues(t);
    const dues = db.prepare("select * from dues where tenancy_id=? order by month desc limit 12").all(t.id);
    const rows = dues.map((d) => {
      const s = statusOf(d);
      const act = d.status === "paid" ? "" : `<form class="inline" method="post" action="/app/${k}/due/${d.id}/paid"><button class="ghost">${s === "submitted" ? "Confirm payment" : "Mark paid"}</button></form> <form class="inline" method="post" action="/app/${k}/due/${d.id}/nudge"><button class="ghost">Send reminder</button></form>`;
      return `<tr><td>${esc(d.month)}</td><td>${inr(d.amount)}</td><td><span class="pill ${s}">${s}</span></td><td>${esc(d.utr || "")}</td><td>${act}</td></tr>`;
    }).join("");
    const f = (n, label, v, type = "text") => `<div><label for="${n}${t.id}">${label}</label><input id="${n}${t.id}" name="${n}" type="${type}" value="${esc(v)}"></div>`;
    const ta = (n, label, v, rows = 3) => `<label for="${n}${t.id}">${label}</label><textarea id="${n}${t.id}" name="${n}" rows="${rows}">${esc(v)}</textarea>`;
    return `<section class="card"><h2>${esc(t.tenant_name)} · ${esc(t.property)}</h2>
<p class="mut">${inr(t.rent)} due on day ${t.due_day} · ${t.accepted_at ? "agreement accepted " + esc(t.accepted_at) : "agreement not yet accepted"}</p>
<p>Tenant link: <code>${BASE}/t/${t.token}</code></p>
<div class="table-wrap"><table><tr><th>Month</th><th>Amount</th><th>Status</th><th>UTR</th><th></th></tr>${rows}</table></div>
<details><summary>Edit what Claude created</summary><form method="post" action="/app/${k}/tenancy/${t.id}"><div class="grid">
${f("tenant_name", "Tenant name", t.tenant_name)}${f("property", "Property", t.property)}${f("rent", "Monthly rent (₹)", t.rent, "number")}${f("due_day", "Due day (1-28)", t.due_day, "number")}${f("tenant_email", "Tenant email", t.tenant_email)}${f("tenant_phone", "Tenant phone", t.tenant_phone)}</div>
${ta("msg_before", "Reminder, 3 days before", t.msg_before)}${ta("msg_due", "Reminder, on due date", t.msg_due)}${ta("msg_overdue", "Reminder, while overdue", t.msg_overdue)}${ta("agreement", "Agreement draft", t.agreement, 8)}
<p class="mut">Placeholders: {tenant} {amount} {month} {property} {link}</p><p><button>Save changes</button></p></form></details></section>`;
  }).join("") || `<div class="card"><p>No tenants yet. Connect Claude below and ask it to add your first tenant.</p></div>`;
  const outbox = db.prepare("select n.*, t.tenant_name from nudges n join dues d on d.id=n.due_id join tenancies t on t.id=d.tenancy_id where t.landlord_id=? order by n.id desc limit 10").all(L.id)
    .map((n) => `<tr><td>${esc(n.sent_at)}</td><td>${esc(n.tenant_name)}</td><td>${esc(n.channel)}</td><td>${esc(n.body)}</td></tr>`).join("");
  res.send(page("Dashboard", `<h1>Hi ${esc(L.name)}</h1>
<div class="card"><h2>Connect Claude</h2><p>Claude → Settings → Connectors → Add custom connector. Paste this link:</p><p><code>${BASE}/mcp/${k}</code></p><p class="mut">Keep this page's link private: it is your login.</p></div>
${cards}
<div class="card"><h2>Reminders sent</h2>${outbox ? `<div class="table-wrap"><table><tr><th>When</th><th>To</th><th>Via</th><th>Message</th></tr>${outbox}</table></div>` : '<p class="mut">Reminders go out automatically 3 days before the due date, on it, and every 3 days while overdue.</p>'}</div>`));
});

app.post("/app/:key/tenancy/:id", (req, res) => {
  const L = landlordOf(req.params.key);
  if (L && db.prepare("select id from tenancies where id=? and landlord_id=?").get(req.params.id, L.id)) updateTenancy(Number(req.params.id), req.body);
  back(req, res);
});
const ownDue = (key, id) => db.prepare("select d.*, t.landlord_id from dues d join tenancies t on t.id=d.tenancy_id join landlords l on l.id=t.landlord_id where l.key=? and d.id=?").get(key, id);
app.post("/app/:key/due/:id/paid", (req, res) => {
  const d = ownDue(req.params.key, req.params.id);
  if (d) db.prepare("update dues set status='paid', paid_at=? where id=?").run(today(), d.id);
  back(req, res);
});
app.post("/app/:key/due/:id/nudge", async (req, res) => {
  const d = ownDue(req.params.key, req.params.id);
  if (d) { const t = db.prepare("select * from tenancies where id=?").get(d.tenancy_id); await sendNudge(t, d, statusOf(d) === "overdue" ? "overdue" : "due"); }
  back(req, res);
});

app.get("/t/:token", (req, res) => {
  const t = db.prepare("select * from tenancies where token=?").get(req.params.token);
  if (!t) return res.status(404).send(page("Not found", "<h1>Link not found</h1>"));
  ensureDues(t);
  const L = db.prepare("select * from landlords where id=?").get(t.landlord_id);
  const dues = db.prepare("select * from dues where tenancy_id=? order by month desc").all(t.id);
  const open = dues.filter((d) => d.status !== "paid").sort((a, b) => a.month.localeCompare(b.month))[0];
  let pay = `<div class="card"><h2>You're all paid up</h2><p class="mut">Nothing is due right now.</p></div>`;
  if (open) {
    const upi = `upi://pay?pa=${encodeURIComponent(L.upi_id || "")}&pn=${encodeURIComponent(L.name)}&am=${open.amount}&cu=INR&tn=${encodeURIComponent("Rent " + open.month)}`;
    pay = `<div class="card"><h2>Rent for ${esc(open.month)}: ${inr(open.amount)}</h2><p class="mut">Due ${esc(open.due_date)}, payable to ${esc(L.name)}</p>
${open.status === "submitted" ? `<p><span class="pill submitted">submitted</span> Waiting for ${esc(L.name)} to confirm UTR ${esc(open.utr)}.</p>` :
      `<p><a class="btn" href="${esc(upi)}">Pay with UPI app</a></p><p><img alt="UPI QR code" width="180" height="180" src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(upi)}"></p>
<form method="post" action="/t/${t.token}/paid"><input type="hidden" name="due_id" value="${open.id}"><label for="u">After paying, enter the UPI transaction ID (UTR)</label><input id="u" name="utr" required minlength="6"><p><button>I've paid</button></p></form>`}</div>`;
  }
  const hist = dues.filter((d) => d.status === "paid").map((d) => `<tr><td>${esc(d.month)}</td><td>${inr(d.amount)}</td><td>Paid ${esc(d.paid_at || "")}</td></tr>`).join("");
  res.send(page("Rent", `<h1>${esc(t.property)}</h1><p class="mut">Hello ${esc(t.tenant_name)}</p>${pay}
<div class="card"><h2>Rental agreement (draft)</h2>${t.accepted_at ? `<p><span class="pill paid">accepted</span> ${esc(t.accepted_at)}</p>` : ""}<details ${t.accepted_at ? "" : "open"}><summary>Read agreement</summary><p style="white-space:pre-wrap">${esc(t.agreement || "No agreement text added yet.")}</p></details>
${t.accepted_at || !t.agreement ? "" : `<form method="post" action="/t/${t.token}/accept"><button>I have read and accept</button></form>`}
<p class="mut">This is an acknowledgment of a draft, not a registered or stamped rent agreement.</p></div>
${hist ? `<div class="card"><h2>Receipts</h2><table>${hist}</table></div>` : ""}`));
});
app.post("/t/:token/accept", (req, res) => {
  db.prepare("update tenancies set accepted_at=? where token=? and accepted_at is null").run(new Date().toISOString().slice(0, 16).replace("T", " "), req.params.token);
  res.redirect(`/t/${req.params.token}`);
});
app.post("/t/:token/paid", (req, res) => {
  const d = db.prepare("select d.id from dues d join tenancies t on t.id=d.tenancy_id where t.token=? and d.id=? and d.status='pending'").get(req.params.token, req.body.due_id);
  if (d) db.prepare("update dues set status='submitted', utr=? where id=?").run(String(req.body.utr || "").slice(0, 40), d.id);
  res.redirect(`/t/${req.params.token}`);
});

app.listen(PORT, () => console.log(`Rentwise on ${BASE}`));
