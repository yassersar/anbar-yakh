import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import * as XLSX from "xlsx";
const UPLOADS_DIR = `${import.meta.dir}/uploads`;
mkdirSync(UPLOADS_DIR, { recursive: true });

export function resolveDbPath(env = process.env, dir = import.meta.dir) {
  return env.DB_PATH || `${dir}/warehouse.db`;
}
const DB_PATH = resolveDbPath();
export { DB_PATH };
const db = new Database(DB_PATH);

// ---- schema ----
db.run(`CREATE TABLE IF NOT EXISTS warehouses (
  name TEXT PRIMARY KEY,
  address TEXT NOT NULL DEFAULT '',
  manager TEXT NOT NULL DEFAULT ''
)`);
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
db.run(`CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`);
db.run(`CREATE TABLE IF NOT EXISTS user_prefs (
  username TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (username, key)
)`);
const DEFAULT_HEADER = "بِسْمِ اللّهِ الرَّحْمنِ الرَّحیم";
function getSetting(key, def) {
  const r = db.query("SELECT value FROM settings WHERE key = ?").get(key);
  return r ? r.value : def;
}
function getUserPref(username, key) {
  const r = db.query("SELECT value FROM user_prefs WHERE username = ? AND key = ?").get(username, key);
  return r ? r.value : "";
}
function setUserPref(username, key, value) {
  if (!value) db.run("DELETE FROM user_prefs WHERE username = ? AND key = ?", [username, key]);
  else db.run("INSERT INTO user_prefs (username, key, value) VALUES (?,?,?) ON CONFLICT(username, key) DO UPDATE SET value = excluded.value", [username, key, value]);
}
const FONT_SIZES = { "0.9": "کوچک", "1": "متوسط", "1.1": "بزرگ", "1.25": "خیلی بزرگ", "1.4": "خیلی خیلی بزرگ" };
function bgCss(v) {
  v = String(v || "").trim();
  if (!v) return "";
  if (v.startsWith("url(") && /^url\('\/uploads\/bg-[a-f0-9]{16}\.(png|jpg|webp|gif)'\)$/.test(v)) return v;
  if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return v;
  return `url('${v.replace(/['"\\()]/g, "")}')`;
}
function themeFor(session) {
  const globalBg = getSetting("bg", "");
  const globalFont = getSetting("font_size", "1");
  const globalFx = getSetting("effects", "on");
  const userBg = session ? getUserPref(session.username, "bg") : "";
  const userFont = session ? getUserPref(session.username, "font_size") : "";
  const bg = bgCss(userBg || globalBg);
  const font = FONT_SIZES[userFont] ? userFont : (FONT_SIZES[globalFont] ? globalFont : "1");
  return { bg, font, fxOn: globalFx !== "off" };
}

// add min_qty column to existing dbs
try { db.run("ALTER TABLE warehouse_stock ADD COLUMN min_qty REAL NOT NULL DEFAULT 5"); } catch {}
// add address and manager columns to existing warehouses table
try { db.run("ALTER TABLE warehouses ADD COLUMN address TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.run("ALTER TABLE warehouses ADD COLUMN manager TEXT NOT NULL DEFAULT ''"); } catch {}

// ---- constants ----
const WAREHOUSES = ["حشمت خان", "خیابان 202", "عمود نزدیک"];
const MANAGERS = ["علی خانی", "عباس رمضان", "غلام رئیسی"];
const DEFAULT_MANAGERS = { "حشمت خان": "علی خانی", "خیابان 202": "عباس رمضان", "عمود نزدیک": "غلام رئیسی" };
function managersList() {
  const fromUsers = db.query("SELECT username AS manager FROM users").all().map(r => r.manager);
  const fromWh = db.query("SELECT DISTINCT manager FROM warehouses WHERE manager <> '' ORDER BY manager").all().map(r => r.manager);
  const list = [...new Set([...fromUsers, ...fromWh])].sort();
  return list.length ? list : MANAGERS;
}
const OPS = ["ورود کالا", "خروج کالا", "اصلاح موجودی"];
const ITEMS = [
  { name: "قالب یخ", unit: "قالب", field: "ice", quota: "ice_quota" },
  { name: "گازوئیل", unit: "لیتر", field: "gasoil", quota: "gasoil_quota" },
  { name: "آرد", unit: "گونی", field: "flour", quota: "flour_quota" },
];
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "admin123";
const ROLES = { admin: "مدیر", operator: "اپراتور", viewer: "ناظر" };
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
// seed default warehouses only on an empty database (so renames and deletions survive restarts)
if (!db.query("SELECT 1 FROM warehouses LIMIT 1").get()) {
  for (const w of WAREHOUSES) {
    db.run("INSERT OR IGNORE INTO warehouses (name, manager) VALUES (?,?)", [w, DEFAULT_MANAGERS[w] || ""]);
    for (const it of ITEMS) {
      db.run("INSERT OR IGNORE INTO warehouse_stock (warehouse, item, quantity, unit, min_qty) VALUES (?,?,?,?,5)", [w, it.name, 0, it.unit]);
    }
  }
}
for (const [w, m] of Object.entries(DEFAULT_MANAGERS)) db.run("UPDATE warehouses SET manager = ? WHERE name = ? AND (manager IS NULL OR manager = '')", [m, w]);
const allWarehouseNames = db.query("SELECT name FROM warehouses").all().map(r => r.name);
for (const w of allWarehouseNames) {
  for (const it of ITEMS) {
    db.run("INSERT OR IGNORE INTO warehouse_stock (warehouse, item, quantity, unit, min_qty) VALUES (?,?,?,?,5)", [w, it.name, 0, it.unit]);
  }
}
if (!db.query("SELECT 1 FROM users LIMIT 1").get()) {
  db.run("INSERT INTO users (username, password_hash, role, active) VALUES (?,?,?,1)", [ADMIN_USER, Bun.password.hashSync(ADMIN_PASS), "admin"]);
}
if (!hadWarehouseAccess) {
  for (const u of db.query("SELECT username FROM users").all())
    for (const w of allWarehouseNames) db.run("INSERT OR IGNORE INTO user_warehouses (username, warehouse) VALUES (?,?)", [u.username, w]);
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
.btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:160px;height:44px;padding:0 8px;margin:6px 4px 0 0;text-align:center;border-radius:10px;background:linear-gradient(180deg,#146c43 0%,#0f5132 100%);border:none;color:#f8e7b0;font-weight:600;text-decoration:none;cursor:pointer;font-size:14px;white-space:nowrap;vertical-align:middle;}
table{width:100%;border-collapse:collapse;margin-top:12px;}
th,td{border:1px solid #d9c38c;padding:6px;font-size:13px;text-align:right;}
th{background:#f3e7c6;}
.low{background:#ffe0e0;}
.nav{display:flex;gap:8px;flex-wrap:nowrap;margin-bottom:12px;overflow-x:auto;padding-bottom:4px;}
@keyframes fxin{from{opacity:0;transform:translateY(8px);}to{opacity:1;transform:none;}}
.fx-on .card{animation:fxin .25s ease;}
.fx-on .btn{transition:transform .15s ease,filter .15s ease;}
.fx-on .btn:hover{filter:brightness(1.1);transform:translateY(-1px);}
.fx-on .win-btn{transition:background .15s ease;}
.fx-off *{transition:none!important;animation:none!important;}
`;

function page(body, session) {
  const nav = session ? `<div class="nav">
    ${can(session, "submit") ? `<a class="btn" href="/">فرم</a>` : ""}
    <a class="btn" href="/history">تاریخچه</a>
    <a class="btn" href="/stock">موجودی</a>
    <a class="btn" href="/quotas">سهمیه</a>
    ${can(session, "users") ? `<a class="btn" href="/export.csv">خروجی CSV</a>` : ""}
    ${can(session, "users") ? `<a class="btn" href="/users">کاربران</a>` : ""}
    ${can(session, "users") ? `<a class="btn" href="/warehouses">نام انبار</a>` : ""}
    <a class="btn" href="/settings">تنظیمات</a>
    <a class="btn" href="/logout">خروج</a>
  </div>` : "";
  const t = themeFor(session);
  const fx = t.fxOn ? "fx-on" : "fx-off";
  const extra = `${t.bg ? `body{background-image:${t.bg};background-size:cover;background-position:center;background-attachment:fixed;}` : ""}${t.font !== "1" ? `body{zoom:${t.font};}` : ""}`;
  return `<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><title>انبار</title><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0b3d2e"><style>${CSS}</style><style>${extra}</style></head><body class="${fx}">${nav}${body}<script>if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js');}</script></body></html>`;
}

function loginPage(err) {
  return page(`<div class="card"><div class="bismillah">${esc(getSetting("header", DEFAULT_HEADER))}</div><h1>ورود</h1>${err ? `<div class="reasons">${esc(err)}</div>` : ""}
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
  if (op !== "ورود کالا") {
    if (!receiver) errors.push("دریافت کننده الزامی است.");
    if (!code) errors.push("کد موکب الزامی است.");
  }
  if (!manager || !managersList().includes(manager)) errors.push("مسئول انبار نامعتبر است.");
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
    <div class="bismillah">${esc(getSetting("header", DEFAULT_HEADER))}</div>
    <h1>فرم ثبت درخواست انبار</h1>
    <form method="POST" action="/submit">
      <input type="hidden" name="_csrf" value="${esc(csrf)}">
      <label>نوع عملیات
        <select name="operation" required onchange="syncOp(this.value)">
          ${OPS.map(o=>`<option value="${esc(o)}">${esc(o)}</option>`).join("")}
        </select>
      </label>
      <div id="f-code"><label>کد موکب <input type="number" name="mokab_code" required></label></div>
      <label>نام انبار
        <select name="warehouse" required>
          ${whs.map(w=>`<option value="${esc(w)}">${esc(w)}</option>`).join("")}
        </select>
      </label>
      <label>مسئول انبار
        <select name="manager" required>
          ${managersList().map(m=>`<option>${esc(m)}</option>`).join("")}
        </select>
      </label>
      <div id="f-receiver"><label>دریافت کننده <input type="text" name="receiver" required></label></div>
      ${ITEMS.map(it=>`<label>مقدار ${esc(it.name)} (${esc(it.unit)}) <input type="number" name="${esc(it.field)}" min="0"></label>`).join("\n      ")}
      <button class="btn" type="submit">ثبت درخواست</button>
    </form>
    <script>
      function syncOp(v) {
        var hide = v === "ورود کالا";
        ["f-code", "f-receiver"].forEach(function (id) {
          var box = document.getElementById(id);
          box.style.display = hide ? "none" : "";
          var inp = box.querySelector("input");
          inp.disabled = hide;
          inp.required = !hide;
        });
      }
      syncOp(document.querySelector('select[name=operation]').value);
    </script>
  </div>`, session);
}

function successPage(result, session) {
  return page(`<div class="card ok">
    <div class="bismillah">${esc(getSetting("header", DEFAULT_HEADER))}</div>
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
    <div class="bismillah">${esc(getSetting("header", DEFAULT_HEADER))}</div>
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
  const colors = { "قالب یخ": "#2b8fd8", "گازوئیل": "#c98a1b", "آرد": "#146c43" };
  const unitOf = Object.fromEntries(ITEMS.map(it => [it.name, it.unit]));
  const buildBars = (items, emptyText, maxOverride) => {
    if (!items.length) return `<p class="note">${emptyText}</p>`;
    const max = maxOverride || Math.max(1, ...items.map(i => Math.abs(i.value || 0)));
    return items.map(i => {
      const w = Math.min(100, Math.round((Math.abs(i.value || 0) / max) * 100));
      return `<div class="bar-row" data-label="${esc(i.label)}">
        <div class="bar-label">${esc(i.label)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${w}%;background:${i.color || "#146c43"}"></div></div>
        <div class="bar-val">${esc(i.text)}</div>
      </div>`;
    }).join("");
  };
  // 1) total stock per item across all allowed warehouses
  const totalItems = ITEMS.map(it => {
    const total = rows.filter(r => r.item === it.name).reduce((s, r) => s + (Number(r.quantity) || 0), 0);
    return { label: it.name, value: total, text: total + " " + it.unit, color: colors[it.name] };
  });
  // 2) stock per warehouse (per item bars)
  const perWh = rows.map(r => ({ label: r.warehouse + " — " + r.item, value: Number(r.quantity) || 0, text: r.quantity + " " + r.unit, color: colors[r.item] }));
  const statusRows = db.query(`SELECT * FROM request_log WHERE warehouse ${inClause(whs)} AND mokab_code IS NOT NULL AND mokab_code <> '' AND id IN (SELECT MAX(id) FROM request_log WHERE warehouse ${inClause(whs)} AND mokab_code IS NOT NULL AND mokab_code <> '' GROUP BY mokab_code) ORDER BY submitted_at DESC`).all(...whs, ...whs);
  const statusTrs = statusRows.map(r => `<tr>
    <td>${esc(r.mokab_code)}</td>
    <td>${esc(r.submitted_at)}</td>
    <td>${esc(r.operation_type)}</td>
    <td>${esc(r.warehouse)}</td>
    <td>${esc(r.ice_qty)}</td>
    <td>${esc(r.gasoil_qty)}</td>
    <td>${esc(r.flour_qty)}</td>
  </tr>`).join("");
  const takenRows = db.query(`SELECT mokab_code, COUNT(*) AS cnt, COALESCE(SUM(ice_qty),0) AS ice, COALESCE(SUM(gasoil_qty),0) AS gasoil, COALESCE(SUM(flour_qty),0) AS flour FROM request_log WHERE warehouse ${inClause(whs)} AND mokab_code IS NOT NULL AND mokab_code <> '' AND operation_type = 'خروج کالا' GROUP BY mokab_code ORDER BY mokab_code`).all(...whs);
  const takenTrs = takenRows.map(r => `<tr>
    <td>${esc(r.mokab_code)}</td>
    <td>${esc(r.cnt)}</td>
    <td>${esc(r.ice)}</td>
    <td>${esc(r.gasoil)}</td>
    <td>${esc(r.flour)}</td>
  </tr>`).join("");
  const donutColors = ["#2b8fd8", "#c98a1b", "#146c43", "#9b1c1c", "#6b5a2e", "#0b3d2e", "#8a6d1f", "#5a3e8a"];
  const makeDonut = (valueFn) => {
    const data = takenRows.map(r => ({ label: r.mokab_code, value: valueFn(r) })).filter(d => d.value > 0);
    const total = data.reduce((s, d) => s + d.value, 0);
    if (!total) return `<p class="note">داده‌ای برای نمودار وجود ندارد.</p>`;
    let off = 0; const R = 70; const C = 2 * Math.PI * R;
    const slices = data.map((d, i) => {
      const len = (d.value / total) * C;
      const color = donutColors[i % donutColors.length];
      const svg = `<circle cx="100" cy="100" r="${R}" fill="none" stroke="${color}" stroke-width="28" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-off}" transform="rotate(-90 100 100)" />`;
      off += len;
      return svg;
    }).join("");
    const legend = data.map((d, i) => `<span style="display:inline-block;margin:0 8px 4px 0;font-size:12px"><span style="display:inline-block;width:12px;height:12px;background:${donutColors[i % donutColors.length]};margin-left:4px;vertical-align:middle;border-radius:2px"></span>${esc(d.label)} (${d.value})</span>`).join("");
    return `<svg viewBox="0 0 200 200" width="220" height="220" style="display:block;margin:0 auto"><circle cx="100" cy="100" r="${R}" fill="none" stroke="#efe3c2" stroke-width="28" />${slices}<text x="100" y="105" text-anchor="middle" font-size="14" fill="#0b3d2e" font-weight="600">${total}</text></svg><div style="text-align:center;margin-top:8px">${legend}</div>`;
  };
  const donutAllSvg = makeDonut(r => Number(r.ice) + Number(r.gasoil) + Number(r.flour));
  const donutIceSvg = makeDonut(r => Number(r.ice));
  const donutGasoilSvg = makeDonut(r => Number(r.gasoil));
  const donutFlourSvg = makeDonut(r => Number(r.flour));
  const donutSvg = donutAllSvg;
  // 3) outgoing (خروج کالا) per item
  const outRows = db.query(`SELECT COALESCE(SUM(ice_qty),0) AS ice, COALESCE(SUM(gasoil_qty),0) AS gasoil, COALESCE(SUM(flour_qty),0) AS flour FROM request_log WHERE operation_type = 'خروج کالا' AND warehouse ${inClause(whs)}`).get(...whs) || {};
  const outItems = [{ name: "قالب یخ", field: "ice" }, { name: "گازوئیل", field: "gasoil" }, { name: "آرد", field: "flour" }]
    .map(it => ({ label: it.name, value: Number(outRows[it.field]) || 0, text: (Number(outRows[it.field]) || 0) + " " + unitOf[it.name], color: colors[it.name] }));
  // 4) mokab performance: request count and outgoing goods per mokab code
  const mokabRows = db.query(`SELECT mokab_code, COUNT(*) AS cnt, MAX(submitted_at) AS last_at,
      COALESCE(SUM(CASE WHEN operation_type = 'خروج کالا' THEN ice_qty ELSE 0 END),0) AS out_ice,
      COALESCE(SUM(CASE WHEN operation_type = 'خروج کالا' THEN gasoil_qty ELSE 0 END),0) AS out_gasoil,
      COALESCE(SUM(CASE WHEN operation_type = 'خروج کالا' THEN flour_qty ELSE 0 END),0) AS out_flour
    FROM request_log WHERE warehouse ${inClause(whs)} AND mokab_code <> ''
    GROUP BY mokab_code ORDER BY cnt DESC, mokab_code LIMIT 50`).all(...whs);
  const mokabMax = Math.max(1, ...mokabRows.map(r => Number(r.cnt) || 0));
  const mokabHtml = mokabRows.length ? mokabRows.map(r => {
    const w = Math.min(100, Math.round(((Number(r.cnt) || 0) / mokabMax) * 100));
    return `<div class="mokab-row" data-cnt="${r.cnt}" data-last="${esc(r.last_at || "")}" style="border:1px solid #e2d2a4;border-radius:10px;padding:8px 10px;margin:8px 0;background:#fff">
      <div class="bar-row" style="margin:0 0 4px">
        <div class="bar-label" style="width:110px">موکب ${esc(r.mokab_code)}</div>
        <div class="bar-track"><div class="bar-fill" style="width:${w}%;background:#0f5132"></div></div>
        <div class="bar-val">${r.cnt} درخواست</div>
      </div>
      <div style="font-size:12px;color:#555;line-height:1.9">
        خروجی کالا: یخ <b>${esc(r.out_ice)}</b> قالب، گازوئیل <b>${esc(r.out_gasoil)}</b> لیتر، آرد <b>${esc(r.out_flour)}</b> گونی
        <span style="display:block;color:#888">آخرین مراجعه: ${esc(r.last_at || "-")}</span>
      </div>
    </div>`;
  }).join("") : `<p class="note">درخواستی با کد موکب ثبت نشده است.</p>`;
  return page(`<div class="card">
    <h1>موجودی انبار</h1>
    <button class="btn" type="button" onclick="openChart()">نمایش نمودارها</button>
    <button class="btn" type="button" onclick="openStatus()">وضعیت موکبها</button>
    <button class="btn" type="button" onclick="openDonut()">نمودار دونات موکبها</button>
    <table><thead><tr><th>انبار</th><th>کالا</th><th>موجودی</th><th>واحد</th><th>حداقل</th><th>وضعیت</th></tr></thead><tbody>${trs}</tbody></table>
  </div>
  <div id="chart-modal" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100;align-items:center;justify-content:center;padding:12px">
    <div style="background:#fffdf5;border:2px solid #c9a24a;border-radius:10px;width:100%;max-width:680px;max-height:90vh;display:flex;flex-direction:column;overflow:hidden;direction:rtl;box-shadow:0 10px 30px rgba(0,0,0,.35)">
      <div class="win-bar">
        <div class="win-title">نمودارها</div>
        <div class="win-controls">
          <button type="button" class="win-btn" title="مینیمایز" aria-label="مینیمایز" onclick="minimizeChart()">&#8211;</button>
          <button type="button" class="win-btn win-close" title="بستن" aria-label="بستن" onclick="closeChart()">&#10005;</button>
        </div>
      </div>
      <div style="padding:16px;overflow:auto">
      ${session.role === "admin" || session.role === "viewer" ? `
      <div id="chart1">
      <h3 class="chart-title">۱. نمودار موجودی همه انبارها</h3>
      <label style="font-size:13px">فیلتر بر اساس کالا:
        <select id="filter-total" onchange="filterTotalChart()" style="width:auto;margin:0 6px">
          <option value="">همه کالاها</option>
          ${ITEMS.map(it => `<option value="${esc(it.name)}">${esc(it.name)}</option>`).join("")}
        </select>
      </label>
      ${buildBars(totalItems, "موجودی ثبت نشده است.")}
      </div>
      <h3 class="chart-title">۲. نمودار موجودی به تفکیک انبارها</h3>
      ${buildBars(perWh, "موجودی ثبت نشده است.")}
      <h3 class="chart-title">۳. نمودار خروجی به تفکیک کالاها</h3>
      ${buildBars(outItems, "خروجی ثبت نشده است.", Math.max(1, ...outItems.map(i => i.value)))}
      ` : `
      <h3 class="chart-title">نمودار موجودی انبار</h3>
      ${buildBars(perWh, "موجودی ثبت نشده است.")}
      `}
      <h3 class="chart-title">${session.role === "admin" || session.role === "viewer" ? "۴. نمودار عملکرد موکب‌ها" : "نمودار عملکرد موکب‌های انبار"}</h3>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 4px">
        <button type="button" class="btn sort-btn" style="margin:0" onclick="sortMokab('date',this)">بر اساس تاریخ</button>
        <button type="button" class="btn sort-btn" style="margin:0" onclick="sortMokab('most',this)">بیشترین مراجعه</button>
        <button type="button" class="btn sort-btn" style="margin:0" onclick="sortMokab('least',this)">کمترین مراجعه</button>
      </div>
      <div id="mokab-list">${mokabHtml}</div>
      <script>
        function sortMokab(mode, btn) {
          var list = document.getElementById('mokab-list');
          if (!list) return;
          var rows = Array.prototype.slice.call(list.querySelectorAll('.mokab-row'));
          rows.sort(function (a, b) {
            if (mode === 'date') return String(b.dataset.last).localeCompare(String(a.dataset.last));
            var d = Number(b.dataset.cnt) - Number(a.dataset.cnt);
            return mode === 'most' ? d : -d;
          });
          rows.forEach(function (r) { list.appendChild(r); });
          var btns = btn.parentNode.querySelectorAll('.sort-btn');
          btns.forEach(function (b) { b.style.opacity = b === btn ? '1' : '0.6'; });
        }
      </script>
      <p class="note">طول هر میله نسبت به بیشترین مقدار همان نمودار است.</p>
      </div>
    </div>
  </div>
  <div id="status-modal" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100;align-items:center;justify-content:center;padding:12px">
    <div style="background:#fffdf5;border:2px solid #c9a24a;border-radius:10px;width:100%;max-width:820px;max-height:90vh;display:flex;flex-direction:column;overflow:hidden;direction:rtl;box-shadow:0 10px 30px rgba(0,0,0,.35)">
      <div class="win-bar">
        <div class="win-title">وضعیت موکب‌ها</div>
        <div class="win-controls">
          <button type="button" class="win-btn win-close" title="بستن" aria-label="بستن" onclick="closeStatus()">&#10005;</button>
        </div>
      </div>
      <div style="padding:16px;overflow:auto">
        <table><thead><tr><th>کد موکب</th><th>آخرین تراکنش</th><th>نوع عملیات</th><th>انبار</th><th>یخ</th><th>گازوئیل</th><th>آرد</th></tr></thead><tbody>${statusTrs || "<tr><td colspan='7' style='text-align:center'>تراکنشی ثبت نشده است.</td></tr>"}</tbody></table>
        <h3 class="chart-title">کالای برده شده توسط هر موکب</h3>
        <table><thead><tr><th>کد موکب</th><th>تعداد خروج</th><th>یخ (قالب)</th><th>گازوئیل (لیتر)</th><th>آرد (گونی)</th></tr></thead><tbody>${takenTrs || "<tr><td colspan='5' style='text-align:center'>خروجی ثبت نشده است.</td></tr>"}</tbody></table>
        <h3 class="chart-title">نمودار دونات به تفکیک موکب</h3>
        ${donutSvg}
      </div>
    </div>
  </div>
  <div id="donut-modal" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100;align-items:center;justify-content:center;padding:12px">
    <div style="background:#fffdf5;border:2px solid #c9a24a;border-radius:10px;width:100%;max-width:420px;max-height:90vh;display:flex;flex-direction:column;overflow:hidden;direction:rtl;box-shadow:0 10px 30px rgba(0,0,0,.35)">
      <div class="win-bar">
        <div class="win-title">نمودار دونات موکب‌ها</div>
        <div class="win-controls">
          <button type="button" class="win-btn win-close" title="بستن" aria-label="بستن" onclick="closeDonut()">&#10005;</button>
        </div>
      </div>
      <div style="padding:16px;overflow:auto;text-align:center">
        <div style="display:flex;gap:8px;justify-content:center;margin-bottom:10px;flex-wrap:nowrap;overflow-x:auto;padding-bottom:4px">
          <label style="font-size:13px">کالا:
            <select id="donut-item" onchange="renderDonut()" style="width:auto;margin:0 4px">
              <option value="all">همه کالاها</option>
              <option value="ice">یخ</option>
              <option value="gasoil">گازوئیل</option>
              <option value="flour">آرد</option>
            </select>
          </label>
          <label style="font-size:13px">موکب:
            <select id="donut-mokab" onchange="renderDonut()" style="width:auto;margin:0 4px">
              <option value="all">همه موکب‌ها</option>
              ${takenRows.map(r => `<option value="${esc(r.mokab_code)}">${esc(r.mokab_code)}</option>`).join("")}
            </select>
          </label>
          <label style="font-size:13px">مرتب‌سازی:
            <select id="donut-sort" onchange="renderDonut()" style="width:auto;margin:0 4px">
              <option value="default">پیش‌فرض</option>
              <option value="most">بیشترین</option>
              <option value="least">کمترین</option>
            </select>
          </label>
        </div>
        <div id="donut-chart"></div>
        <div id="donut-legend" style="margin-top:8px"></div>
      </div>
    </div>
  </div>
  <button id="chart-task" type="button" class="win-task" style="display:none" onclick="openChart()" title="بازگرداندن پنجره نمودارها">نمودارها &#8211;</button>
  <script>
    function openChart() {
      document.getElementById('chart-modal').style.display = 'flex';
      document.getElementById('chart-task').style.display = 'none';
    }
    function minimizeChart() {
      document.getElementById('chart-modal').style.display = 'none';
      document.getElementById('chart-task').style.display = 'inline-flex';
    }
    function closeChart() {
      document.getElementById('chart-modal').style.display = 'none';
      document.getElementById('chart-task').style.display = 'none';
    }
    function filterTotalChart() {
      var sel = document.getElementById('filter-total').value;
      var rows = document.querySelectorAll('#chart1 .bar-row');
      rows.forEach(function (r) {
        r.style.display = (!sel || r.getAttribute('data-label') === sel) ? '' : 'none';
      });
    }
    function openStatus() {
      document.getElementById('status-modal').style.display = 'flex';
    }
    function closeStatus() {
      document.getElementById('status-modal').style.display = 'none';
    }
    var donutData = ${JSON.stringify(takenRows.map(r => ({ code: r.mokab_code, ice: Number(r.ice), gasoil: Number(r.gasoil), flour: Number(r.flour) })))};
    var donutColors = ["#2b8fd8", "#c98a1b", "#146c43", "#9b1c1c", "#6b5a2e", "#0b3d2e", "#8a6d1f", "#5a3e8a"];
    function valueOf(r, item) {
      if (item === 'ice') return r.ice;
      if (item === 'gasoil') return r.gasoil;
      if (item === 'flour') return r.flour;
      return r.ice + r.gasoil + r.flour;
    }
    function renderDonut() {
      var item = document.getElementById('donut-item').value;
      var mokab = document.getElementById('donut-mokab').value;
      var sort = document.getElementById('donut-sort').value;
      var rows;
      if (mokab === 'all') {
        rows = donutData.map(function (r) { return { code: r.code, value: valueOf(r, item) }; });
      } else {
        var r = donutData.find(function (x) { return x.code === mokab; });
        if (!r) rows = [];
        else if (item === 'all') {
          rows = [
            { code: 'یخ', value: r.ice },
            { code: 'گازوئیل', value: r.gasoil },
            { code: 'آرد', value: r.flour }
          ];
        } else {
          rows = [{ code: (item === 'ice' ? 'یخ' : item === 'gasoil' ? 'گازوئیل' : 'آرد'), value: valueOf(r, item) }];
        }
      }
      rows = rows.filter(function (r) { return r.value > 0; });
      if (sort === 'most') rows.sort(function (a, b) { return b.value - a.value; });
      else if (sort === 'least') rows.sort(function (a, b) { return a.value - b.value; });
      else rows.sort(function (a, b) { return a.code.localeCompare(b.code); });
      var total = rows.reduce(function (s, r) { return s + r.value; }, 0);
      var R = 70, C = 2 * Math.PI * R, off = 0;
      var slices = rows.map(function (r, i) {
        var len = total ? (r.value / total) * C : 0;
        var color = donutColors[i % donutColors.length];
        var svg = '<circle cx="100" cy="100" r="' + R + '" fill="none" stroke="' + color + '" stroke-width="28" stroke-dasharray="' + len + ' ' + (C - len) + '" stroke-dashoffset="' + (-off) + '" transform="rotate(-90 100 100)" />';
        off += len;
        return svg;
      }).join('');
      var svg = total > 0
        ? '<svg viewBox="0 0 200 200" width="220" height="220" style="display:block;margin:0 auto"><circle cx="100" cy="100" r="' + R + '" fill="none" stroke="#efe3c2" stroke-width="28" />' + slices + '<text x="100" y="105" text-anchor="middle" font-size="14" fill="#0b3d2e" font-weight="600">' + total + '</text></svg>'
        : '<p class="note">داده‌ای برای نمودار وجود ندارد.</p>';
      var legend = rows.map(function (r, i) {
        var color = donutColors[i % donutColors.length];
        return '<span style="display:inline-block;margin:0 8px 4px 0;font-size:12px"><span style="display:inline-block;width:12px;height:12px;background:' + color + ';margin-left:4px;vertical-align:middle;border-radius:2px"></span>' + r.code + ' (' + r.value + ')</span>';
      }).join('');
      document.getElementById('donut-chart').innerHTML = svg;
      document.getElementById('donut-legend').innerHTML = legend;
    }
    function openDonut() {
      document.getElementById('donut-modal').style.display = 'flex';
      renderDonut();
    }
    function closeDonut() {
      document.getElementById('donut-modal').style.display = 'none';
    }
  </script>
  <style>
    .bar-row{display:flex;align-items:center;gap:8px;margin:8px 0;font-size:13px;}
    .bar-label{width:150px;flex:none;color:#0b3d2e;}
    .bar-track{flex:1;background:#efe3c2;border-radius:8px;height:18px;overflow:hidden;}
    .bar-fill{height:100%;border-radius:8px;min-width:2px;}
    .bar-val{width:82px;flex:none;text-align:left;color:#333;}
    .chart-title{color:#0b3d2e;font-size:15px;margin:18px 0 6px;border-bottom:1px dashed #c9a24a;padding-bottom:4px;}
    .win-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;background:#0b3d2e;color:#f8e7b0;padding:6px 10px;user-select:none;}
    .win-title{font-weight:600;font-size:15px;}
    .win-controls{display:flex;gap:2px;}
    .win-btn{width:32px;height:28px;display:inline-flex;align-items:center;justify-content:center;background:transparent;color:#f8e7b0;border:none;border-radius:4px;cursor:pointer;font-size:15px;line-height:1;padding:0;}
    .win-btn:hover{background:rgba(255,255,255,.18);}
    .win-close:hover{background:#c42b1c;color:#fff;}
    .win-task{position:fixed;left:14px;bottom:14px;z-index:99;align-items:center;justify-content:center;height:38px;padding:0 14px;border:1px solid #c9a24a;border-radius:8px;background:#0b3d2e;color:#f8e7b0;font-size:14px;font-weight:600;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.3);}
  </style>`, session);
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
        <input type="text" name="new_username" value="${esc(u.username)}" required style="margin:0;width:140px">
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
    <h2 id="new-user">افزودن کاربر جدید</h2>
    <form method="POST" action="/users/add">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>نام کاربری <input type="text" name="username" required autofocus></label>
      <label>رمز عبور <input type="password" name="password" required></label>
      <label>نوع دسترسی
        <select name="role">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select>
      </label>
      <label>دسترسی به انبارها</label>
      <div style="display:flex;flex-wrap:wrap;gap:8px">${boxes(allWhs)}</div>
      <button class="btn" type="submit">افزودن کاربر</button>
    </form>
    <p class="note">مدیر: همه امکانات و همه انبارها | اپراتور: ثبت، ویرایش و حذف درخواست | ناظر: فقط مشاهده</p>
  </div>`, session);
}

function warehousesPage(session, err, selectedName) {
  const rows = db.query("SELECT * FROM warehouses ORDER BY name").all();
  const csrf = esc(session.csrf);
  const selected = rows.find(w => w.name === selectedName) || rows[0] || null;
  const mgrs = managersList();
  const mgrOptions = (cur) => {
    const opts = cur && !mgrs.includes(cur) ? [...mgrs, cur] : mgrs;
    return opts.map(m => `<option value="${esc(m)}" ${m === cur ? "selected" : ""}>${esc(m)}</option>`).join("");
  };
  const radios = rows.map(w => `<label style="display:inline-flex;align-items:center;gap:4px;width:auto;margin:0;font-size:14px;cursor:pointer"><input type="radio" name="name" value="${esc(w.name)}" style="width:auto;margin:0" ${selected && selected.name === w.name ? "checked" : ""} onchange="this.form.submit()"> ${esc(w.name)}</label>`).join("");
  const editForm = selected ? `<div style="border:1px solid #d9c38c;border-radius:12px;padding:10px 12px;margin-top:10px">
    <form method="POST" action="/warehouses/update" style="margin:0">
      <input type="hidden" name="_csrf" value="${csrf}">
      <input type="hidden" name="current" value="${esc(selected.name)}">
      <label>نام انبار <input type="text" name="name" value="${esc(selected.name)}" required></label>
      <label>آدرس انبار <input type="text" name="address" value="${esc(selected.address)}"></label>
      <label>مسئول انبار
        <select name="manager" onchange="if(this.value==='__new__'){location.href='/users#new-user';}">
          ${mgrOptions(selected.manager)}
          <option value="__new__">➕ مسئول جدید (رفتن به صفحه کاربران)</option>
        </select>
      </label>
      <button class="btn" type="submit">ذخیره</button>
    </form>
    <form method="POST" action="/warehouses/delete" style="margin:10px 0 0" onsubmit="return confirm('انبار «${esc(selected.name)}» حذف شود؟')">
      <input type="hidden" name="_csrf" value="${csrf}">
      <input type="hidden" name="current" value="${esc(selected.name)}">
      <button class="btn" type="submit">حذف انبار</button>
    </form>
  </div>` : "";
  return page(`<div class="card">
    <h1>مدیریت نام انبارها</h1>
    ${err ? `<div class="reasons">${esc(err)}</div>` : ""}
    <form method="GET" action="/warehouses" style="margin:0">
      <label>انتخاب انبار</label>
      <div style="display:flex;flex-wrap:wrap;gap:14px;margin-top:8px">${radios}</div>
      <noscript><button class="btn" type="submit">نمایش</button></noscript>
    </form>
    ${editForm}
    <h2>اضافه کردن انبار</h2>
    <form method="POST" action="/warehouses/add">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>نام انبار <input type="text" name="name" required></label>
      <label>آدرس انبار <input type="text" name="address"></label>
      <label>مسئول انبار
        <select name="manager" onchange="if(this.value==='__new__'){location.href='/users#new-user';}">
          ${mgrOptions("")}
          <option value="__new__">➕ مسئول جدید (رفتن به صفحه کاربران)</option>
        </select>
      </label>
      <button class="btn" type="submit">اضافه کردن انبار</button>
    </form>
    <p class="note">با تغییر نام انبار، موجودی، دسترسی کاربران و تاریخچه هم با نام جدید به‌روز می‌شوند.</p>
    <h2>سربرگ صفحه‌ها</h2>
    <form method="POST" action="/settings/header">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>متن سربرگ (بالای فرم، صفحه موفقیت و صفحه ورود)
        <input type="text" name="header" maxlength="120" value="${esc(getSetting("header", DEFAULT_HEADER))}">
      </label>
      <button class="btn" type="submit">ذخیره سربرگ</button>
    </form>
    <p class="note">فقط مدیر (همین صفحه) می‌تواند سربرگ را تغییر دهد. اگر خالی بگذارید، متن پیش‌فرض برمی‌گردد.</p>
  </div>`, session);
}

function adminHomePage(session) {
  return page("", session);
}

function settingsPage(session, msg, err) {
  const isAdmin = can(session, "users");
  const fontOptions = (cur) => Object.entries(FONT_SIZES).map(([k, v]) => `<option value="${k}" ${k === cur ? "selected" : ""}>${esc(v)}</option>`).join("");
  const gBg = getSetting("bg", "");
  const gFont = getSetting("font_size", "1");
  const gFx = getSetting("effects", "on");
  const uBg = getUserPref(session.username, "bg");
  const uFont = getUserPref(session.username, "font_size");
  const adminSection = isAdmin ? `
    <h2>تنظیمات سراسری (فقط مدیر)</h2>
    <p class="note" style="text-align:right">این تنظیمات برای همه کاربران اعمال می‌شود مگر کاربر برای خودش چیزی انتخاب کند.</p>
    <form method="POST" action="/settings/global" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <label>عکس پشت زمینه (آدرس اینترنتی)
        <input type="text" name="bg_url" value="${esc(gBg.startsWith("url(") ? "" : gBg)}" placeholder="https://example.com/bg.jpg یا #0b3d2e">
      </label>
      <label>یا بارگذاری عکس پشت زمینه از دستگاه (حداکثر ۳ مگابایت)
        <input type="file" name="bg_file" accept="image/png,image/jpeg,image/webp,image/gif">
      </label>
      <label>اندازه فونت‌ها
        <select name="font_size">${fontOptions(FONT_SIZES[gFont] ? gFont : "1")}</select>
      </label>
      <label>افکت‌ها و انیمیشن‌ها
        <select name="effects">
          <option value="on" ${gFx !== "off" ? "selected" : ""}>فعال</option>
          <option value="off" ${gFx === "off" ? "selected" : ""}>خاموش</option>
        </select>
      </label>
      <label>متن سربرگ (بالای صفحه‌ها)
        <input type="text" name="header" maxlength="120" value="${esc(getSetting("header", DEFAULT_HEADER))}">
      </label>
      <button class="btn" type="submit">ذخیره تنظیمات مدیر</button>
    </form>` : "";
  return page(`<div class="card">
    <div class="bismillah">${esc(getSetting("header", DEFAULT_HEADER))}</div>
    <h1>تنظیمات</h1>
    ${msg ? `<div class="card ok" style="padding:10px 14px;box-shadow:none">${esc(msg)}</div>` : ""}
    ${err ? `<div class="reasons">${esc(err)}</div>` : ""}
    <h2>تنظیمات من</h2>
    <p class="note" style="text-align:right">${isAdmin ? "اگر خالی بگذارید، تنظیمات سراسری اعمال می‌شود." : "می‌توانید فونت و عکس پشت زمینه را برای خودتان تغییری دهید."}</p>
    <form method="POST" action="/settings/me" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="${esc(session.csrf)}">
      <label>عکس پشت زمینه (آدرس اینترنتی)
        <input type="text" name="bg_url" value="${esc(uBg.startsWith("url(") ? "" : uBg)}" placeholder="خالی = پیش‌فرض">
      </label>
      <label>یا بارگذاری عکس پشت زمینه از دستگاه (حداکثر ۳ مگابایت)
        <input type="file" name="bg_file" accept="image/png,image/jpeg,image/webp,image/gif">
      </label>
      <label>اندازه فونت‌ها
        <select name="font_size">
          <option value="" ${!uFont ? "selected" : ""}>پیش‌فرض</option>
          ${fontOptions(uFont)}
        </select>
      </label>
      <button class="btn" type="submit">ذخیره تنظیمات من</button>
    </form>
    ${adminSection}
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
          ${managersList().map(m=>`<option ${m===r.manager_name?"selected":""}>${esc(m)}</option>`).join("")}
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
    if (url.pathname.startsWith("/uploads/")) {
      const m = url.pathname.match(/^\/uploads\/(bg-[a-f0-9]{16}\.(png|jpg|webp|gif))$/);
      if (!m) return new Response("Not found", { status: 404 });
      const f = Bun.file(`${UPLOADS_DIR}/${m[1]}`);
      if (await f.exists()) return new Response(f);
      return new Response("Not found", { status: 404 });
    }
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
        return redirect(user.role === "admin" ? "/admin" : "/", { "Set-Cookie": `sid=${s.token}; Path=/; HttpOnly; SameSite=Lax` });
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
    if (op !== "ورود کالا") {
      if (!receiver) vErrs.push("دریافت کننده الزامی است.");
      if (!code) vErrs.push("کد موکب الزامی است.");
    }
    if (!manager || !managersList().includes(manager)) vErrs.push("مسئول انبار نامعتبر است.");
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

  // export csv (admin only)
  if (req.method === "GET" && url.pathname === "/export.csv") {
    if (!can(session, "users")) return forbidden();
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

  // admin home (no default page)
  if (req.method === "GET" && url.pathname === "/admin") {
    if (!can(session, "users")) return forbidden();
    return html(adminHomePage(session));
  }

  // settings (theme, font, effects)
  if (req.method === "GET" && url.pathname === "/settings") {
    return html(settingsPage(session, url.searchParams.get("saved") ? "تنظیمات ذخیره شد." : "", null));
  }
  if (req.method === "POST" && (url.pathname === "/settings/global" || url.pathname === "/settings/me")) {
    const isGlobal = url.pathname === "/settings/global";
    if (isGlobal && !can(session, "users")) return forbidden();
    const form = await req.formData();
    if (!csrfOk(form)) return html(settingsPage(session, "", "CSRF نامعتبر."), 403);
    let bgVal = String(form.get("bg_url") || "").trim();
    const file = form.get("bg_file");
    if (file && typeof file === "object" && file.size > 0) {
      if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) return html(settingsPage(session, "", "فرمت عکس باید JPG یا PNG یا WebP یا GIF باشد."), 400);
      if (file.size > 3 * 1024 * 1024) return html(settingsPage(session, "", "حجم عکس حداکثر ۳ مگابایت باشد."), 400);
      const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : file.type === "image/gif" ? "gif" : "jpg";
      const fname = `bg-${randomBytes(8).toString("hex")}.${ext}`;
      await Bun.write(`${UPLOADS_DIR}/${fname}`, file);
      bgVal = `url('/uploads/${fname}')`;
    }
    if (bgVal.length > 500) return html(settingsPage(session, "", "آدرس عکس خیلی طولانی است."), 400);
    const fontVal = String(form.get("font_size") || "");
    if (isGlobal) {
      const fxVal = String(form.get("effects") || "on");
      if (fxVal !== "on" && fxVal !== "off") return html(settingsPage(session, "", "مقدار افکت نامعتبر است."), 400);
      if (bgVal) db.run("INSERT INTO settings (key,value) VALUES ('bg',?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [bgVal]);
      else db.run("DELETE FROM settings WHERE key = 'bg'");
      db.run("INSERT INTO settings (key,value) VALUES ('font_size',?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [FONT_SIZES[fontVal] ? fontVal : "1"]);
      db.run("INSERT INTO settings (key,value) VALUES ('effects',?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [fxVal]);
      const headerVal = String(form.get("header") || "").trim();
      if (headerVal.length > 120) return html(settingsPage(session, "", "متن سربرگ خیلی طولانی است."), 400);
      if (!headerVal) db.run("DELETE FROM settings WHERE key = 'header'");
      else db.run("INSERT INTO settings (key,value) VALUES ('header',?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [headerVal]);
    } else {
      setUserPref(session.username, "bg", bgVal);
      setUserPref(session.username, "font_size", FONT_SIZES[fontVal] ? fontVal : "");
    }
    return redirect("/settings?saved=1");
  }

  // warehouse names management (admin only)
  if (url.pathname === "/warehouses" || url.pathname === "/warehouses/update" || url.pathname === "/warehouses/add" || url.pathname === "/warehouses/delete" || url.pathname === "/settings/header") {
    if (!can(session, "users")) return forbidden();
    if (req.method === "POST" && url.pathname === "/settings/header") {
      const form = await req.formData();
      if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
      const header = String(form.get("header") || "").trim();
      if (header.length > 120) return html(warehousesPage(session, "متن سربرگ خیلی طولانی است.", null), 400);
      if (!header) db.run("DELETE FROM settings WHERE key = 'header'");
      else db.run("INSERT INTO settings (key, value) VALUES ('header', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [header]);
      return redirect("/warehouses");
    }
    if (req.method === "GET" && url.pathname === "/warehouses") return html(warehousesPage(session, null, url.searchParams.get("name")));
    if (req.method === "POST" && url.pathname === "/warehouses/add") {
      const form = await req.formData();
      if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
      const name = String(form.get("name") || "").trim();
      const address = String(form.get("address") || "").trim();
      const manager = String(form.get("manager") || "").trim();
      const fail = (msg) => html(warehousesPage(session, msg, null), 400);
      if (!name || name.length > 60) return fail("نام انبار الزامی است و حداکثر ۶۰ کاراکتر باشد.");
      if (address.length > 200) return fail("آدرس انبار خیلی طولانی است.");
      if (manager.length > 60) return fail("نام مسئول انبار خیلی طولانی است.");
      if (db.query("SELECT 1 FROM warehouses WHERE name = ?").get(name)) return fail("این نام انبار قبلاً ثبت شده است.");
      db.transaction(() => {
        db.run("INSERT INTO warehouses (name, address, manager) VALUES (?,?,?)", [name, address, manager]);
        for (const it of ITEMS) {
          db.run("INSERT OR IGNORE INTO warehouse_stock (warehouse, item, quantity, unit, min_qty) VALUES (?,?,?,?,5)", [name, it.name, 0, it.unit]);
        }
      })();
      return redirect("/warehouses?name=" + encodeURIComponent(name));
    }
    if (req.method === "POST" && url.pathname === "/warehouses/update") {
      const form = await req.formData();
      if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
      const current = String(form.get("current") || "");
      const name = String(form.get("name") || "").trim();
      const address = String(form.get("address") || "").trim();
      const manager = String(form.get("manager") || "").trim();
      const fail = (msg) => html(warehousesPage(session, msg, current), 400);
      const old = db.query("SELECT * FROM warehouses WHERE name = ?").get(current);
      if (!old) return fail("انبار یافت نشد.");
      if (!name || name.length > 60) return fail("نام انبار الزامی است و حداکثر ۶۰ کاراکتر باشد.");
      if (address.length > 200) return fail("آدرس انبار خیلی طولانی است.");
      if (manager.length > 60) return fail("نام مسئول انبار خیلی طولانی است.");
      if (name !== current && db.query("SELECT 1 FROM warehouses WHERE name = ?").get(name)) return fail("این نام انبار قبلاً ثبت شده است.");
      db.transaction(() => {
        db.run("UPDATE warehouses SET name = ?, address = ?, manager = ? WHERE name = ?", [name, address, manager, current]);
        if (name !== current) {
          db.run("UPDATE warehouse_stock SET warehouse = ? WHERE warehouse = ?", [name, current]);
          db.run("UPDATE user_warehouses SET warehouse = ? WHERE warehouse = ?", [name, current]);
          db.run("UPDATE request_log SET warehouse = ? WHERE warehouse = ?", [name, current]);
        }
      })();
      return redirect("/warehouses?name=" + encodeURIComponent(name));
    }
    if (req.method === "POST" && url.pathname === "/warehouses/delete") {
      const form = await req.formData();
      if (!csrfOk(form)) return html(errorPage("-", ["CSRF نامعتبر."], session), 403);
      const current = String(form.get("current") || "");
      const old = db.query("SELECT * FROM warehouses WHERE name = ?").get(current);
      if (!old) return html(warehousesPage(session, "انبار یافت نشد.", null), 404);
      if (db.query("SELECT 1 FROM request_log WHERE warehouse = ? LIMIT 1").get(current)) return html(warehousesPage(session, "این انبار تاریخچه درخواست دارد و قابل حذف نیست.", current), 400);
      if (db.query("SELECT 1 FROM warehouse_stock WHERE warehouse = ? AND quantity <> 0 LIMIT 1").get(current)) return html(warehousesPage(session, "موجودی این انبار صفر نیست و قابل حذف نیست.", current), 400);
      db.transaction(() => {
        db.run("DELETE FROM warehouse_stock WHERE warehouse = ?", [current]);
        db.run("DELETE FROM user_warehouses WHERE warehouse = ?", [current]);
        db.run("DELETE FROM warehouses WHERE name = ?", [current]);
      })();
      return redirect("/warehouses");
    }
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
        const newUsername = String(form.get("new_username") || username).trim();
        if (!ROLES[role]) return fail("نوع دسترسی نامعتبر است.");
        if (!/^\S{3,30}$/.test(newUsername)) return fail("نام کاربری باید ۳ تا ۳۰ کاراکتر و بدون فاصله باشد.");
        if (target.username === session.username) return fail("حساب خودتان را نمی‌توانید تغییر دهید.");
        if (newUsername !== target.username && db.query("SELECT 1 FROM users WHERE username = ?").get(newUsername)) return fail("این نام کاربری قبلا ثبت شده است.");
        db.transaction(() => {
          if (newUsername !== target.username) {
            db.run("UPDATE users SET username = ? WHERE username = ?", [newUsername, target.username]);
            db.run("UPDATE user_warehouses SET username = ? WHERE username = ?", [newUsername, target.username]);
          }
          db.run("UPDATE users SET role = ? WHERE username = ?", [role, newUsername]);
          saveWarehouses(newUsername);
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
      if (url.pathname === "/users/rename") {
        const newUsername = String(form.get("new_username") || "").trim();
        if (!/^\S{3,30}$/.test(newUsername)) return fail("نام کاربری جدید باید ۳ تا ۳۰ کاراکتر و بدون فاصله باشد.");
        if (newUsername === target.username) return redirect("/users");
        if (db.query("SELECT 1 FROM users WHERE username = ?").get(newUsername)) return fail("این نام کاربری قبلا ثبت شده است.");
        if (target.username === session.username) return fail("نام کاربری خودتان را نمی‌توانید تغییر دهید.");
        db.transaction(() => {
          db.run("UPDATE users SET username = ? WHERE username = ?", [newUsername, target.username]);
          db.run("UPDATE user_warehouses SET username = ? WHERE username = ?", [newUsername, target.username]);
        })();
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
