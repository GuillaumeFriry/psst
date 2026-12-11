/* Psst : garde une copie de l'appli pour qu'elle s'ouvre même sans réseau.
   Toujours la version en ligne d'abord ; la copie seulement si le réseau ne répond pas. */
const C='psst-1',SCOPE=self.registration.scope;
const FILES=['','manifest.webmanifest','icon-192.png','icon-512.png','bulles.ogg'].map(f=>SCOPE+f);
const FONTS=/^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
self.addEventListener('install',e=>e.waitUntil(
 caches.open(C).then(c=>Promise.all(FILES.map(u=>fetch(u,{cache:'no-cache'}).then(r=>r.ok&&c.put(u,r)).catch(()=>{})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(
 caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
 const r=e.request;if(r.method!=='GET')return;
 const u=new URL(r.url);
 if(FONTS.test(r.url)){ // police : la copie suffit
  e.respondWith(caches.match(r.url).then(m=>m||fetch(r).then(res=>{if(res.ok){const cp=res.clone();caches.open(C).then(c=>c.put(r.url,cp))}return res})));return}
 if(!r.url.startsWith(SCOPE))return; // ntfy & co : le navigateur fait comme d'habitude
 const key=r.mode==='navigate'?SCOPE:u.origin+u.pathname;
 let putP;
 const net=fetch(u.origin+u.pathname+u.search,{cache:'no-cache',credentials:'same-origin'}).then(res=>{
  if(res.ok){const cp=res.clone();putP=caches.open(C).then(c=>c.put(key,cp))}return res});
 e.waitUntil(net.then(()=>putP).catch(()=>{}));
 e.respondWith(new Promise(ok=>{
  let done=false;const give=x=>{if(!done&&x){done=true;ok(x)}};
  const copy=()=>caches.match(key);
  const t=setTimeout(()=>copy().then(give),r.mode==='navigate'?4000:8000); // réseau trop lent : la copie
  net.then(res=>{clearTimeout(t);give(res)},()=>{clearTimeout(t);copy().then(m=>give(m||Response.error()))});
 }));
});
