const CACHE = "anbar-v2";
const ASSETS = ["/", "/manifest.webmanifest", "/icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

// IndexedDB helpers for offline queue
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("anbar-queue", 1);
    req.onupgradeneeded = () => { req.result.createObjectStore("queue", { keyPath: "id", autoIncrement: true }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function enqueue(request) {
  const db = await openDB();
  const body = await request.clone().text();
  const tx = db.transaction("queue", "readwrite");
  tx.objectStore("queue").add({ url: request.url, method: request.method, body, headers: [...request.headers.entries()] });
  return tx.complete;
}
async function flushQueue() {
  const db = await openDB();
  const tx = db.transaction("queue", "readonly");
  const store = tx.objectStore("queue");
  const items = await new Promise((res, rej) => { const r = store.getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  for (const item of items) {
    try {
      await fetch(item.url, { method: item.method, body: item.body, headers: Object.fromEntries(item.headers) });
      const tx2 = db.transaction("queue", "readwrite");
      tx2.objectStore("queue").delete(item.id);
    } catch (e) { /* keep */ }
  }
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method === "POST" && new URL(req.url).pathname === "/submit") {
    e.respondWith(
      fetch(req.clone()).catch(async () => {
        await enqueue(req.clone());
        return new Response("<!doctype html><html><body><h1>آفلاین: درخواست ذخیره شد و بعداً ارسال می‌شود.</h1></body></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
      })
    );
    return;
  }
  if (req.method !== "GET") return;
  e.respondWith(caches.match(req).then((cached) => {
    const network = fetch(req).then((res) => {
      if (res && res.status === 200 && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => cached);
    return cached || network;
  }));
});

self.addEventListener("online", flushQueue);
self.addEventListener("sync", (e) => { if (e.tag === "flush-queue") e.waitUntil(flushQueue()); });
