import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import * as XLSX from "xlsx";

export function resolveDbPath(env = process.env, dir = import.meta.dir) {
  return env.DB_PATH || `${dir}/warehouse.db`;
}
const DB_PATH = resolveDbPath();
export { DB_PATH };
const db = new Database(DB_PATH);

// ---- schema ----
db.run(`CREATE TABLE IF NOT EXISTS warehouses (name TEXT PRIMARY KEY)`);
db.run(`CREATE TABLE IF NOT EXISTS warehouse_stock (
  warehouse TEXT NOT NULL,
  item TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  unit TEXT NOT NULL,
  min_qty REAL NOT NULL DEFAULT 5,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (warehouse, item)
)`);
db.run(`CREATE TABLE IF NOT EXISTS mokab_quotas (
  code TEXT PRIMARY KEY,
  ice_quota REAL NOT NULL DEFAULT 0,
  gasoil_quota REAL NOT NULL DEFAULT 0,
  flour_quota REAL NOT NULL DEFAULT 0
)`);
db.run(`CREATE TABLE IF NOT EXISTS request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
  operation_type TEXT,
  warehouse TEXT NOT NULL,
  mokab_code TEXT,
  receiver TEXT NOT NULL,
  manager_name TEXT,
  ice_qty REAL,
  gasoil_qty REAL,
  flour_qty REAL
)`);
db.run(`CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'operator',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
const hadWarehouseAccess = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_warehouses'").get());
db.run(`CREATE TABLE IF NOT EXISTS user_warehouses (
  username TEXT NOT NULL,
  warehouse TEXT NOT NULL,
  PRIMARY KEY (username, warehouse)
)`);

// add min_qty column to existing dbs
try { db.run("ALTER TABLE warehouse_stock ADD COLUMN min_qty REAL NOT NULL DEFAULT 5"); } catch {}

// ---- constants ----
const WAREHOUSES = ["حشمت خان", "خیابان 202", "عمود نزدیک"];
const MANAGERS = ["علی خانی", "عباس رمضان", "غلام رئیسی"];
const OPS = ["ورود کالا", "خروج کالا", "اصلاح موجودی"];
const ITEMS = [
  { name: "قالب یخ", unit: "قالب", field: "ice", quota: "ice_quota" },
  { name: "گازوئیل", unit: "لیتر", field: "gasoil", quota: "gasoil_quota" },
  { name: "آرد", unit: "گونی", field: "flour", quota: "flour_quota" },
];
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "admin123";
const ROLES = { admin: "مدیر", operator: "اپراتور", viewer: "مشاهده‌گر" };
const ACCESS = {
  admin: ["view", "submit", "edit", "quotas", "users"],
  operator: ["view", "submit", "edit"],
  viewer: ["view"],
};
function can(session, action) {
  return Boolean(session && (ACCESS[session.role] || []).includes(action));
}
function warehousesFor(session) {
  if (session.role === "admin") return db.query("SELECT name FROM warehouses ORDER BY name").all().map(r => r.name);
  return db.query("SELECT w.name FROM warehouses w JOIN user_warehouses uw ON uw.warehouse = w.name WHERE uw.username = ? ORDER BY w.name").all(session.username).map(r => r.name);
}
function canWarehouse(session, warehouse) {
  return warehousesFor(session).includes(warehouse);
}
function inClause(whs) {
  return whs.length ? `IN (${whs.map(() => "?").join(",")})` : "IN (NULL)";
}

// ---- seed ----
for (const w of WAREHOUSES) db.run("INSERT OR IGNORE INTO warehouses (name) VALUES (?)", [w]);
for (const w of WAREHOUSES) {
  for (const it of ITEMS) {
    db.run("INSERT OR IGNORE INTO warehouse_stock (warehouse, item, quantity, unit, min_qty) VALUES (?,?,?,?,5)", [w, it.name, 0, it.unit]);
  }
}
if (!db.query("SELECT 1 FROM users LIMIT 1").get()) {
  db.run("INSERT INTO users (username, password_hash, role, active) VALUES (?,?,?,1)", [ADMIN_USER, Bun.password.hashSync(ADMIN_PASS), "admin"]);
}
if (!hadWarehouseAccess) {
  for (const u of db.query("SELECT username FROM users").all())
    for (const w of WAREHOUSES) db.run("INSERT OR IGNORE INTO user_warehouses (username, warehouse) VALUES (?,?)", [u.username, w]);
}

// ---- rate limit ----
const rateMap = new Map();
function rateLimit(ip, limit = 30, windowMs = 60000) {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now > entry.reset) {
    rateMap.set(ip, { count: 1, reset: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

// ---- sessions ----
const sessions = new Map();
function createSession(username) {
  const token = randomBytes(24).toString("hex");
  const csrf = randomBytes(16).toString("hex");
  sessions.set(token, { username, csrf, created: Date.now() });
  return { token, csrf };
}
function getSession(req) {
  const cookie = req.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|; )sid=([^;]+)/);
  if (!m) return null;
  const token = m[1];
  const s = sessions.get(token);
  if (!s) return null;
  const u = db.query("SELECT username, role, active FROM users WHERE username = ?").get(s.username);
  if (!u || !u.active) { sessions.delete(token); return null; }
  return { token, ...s, role: u.role };
}
function destroySession(token) {
  sessions.delete(token);
}

// ---- helpers ----
function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function redirect(path, extraHeaders = {}) {
  return new Response(null, { status: 302, headers: { Location: path, ...extraHeaders } });
}
function html(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...headers } });
}

const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;600;800&family=Amiri:wght@700&display=swap');
:root { --font-family:'Vazirmatn',Tahoma,sans-serif; --color-background:#0b3d2e; --color-card-bg:#fffdf6; --color-card-border:#c9a24a; --color-header:#0b3d2e; --color-label:#1f4d3c; --color-input-border:#d9c38c; --color-input-text:#2b2b2b; --color-focus-border:#c9a24a; --color-submit-btn-bg:#0f5132; --color-submit-btn-text:#f8e7b0; --color-required:#b8860b; --color-error:#9b1c1c; --color-link:#8a6d1f; --border-radius-card:18px; --border-radius-input:10px; --container-width:480px; --submit-btn-height:52px; }
html,body{direction:rtl;text-align:right;margin:0;padding:0;font-family:var(--font-family);}
body{min-height:100vh;background-color:#0b3d2e;background-image:radial-gradient(circle at 25% 25%,rgba(201,162,74,0.18) 2px,transparent 3px),radial-gradient(circle at 75% 75%,rgba(201,162,74,0.18) 2px,transparent 3px),repeating-linear-gradient(45deg,rgba(201,162,74,0.06) 0 2px,transparent 2px 28px),repeating-linear-gradient(-45deg,rgba(201,162,74,0.06) 0 2px,transparent 2px 28px),linear-gradient(180deg,#0b3d2e 0%,#062319 100%);background-size:56px 56px,56px 56px,auto,auto,auto;background-attachment:fixed;padding:40px 16px;box-sizing:border-box;}
.card{max-width:900px;margin:0 auto;background:#fffdf6;border:2px solid #c9a24a;outline:1px solid rgba(201,162,74,0.5);outline-offset:5px;border-radius:18px;box-shadow:0 12px 40px rgba(0,0,0,0.35);padding:28px 24px;color:#1f4d3c;}
.bismillah{text-align:center;font-family:'Amiri',serif;font-size:22px;color:#b8860b;padding-bottom:12px;margin-bottom:16px;border-bottom:1px dashed #c9a24a;}
h1{text-align:center;font-weight:800;font-size:24px;margin:8px 0 18px;}
.ok h1{color:#0f5132;} .err h1{color:#9b1c1c;}
label{color:#1f4d3c;display:block;direction:rtl;text-align:right;width:100%;margin-top:10px;}
input,select{direction:rtl;text-align:right;background-color:#fffaf0;width:100%;padding:10px;border:1px solid #d9c38c;border-radius:10px;font-size:15px;box-sizing:border-box;margin-top:4px;}
.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #efe3c2;font-size:15px;}
.row b{color:#0b3d2e;}
.reasons{background:#fff5f5;border:1px solid #e8b4b4;border-radius:10px;padding:12px 16px;margin:14px 0;}
.reasons ul{margin:6px 0 0;padding-right:20px;color:#9b1c1c;}
.note{font-size:14px;color:#6b5a2e;text-align:center;margin-top:18px;}
.btn{display:inline-block;text-align:center;margin-top:10px;padding:10px 16px;border-radius:10px;background:linear-gradient(180deg,#146c43 0%,#0f5132 100%);border:1px solid #c9a24a;color:#f8e7b0;font-weight:600;text-decoration:none;border:none;cursor:pointer;font-size:15px;}
table{width:100%;border-collapse:collapse;margin-top:12px;}
th,td{border:1px solid #d9c38c;padding:6px;font-size:13px;text-align:right;}
th{background:#f3e7c6;}
.low{background:#ffe0e0;}
.nav{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px;}
`;

function page(body, session) {
  const nav = session ? `<div class="nav">
    ${can(session, "submit") ? `<a class="btn" href="/">فرم</a>` : ""}
    <a class="btn" href="/history">تاریخچه</a>
    <a class="btn" href="/stock">موجودی</a>
    <a class="btn" href="/quotas">سهمیه</a>
    <a class="btn" href="/export.csv">خروجی CSV</a>
    ${can(session, "users") ? `<a class="btn" href="/users">کاربران</a>` : ""}
    <a class="btn" href="/logout">خروج</a>
  </div>` : "";
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>انبار</title><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0b3d2e"><style>${CSS}</style></head><body>${nav}${body}<script>if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js');}</script></body></html>`;
}

function loginPage(err) {
  return page(`<div class="card"><div class="bismillah">بِسْمِ اللّهِ الرَّحْمنِ الرَّحیم</div><h1>ورود</h1>${err ? `<div class="reasons">${esc(err)}</div>` : ""}
  <form method="POST" action="/login">
    <label>نام کاربری <input type="text" name="username" required></label>
    <label>رمز عبور <input type="password" name="password" required></label>
    <button class="btn" type="submit">ورود</button>
  </form></div>`, null);
}

// ---- business helpers ----
function getStock(warehouse) {
  return db.query("SELECT * FROM warehouse_stock WHERE warehouse = ?").all(warehouse);
}
function getQuota(code) {
  return db.query("SELECT * FROM mokab_quotas WHERE code = ?").get(code);
}
function computeRequest({ op, warehouse, code, manager, receiver, fields }) {
  // fields: {ice, gasoil, flour} raw strings or null
  const errors = [];
  const isIn = op === "ورود کالا";
  const isAdjust = op === "اصلاح موجودی";
  const isOut = op === "خروج کالا";
  if (!OPS.includes(op)) errors.push("نوع عملیات نامعتبر است.");
  if (!receiver) errors.push("دریافت کننده الزامی است.");
  if (!code) errors.push("کد موکب الزامی است.");
  if (!MANAGERS.includes(manager)) errors.push("مسئول انبار نامعتبر است.");
  if (!db.query("SELECT 1 FROM warehouses WHERE name = ?").get(warehouse)) errors.push("نام انبار نامعتبر است.");
  const q = getQuota(code) || {};
  const found = Boolean(q.code);
  const stockRows = getStock(warehouse);
  const stockByItem = Object.fromEntries(stockRows.map(r => [r.item, r]));
  const items = ITEMS.map(it => ({
    name: it.name, unit: it.unit, field: it.field,
    raw: fields[it.field],
    max: Number(q[it.quota] || 0),
  }));
  if (isOut && !found) errors.push("کد موکب " + code + " در فهرست سهمیه موکب‌ها یافت نشد.");
  const updates = [];
  const qtys = {};
  let summaryHtml = "";
  for (const it of items) {
    const raw = it.raw;
    qtys[it.field] = raw === null || raw === undefined || raw === "" ? null : Number(raw);
    if (raw === null || raw === undefined || raw === "") continue;
    const amount = Number(raw);
    if (amount === 0 && !isAdjust) continue;
    const row = stockByItem[it.name];
    if (!row) { errors.push("ردیف موجودی " + it.name + " برای انبار " + warehouse + " تعریف نشده است"); continue; }
    const before = Number(row.quantity) || 0;
    let after;
    if (isIn) after = before + amount;
    else if (isAdjust) after = amount;
    else {
      if (found && amount > it.max) errors.push(it.name + ": درخواستی " + amount + " ، سقف مجاز " + it.max + " " + it.unit);
      if (amount > before) errors.push(it.name + ": موجودی انبار " + warehouse + " کافی نیست (موجودی " + before + " " + it.unit + ")");
      after = before - amount;
    }
    updates.push({ warehouse, item: it.name, unit: it.unit, before, amount, after });
    summaryHtml += `<div class="row"><b>${esc(it.name)}</b><span>${esc(before)} ← ${esc(after)} ${esc(it.unit)}</span></div>`;
  }
  if (updates.length === 0 && errors.length === 0) errors.push("حداقل یک مقدار را وارد کنید.");
  return { ok: errors.length === 0, errors, updates, qtys, summaryHtml };
}
function applyUpdates(updates) {
  const updStmt = db.prepare("UPDATE warehouse_stock SET quantity = ?, updated_at = datetime('now') WHERE warehouse = ? AND item = ?");
  for (const u of updates) updStmt.run(u.after, u.warehouse, u.item);
}
function insertLog({ op, warehouse, code, manager, receiver, qtys }) {
  db.run("INSERT INTO request_log (operation_type, warehouse, mokab_code, receiver, manager_name, ice_qty, gasoil_qty, flour_qty) VALUES (?,?,?,?,?,?,?,?)",
    [op, warehouse, code, receiver, manager, qtys.ice, qtys.gasoil, qtys.flour]);
}
function processRequest(args) {
  const r = computeRequest(args);
  if (!r.ok) return { ok: false, errors: r.errors };
  db.transaction(() => {
    applyUpdates(r.updates);
    insertLog({ op: args.op, warehouse: args.warehouse, code: args.code, manager: args.manager, receiver: args.receiver, qtys: r.qtys });
  })();
  return { ok: true, summaryHtml: r.summaryHtml, code: args.code, op: args.op, warehouse: args.warehouse };
}
function revertStock(reqRow) {
  // revert stock effects for in/out; adjust cannot be reverted precisely
  const op = reqRow.operation_type;
  const isIn = op === "ورود کالا";
  const isOut = op === "خروج کالا";
  const qtyByField = { ice: reqRow.ice_qty, gasoil: reqRow.gasoil_qty, flour: reqRow.flour_qty };
  const items = ITEMS.map(it => ({ name: it.name, qty: qtyByField[it.field] }));
  for (const it of items) {
    if (it.qty === null || it.qty === undefined) continue;
    const amt = Number(it.qty);
    if (amt === 0) continue;
    const row = db.query("SELECT quantity FROM warehouse_stock WHERE warehouse = ? AND item = ?").get(reqRow.warehouse, it.name);
    if (!row) continue;
    let newQty = Number(row.quantity);
    if (isIn) newQty -= amt;
    else if (isOut) newQty += amt;
    else continue; // adjust: skip
    db.run("UPDATE warehouse_stock SET quantity = ?, updated_at = datetime('now') WHERE warehouse = ? AND item = ?", [newQty, reqRow.warehouse, it.name]);
  }
}
function revertRequest(reqRow) {
  db.transaction(() => revertStock(reqRow))();
}

// ---- form builders ----
function formPage(session, csrf) {
  const whs = warehousesFor(session);
  if (whs.length === 0) return page(`<div class="card"><h1>فرم ثبت درخواست انبار</h1><div class="reasons">برای حساب شما هیچ انباری تعیین نشده است. با مدیر تماس بگیرید.</div></div>`, session);
  return page(`<div class="card">
    <div class="bismillah">بِسْمِ اللّهِ الرَّحْمنِ الرَّحیم</div>
    <h1>فرم ثبت درخواست انبار</h1>
    <form method="POST" action="/submit">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <label>نوع عملیات
        <select name="operation" required>
          ${OPS.map(o=>`<option value="${esc(o)}">${esc(o)}</option>`).join("")}
        </select>
      </label>
      <label>کد موکب <input type="number" name="mokab_code" required></label>
      <label>نام انبار
        <select name="warehouse" required>
          ${whs.map(w=>`<option value="${esc(w)}">${esc(w)}</option>`).join("")}
        </select>
      </label>
      <label>مسئول انبار
        <select name="manager" required>
          ${MANAGERS.map(m=>`<option>${esc(m)}</option>`).join("")}
        </select>
      </label>
      <label>دریافت کننده <input type="text" name="receiver" required></label>
      ${ITEMS.map(it=>`<label>مقدار ${esc(it.name)} (${esc(it.unit)}) <input type="number" name="${esc(it.field)}" min="0"></label>`).join("\n      ")}
      <button class="btn" type="submit">ثبت درخواست</button>
    </form>
  </div>`, session);
}

function successPage(result, session) {
  return page(`<div class="card ok">
    <div class="bismillah">بِسْمِ اللّهِ الرَّحْمنِ الرَّحیم</div>
    <h1>عملیات با موفقیت ثبت شد</h1>
    <div class="row"><b>کد موکب</b><span>${esc(result.code)}</span></div>
    <div class="row"><b>نوع عملیات</b><span>${esc(result.op)}</span></div>
    <div class="row"><b>انبار</b><span>${esc(result.warehouse)}</span></div>
    ${result.summaryHtml}
    <p class="note">از همکاری شما سپاسگزاریم.</p>
    <a class="btn" href="/">ثبت درخواست جدید</a>
    <a class="btn" href="/history">تاریخچه</a>
  </div>`, session);
}

function errorPage(code, errors, session) {
  return page(`<div class="card err">
    <div class="bismillah">بِسْمِ اللّهِ الرَّحْمنِ الرَّحیم</div>
    <h1>درخواست ثبت نشد</h1>
    <div class="row"><b>کد موکب</b><span>${esc(code)}</span></div>
    <div class="reasons"><b>دلیل خطا:</b><ul>${errors.map(e=>`<li>${esc(e)}</li>`).join("")}</ul></div>
    <p class="note">لطفاً مقادیر را اصلاح کرده و دوباره فرم را ارسال کنید.</p>
    <a class="btn" href="/">بازگشت به فرم</a>
  </div>`, session);
}

function historyPage(session, rows, q, from, to) {
  const trs = rows.map(r => `<tr>
    <td>${r.id}</td>
    <td>${esc(r.submitted_at)}</td>
    <td>${esc(r.operation_type)}</td>
    <td>${esc(r.warehouse)}</td>
    <td>${esc(r.mokab_code)}</td>
    <td>${esc(r.receiver)}</td>
    <td>${esc(r.ice_qty ?? "")}</td>
    <td>${esc(r.gasoil_qty ?? "")}</td>
    <td>${esc(r.flour_qty ?? "")}</td>
    <td><a href="/request/${r.id}">جزئیات</a> | <a href="/request/${r.id}/print">چاپ</a></td>
  </tr>`).join("");
  return page(`<div class="card">
    <h1>تاریخچه درخواست‌ها</h1>
    <form method="GET" action="/history">
      <label>جستجو <input type="text" name="q" value="${esc(q)}"></label>
      <label>از تاریخ <input type="text" name="from" value="${esc(from)}" placeholder="2026-01-01"></label>
      <label>تا تاریخ <input type="text" name="to" value="${esc(to)}" placeholder="2026-12-31"></label>
      <button class="btn" type="submit">فیلتر</button>
    </form>
    <table><thead><tr><th>شناسه</th><th>تاریخ</th><th>عملیات</th><th>انبار</th><th>کد موکب</th><th>دریافت‌کننده</th><th>یخ</th><th>گازوئیل</th><th>آرد</th><th>عملیات</th></tr></thead><tbody>${trs}</tbody></table>
  </div>`, session);
}

function stockPage(session) {
  const whs = warehousesFor(session);
  const rows = db.query(`SELECT * FROM warehouse_stock WHERE warehouse ${inClause(whs)} ORDER BY warehouse, item`).all(...whs);
  const trs = rows.map(r => {
    const low = Number(r.quantity) < Number(r.min_qty);
    return `<tr class="${low ? "low" : ""}">
      <td>${esc(r.warehouse)}</td><td>${esc(r.item)}</td><td>${esc(r.quantity)}</td><td>${esc(r.unit)}</td><td>${esc(r.min_qty)}</td><td>${low ? "کمبود" : "OK"}</td>
    </tr>`;
  }).join("");
  return page(`<div class="card">
    <h1>موجودی انبار</h1>
    <table><thead><tr><th>انبار</th><th>کالا</th><th>موجودی</th><th>واحد</th><th>حداقل</th><th>وضعیت</th></tr></thead><tbody>${trs}</tbody></table>
  </div>`, session);
}

function quotasPage(session) {
  const admin = can(session, "quotas");
  const rows = db.query("SELECT * FROM mokab_quotas ORDER BY code").all();
  const trs = rows.map(r => `<tr>
    <td>${esc(r.code)}</td>
    <td>${admin ? `<input type="number" name="ice_${esc(r.code)}" value="${esc(r.ice_quota)}">` : esc(r.ice_quota)}</td>
    <td>${admin ? `<input type="number" name="gasoil_${esc(r.code)}" value="${esc(r.gasoil_quota)}">` : esc(r.gasoil_quota)}</td>
    <td>${admin ? `<input type="number" name="flour_${esc(r.code)}" value="${esc(r.flour_quota)}">` : esc(r.flour_quota)}</td>
  </tr>`).join("");
  const editForms = admin ? `
    <form method="POST" action="/quotas">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <table><thead><tr><th>کد موکب</th><th>یخ</th><th>گازوئیل</th><th>آرد</th></tr></thead><tbody>${trs}</tbody></table>
      <button class="btn" type="submit">ذخیره</button>
    </form>
    <h2>بارگذاری از فایل Excel</h2>
    <form method="POST" action="/quotas/upload" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <label>فایل Excel <input type="file" name="file" accept=".xlsx,.xls,.csv" required></label>
      <button class="btn" type="submit">بارگذاری</button>
    </form>
    <p class="note">ستون‌ها: کد موکب، یخ، گازوئیل، آرد (یا code, ice, gasoil, flour)</p>
    <h2>افزودن سهمیه جدید</h2>
    <form method="POST" action="/quotas/add">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <label>کد موکب <input type="text" name="code" required></label>
      <label>یخ <input type="number" name="ice" value="0"></label>
      <label>گازوئیل <input type="number" name="gasoil" value="0"></label>
      <label>آرد <input type="number" name="flour" value="0"></label>
      <button class="btn" type="submit">افزودن</button>
    </form>` : `
    <table><thead><tr><th>کد موکب</th><th>یخ</th><th>گازوئیل</th><th>آرد</th></tr></thead><tbody>${trs}</tbody></table>`;
  return page(`<div class="card">
    <h1>${admin ? "مدیریت سهمیه موکب‌ها" : "سهمیه موکب‌ها"}</h1>
    ${editForms}
  </div>`, session);
}

function usersPage(session, err) {
  const users = db.query("SELECT username, role, active FROM users ORDER BY username").all();
  const allWhs = db.query("SELECT name FROM warehouses ORDER BY name").all().map(r => r.name);
  const assigned = {};
  for (const r of db.query("SELECT username, warehouse FROM user_warehouses").all()) (assigned[r.username] ||= new Set()).add(r.warehouse);
  const csrf = esc(session.csrf);
  const hidden = (u) => `<input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="username" value="${esc(u)}">`;
  const boxes = (selected) => allWhs.map(w => `<label style="display:inline-flex;align-items:center;gap:4px;width:auto;margin:0;font-size:13px"><input type="checkbox" name="warehouses" value="${esc(w)}" style="width:auto;margin:0" ${selected.includes(w) ? "checked" : ""}> ${esc(w)}</label>`).join("");
  const rows = users.map(u => `<div style="border:1px solid #d9c38c;border-radius:12px;padding:10px 12px;margin-top:10px">
    <div class="row" style="border-bottom:none;padding:0 0 6px"><b>${esc(u.username)}${u.username === session.username ? " (شما)" : ""}</b><span>${u.active ? "فعال" : "غیرفعال"}</span></div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
      <form method="POST" action="/users/update" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0">
        ${hidden(u.username)}
        <select name="role" style="margin:0;width:auto">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === u.role ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>
        <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:4px"><span style="font-size:13px">انبارها:</span>${boxes([...assigned[u.username] || []])}</div>
        <button class="btn" style="margin:0" type="submit">ذخیره نقش و انبارها</button>
      </form>
      <form method="POST" action="/users/password" style="display:flex;gap:6px;align-items:center;margin:0">
        ${hidden(u.username)}
        <input type="password" name="password" placeholder="رمز جدید" required style="margin:0;width:140px">
        <button class="btn" style="margin:0" type="submit">تغییر رمز</button>
      </form>
      <form method="POST" action="/users/toggle" style="margin:0">
        ${hidden(u.username)}
        <button class="btn" style="margin:0" type="submit">${u.active ? "غیرفعال کردن" : "فعال کردن"}</button>
      </form>
      <form method="POST" action="/users/delete" style="margin:0" onsubmit="return confirm('کاربر حذف شود؟')">
        ${hidden(u.username)}
        <button class="btn" style="margin:0" type="submit">حذف</button>
      </form>
    </div>
  </div>`).join("");
  return page(`<div class="card">
    <h1>مدیریت کاربران و نوع دسترسی</h1>
    ${err ? `<div class="reasons">${esc(err)}</div>` : ""}
    ${rows}
    <h2>افزودن کاربر جدید</h2>
    <form method="POST" action="/users/add">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>نام کاربری <input type="text" name="username" required></label>
      <label>رمز عبور <input type="password" name="password" required></label>
      <label>نوع دسترسی
        <select name="role">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select>
      </label>
      <label>دسترسی به انبارها</label>
      <div style="display:flex;flex-wrap:wrap;gap:8px">${boxes(allWhs)}</div>
      <button class="btn" type="submit">افزودن کاربر</button>
    </form>
    <p class="note">مدیر: همه امکانات و همه انبارها | اپراتور: ثبت، ویرایش و حذف درخواست | مشاهده‌گر: فقط مشاهده</p>
  </div>`, session);
}

function requestDetailPage(session, r) {
  return page(`<div class="card">
    <h1>جزئیات درخواست #${r.id}</h1>
    <div class="row"><b>تاریخ</b><span>${esc(r.submitted_at)}</span></div>
    <div class="row"><b>عملیات</b><span>${esc(r.operation_type)}</span></div>
    <div class="row"><b>انبار</b><span>${esc(r.warehouse)}</span></div>
    <div class="row"><b>کد موکب</b><span>${esc(r.mokab_code)}</span></div>
    <div class="row"><b>دریافت‌کننده</b><span>${esc(r.receiver)}</span></div>
    <div class="row"><b>مسئول</b><span>${esc(r.manager_name)}</span></div>
    <div class="row"><b>یخ</b><span>${esc(r.ice_qty ?? "")}</span></div>
    <div class="row"><b>گازوئیل</b><span>${esc(r.gasoil_qty ?? "")}</span></div>
    <div class="row"><b>آرد</b><span>${esc(r.flour_qty ?? "")}</span></div>
    ${can(session, "edit") ? `<a class="btn" href="/request/${r.id}/edit">ویرایش</a>` : ""}
    <a class="btn" href="/request/${r.id}/print">چاپ</a>
    ${can(session, "edit") ? `<form method="POST" action="/request/${r.id}/delete" style="display:inline">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <button class="btn" type="submit" onclick="return confirm('حذف شود؟')">حذف</button>
    </form>` : ""}
  </div>`, session);
}

function editPage(session, r) {
  return page(`<div class="card">
    <h1>ویرایش درخواست #${r.id}</h1>
    <form method="POST" action="/request/${r.id}/edit">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <label>نوع عملیات
        <select name="operation" required>
          ${OPS.map(o=>`<option value="${esc(o)}" ${o===r.operation_type?"selected":""}>${esc(o)}</option>`).join("")}
        </select>
      </label>
      <label>کد موکب <input type="number" name="mokab_code" value="${esc(r.mokab_code)}" required></label>
      <label>انبار
        <select name="warehouse" required>
          ${warehousesFor(session).map(w=>`<option ${w===r.warehouse?"selected":""} value="${esc(w)}">${esc(w)}</option>`).join("")}
        </select>
      </label>
      <label>مسئول
        <select name="manager" required>
          ${MANAGERS.map(m=>`<option ${m===r.manager_name?"selected":""}>${esc(m)}</option>`).join("")}
        </select>
      </label>
      <label>دریافت‌کننده <input type="text" name="receiver" value="${esc(r.receiver)}" required></label>
      ${ITEMS.map(it=>{
        const v = it.field==="ice"?r.ice_qty:it.field==="gasoil"?r.gasoil_qty:r.flour_qty;
        return `<label>مقدار ${esc(it.name)} (${esc(it.unit)}) <input type="number" name="${esc(it.field)}" value="${esc(v ?? "")}" min="0"></label>`;
      }).join("\n      ")}
      <button class="btn" type="submit">ذخیره</button>
    </form>
  </div>`, session);
}

function printPage(r) {
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>رسید #${r.id}</title><style>body{font-family:Tahoma;direction:rtl;padding:20px;} table{border-collapse:collapse;width:100%;} td,th{border:1px solid #000;padding:6px;} @media print{.noprint{display:none;}}</style></head><body>
  <h2>رسید درخواست انبار #${r.id}</h2>
  <table>
    <tr><th>تاریخ</th><td>${esc(r.submitted_at)}</td></tr>
    <tr><th>عملیات</th><td>${esc(r.operation_type)}</td></tr>
    <tr><th>انبار</th><td>${esc(r.warehouse)}</td></tr>
    <tr><th>کد موکب</th><td>${esc(r.mokab_code)}</td></tr>
    <tr><th>دریافت‌کننده</th><td>${esc(r.receiver)}</td></tr>
    <tr><th>مسئول</th><td>${esc(r.manager_name)}</td></tr>
    <tr><th>یخ (قالب)</th><td>${esc(r.ice_qty ?? "")}</td></tr>
    <tr><th>گازوئیل (لیتر)</th><td>${esc(r.gasoil_qty ?? "")}</td></tr>
    <tr><th>آرد (گونی)</th><td>${esc(r.flour_qty ?? "")}</td></tr>
  </table>
  <button class="noprint" onclick="window.print()">چاپ</button>
  </body></html>`;
}

// ---- handler ----
export async function handle(req) {
  const url = new URL(req.url);
  const ip = req.headers.get("x-forwarded-for") || "local";
  // static
  if (req.method === "GET") {
    if (url.pathname === "/manifest.webmanifest") return new Response(Bun.file(`${import.meta.dir}/manifest.webmanifest`), { headers: { "Content-Type": "application/manifest+json" } });
    if (url.pathname === "/sw.js") return new Response(Bun.file(`${import.meta.dir}/sw.js`), { headers: { "Content-Type": "application/javascript" } });
    if (url.pathname === "/icon.png") return new Response(Bun.file(`${import.meta.dir}/icon.png`), { headers: { "Content-Type": "image/png" } });
  }

  const session = getSession(req);

  // auth routes
  if (url.pathname === "/login") {
    if (req.method === "GET") return html(loginPage(null));
    if (req.method === "POST") {
      if (!rateLimit(ip, 10)) return html(loginPage("تلاش‌های زیاد. کمی صبر کنید."), 429);
      const form = await req.formData();
      const u = String(form.get("username") || "");
      const p = String(form.get("password") || "");
      const user = db.query("SELECT * FROM users WHERE username = ?").get(u);
      if (user && user.active && Bun.password.verifySync(p, user.password_hash)) {
        const s = createSession(user.username);
        return redirect("/", { "Set-Cookie": `sid=${s.token}; Path=/; HttpOnly; SameSite=Lax` });
      }
      return html(loginPage("نام کاربری یا رمز عبور اشتباه است."), 401);
    }
  }
  if (url.pathname === "/logout") {
    const s = getSession(req);
    if (s) destroySession(s.token);
    return redirect("/login", { "Set-Cookie": "sid=; Path=/; Max-Age=0" });
  }

  // protect all other routes
  if (!session) return redirect("/login");

  // CSRF check for POST
  function csrfOk(form) {
    const t = form.get("_csrf");
    return t && t === session.csrf;
  }
  const forbidden = () => html(errorPage("-", ["دسترسی ندارید."], session), 403);

  // home form
  if (req.method === "GET" && url.pathname === "/") {
    if (!can(session, "submit")) return redirect("/history");
    return html(formPage(session, session.csrf));
  }
  if (req.method === "POST" && url.pathname === "/submit") {
    if (!can(session, "submit")) return forbidden();
    if (!rateLimit(ip, 30)) return html(errorPage("-", ["تلاش‌های زیاد. کمی صبر کنید."], session), 429);
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const op = String(form.get("operation") || "");
    const warehouse = String(form.get("warehouse") || "");
    const code = String(form.get("mokab_code") || "");
    const manager = String(form.get("manager") || "");
    const receiver = String(form.get("receiver") || "");
    // validation
    const vErrs = [];
    if (!OPS.includes(op)) vErrs.push("نوع عملیات نامعتبر است.");
    if (!receiver) vErrs.push("دریافت کننده الزامی است.");
    if (!code) vErrs.push("کد موکب الزامی است.");
    if (!MANAGERS.includes(manager)) vErrs.push("مسئول انبار نامعتبر است.");
    if (!db.query("SELECT 1 FROM warehouses WHERE name = ?").get(warehouse)) vErrs.push("نام انبار نامعتبر است.");
    else if (!canWarehouse(session, warehouse)) vErrs.push("به این انبار دسترسی ندارید.");
    for (const it of ITEMS) {
      const raw = form.get(it.field);
      if (raw !== null && raw !== undefined && raw !== "") {
        const n = Number(raw);
        if (isNaN(n) || n < 0) vErrs.push(it.name + ": مقدار نامعتبر است.");
      }
    }
    if (vErrs.length) return html(errorPage(code || "-", vErrs, session), 400);
    const fields = {};
    for (const it of ITEMS) fields[it.field] = form.get(it.field);
    const result = processRequest({ op, warehouse, code, manager, receiver, fields });
    if (!result.ok) return html(errorPage(code, result.errors, session), 400);
    return html(successPage(result, session));
  }

  // history
  if (req.method === "GET" && url.pathname === "/history") {
    const q = url.searchParams.get("q") || "";
    const from = url.searchParams.get("from") || "";
    const to = url.searchParams.get("to") || "";
    const whs = warehousesFor(session);
    let sql = `SELECT * FROM request_log WHERE warehouse ${inClause(whs)}`;
    const params = [...whs];
    if (q) { sql += " AND (mokab_code LIKE ? OR receiver LIKE ? OR warehouse LIKE ? OR operation_type LIKE ?)"; const like = `%${q}%`; params.push(like, like, like, like); }
    if (from) { sql += " AND submitted_at >= ?"; params.push(from); }
    if (to) { sql += " AND submitted_at <= ?"; params.push(to + " 23:59:59"); }
    sql += " ORDER BY id DESC LIMIT 200";
    const rows = db.query(sql).all(...params);
    return html(historyPage(session, rows, q, from, to));
  }

  // export csv
  if (req.method === "GET" && url.pathname === "/export.csv") {
    const whs = warehousesFor(session);
    const rows = db.query(`SELECT * FROM request_log WHERE warehouse ${inClause(whs)} ORDER BY id`).all(...whs);
    const header = "id,submitted_at,operation_type,warehouse,mokab_code,receiver,manager_name,ice_qty,gasoil_qty,flour_qty\n";
    const body = rows.map(r => [r.id, r.submitted_at, r.operation_type, r.warehouse, r.mokab_code, r.receiver, r.manager_name, r.ice_qty, r.gasoil_qty, r.flour_qty].map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
    return new Response(header + body + "\n", { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": "attachment; filename=requests.csv" } });
  }

  // stock dashboard
  if (req.method === "GET" && url.pathname === "/stock") {
    return html(stockPage(session));
  }

  // quotas management
  if (req.method === "GET" && url.pathname === "/quotas") {
    return html(quotasPage(session));
  }
  if (req.method === "POST" && url.pathname === "/quotas") {
    if (!can(session, "quotas")) return forbidden();
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const codes = db.query("SELECT code FROM mokab_quotas").all().map(r => r.code);
    db.transaction(() => {
      for (const code of codes) {
        const ice = Number(form.get(`ice_${code}`) || 0);
        const gasoil = Number(form.get(`gasoil_${code}`) || 0);
        const flour = Number(form.get(`flour_${code}`) || 0);
        db.run("UPDATE mokab_quotas SET ice_quota=?, gasoil_quota=?, flour_quota=? WHERE code=?", [ice, gasoil, flour, code]);
      }
    })();
    return redirect("/quotas");
  }
  if (req.method === "POST" && url.pathname === "/quotas/upload") {
    if (!can(session, "quotas")) return forbidden();
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const file = form.get("file");
    if (!file || typeof file === "string") return html(errorPage("-", ["فایلی انتخاب نشده است."], session), 400);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
      let count = 0;
      db.transaction(() => {
        for (const r of rows) {
          const code = String(r["کد موکب"] ?? r.code ?? r.Code ?? "").trim();
          if (!code) continue;
          const ice = Number(r["یخ"] ?? r.ice ?? r.Ice ?? 0);
          const gasoil = Number(r["گازوئیل"] ?? r.gasoil ?? r.Gasoil ?? 0);
          const flour = Number(r["آرد"] ?? r.flour ?? r.Flour ?? 0);
          db.run("INSERT OR REPLACE INTO mokab_quotas (code, ice_quota, gasoil_quota, flour_quota) VALUES (?,?,?,?)",
            [code, isNaN(ice) ? 0 : ice, isNaN(gasoil) ? 0 : gasoil, isNaN(flour) ? 0 : flour]);
          count++;
        }
      })();
      if (count === 0) return html(errorPage("-", ["فایل معتبر نیست یا ستون‌ها اشتباه است."], session), 400);
      return redirect("/quotas");
    } catch (e) {
      return html(errorPage("-", ["خطا در خواندن فایل: " + e.message], session), 400);
    }
  }
  if (req.method === "POST" && url.pathname === "/quotas/add") {
    if (!can(session, "quotas")) return forbidden();
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const code = String(form.get("code") || "").trim();
    if (!code) return html(errorPage("-", ["کد موکب الزامی است."], session), 400);
    if (code.length > 50 || /[^\w\s\-]/.test(code)) return html(errorPage("-", ["کد موکب نامعتبر است."], session), 400);
    if (db.query("SELECT 1 FROM mokab_quotas WHERE code = ?").get(code)) return html(errorPage("-", ["کد موکب تکراری است."], session), 400);
    const ice = Number(form.get("ice") || 0);
    const gasoil = Number(form.get("gasoil") || 0);
    const flour = Number(form.get("flour") || 0);
    if ([ice, gasoil, flour].some(n => isNaN(n) || n < 0)) return html(errorPage("-", ["مقادیر باید عدد نامنفی باشند."], session), 400);
    db.run("INSERT INTO mokab_quotas (code, ice_quota, gasoil_quota, flour_quota) VALUES (?,?,?,?)", [code, ice, gasoil, flour]);
    return redirect("/quotas");
  }

  // users management (admin only)
  if (url.pathname === "/users" || url.pathname.startsWith("/users/")) {
    if (!can(session, "users")) return forbidden();
    if (req.method === "GET" && url.pathname === "/users") return html(usersPage(session, null));
    if (req.method === "POST") {
      const form = await req.formData();
      if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
      const username = String(form.get("username") || "").trim();
      const fail = (msg, status = 400) => html(usersPage(session, msg), status);
      const allWhs = db.query("SELECT name FROM warehouses").all().map(r => r.name);
      const selectedWhs = form.getAll("warehouses").map(String).filter(w => allWhs.includes(w));
      const saveWarehouses = (user) => {
        db.run("DELETE FROM user_warehouses WHERE username = ?", [user]);
        for (const w of selectedWhs) db.run("INSERT OR IGNORE INTO user_warehouses (username, warehouse) VALUES (?,?)", [user, w]);
      };
      if (url.pathname === "/users/add") {
        const password = String(form.get("password") || "");
        const role = String(form.get("role") || "");
        if (!/^\S{3,30}$/.test(username)) return fail("نام کاربری باید ۳ تا ۳۰ کاراکتر و بدون فاصله باشد.");
        if (password.length < 4) return fail("رمز عبور باید حداقل ۴ کاراکتر باشد.");
        if (!ROLES[role]) return fail("نوع دسترسی نامعتبر است.");
        if (db.query("SELECT 1 FROM users WHERE username = ?").get(username)) return fail("این نام کاربری قبلا ثبت شده است.");
        db.transaction(() => {
          db.run("INSERT INTO users (username, password_hash, role, active) VALUES (?,?,?,1)", [username, Bun.password.hashSync(password), role]);
          saveWarehouses(username);
        })();
        return redirect("/users");
      }
      const target = db.query("SELECT * FROM users WHERE username = ?").get(username);
      if (!target) return fail("کاربر یافت نشد.", 404);
      if (url.pathname === "/users/update") {
        const role = String(form.get("role") || "");
        if (!ROLES[role]) return fail("نوع دسترسی نامعتبر است.");
        if (target.username === session.username) return fail("نقش خودتان را نمی‌توانید تغییر دهید.");
        db.transaction(() => {
          db.run("UPDATE users SET role = ? WHERE username = ?", [role, target.username]);
          saveWarehouses(target.username);
        })();
        return redirect("/users");
      }
      if (url.pathname === "/users/password") {
        const password = String(form.get("password") || "");
        if (password.length < 4) return fail("رمز عبور باید حداقل ۴ کاراکتر باشد.");
        db.run("UPDATE users SET password_hash = ? WHERE username = ?", [Bun.password.hashSync(password), target.username]);
        return redirect("/users");
      }
      if (url.pathname === "/users/toggle") {
        if (target.username === session.username) return fail("وضعیت حساب خودتان را نمی‌توانید تغییر دهید.");
        db.run("UPDATE users SET active = ? WHERE username = ?", [target.active ? 0 : 1, target.username]);
        return redirect("/users");
      }
      if (url.pathname === "/users/delete") {
        if (target.username === session.username) return fail("حساب خودتان را نمی‌توانید حذف کنید.");
        db.run("DELETE FROM users WHERE username = ?", [target.username]);
        return redirect("/users");
      }
      return new Response("Not found", { status: 404 });
    }
  }

  // request detail
  const mDetail = url.pathname.match(/^\/request\/(\d+)$/);
  if (req.method === "GET" && mDetail) {
    const r = db.query("SELECT * FROM request_log WHERE id = ?").get(Number(mDetail[1]));
    if (!r) return html(errorPage("-", ["یافت نشد."], session), 404);
    if (!canWarehouse(session, r.warehouse)) return forbidden();
    return html(requestDetailPage(session, r));
  }
  // print
  const mPrint = url.pathname.match(/^\/request\/(\d+)\/print$/);
  if (req.method === "GET" && mPrint) {
    const r = db.query("SELECT * FROM request_log WHERE id = ?").get(Number(mPrint[1]));
    if (!r) return new Response("Not found", { status: 404 });
    if (!canWarehouse(session, r.warehouse)) return forbidden();
    return new Response(printPage(r), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  // edit form
  const mEdit = url.pathname.match(/^\/request\/(\d+)\/edit$/);
  if (mEdit && !can(session, "edit")) return forbidden();
  if (req.method === "GET" && mEdit) {
    const r = db.query("SELECT * FROM request_log WHERE id = ?").get(Number(mEdit[1]));
    if (!r) return html(errorPage("-", ["یافت نشد."], session), 404);
    if (!canWarehouse(session, r.warehouse)) return forbidden();
    return html(editPage(session, r));
  }
  if (req.method === "POST" && mEdit) {
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const id = Number(mEdit[1]);
    const old = db.query("SELECT * FROM request_log WHERE id = ?").get(id);
    if (!old) return html(errorPage("-", ["یافت نشد."], session), 404);
    if (!canWarehouse(session, old.warehouse)) return forbidden();
    const op = String(form.get("operation") || "");
    const warehouse = String(form.get("warehouse") || "");
    const code = String(form.get("mokab_code") || "");
    const manager = String(form.get("manager") || "");
    const receiver = String(form.get("receiver") || "");
    const fields = {};
    for (const it of ITEMS) fields[it.field] = form.get(it.field);
    if (!canWarehouse(session, warehouse)) return html(errorPage(code, ["به این انبار دسترسی ندارید."], session), 403);
    try {
      // revert old, check new, apply new and replace log row in one transaction
      db.transaction(() => {
        revertStock(old);
        const r = computeRequest({ op, warehouse, code, manager, receiver, fields });
        if (!r.ok) throw { editErrors: r.errors };
        applyUpdates(r.updates);
        insertLog({ op, warehouse, code, manager, receiver, qtys: r.qtys });
        db.run("DELETE FROM request_log WHERE id = ?", [id]);
      })();
    } catch (e) {
      if (e && e.editErrors) return html(errorPage(code, e.editErrors, session), 400);
      throw e;
    }
    return redirect("/history");
  }
  // delete
  const mDel = url.pathname.match(/^\/request\/(\d+)\/delete$/);
  if (mDel && !can(session, "edit")) return forbidden();
  if (req.method === "POST" && mDel) {
    const form = await req.formData();
    if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
    const id = Number(mDel[1]);
    const old = db.query("SELECT * FROM request_log WHERE id = ?").get(id);
    if (old && !canWarehouse(session, old.warehouse)) return forbidden();
    if (old) {
      revertRequest(old);
      db.run("DELETE FROM request_log WHERE id = ?", [id]);
    }
    return redirect("/history");
  }

  return new Response("Not found", { status: 404 });
}

if (import.meta.main) {
  Bun.serve({ port: 3000, fetch: handle });
  console.log("App running at http://localhost:3000");
}
