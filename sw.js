// خدمة بسيطة: تخزّن ملفات التطبيق نفسها + مكتبة Supabase ليفتح التطبيق بلا إنترنت.
// الدروس تُحفظ في قاعدة بيانات الجهاز (IndexedDB) من داخل التطبيق، لا هنا.
const CACHE = 'mulakhasati-v33';
const LIB = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'admin.js', 'config.js', 'icon.svg', 'manifest.webmanifest', 'icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(async c => {
    // كل ملف على حدة: فشل ملف واحد لا يُفشل التثبيت كله
    await Promise.all(SHELL.map(u => c.add(u).catch(() => {})));
    try { await c.add(new Request(LIB, { mode: 'cors' })); } catch (err) {}   // المكتبة ضرورية للتشغيل بلا إنترنت
    try { await c.add(new Request('https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700;800&display=swap')); } catch (err) {}
  }).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // قبل حذف الإصدارات القديمة: انسخ منها كل ما ليس في الإصدار الجديد (المكتبة، الخطوط، الملفات التي فشل تحميلها)
    const keys = await caches.keys(), cur = await caches.open(CACHE);
    for (const k of keys.filter(k => k !== CACHE)) {
      try {
        const old = await caches.open(k);
        for (const req of await old.keys()) {
          if (!(await cur.match(req))) { const r = await old.match(req); if (r) await cur.put(req, r); }
        }
      } catch (err) {}
    }
    await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

function netFirst(req, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  return fetch(req, { signal: ctl.signal }).then(res => {
    clearTimeout(t);
    if (res && (res.ok || res.type === 'opaque')) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
    return res;
  }).catch(() => { clearTimeout(t); return caches.match(req, { ignoreSearch: false }).then(r => r || (req.mode === 'navigate' ? caches.match('index.html') : Response.error())); });
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) return e.respondWith(netFirst(req, 4000));            // ملفات التطبيق
  if (u.hostname === 'cdn.jsdelivr.net' || u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com')
    return e.respondWith(netFirst(req, 6000));                                             // المكتبة والخط
  // طلبات Supabase لا نتدخل فيها
});

