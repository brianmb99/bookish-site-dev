// sw.js - basic PWA service worker
const VERSION='v559';
const CACHE_NAME='bookish-precache-'+VERSION;
const PRECACHE=[
  '/',
  '/index.html',
  '/css/styles.css',
  '/js/app.js',
  '/js/cache.js',
  '/js/book_search.js',
  '/js/date_picker.js',
  '/js/sync_manager.js',
  '/js/account_ui.js',
  '/js/ui_status_manager.js',
  '/js/core/tarn_service.js',
  '/js/core/account_key_reminder.js',
  '/js/core/image_utils.js',
  '/js/core/search_core.js',
  '/js/core/cover_pipeline.js',
  '/js/core/id_core.js',
  '/js/lib/tarn/tarn-client.bundle.js',
  '/manifest.json',
  '/fonts/dm-sans-latin.woff2',
  '/fonts/fraunces-latin.woff2',
  '/fonts/jetbrains-mono-latin.woff2'
];
self.addEventListener('install',e=>{
  e.waitUntil((async()=>{
    const c=await caches.open(CACHE_NAME);
    // Per-item add: one missing asset must not void the whole precache batch.
    const results=await Promise.allSettled(PRECACHE.map(u=>c.add(u)));
    results.forEach((r,i)=>{ if(r.status==='rejected') console.warn('[SW] Precache failed for',PRECACHE[i],r.reason); });
  })());
});
self.addEventListener('activate',e=>{
  e.waitUntil((async()=>{
    console.log('[SW] Activating version:',VERSION);
    const keys=await caches.keys();
    await Promise.all(keys.filter(k=>k!==CACHE_NAME).map(k=>caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('message',e=>{
  if(e.data==='SKIP_WAITING'){ self.skipWaiting(); }
  if(e.data==='GET_VERSION' && e.ports?.[0]){ e.ports[0].postMessage(VERSION); }
});
// Chrome won't let an accepted update take over while this worker still has a
// fetch event open, and unloading the page doesn't end it. Never leave
// respondWith waiting on a stalled network request.
const NETWORK_TIMEOUT_MS=8000;
const MAX_NETWORK_WAIT_MS=15000;
const MAX_UNCACHED_WAIT_MS=30000;
function withTimeout(promise,ms){ let t; return Promise.race([promise,new Promise((_,reject)=>{ t=setTimeout(()=>reject(new Error('timeout')),ms); })]).finally(()=>clearTimeout(t)); }
async function cachePut(req,res){ try{ const c=await caches.open(CACHE_NAME); await c.put(req,res); }catch(_){} }
async function networkFirst(req){
  const net=fetch(req).then(r=>{ cachePut(req,r.clone()); return r; });
  net.catch(()=>{});
  try{ return await withTimeout(net,NETWORK_TIMEOUT_MS); }
  catch{ const cached=await caches.match(req); if(cached) return cached; }
  try{ return await withTimeout(net,MAX_UNCACHED_WAIT_MS-NETWORK_TIMEOUT_MS); }
  catch{ return new Response('Offline',{status:503}); }
}
async function staleWhileRevalidate(req){ const cached=await caches.match(req); const fetchPromise=fetch(req).then(r=>{ cachePut(req,r.clone()); return r; }); fetchPromise.catch(()=>{}); if(cached) return cached; return withTimeout(fetchPromise,MAX_NETWORK_WAIT_MS).catch(()=>undefined); }
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET') return;
  const url=new URL(e.request.url);
  if(e.request.mode==='navigate'){
    e.respondWith(fetch(e.request).catch(()=>caches.match('/index.html')));
    return;
  }
  if(url.origin===location.origin){
    if(url.pathname.startsWith('/fonts/')){ e.respondWith(caches.match(e.request).then(c=>c||withTimeout(fetch(e.request),MAX_UNCACHED_WAIT_MS))); return; }
    if(url.pathname.startsWith('/icons/')){ e.respondWith(staleWhileRevalidate(e.request)); return; }
    if(url.pathname.startsWith('/covers/')||/\.(jpg|png|webp)$/i.test(url.pathname)){ e.respondWith(staleWhileRevalidate(e.request)); return; }
    // All same-origin JS/CSS: network-first so SW updates always serve fresh code
    if(/\.(js|css)$/.test(url.pathname)){ e.respondWith(networkFirst(e.request)); return; }
    if(url.pathname==='/'||url.pathname==='/index.html'||url.pathname==='/manifest.json'){
      e.respondWith(networkFirst(e.request)); return;
    }
  }
  if(/openlibrary\.org|itunes\.apple\.com/.test(url.hostname)){ e.respondWith(staleWhileRevalidate(e.request)); }
});
