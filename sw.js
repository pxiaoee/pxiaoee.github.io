// Serves the encrypted site to a browser that holds the key. Without the key, the lock page is shown.
const CACHE = 'site-v4';
const enc = new TextEncoder();
async function getKey() {
  const k = await new Promise((res) => {
    const o = indexedDB.open('site-key', 1);
    o.onupgradeneeded = () => o.result.createObjectStore('k');
    o.onerror = () => res(null);
    o.onsuccess = () => {
      const g = o.result.transaction('k').objectStore('k').get('key');
      g.onsuccess = () => { o.result.close(); res(g.result || null); };
      g.onerror = () => { o.result.close(); res(null); };
    };
  });
  // The lock page stores the bytes where a browser cannot store a key object.
  return k instanceof ArrayBuffer ? crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['decrypt']) : k;
}
const missing = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found</title><body style="margin:30vh auto 0;width:min(26rem,86vw);background:#1b1026;color:#efe8f6;font:17px/1.6 Cochin,Georgia,serif"><h1 style="font-size:1.7rem;font-weight:600;margin:0 0 .4rem">Not found</h1><p style="margin:0;color:#cbbfd8">There is no page at this address. <a href="/" style="color:#d9c7f0">Open the homepage</a></p>';
// Shown while a new version is being loaded. It asks the worker to finish, then opens the page that was asked for.
const waiting = '<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pengfei Xiao</title><link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48"><link rel="icon" type="image/png" href="/icon-192.png" sizes="192x192"><body style="margin:38vh auto 0;width:min(26rem,86vw);background:#1b1026;color:#efe8f6;font:17px/1.6 Cochin,Georgia,serif"><h1 style="font-size:1.7rem;font-weight:600;margin:0 0 .4rem">Pengfei Xiao</h1><p role="status" style="margin:0;color:#cbbfd8">Loading the latest version of this website.</p><script>(async () => { try { await fetch("/__new", { cache: "no-store" }); } catch (e) {} const to = location.href; history.replaceState(null, "", location.pathname + location.search + (location.search ? "&" : "?") + "open"); location.replace(to); })()</script>';
let gaveUp = 0; // when loading a new version failed last
let site = null; // newest decrypted version, kept while the worker is alive
const pages = new Map(); // client id -> the version its page was opened with, so one page never mixes two versions
const stamp = (r) => r.headers.get('x-pack') || '';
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
let busy = null; // one download at a time
const refresh = (key) => busy || (busy = newest(key).finally(() => { busy = null; }));
async function newest(key) {
  // pack.json names the parts of the encrypted file. A part's name contains its checksum, so parts of two versions are never mixed.
  const r = await fetch('/pack.json', { cache: 'no-cache' });
  if (!r.ok) throw new Error('unavailable');
  const names = await r.json(), tag = names.join(' ');
  if (site && site.tag === tag) return;
  const all = new Blob(await Promise.all(names.map(async (n) => { const p = await fetch('/' + n); if (!p.ok) throw new Error('unavailable'); return p.blob(); })));
  let next; try { next = await unpack(key, tag, await all.arrayBuffer()); } catch (x) { await forget(); throw x; }
  site = next;
  await (await caches.open(CACHE)).put('/pack.bin', new Response(all, { headers: { 'x-pack': tag } }));
}
// The version named in pack.json, or null if the answer takes longer than 2.5 s.
const newestTag = () => Promise.race([
  fetch('/pack.json', { cache: 'no-cache' }).then(async (r) => (r.ok ? (await r.json()).join(' ') : null)).catch(() => null),
  new Promise((res) => setTimeout(res, 2500, null))
]);
// The saved version, if there is one.
async function saved(key) {
  if (site) return true;
  const r = await (await caches.open(CACHE)).match('/pack.bin');
  if (r) { try { site = await unpack(key, stamp(r), await r.arrayBuffer()); } catch (e) {} }
  return !!site;
}
async function finish() {
  const key = await getKey();
  try { if (key) await refresh(key); return new Response('ok'); } catch (e) { gaveUp = Date.now(); return new Response('not loaded', { status: 503 }); }
}
async function serve(e, url) {
  const key = await getKey();
  if (!key) { site = null; pages.clear(); return fetch(e.request); }
  let v = pages.get(e.clientId);
  if (e.request.mode === 'navigate') {
    // A page is always opened in the newest version. The saved one is used if nothing has changed, or if the new one could not be loaded a moment ago.
    const [have, tag] = await Promise.all([saved(key), newestTag()]);
    if (Date.now() - gaveUp > 60000 && (have ? tag && tag !== site.tag : true)) {
      e.waitUntil(refresh(key).catch(() => {}));
      return new Response(waiting, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    v = null;
  }
  if (!v) {
    try { if (!await saved(key)) await refresh(key); } catch (x) { return fetch(e.request); }
    v = site;
    if (pages.size > 20) pages.clear();
    pages.set(e.resultingClientId || e.clientId, v);
  }
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch (x) {}
  if (path.endsWith('/')) path += 'index.html';
  const f = v.head[path];
  if (!f && e.request.mode === 'navigate') {
    // A page is also found without .html, in capitals, or with punctuation that a chat program added to the link.
    const m = path.toLowerCase().match(/^\/+([a-z0-9-]+)/), near = m && '/' + m[1] + '.html';
    return v.head[near] ? Response.redirect(near + url.search) : new Response(missing, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (!f) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  // A large PDF is kept in a file of its own.
  if (f[3]) {
    try {
      const r = await fetch('/' + f[3]); if (!r.ok) throw new Error('unavailable');
      const b = await r.arrayBuffer();
      return new Response(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: enc.encode('file ' + path) }, key, b.slice(12)), { headers: { 'Content-Type': f[2], 'Cache-Control': 'no-store' } });
    } catch (x) { return new Response('This file could not be loaded. Reload the page to try again.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }
  }
  return new Response(v.data.slice(v.start + f[0], v.start + f[0] + f[1]), { headers: { 'Content-Type': f[2], 'Cache-Control': 'no-store' } });
}
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  const old = (await caches.keys()).filter((n) => n !== CACHE);
  await Promise.all(old.map((n) => caches.delete(n)));
  await self.clients.claim();
  // Pages that an earlier worker opened show the earlier version: load them again. Without await, because the new page waits for this worker.
  if (old.length) for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate?.(c.url)?.catch(() => {});
})()));
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin === location.origin && url.pathname === '/__new') { e.respondWith(finish()); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin || /^\/(sw\.js|unlock\.html|favicon\.ico|icon-192\.png|apple-touch-icon\.png|site\.bin|pack(\.json|-[0-9a-f]+\.bin))$/.test(url.pathname)) return;
  e.respondWith(serve(e, url));
});
