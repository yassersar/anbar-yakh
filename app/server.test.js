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
