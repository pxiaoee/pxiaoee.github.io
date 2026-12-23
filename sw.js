// Serves the encrypted site to a browser that holds the key. Without the key, the lock page is shown.
const CACHE = 'site-v2';
const enc = new TextEncoder();
function getKey() {
  return new Promise((res) => {
    const o = indexedDB.open('site-key', 1);
    o.onupgradeneeded = () => o.result.createObjectStore('k');
    o.onerror = () => res(null);
    o.onsuccess = () => {
      const g = o.result.transaction('k').objectStore('k').get('key');
      g.onsuccess = () => { o.result.close(); res(g.result || null); };
      g.onerror = () => { o.result.close(); res(null); };
    };
  });
}
let site = null; // newest decrypted version, kept while the worker is alive
const pages = new Map(); // client id -> the version its page was opened with, so one page never mixes two versions
const stamp = (r) => r.headers.get('etag') || r.headers.get('last-modified') || '';
async function unpack(key, tag, buf) {
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12), additionalData: enc.encode('site') }, key, buf.slice(12));
  const n = new DataView(data).getUint32(0);
  return { tag, head: JSON.parse(new TextDecoder().decode(data.slice(4, 4 + n))), data, start: 4 + n };
}
// The password was changed: drop the old key and the old copy, so the lock page asks again.
async function forget() {
  site = null; pages.clear();
  await caches.delete(CACHE);
  await new Promise((res) => {
    const o = indexedDB.open('site-key', 1);
    o.onerror = () => res();
    o.onsuccess = () => { const x = o.result.transaction('k', 'readwrite'); x.objectStore('k').delete('key'); x.oncomplete = x.onerror = () => { o.result.close(); res(); }; };
  });
}
async function refresh(key) {
  const c = await caches.open(CACHE), r = await fetch('/site.bin', { cache: 'no-cache' });
  if (!r.ok) throw new Error('unavailable');
  if (site && site.tag && site.tag === stamp(r)) { if (r.body) r.body.cancel(); return; }
  const copy = r.clone(), text = await r.arrayBuffer();
  let next; try { next = await unpack(key, stamp(copy), text); } catch (x) { await forget(); throw x; }
  site = next;
  await c.put('/site.bin', copy);
}
async function load(key) {
  if (site) return;
  const r = await (await caches.open(CACHE)).match('/site.bin');
  if (r) { try { site = await unpack(key, stamp(r), await r.arrayBuffer()); return; } catch (e) {} }
  await refresh(key);
}
async function serve(e, url) {
  const key = await getKey();
  if (!key) { site = null; pages.clear(); return fetch(e.request); }
  let v = pages.get(e.clientId);
  if (e.request.mode === 'navigate') {
    // Use the newest version. If the network needs longer than 1.5 s, open the saved one.
    const newest = refresh(key).catch(() => {});
    e.waitUntil(newest);
    await Promise.race([newest, new Promise((res) => setTimeout(res, 1500))]);
    v = null;
  }
  if (!v) {
    try { await load(key); } catch (x) { return fetch(e.request); }
    v = site;
    if (pages.size > 20) pages.clear();
    pages.set(e.resultingClientId || e.clientId, v);
  }
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith('/')) path += 'index.html';
  const f = v.head[path];
  if (!f) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  return new Response(v.data.slice(v.start + f[0], v.start + f[0] + f[1]), { headers: { 'Content-Type': f[2], 'Cache-Control': 'no-store' } });
}
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || ['/sw.js', '/site.bin', '/unlock.html'].includes(url.pathname)) return;
  e.respondWith(serve(e, url));
});
