import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as XLSX from "xlsx";

let handle;
let resolveDbPath;
let DB_PATH;
let tmpDir;
let testDb;
let sessionCookie;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), "anbar-test-"));
  testDb = path.join(tmpDir, "test.db");
  process.env.DB_PATH = testDb;
  process.env.ADMIN_USER = "admin";
  process.env.ADMIN_PASS = "admin123";
  const mod = await import("./server.js");
  handle = mod.handle;
  resolveDbPath = mod.resolveDbPath;
  DB_PATH = mod.DB_PATH;
  const loginRes = await handle(new Request("http://localhost/login", {
    method: "POST",
    body: new URLSearchParams({ username: "admin", password: "admin123" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  }));
  const setCookie = loginRes.headers.get("set-cookie") || "";
  const m = setCookie.match(/sid=([^;]+)/);
  sessionCookie = m ? `sid=${m[1]}` : "";
});

afterAll(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

async function getCsrf() {
  const formRes = await handle(new Request("http://localhost/quotas", { headers: { "Cookie": sessionCookie } }));
  const html = await formRes.text();
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  return m ? m[1] : "";
}

function post(params, cookie = sessionCookie) {
  const body = new URLSearchParams(params);
  return new Request("http://localhost/submit", {
    method: "POST",
    body,
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": cookie },
  });
}

function makeXlsxBuffer() {
  const ws = XLSX.utils.json_to_sheet([{ "کد موکب": "T1", "یخ": 1, "گازوئیل": 2, "آرد": 3 }]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return XLSX.write(wb, { type: "array", bookType: "xlsx" });
}

test("invalid submission returns 400 with error", async () => {
  const csrf = await getCsrf();
  const res = await handle(post({
    _csrf: csrf,
    operation: "bad",
    warehouse: "حشمت خان",
    manager: "علی خانی",
    receiver: "t",
    mokab_code: "1",
    ice: "-1",
  }));
  expect(res.status).toBe(400);
  const out = await res.text();
  expect(out).toContain("نوع عملیات نامعتبر است");
});

test("XSS payload is escaped in response", async () => {
  const csrf = await getCsrf();
  const res = await handle(post({
    _csrf: csrf,
    operation: "ورود کالا",
    warehouse: "حشمت خان",
    manager: "علی خانی",
    receiver: "t",
    mokab_code: "<script>alert(1)</script>",
    ice: "1",
  }));
  const out = await res.text();
  expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(out).not.toContain("<script>alert(1)</script>");
});

test("DB path resolves from env or next to server.js", () => {
  expect(resolveDbPath({ DB_PATH: "/tmp/x.db" }, "/any/dir")).toBe("/tmp/x.db");
  expect(resolveDbPath({}, "/any/dir")).toBe("/any/dir/warehouse.db");
  expect(DB_PATH).toBe(testDb);
  expect(existsSync(testDb)).toBe(true);
});

test("Excel upload: valid file inserts quota", async () => {
  const csrf = await getCsrf();
  const buf = makeXlsxBuffer();
  const file = new File([buf], "t.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const form = new FormData();
  form.set("_csrf", csrf);
  form.set("file", file);
  const res = await handle(new Request("http://localhost/quotas/upload", {
    method: "POST",
    body: form,
    headers: { "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(302);
  const { Database } = await import("bun:sqlite");
  const d = new Database(testDb);
  const row = d.query("SELECT * FROM mokab_quotas WHERE code = ?").get("T1");
  expect(row).toBeTruthy();
  expect(row.ice_quota).toBe(1);
});

test("Excel upload: missing file returns 400", async () => {
  const csrf = await getCsrf();
  const form = new FormData();
  form.set("_csrf", csrf);
  const res = await handle(new Request("http://localhost/quotas/upload", {
    method: "POST",
    body: form,
    headers: { "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(400);
});

test("Excel upload: invalid file returns 400", async () => {
  const csrf = await getCsrf();
  const file = new File(["not an excel file"], "bad.txt", { type: "text/plain" });
  const form = new FormData();
  form.set("_csrf", csrf);
  form.set("file", file);
  const res = await handle(new Request("http://localhost/quotas/upload", {
    method: "POST",
    body: form,
    headers: { "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(400);
});

test("Excel upload: CSRF rejection returns 403", async () => {
  const buf = makeXlsxBuffer();
  const file = new File([buf], "t.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const form = new FormData();
  form.set("_csrf", "wrong-token");
  form.set("file", file);
  const res = await handle(new Request("http://localhost/quotas/upload", {
    method: "POST",
    body: form,
    headers: { "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(403);
});

test("edit request: invalid edit leaves stock and request unchanged", async () => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(testDb);
  const csrf = await getCsrf();
  const res = await handle(post({
    _csrf: csrf,
    operation: "ورود کالا",
    warehouse: "خیابان 202",
    manager: "علی خانی",
    receiver: "r1",
    mokab_code: "1",
    ice: "10",
  }));
  expect(res.status).toBe(200);
  const row = d.query("SELECT * FROM request_log ORDER BY id DESC LIMIT 1").get();
  expect(row.ice_qty).toBe(10);
  const stock = () => d.query("SELECT quantity FROM warehouse_stock WHERE warehouse = ? AND item = ?").get("خیابان 202", "قالب یخ").quantity;
  expect(stock()).toBe(10);

  const csrf2 = await getCsrf();
  const editRes = await handle(new Request(`http://localhost/request/${row.id}/edit`, {
    method: "POST",
    body: new URLSearchParams({
      _csrf: csrf2,
      operation: "خروج کالا",
      warehouse: "خیابان 202",
      manager: "علی خانی",
      receiver: "r1",
      mokab_code: "1",
      ice: "999",
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(editRes.status).toBe(400);
  expect(stock()).toBe(10);
  const still = d.query("SELECT * FROM request_log WHERE id = ?").get(row.id);
  expect(still).toBeTruthy();
  expect(still.ice_qty).toBe(10);
});

test("edit request: valid edit replaces values and stock in one transaction", async () => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(testDb);
  const csrf = await getCsrf();
  const res = await handle(post({
    _csrf: csrf,
    operation: "ورود کالا",
    warehouse: "عمود نزدیک",
    manager: "علی خانی",
    receiver: "r2",
    mokab_code: "1",
    ice: "10",
  }));
  expect(res.status).toBe(200);
  const old = d.query("SELECT * FROM request_log ORDER BY id DESC LIMIT 1").get();

  const csrf2 = await getCsrf();
  const editRes = await handle(new Request(`http://localhost/request/${old.id}/edit`, {
    method: "POST",
    body: new URLSearchParams({
      _csrf: csrf2,
      operation: "ورود کالا",
      warehouse: "عمود نزدیک",
      manager: "علی خانی",
      receiver: "r2-new",
      mokab_code: "1",
      ice: "25",
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(editRes.status).toBe(302);
  const stock = d.query("SELECT quantity FROM warehouse_stock WHERE warehouse = ? AND item = ?").get("عمود نزدیک", "قالب یخ").quantity;
  expect(stock).toBe(25);
  expect(d.query("SELECT * FROM request_log WHERE id = ?").get(old.id)).toBeNull();
  const fresh = d.query("SELECT * FROM request_log ORDER BY id DESC LIMIT 1").get();
  expect(fresh.ice_qty).toBe(25);
  expect(fresh.receiver).toBe("r2-new");
});

async function loginAs(u, p) {
  const res = await handle(new Request("http://localhost/login", {
    method: "POST",
    body: new URLSearchParams({ username: u, password: p }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "x-forwarded-for": "test-" + u },
  }));
  const m = (res.headers.get("set-cookie") || "").match(/sid=([^;]+)/);
  return m ? `sid=${m[1]}` : "";
}

async function csrfFor(cookie) {
  for (const p of ["/", "/quotas"]) {
    const res = await handle(new Request("http://localhost" + p, { headers: { Cookie: cookie } }));
    const html = await res.text();
    const m = html.match(/name="_csrf" value="([^"]+)"/);
    if (m) return m[1];
  }
  return "";
}

test("admin manages users and roles", async () => {
  const csrf = await getCsrf();
  const addUser = (username, password, role, warehouses) => handle(new Request("http://localhost/users/add", {
    method: "POST",
    body: new URLSearchParams([["_csrf", csrf], ["username", username], ["password", password], ["role", role], ...warehouses.map((w) => ["warehouses", w])]),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect((await addUser("viewer1", "pass1234", "viewer", ["حشمت خان"])).status).toBe(302);
  expect((await addUser("operator1", "pass1234", "operator", ["خیابان 202"])).status).toBe(302);
  expect((await addUser("viewer1", "pass1234", "viewer", ["حشمت خان"])).status).toBe(400);
  const res = await handle(new Request("http://localhost/users", { headers: { Cookie: sessionCookie } }));
  expect(res.status).toBe(200);
  const page = await res.text();
  expect(page).toContain("viewer1");
  expect(page).toContain("operator1");
});

test("access types are enforced", async () => {
  const viewerCookie = await loginAs("viewer1", "pass1234");
  expect(viewerCookie).not.toBe("");

  let res = await handle(new Request("http://localhost/", { headers: { Cookie: viewerCookie } }));
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("/history");

  res = await handle(new Request("http://localhost/submit", {
    method: "POST",
    body: new URLSearchParams({ _csrf: "x", operation: "ورود کالا", warehouse: "حشمت خان", manager: "علی خانی", receiver: "v", mokab_code: "1", ice: "1" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": viewerCookie },
  }));
  expect(res.status).toBe(403);
  res = await handle(new Request("http://localhost/users", { headers: { Cookie: viewerCookie } }));
  expect(res.status).toBe(403);
  res = await handle(new Request("http://localhost/history", { headers: { Cookie: viewerCookie } }));
  expect(res.status).toBe(200);

  const opCookie = await loginAs("operator1", "pass1234");
  const opCsrf = await csrfFor(opCookie);
  res = await handle(new Request("http://localhost/submit", {
    method: "POST",
    body: new URLSearchParams({ _csrf: opCsrf, operation: "ورود کالا", warehouse: "خیابان 202", manager: "علی خانی", receiver: "op", mokab_code: "1", ice: "2" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": opCookie },
  }));
  expect(res.status).toBe(200);
  res = await handle(new Request("http://localhost/quotas", {
    method: "POST",
    body: new URLSearchParams({ _csrf: opCsrf }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": opCookie },
  }));
  expect(res.status).toBe(403);
  res = await handle(new Request("http://localhost/users", { headers: { Cookie: opCookie } }));
  expect(res.status).toBe(403);
});

test("deactivated user cannot log in", async () => {
  const csrf = await getCsrf();
  let res = await handle(new Request("http://localhost/users/toggle", {
    method: "POST",
    body: new URLSearchParams({ _csrf: csrf, username: "viewer1" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(302);
  const cookie = await loginAs("viewer1", "pass1234");
  expect(cookie).toBe("");
});

test("warehouse access limits pages, data and actions", async () => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(testDb);
  const csrf = await getCsrf();
  let res = await handle(new Request("http://localhost/users/add", {
    method: "POST",
    body: new URLSearchParams([["_csrf", csrf], ["username", "whuser"], ["password", "pass1234"], ["role", "operator"], ["warehouses", "خیابان 202"]]),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(302);
  const cookie = await loginAs("whuser", "pass1234");

  res = await handle(new Request("http://localhost/", { headers: { Cookie: cookie } }));
  let body = await res.text();
  expect(body).toContain("خیابان 202");
  expect(body).not.toContain("عمود نزدیک");

  res = await handle(new Request("http://localhost/stock", { headers: { Cookie: cookie } }));
  body = await res.text();
  expect(body).toContain("خیابان 202");
  expect(body).not.toContain("عمود نزدیک");

  const ucsrf = await csrfFor(cookie);
  const submitTo = (wh) => handle(new Request("http://localhost/submit", {
    method: "POST",
    body: new URLSearchParams({ _csrf: ucsrf, operation: "ورود کالا", warehouse: wh, manager: "علی خانی", receiver: "w", mokab_code: "1", ice: "1" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": cookie },
  }));
  expect((await submitTo("خیابان 202")).status).toBe(200);
  expect((await submitTo("عمود نزدیک")).status).toBe(400);

  const other = d.query("SELECT id FROM request_log WHERE warehouse = 'عمود نزدیک' LIMIT 1").get();
  const own = d.query("SELECT id FROM request_log WHERE warehouse = 'خیابان 202' LIMIT 1").get();
  res = await handle(new Request("http://localhost/request/" + other.id, { headers: { Cookie: cookie } }));
  expect(res.status).toBe(403);
  res = await handle(new Request("http://localhost/request/" + other.id + "/print", { headers: { Cookie: cookie } }));
  expect(res.status).toBe(403);
  res = await handle(new Request("http://localhost/request/" + own.id, { headers: { Cookie: cookie } }));
  expect(res.status).toBe(200);
  res = await handle(new Request("http://localhost/history", { headers: { Cookie: cookie } }));
  body = await res.text();
  expect(body).toContain("خیابان 202");
  expect(body).not.toContain("عمود نزدیک");
  res = await handle(new Request("http://localhost/export.csv", { headers: { Cookie: cookie } }));
  body = await res.text();
  expect(body).toContain("خیابان 202");
  expect(body).not.toContain("عمود نزدیک");

  // admin changes the user's warehouses
  const adminCsrf = await getCsrf();
  res = await handle(new Request("http://localhost/users/update", {
    method: "POST",
    body: new URLSearchParams([["_csrf", adminCsrf], ["username", "whuser"], ["role", "operator"], ["warehouses", "عمود نزدیک"]]),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(302);
  res = await handle(new Request("http://localhost/stock", { headers: { Cookie: cookie } }));
  body = await res.text();
  expect(body).toContain("عمود نزدیک");
  expect(body).not.toContain("خیابان 202");
});

test("warehouse access blocks edit and delete in other warehouses", async () => {
  const { Database } = await import("bun:sqlite");
  const d = new Database(testDb);
  const csrf = await getCsrf();
  let res = await handle(new Request("http://localhost/users/add", {
    method: "POST",
    body: new URLSearchParams([["_csrf", csrf], ["username", "whuser2"], ["password", "pass1234"], ["role", "operator"], ["warehouses", "خیابان 202"]]),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": sessionCookie },
  }));
  expect(res.status).toBe(302);
  const cookie = await loginAs("whuser2", "pass1234");
  const ucsrf = await csrfFor(cookie);
  const other = d.query("SELECT * FROM request_log WHERE warehouse = 'عمود نزدیک' LIMIT 1").get();
  const own = d.query("SELECT * FROM request_log WHERE warehouse = 'خیابان 202' LIMIT 1").get();
  const editParams = (wh) => new URLSearchParams({ _csrf: ucsrf, operation: "اصلاح موجودی", warehouse: wh, manager: "علی خانی", receiver: "x", mokab_code: "1", ice: "0" });
  const post = (path, body) => handle(new Request("http://localhost" + path, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cookie": cookie },
  }));
  res = await handle(new Request("http://localhost/request/" + other.id + "/edit", { headers: { Cookie: cookie } }));
  expect(res.status).toBe(403);
  expect((await post("/request/" + other.id + "/edit", editParams(other.warehouse))).status).toBe(403);
  expect((await post("/request/" + own.id + "/edit", editParams("عمود نزدیک"))).status).toBe(403);
  expect((await post("/request/" + other.id + "/delete", new URLSearchParams({ _csrf: ucsrf }))).status).toBe(403);
  expect(d.query("SELECT 1 FROM request_log WHERE id = ?").get(other.id)).toBeTruthy();
  expect((await post("/request/" + own.id + "/delete", new URLSearchParams({ _csrf: ucsrf }))).status).toBe(302);
});
