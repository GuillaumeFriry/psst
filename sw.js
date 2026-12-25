/* Psst : garde une copie de l'appli pour qu'elle s'ouvre même sans réseau,
   et affiche les notifications envoyées par le serveur de Psst (Web Push), même appli fermée.
   Toujours la version en ligne d'abord ; la copie seulement si le réseau ne répond pas. */
const C='psst-2',META='psst-meta',SCOPE=self.registration.scope;
const API='https://psst-relais.guillaume-friry.workers.dev';
const FILES=['','manifest.webmanifest','icon-192.png','icon-512.png','badge.png','bulles.ogg'].map(f=>SCOPE+f);
const FONTS=/^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
self.addEventListener('install',e=>e.waitUntil(
 caches.open(C).then(c=>Promise.all(FILES.map(u=>fetch(u,{cache:'no-cache'}).then(r=>r.ok&&c.put(u,r)).catch(()=>{})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(
 caches.keys().then(k=>Promise.all(k.filter(x=>x!==C&&x!==META).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
 const r=e.request;if(r.method!=='GET')return;
 const u=new URL(r.url);
 if(FONTS.test(r.url)){ // police : la copie suffit
  e.respondWith(caches.match(r.url).then(m=>m||fetch(r).then(res=>{if(res.ok){const cp=res.clone();caches.open(C).then(c=>c.put(r.url,cp))}return res})));return}
 if(!r.url.startsWith(SCOPE))return; // le serveur de Psst & co : le navigateur fait comme d'habitude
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

/* ---------- notifications ---------- */
const ICON=SCOPE+'icon-192.png',BADGE=SCOPE+'badge.png';
async function windows(){return self.clients.matchAll({type:'window',includeUncontrolled:true})}
async function onPush(d){
 for(const c of await windows())c.postMessage({psst:'push',k:d.k||''}); // l'appli ouverte va chercher le message tout de suite
 if(d.k==='del'){ // message annulé par l'autre : sa notification disparaît
  for(const n of await self.registration.getNotifications({tag:d.sid||'-'}))n.close();return}
 if(d.k==='test')return self.registration.showNotification('Psst 🔔',{body:'Test réussi ! Les notifications fonctionnent.',tag:'psst-test',renotify:true,icon:ICON,badge:BADGE,data:{k:'test'}});
 if(d.k!=='msg')return self.registration.showNotification('Psst',{body:'Nouveau message',tag:'psst',icon:ICON,badge:BADGE,data:{}});
 const max=Math.min(3,(self.Notification&&Notification.maxActions)||2);
 return self.registration.showNotification(d.title||'Psst',{
  body:d.message||'',tag:d.sid||d.id||'psst',renotify:true,silent:(d.priority||3)<=2,icon:ICON,badge:BADGE,
  timestamp:(d.time||0)*1000||Date.now(),data:d,
  actions:d.re?(d.rp||[]).slice(0,max).map((r,i)=>({action:'r'+i,title:String(r[0]).slice(0,40)})):[]});
}
const rnd=n=>[...crypto.getRandomValues(new Uint8Array(n))].map(x=>'abcdefghijkmnpqrstuvwxyz23456789'[x%31]).join('');
async function meta(){try{const r=await (await caches.open(META)).match('push');return r?await r.json():{}}catch(e){return {}}} // noté par l'appli : où se réabonner, et le mode nuit
async function onClick(d,action){
 const m=/^r(\d)$/.exec(action||''),rp=m&&d.re&&(d.rp||[])[+m[1]];
 if(rp){ // réponse touchée dans la notification : elle part sans ouvrir l'appli
  const h=new Date().getHours(),night=!!(await meta()).night&&(h>=23||h<7); // mode nuit : la réponse arrive sans sonnerie, comme depuis l'appli
  const body=JSON.stringify({topic:d.re.topic,title:d.re.title,message:rp[1],tags:d.re.tags||['reply'],priority:night?2:3,click:d.re.click||SCOPE,sequence_id:'n'+rnd(12)});
  try{const r=await fetch(API+'/v2/pub',{method:'POST',body});if(r.ok){for(const c of await windows())c.postMessage({psst:'push',k:'reply'});return}}catch(e){}
  return self.registration.showNotification('Réponse pas envoyée',{body:'Pas de réseau : ouvre Psst pour répondre.',tag:'psst-err',icon:ICON,badge:BADGE,data:{}});
 }
 const voice=!!d.att&&(d.tags||[]).includes('voice'),url=SCOPE+(voice?'#vocal':'');
 const c=(await windows()).find(w=>w.url.startsWith(SCOPE));
 if(c){try{await c.focus()}catch(e){}c.postMessage({psst:'open',hash:voice?'#vocal':''});return}
 return self.clients.openWindow(url);
}
async function onResub(e){ // le navigateur a renouvelé l'abonnement : on prévient le serveur
 const o=await meta();if(!o.topic||!o.key)return;
 let s=e.newSubscription;
 if(!s){const k=Uint8Array.from(atob(o.key.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((o.key.length+3)%4)),c=>c.charCodeAt(0));s=await self.registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:k})}
 await fetch((o.api||API)+'/v2/sub',{method:'POST',body:JSON.stringify({topic:o.topic,sub:s.toJSON(),old:e.oldSubscription&&e.oldSubscription.endpoint})});
}
self.addEventListener('push',e=>{let d={};try{d=e.data?e.data.json():{}}catch(x){}e.waitUntil(onPush(d))});
self.addEventListener('notificationclick',e=>{const n=e.notification;n.close();e.waitUntil(onClick(n.data||{},e.action))});
self.addEventListener('pushsubscriptionchange',e=>e.waitUntil(onResub(e).catch(()=>{})));
self.psst={onPush,onClick}; // pour les tests
