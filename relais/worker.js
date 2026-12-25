// Serveur Psst (Cloudflare Worker + base de données D1, liée sous le nom « DB »)
//
// Psst n'a plus besoin de ntfy : ce serveur garde les messages, les listes, les boutons et les statuts,
// et fait sonner les téléphones avec les notifications standard du navigateur (Web Push).
// Tout tient dans l'offre gratuite de Cloudflare ; aucun quota n'est partagé avec d'autres personnes.
//
//   GET  /v2/vapid              clé publique des notifications (créée par le serveur lui-même au premier appel)
//   POST /v2/pub                envoi d'un message (JSON au format ntfy : topic, title, message, priority, tags…)
//   POST /v2/file?topic=…       envoi d'une photo ou d'un vocal (déjà chiffrés par le téléphone)
//                               (?b64=1 : reçus et rendus en texte base64 ; ranger des octets dans D1 coûte trop de
//                               calcul pour l'offre gratuite dès que la photo est un peu grosse, du texte presque rien)
//   GET  /v2/file/<id>          lecture d'une photo ou d'un vocal
//   POST /v2/del                retrait d'un message (bouton « Annuler »)
//   GET  /v2/sync?room=…&since= tout ce qui est nouveau depuis le dernier passage
//   POST /v2/sub, /v2/unsub     abonnement d'un téléphone aux notifications
//   POST /v2/test               notification de test vers ses propres téléphones
//
// Le code secret du couple (dans les noms de sujets psst-<code>-…) sert de clé d'accès, comme avant chez ntfy.
// Transition : tant qu'un téléphone n'a pas activé les notifications de Psst, ses messages lui sont aussi
// transmis par ntfy, comme avant. Les anciennes adresses du relais (POST /, POST /<sujet>?…, GET …/delete)
// restent acceptées pour les téléphones qui n'ont pas encore rechargé la nouvelle version.

const ORIGINS = ['https://guillaumefriry.github.io'];
const NTFY = 'https://ntfy.sh';
const SUBJECT = 'https://guillaumefriry.github.io/psst/';
const TOPIC = /^psst-([A-Za-z0-9]{6,40})-(a|b|vu|statut|boutons|courses|taches|retrait)$/;
const ROOM = /^psst-[A-Za-z0-9]{6,40}$/;
const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com|bridge\.push\.samsung\.com)(\/|$)/;
const MAX_FILE = 2.2e6;
const MAX_BODY = 100e3; // un message JSON ; les listes et les boutons partagés sont les plus longs
const MAX_MSG = 4096, MAX_STATE = 48e3; // texte d'un message ; état complet d'une liste ou des boutons
const KEEP = 8 * 86400; // secondes : messages, retraits, photos et vocaux restent 8 jours sur le serveur
const PART = 1e6; // les fichiers sont rangés en morceaux d'1 Mo (une ligne D1 ne dépasse pas 2 Mo)
const SUBS_PER_TOPIC = 4;

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ub64 = s => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const rid = n => { const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', r = crypto.getRandomValues(new Uint8Array(n)); return [...r].map(x => a[x % 62]).join(''); };
const now = () => Math.floor(Date.now() / 1000);
const bytes = t => { const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < u.length; i++) u[i] = s.charCodeAt(i); return u; };
const b64Size = s => Math.floor(s.length * 3 / 4) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
const str = (v, n) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, n);

class Refus extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export default {
  async fetch(req, env, ctx) {
    const origins = env.ORIGINS ? String(env.ORIGINS).split(',') : ORIGINS;
    const origin = req.headers.get('Origin') || '';
    const okOrigin = origins.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : origins[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    const say = (status, error) => json({ http: status, error }, status);

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    const path = url.pathname;
    const pub = env.PUBLIC_URL || url.origin;

    try {
      if (path.startsWith('/v2/')) {
        // l'appli ntfy (réponses touchées dans une notification) n'envoie pas d'en-tête Origin : seul l'envoi de message l'accepte
        const noOriginOk = (req.method === 'POST' && path === '/v2/pub') || (req.method === 'GET' && path.startsWith('/v2/file/'));
        if (origin ? !okOrigin : !noOriginOk) return say(403, 'origine refusée');
        if (!env.DB) return say(503, 'base de données absente');
        await ready(env);
        maybeClean(env, ctx);

        if (req.method === 'GET' && path === '/v2/vapid') return json({ key: (await vapid(env)).pub });

        if (req.method === 'POST' && path === '/v2/pub') {
          const body = await req.text();
          if (body.length > MAX_BODY) return say(413, 'message trop long');
          let o; try { o = JSON.parse(body); } catch (e) { return say(400, 'JSON invalide'); }
          if (!o || typeof o !== 'object') return say(400, 'JSON invalide');
          return json(await publish(env, ctx, o, { pub }));
        }

        if (req.method === 'POST' && path === '/v2/file') {
          const q = Object.fromEntries(url.searchParams), b64 = q.b64 === '1';
          const data = b64 ? await req.text() : await req.arrayBuffer(), size = b64 ? b64Size(data) : data.byteLength;
          if (size > MAX_FILE) return say(413, 'fichier trop gros');
          if (!size) return say(400, 'fichier vide');
          if (b64 && !/^[A-Za-z0-9+/]+=*$/.test(data.slice(0, 400))) return say(400, 'fichier illisible');
          return json(await publishFile(env, ctx, q, data, { pub }));
        }

        if (req.method === 'GET' && path.startsWith('/v2/file/')) {
          const id = path.slice(9);
          if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return say(404, 'inconnu');
          const { results } = await env.DB.prepare('SELECT data FROM file WHERE id = ? ORDER BY part').bind(id).all();
          if (!results.length) return say(404, 'expiré');
          const head = { ...cors, 'Cache-Control': 'private, max-age=691200, immutable' };
          if (typeof results[0].data === 'string') {
            const text = results.map(r => r.data).join('');
            if (url.searchParams.get('b64') === '1') return new Response(text, { headers: { ...head, 'Content-Type': 'text/plain' } });
            return new Response(bytes(text), { headers: { ...head, 'Content-Type': 'application/octet-stream' } }); // version de Psst d'avant le 23 décembre 2026
          }
          return new Response(cat(...results.map(r => new Uint8Array(r.data))), { headers: { ...head, 'Content-Type': 'application/octet-stream' } });
        }

        if (req.method === 'POST' && path === '/v2/del') {
          const o = await req.json().catch(() => ({}));
          return json(await unpublish(env, ctx, str(o.topic, 80), str(o.sid, 64)));
        }

        if (req.method === 'GET' && path === '/v2/sync') {
          const room = url.searchParams.get('room') || '';
          if (!ROOM.test(room)) return say(400, 'salon inconnu');
          const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
          const lim = 300;
          // state=1 (à l'ouverture de l'appli) : on renvoie aussi l'état actuel des listes, boutons, statuts et « vu », même déjà vus
          const q = url.searchParams.get('state') === '1'
            ? env.DB.prepare("SELECT seq, j FROM ev WHERE room = ? AND (seq > ? OR kind = 's') ORDER BY seq LIMIT ?").bind(room, since, lim)
            : env.DB.prepare('SELECT seq, j FROM ev WHERE room = ? AND seq > ? ORDER BY seq LIMIT ?').bind(room, since, lim);
          const [ev, sb, ep] = await env.DB.batch([
            q,
            env.DB.prepare('SELECT topic FROM sub WHERE room = ?').bind(room),
            env.DB.prepare("SELECT v FROM meta WHERE k = 'epoch'"),
          ]);
          const rows = ev.results;
          const events = rows.map(r => { const m = JSON.parse(r.j); m.seq = r.seq; return m; });
          const push = { a: false, b: false };
          for (const s of sb.results) push[s.topic.slice(-1)] = true;
          return json({ epoch: ep.results[0] && ep.results[0].v, cursor: Math.max(since, rows.length ? rows[rows.length - 1].seq : 0), more: rows.length === lim, push, events });
        }

        if (req.method === 'POST' && path === '/v2/sub') {
          const o = await req.json().catch(() => ({}));
          const topic = str(o.topic, 80), m = TOPIC.exec(topic), s = o.sub || {};
          if (!m || !/^(a|b)$/.test(m[2])) return say(400, 'sujet refusé');
          const endpoint = str(s.endpoint, 1024), keys = s.keys || {};
          const hosts = env.PUSH_HOSTS ? new RegExp(env.PUSH_HOSTS) : PUSH_HOSTS;
          if (!hosts.test(endpoint)) return say(400, 'adresse de notification refusée');
          const p256dh = str(keys.p256dh, 200), auth = str(keys.auth, 100);
          if (ub64(p256dh).length !== 65 || ub64(auth).length !== 16) return say(400, 'clés invalides');
          const room = 'psst-' + m[1];
          const st = [env.DB.prepare('INSERT INTO sub (endpoint, room, topic, p256dh, auth, t) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET room = excluded.room, topic = excluded.topic, p256dh = excluded.p256dh, auth = excluded.auth, t = excluded.t').bind(endpoint, room, topic, p256dh, auth, now())];
          if (o.old && o.old !== endpoint) st.push(env.DB.prepare('DELETE FROM sub WHERE endpoint = ?').bind(str(o.old, 1024)));
          st.push(env.DB.prepare('DELETE FROM sub WHERE topic = ? AND endpoint NOT IN (SELECT endpoint FROM sub WHERE topic = ? ORDER BY t DESC LIMIT ?)').bind(topic, topic, SUBS_PER_TOPIC));
          st.push(env.DB.prepare('SELECT topic FROM sub WHERE room = ?').bind(room));
          const res = await env.DB.batch(st);
          const push = { a: false, b: false };
          for (const r of res[res.length - 1].results) push[r.topic.slice(-1)] = true;
          return json({ ok: true, push, key: (await vapid(env)).pub });
        }

        if (req.method === 'POST' && path === '/v2/unsub') {
          const o = await req.json().catch(() => ({}));
          await env.DB.prepare('DELETE FROM sub WHERE endpoint = ?').bind(str(o.endpoint, 1024)).run();
          return json({ ok: true });
        }

        if (req.method === 'POST' && path === '/v2/test') {
          const o = await req.json().catch(() => ({}));
          const topic = str(o.topic, 80), m = TOPIC.exec(topic);
          if (!m || !/^(a|b)$/.test(m[2])) return say(400, 'sujet refusé');
          const subs = await subsOf(env, topic);
          const codes = await Promise.all(subs.map(s => pushTo(env, s, { k: 'test', time: now() }, { ttl: 600, urgency: 'high' })));
          return json({ sent: subs.length, ok: codes.filter(c => c >= 200 && c < 300).length, codes });
        }

        return say(404, 'inconnu');
      }

      // ---------- anciennes adresses du relais (versions de Psst d'avant le 20 décembre 2026) ----------
      if (!okOrigin) return say(403, 'origine refusée');
      const withDb = !!env.DB;
      if (withDb) { await ready(env); maybeClean(env, ctx); }

      if (req.method === 'POST' && path === '/') {
        const body = await req.text();
        if (body.length > MAX_BODY) return say(413, 'message trop long');
        let o; try { o = JSON.parse(body); } catch (e) { return say(400, 'JSON invalide'); }
        if (!o || typeof o !== 'object') return say(400, 'JSON invalide');
        if (!TOPIC.test(str(o.topic, 80))) return say(403, 'sujet refusé');
        if (!withDb) return relay(env, req.method, '/', '', body, cors);
        // l'ancien téléphone lit encore ntfy : on y recopie le message, et on le garde ici pour le nouveau
        const m = await publish(env, ctx, o, { pub, noFallback: true });
        ctx.waitUntil(toNtfy(env, 'POST', '/', '', JSON.stringify(ntfyCopy(o, m.sequence_id))).catch(() => {}));
        return json(m);
      }
      if (req.method === 'POST' && /^\/[^/]+$/.test(path)) {
        const topic = path.slice(1);
        if (!TOPIC.test(topic)) return say(403, 'sujet refusé');
        const data = await req.arrayBuffer();
        if (data.byteLength > MAX_FILE) return say(413, 'fichier trop gros');
        if (!withDb) return relay(env, req.method, path, url.search, data, cors);
        const q = Object.fromEntries(url.searchParams); q.topic = topic;
        const m = await publishFile(env, ctx, q, data, { pub, noFallback: true });
        ctx.waitUntil(toNtfy(env, 'POST', path, url.search, data).catch(() => {}));
        return json(m);
      }
      if (req.method === 'GET' && /^\/[^/]+\/[A-Za-z0-9_-]{1,64}\/delete$/.test(path)) {
        const [, topic, sid] = path.split('/');
        if (!TOPIC.test(topic)) return say(403, 'sujet refusé');
        if (!withDb) return relay(env, req.method, path, '', null, cors);
        ctx.waitUntil(toNtfy(env, 'GET', path, '', null).catch(() => {}));
        return json(await unpublish(env, ctx, topic, sid, { noFallback: true }));
      }
      if (req.method === 'GET' && path === '/v1/account') return relay(env, req.method, path, '', null, cors);
      return say(404, 'inconnu');
    } catch (e) {
      if (e instanceof Refus) return say(e.status, e.message);
      return say(500, 'erreur du serveur : ' + str(e && e.message, 200));
    }
  },
};

// ---------- base de données ----------
let READY = null;
function ready(env) {
  return READY = READY || env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS ev (seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, topic TEXT NOT NULL, kind TEXT NOT NULL, sid TEXT, skey TEXT, t INTEGER NOT NULL, j TEXT NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_room ON ev (room, seq)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_sid ON ev (topic, sid)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_skey ON ev (skey)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ev_t ON ev (kind, t)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sub (endpoint TEXT PRIMARY KEY, room TEXT NOT NULL, topic TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, t INTEGER NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS sub_topic ON sub (topic)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS sub_room ON sub (room)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS file (id TEXT NOT NULL, part INTEGER NOT NULL, t INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, part))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS file_t ON file (t)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)'),
    env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('epoch', ?)").bind(rid(10)),
  ]).catch(e => { READY = null; throw e; });
}

let lastClean = 0;
function maybeClean(env, ctx) { // une fois par heure : on oublie ce qui a plus de 8 jours
  if (Date.now() - lastClean < 3600e3) return;
  lastClean = Date.now();
  const lim = now() - KEEP;
  ctx.waitUntil(env.DB.batch([
    env.DB.prepare("DELETE FROM ev WHERE kind = 'm' AND t < ?").bind(lim),
    env.DB.prepare('DELETE FROM file WHERE t < ?').bind(lim),
  ]).catch(() => {}));
}

// ---------- messages ----------
function clean(o) { // les champs d'un message, vérifiés et bornés comme chez ntfy
  const topic = str(o.topic, 80);
  if (!TOPIC.test(topic)) throw new Refus(403, 'sujet refusé');
  const m = { topic };
  if (o.title != null) m.title = str(o.title, 250);
  if (o.message != null) m.message = str(o.message, /-(boutons|courses|taches)$/.test(topic) ? MAX_STATE : MAX_MSG);
  const p = parseInt(o.priority, 10); m.priority = p >= 1 && p <= 5 ? p : 3;
  const tags = Array.isArray(o.tags) ? o.tags : typeof o.tags === 'string' ? o.tags.split(',') : [];
  m.tags = tags.slice(0, 10).map(t => str(t, 64).trim()).filter(Boolean);
  if (o.click) m.click = str(o.click, 512);
  let acts = o.actions;
  if (typeof acts === 'string') { try { acts = JSON.parse(acts); } catch (e) { acts = []; } }
  if (Array.isArray(acts) && acts.some(a => a && a.action === 'http' && a.label && a.url)) {
    m.actions = acts.slice(0, 3).filter(a => a && a.action === 'http' && a.label && a.url).map(a => ({
      action: 'http', label: str(a.label, 40), url: str(a.url, 512), method: str(a.method || 'POST', 8),
      headers: a.headers && typeof a.headers === 'object' ? { 'Content-Type': 'application/json' } : undefined,
      body: a.body != null ? str(a.body, 2048) : undefined, clear: !!a.clear,
    }));
  }
  if (o.sequence_id && /^[-_A-Za-z0-9]{1,64}$/.test(o.sequence_id)) m.sequence_id = o.sequence_id;
  return m;
}
function skeyOf(m) { // listes, boutons, statuts, « vu » : seul le dernier état compte (par personne pour statut et vu)
  const kind = TOPIC.exec(m.topic)[2];
  if (kind === 'boutons' || kind === 'courses' || kind === 'taches') return m.topic;
  if (kind === 'statut' || kind === 'vu') { let r = ''; try { r = String(JSON.parse(m.message).r || ''); } catch (e) {} return m.topic + ':' + r.slice(0, 4); }
  return null;
}
async function store(env, m) {
  const room = 'psst-' + TOPIC.exec(m.topic)[1], skey = skeyOf(m);
  const st = [];
  if (skey) st.push(env.DB.prepare('DELETE FROM ev WHERE skey = ?').bind(skey));
  st.push(env.DB.prepare('INSERT INTO ev (room, topic, kind, sid, skey, t, j) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(room, m.topic, skey ? 's' : 'm', m.event === 'message' ? m.sequence_id || null : null, skey, m.time, JSON.stringify(m)));
  await env.DB.batch(st);
}
async function already(env, m) { // renvoi d'un message déjà reçu (la réponse du serveur s'était perdue en route) : on ne le garde et ne l'annonce qu'une fois
  if (!m.sequence_id || !/-(a|b)$/.test(m.topic)) return null;
  const r = await env.DB.prepare("SELECT j FROM ev WHERE topic = ? AND sid = ? AND kind = 'm' LIMIT 1").bind(m.topic, m.sequence_id).first();
  return r ? JSON.parse(r.j) : null;
}
async function publish(env, ctx, o, opt) {
  const m = clean(o), dup = await already(env, m);
  if (dup) return dup;
  m.id = rid(12); m.time = now(); m.event = 'message';
  if (!m.sequence_id) m.sequence_id = m.id;
  const out = { id: m.id, time: m.time, event: m.event, ...m };
  await store(env, out);
  const phones = await notify(env, ctx, out, opt);
  return phones == null ? out : { ...out, phones }; // phones : nombre de téléphones que l'on fait sonner
}
async function publishFile(env, ctx, q, data, opt) { // data : octets, ou texte base64
  const m = clean(q), dup = await already(env, m);
  if (dup) return dup;
  m.id = rid(12); m.time = now(); m.event = 'message';
  if (!m.sequence_id) m.sequence_id = m.id;
  const fid = rid(24), text = typeof data === 'string', len = text ? data.length : data.byteLength, size = text ? b64Size(data) : len, st = [];
  for (let i = 0, part = 0; i < len; i += PART, part++) st.push(env.DB.prepare('INSERT INTO file (id, part, t, data) VALUES (?, ?, ?, ?)').bind(fid, part, m.time, data.slice(i, i + PART)));
  await env.DB.batch(st);
  m.attachment = { name: str(q.filename, 120) || 'psst.bin', type: 'application/octet-stream', size, expires: m.time + KEEP, url: opt.pub + '/v2/file/' + fid };
  const out = { id: m.id, time: m.time, event: m.event, ...m };
  await store(env, out);
  const phones = await notify(env, ctx, out, opt);
  return phones == null ? out : { ...out, phones };
}
async function unpublish(env, ctx, topic, sid, opt = {}) {
  if (!TOPIC.test(topic)) throw new Refus(403, 'sujet refusé');
  if (!/^[-_A-Za-z0-9]{1,64}$/.test(sid)) throw new Refus(400, 'message inconnu');
  const old = await env.DB.prepare("SELECT j FROM ev WHERE topic = ? AND sid = ? AND kind = 'm'").bind(topic, sid).all();
  const st = [env.DB.prepare("DELETE FROM ev WHERE topic = ? AND sid = ? AND kind = 'm'").bind(topic, sid)];
  for (const r of old.results) { // la photo ou le vocal partent avec
    try { const u = JSON.parse(r.j).attachment; const f = u && /\/v2\/file\/([A-Za-z0-9]+)$/.exec(u.url); if (f) st.push(env.DB.prepare('DELETE FROM file WHERE id = ?').bind(f[1])); } catch (e) {}
  }
  await env.DB.batch(st);
  const d = { id: rid(12), time: now(), event: 'message_delete', topic, sequence_id: sid };
  await store(env, d);
  if (/-(a|b)$/.test(topic)) {
    const subs = await subsOf(env, topic);
    if (subs.length) ctx.waitUntil(Promise.all(subs.map(s => pushTo(env, s, { k: 'del', topic, sid }, { ttl: 3600, urgency: 'normal' }))));
    else if (!opt.noFallback) ctx.waitUntil(toNtfy(env, 'GET', '/' + topic + '/' + sid + '/delete', '', null).catch(() => {}));
  }
  return d;
}

// ---------- notifications ----------
function subsOf(env, topic) { return env.DB.prepare('SELECT endpoint, p256dh, auth FROM sub WHERE topic = ?').bind(topic).all().then(r => r.results); }
function replies(m) { // les réponses proposées, lues dans les boutons de la notification (format ntfy)
  const rp = []; let re = null;
  for (const a of m.actions || []) {
    try { const b = JSON.parse(a.body || ''); if (b && b.message && TOPIC.test(str(b.topic, 80))) { rp.push([str(a.label, 40), str(b.message, 200)]); re = re || { topic: b.topic, title: str(b.title, 120), tags: Array.isArray(b.tags) ? b.tags.slice(0, 4) : ['reply'], click: str(b.click, 300) }; } } catch (e) {}
  }
  return { rp, re };
}
async function notify(env, ctx, m, opt = {}) {
  if (!/-(a|b)$/.test(m.topic)) return null; // seuls les messages font sonner
  const subs = await subsOf(env, m.topic);
  if (!subs.length) { // ce téléphone n'a pas encore activé les notifications de Psst : on passe par ntfy, comme avant
    if (!opt.noFallback) ctx.waitUntil(toNtfy(env, 'POST', '/', '', JSON.stringify(ntfyCopy(m, m.sequence_id))).catch(() => {}));
    return 0;
  }
  const { rp, re } = replies(m);
  const tags = m.tags || [];
  const d = { k: 'msg', id: m.id, time: m.time, topic: m.topic, title: str(m.title, 120), message: str(m.message, 600), priority: m.priority, tags, sid: m.sequence_id, rp, re };
  if (m.attachment) d.att = 1;
  const quiet = (m.priority || 3) <= 2;
  ctx.waitUntil(Promise.all(subs.map(s => pushTo(env, s, d, { ttl: 86400, urgency: quiet ? 'normal' : 'high' }))).then(codes => {
    // aucune notification n'a pu partir (service de notifications en panne, abonnement refusé) : ntfy, en secours
    if (!opt.noFallback && !codes.some(c => c >= 200 && c < 300)) return toNtfy(env, 'POST', '/', '', JSON.stringify(ntfyCopy(m, m.sequence_id))).catch(() => {});
  }));
  return subs.length;
}
function ntfyCopy(m, sid) { // ce qu'on transmet à ntfy pendant la transition (sans photo ni vocal : l'appli ntfy ne sait pas les déchiffrer)
  const o = { topic: m.topic, title: m.title, message: m.message, priority: m.priority, tags: m.tags, click: m.click, sequence_id: sid };
  if (m.attachment) o.message = (m.message || '') + ' · ouvre Psst';
  if (Array.isArray(m.actions) && m.actions.length) o.actions = m.actions;
  return o;
}

// Web Push (RFC 8291 : chiffrement aes128gcm ; RFC 8292 : identification VAPID)
let VAPID = null;
async function vapid(env) {
  if (VAPID) return VAPID;
  let row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const v = JSON.stringify({ jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) });
    await env.DB.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('vapid', ?)").bind(v).run();
    row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'vapid'").first();
  }
  const o = JSON.parse(row.v);
  const key = await crypto.subtle.importKey('jwk', o.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return VAPID = { key, pub: o.pub, jwt: new Map() };
}
async function vapidAuth(env, endpoint) {
  const v = await vapid(env), aud = new URL(endpoint).origin, t = now();
  let c = v.jwt.get(aud);
  if (!c || c.exp - t < 3600) {
    const exp = t + 12 * 3600;
    const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))) + '.' + b64u(enc.encode(JSON.stringify({ aud, exp, sub: SUBJECT })));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, enc.encode(head));
    c = { t: head + '.' + b64u(sig), exp };
    v.jwt.set(aud, c);
  }
  return 'vapid t=' + c.t + ', k=' + v.pub;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
async function encryptPush(p256dh, authSecret, text) {
  const ua = ub64(p256dh), auth = ub64(authSecret);
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(enc.encode('WebPush: info\0'), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([65]), asPub, ct);
}
async function pushTo(env, s, data, { ttl, urgency }) {
  let r;
  try {
    const body = await encryptPush(s.p256dh, s.auth, JSON.stringify(data));
    r = await fetch(s.endpoint, { method: 'POST', body, headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: urgency, Authorization: await vapidAuth(env, s.endpoint) } });
  } catch (e) { return 0; }
  if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM sub WHERE endpoint = ?').bind(s.endpoint).run().catch(() => {}); // abonnement périmé
  return r.status;
}

// ---------- ntfy (transition) ----------
// ntfy.sh répond parfois mal aux serveurs de Cloudflare (limite atteinte, connexion qui traîne) : 3 essais de 5 secondes au plus.
async function toNtfy(env, method, path, search, body) {
  let last = null;
  for (let i = 0; i < 3; i++) {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 5000);
    try {
      const x = await fetch((env.NTFY_URL || NTFY) + path + search, { method, body, headers: body instanceof ArrayBuffer ? { 'Content-Type': 'application/octet-stream' } : {}, signal: ac.signal });
      if ((x.status === 429 || x.status >= 500) && i < 2) { await x.body?.cancel(); continue; }
      return x;
    } catch (e) { last = e; } finally { clearTimeout(timer); }
  }
  throw last || new Error('ntfy ne répond pas');
}
async function relay(env, method, path, search, body, cors) { // ancien relais pur, si la base n'est pas encore branchée
  try {
    const r = await toNtfy(env, method, path, search, body);
    return new Response(r.body, { status: r.status, headers: { ...cors, 'Content-Type': r.headers.get('Content-Type') || 'application/json' } });
  } catch (e) {
    return new Response(JSON.stringify({ http: 504, error: 'ntfy ne répond pas' }), { status: 504, headers: { ...cors, 'Content-Type': 'application/json' } });
  }
}
