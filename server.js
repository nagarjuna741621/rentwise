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
:root{--bg:#07090d;--fg:#f4efe6;--mut:#98a2ad;--card:rgba(255,255,255,.045);--line:rgba(255,255,255,.1);--acc:#f2b84b;--acc2:#ff8a4c;--ok:#5ee0a0;--warn:#f2b84b;--bad:#ff6b5e;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 Manrope,"Avenir Next","Segoe UI",system-ui,sans-serif;min-height:100vh;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.07;z-index:0;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
.glow{position:fixed;border-radius:50%;filter:blur(100px);pointer-events:none;z-index:0;animation:drift 18s ease-in-out infinite alternate}
.g1{width:540px;height:540px;background:#f2a43a;opacity:.3;top:-180px;left:-140px}
.g2{width:500px;height:500px;background:#3a52f2;opacity:.26;bottom:-200px;right:-150px;animation-delay:-8s}
@keyframes drift{to{transform:translate(70px,45px) scale(1.18)}}
@keyframes rise{from{opacity:0;transform:translateY(22px)}to{opacity:1;transform:none}}
.rise{animation:rise 1s cubic-bezier(.2,.7,.2,1) both}.d1{animation-delay:.12s}.d2{animation-delay:.26s}.d3{animation-delay:.42s}.d4{animation-delay:.6s}
main{position:relative;z-index:1;max-width:920px;margin:0 auto;padding:22px 18px 90px}
.brand{display:flex;align-items:center;gap:10px;font-weight:800;letter-spacing:.04em;margin-bottom:38px}
.brand i{width:12px;height:12px;border-radius:50%;background:linear-gradient(135deg,var(--acc),var(--acc2));box-shadow:0 0 20px var(--acc)}
h1{font:400 clamp(2.5rem,7.5vw,4.9rem)/1.02 "Instrument Serif",Georgia,serif;letter-spacing:-.02em;margin:.1em 0 .35em}
h1.sm{font-size:clamp(1.9rem,5vw,2.9rem)}
h1 em{font-style:italic;background:linear-gradient(90deg,var(--acc),var(--acc2));-webkit-background-clip:text;background-clip:text;color:transparent;padding-right:.08em}
h2{font-size:1.1rem;margin:0 0 4px;font-weight:700}
.eyebrow{text-transform:uppercase;letter-spacing:.22em;font-size:.75rem;color:var(--acc);font-weight:700;margin:0}
.lede{font-size:1.15rem;color:#c9d0d8;max-width:560px}
.mut{color:var(--mut)}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px;margin:18px 0;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 24px 60px -30px #000}
table{width:100%;border-collapse:collapse}td,th{padding:10px 6px;border-top:1px solid var(--line);text-align:left;vertical-align:middle;font-size:.95rem}th{border:0;color:var(--mut);font-weight:600;font-size:.8rem;letter-spacing:.08em;text-transform:uppercase}
.table-wrap{overflow-x:auto}
.pill{display:inline-block;padding:1px 11px;border-radius:99px;font-size:.78rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;border:1px solid currentColor;background:color-mix(in srgb,currentColor 12%,transparent)}
.paid{color:var(--ok)}.pending,.submitted{color:var(--warn)}.overdue{color:var(--bad)}
button,.btn{font:inherit;font-weight:800;background:linear-gradient(135deg,var(--acc),var(--acc2));color:#1a1206;border:0;border-radius:12px;padding:11px 22px;cursor:pointer;text-decoration:none;display:inline-block;box-shadow:0 10px 30px -10px var(--acc);transition:transform .2s,box-shadow .2s}
button:hover,.btn:hover{transform:translateY(-2px);box-shadow:0 16px 36px -10px var(--acc)}
button.ghost,a.ghost{text-decoration:none;display:inline-block;border-radius:12px;background:transparent;color:var(--fg);border:1px solid var(--line);padding:4px 12px;font-size:.85rem;font-weight:600;box-shadow:none}
button.ghost:hover,a.ghost:hover{border-color:var(--acc);color:var(--acc);box-shadow:none}
input,textarea{font:inherit;width:100%;padding:11px 13px;border:1px solid var(--line);border-radius:12px;background:rgba(255,255,255,.05);color:var(--fg)}
input::placeholder{color:var(--mut)}label{display:block;font-weight:600;font-size:.85rem;color:var(--mut);margin:14px 0 5px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}@media(max-width:600px){.grid{grid-template-columns:1fr}}
code{background:rgba(255,255,255,.07);color:var(--acc);padding:3px 8px;border-radius:8px;word-break:break-all;font-size:.88rem}
details summary{cursor:pointer;font-weight:700;color:var(--acc);margin-top:6px}
img{background:#fff;padding:8px;border-radius:14px}
:focus-visible{outline:3px solid var(--acc);outline-offset:2px}form.inline{display:inline}
.cta{display:flex;gap:10px;max-width:480px;margin-top:26px}.cta input{flex:1}@media(max-width:520px){.cta{flex-direction:column}}
.stage{display:grid;grid-template-columns:1.1fr .9fr;gap:18px;margin-top:56px}@media(max-width:720px){.stage{grid-template-columns:1fr}}
.bubble{border-radius:16px;padding:12px 16px;margin:10px 0;font-size:.95rem}.you{background:rgba(255,255,255,.09);margin-left:34px}.ai{background:rgba(242,184,75,.13);border:1px solid rgba(242,184,75,.3);margin-right:34px}
.mini{display:flex;justify-content:space-between;align-items:center;padding:10px 0;border-top:1px solid var(--line)}.mini:first-of-type{border:0}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:42px}@media(max-width:720px){.steps{grid-template-columns:1fr}}
.steps b{display:block;font:italic 400 2.4rem/1 "Instrument Serif",Georgia,serif;color:var(--acc)}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:10px 0}@media(max-width:600px){.stats{grid-template-columns:1fr}}
.stat{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:16px 20px}.stat span{color:var(--mut);font-size:.78rem;letter-spacing:.1em;text-transform:uppercase;font-weight:700}.stat b{display:block;font:400 2.2rem/1.1 "Instrument Serif",Georgia,serif}
@media print{body{background:#fff;color:#000}body::before,.glow,.brand,.noprint{display:none!important}.card{background:#fff;border-color:#bbb;box-shadow:none}td,.mut{color:#000!important}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Manrope:wght@400;600;800&display=swap" rel="stylesheet"><style>${CSS}</style></head><body><div class="glow g1"></div><div class="glow g2"></div><main><div class="brand"><i></i>RENTWISE</div>${body}</main></body></html>`;

app.get("/", (req, res) => res.send(page("Rentwise", `
<section>
<p class="eyebrow rise">Rent collection, on autopilot</p>
<h1 class="rise d1">Tell Claude once.<br><em>Get paid every month.</em></h1>
<p class="lede rise d2">Claude writes the agreement and the reminders. Rentwise hosts your tenant's pay link, tracks who has paid, and nudges on schedule. No more chasing.</p>
<form class="cta rise d3" method="post" action="/signup"><label class="sr" for="n">Your name</label><input id="n" name="name" required placeholder="Your name"><button>Start free</button></form>
</section>
<section class="stage rise d4">
<div class="card"><p class="eyebrow">In Claude</p>
<div class="bubble you">Add Priya to Flat 4B at ₹18,000, due on the 5th. Write a friendly agreement and reminders.</div>
<div class="bubble ai">Done. Priya's pay link is ready, and reminders are scheduled.</div></div>
<div class="card"><p class="eyebrow">In Rentwise</p>
<div class="mini"><span>Priya · Flat 4B</span><span class="pill pending">pending</span></div>
<div class="mini"><span>Ravi · Shop 2</span><span class="pill paid">paid</span></div>
<div class="mini"><span>Anil · Unit 9</span><span class="pill overdue">overdue</span></div></div>
</section>
<section class="steps rise d4">
<div><b>1</b><h2>Connect Claude</h2><p class="mut">Paste one link into Claude's connectors.</p></div>
<div><b>2</b><h2>Describe your tenant</h2><p class="mut">Claude drafts the agreement and the reminder messages.</p></div>
<div><b>3</b><h2>Relax</h2><p class="mut">Tenants pay by UPI link. You confirm and reminders go out by themselves.</p></div>
</section>`)));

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
      const ph = String(t.tenant_phone || "").replace(/\D/g, ""), num = ph.length === 10 ? "91" + ph : ph;
      const wa = `https://wa.me/${num}?text=${encodeURIComponent(fill(t["msg_" + (s === "overdue" ? "overdue" : "due")], t, d))}`;
      const act = d.status === "paid" ? `<a class="ghost" href="/t/${t.token}/receipt/${d.id}">Receipt</a>` : `<form class="inline" method="post" action="/app/${k}/due/${d.id}/paid"><button class="ghost">${s === "submitted" ? "Confirm payment" : "Mark paid"}</button></form> <form class="inline" method="post" action="/app/${k}/due/${d.id}/nudge"><button class="ghost">Send reminder</button></form> <a class="ghost" target="_blank" rel="noopener" href="${esc(wa)}">WhatsApp</a>`;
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
  }).join("") || `<div class="card"><p>No tenants yet. Connect Claude using the box above and ask it to add your first tenant.</p></div>`;
  const cur = today().slice(0, 7), all = db.prepare("select d.* from dues d join tenancies t on t.id=d.tenancy_id where t.landlord_id=?").all(L.id);
  const sum = (a) => a.reduce((x, d) => x + d.amount, 0);
  const stats = ts.length ? `<div class="stats"><div class="stat"><span>Expected this month</span><b>${inr(sum(all.filter((d) => d.month === cur)))}</b></div><div class="stat"><span>Collected</span><b class="paid">${inr(sum(all.filter((d) => d.month === cur && d.status === "paid")))}</b></div><div class="stat"><span>Overdue</span><b class="overdue">${inr(sum(all.filter((d) => statusOf(d) === "overdue")))}</b></div></div>` : "";
  const outbox = db.prepare("select n.*, t.tenant_name from nudges n join dues d on d.id=n.due_id join tenancies t on t.id=d.tenancy_id where t.landlord_id=? order by n.id desc limit 10").all(L.id)
    .map((n) => `<tr><td>${esc(n.sent_at)}</td><td>${esc(n.tenant_name)}</td><td>${esc(n.channel)}</td><td>${esc(n.body)}</td></tr>`).join("");
  res.send(page("Dashboard", `<h1 class="sm">Hi, <em>${esc(L.name)}</em></h1>${stats}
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
  const hist = dues.filter((d) => d.status === "paid").map((d) => `<tr><td>${esc(d.month)}</td><td>${inr(d.amount)}</td><td>Paid ${esc(d.paid_at || "")}</td><td><a class="ghost" href="/t/${t.token}/receipt/${d.id}">Receipt</a></td></tr>`).join("");
  res.send(page("Rent", `<h1 class="sm">${esc(t.property)}</h1><p class="mut">Hello ${esc(t.tenant_name)}</p>${pay}
<div class="card"><h2>Rental agreement (draft)</h2>${t.accepted_at ? `<p><span class="pill paid">accepted</span> ${esc(t.accepted_at)}</p>` : ""}<details ${t.accepted_at ? "" : "open"}><summary>Read agreement</summary><p style="white-space:pre-wrap">${esc(t.agreement || "No agreement text added yet.")}</p></details>
${t.accepted_at || !t.agreement ? "" : `<form method="post" action="/t/${t.token}/accept"><button>I have read and accept</button></form>`}
<p class="mut">This is an acknowledgment of a draft, not a registered or stamped rent agreement.</p></div>
${hist ? `<div class="card"><h2>Receipts</h2><table>${hist}</table></div>` : ""}`));
});
app.get("/t/:token/receipt/:id", (req, res) => {
  const r = db.prepare("select d.*, t.tenant_name, t.property, t.landlord_id from dues d join tenancies t on t.id=d.tenancy_id where t.token=? and d.id=? and d.status='paid'").get(req.params.token, req.params.id);
  if (!r) return res.status(404).send(page("Not found", "<h1>Receipt not found</h1>"));
  const L = db.prepare("select * from landlords where id=?").get(r.landlord_id);
  const row = (a, b) => `<tr><td class="mut">${a}</td><td>${b}</td></tr>`;
  res.send(page("Rent receipt", `<h1 class="sm">Rent <em>receipt</em></h1><div class="card"><table>
${row("Receipt no.", "RW-" + String(r.id).padStart(5, "0"))}${row("Received from", esc(r.tenant_name))}${row("Property", esc(r.property))}${row("Rent for", esc(r.month))}${row("Amount", "<b>" + inr(r.amount) + "</b>")}${row("Paid on", esc(r.paid_at))}${row("UPI transaction ID", esc(r.utr || "Cash / other"))}${row("Received by", esc(L.name))}</table></div>
<p class="noprint"><button onclick="window.print()">Print / Save as PDF</button> <a class="ghost" href="/t/${req.params.token}">Back</a></p>`));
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
