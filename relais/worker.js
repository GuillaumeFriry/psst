// Relais Psst → ntfy.sh (Cloudflare Worker)
//
// Depuis le 16 décembre 2026, ntfy.sh refuse les envois qui viennent directement
// d'une page web hébergée ailleurs. Psst confie donc ses envois à ce relais, qui les
// transmet à ntfy.sh depuis un serveur, comme ntfy le recommande.
// La réception (abonnements) continue d'aller directement chez ntfy.sh.
//
// Le relais n'accepte que :
//   - les requêtes venant de la page Psst (en-tête Origin),
//   - les sujets au format de Psst (psst-<code>-a, -b, -vu, -statut, -boutons, -courses, -taches, -retrait),
//   - des envois de 2,2 Mo au plus.

const ORIGINS = ['https://guillaumefriry.github.io'];
const NTFY = 'https://ntfy.sh';
const TOPIC = /^psst-[A-Za-z0-9]{6,40}-(a|b|vu|statut|boutons|courses|taches|retrait)$/;
const MAX = 2.2e6;

export default {
  async fetch(req) {
    const origin = req.headers.get('Origin') || '';
    const okOrigin = ORIGINS.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const say = (status, error) =>
      new Response(JSON.stringify({ http: status, error }), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!okOrigin) return say(403, 'origine refusée');

    const url = new URL(req.url);
    const path = url.pathname;
    let body = null;

    if (req.method === 'POST' && path === '/') {
      // envoi d'un message (JSON) : { topic, title, message, ... }
      body = await req.text();
      if (body.length > 64e3) return say(413, 'message trop long');
      let topic = '';
      try { topic = String(JSON.parse(body).topic || ''); } catch (e) { return say(400, 'JSON invalide'); }
      if (!TOPIC.test(topic)) return say(403, 'sujet refusé');
    } else if (req.method === 'POST' && /^\/[^/]+$/.test(path)) {
      // envoi d'une photo ou d'un vocal (fichier chiffré), titre et options dans l'adresse
      if (!TOPIC.test(path.slice(1))) return say(403, 'sujet refusé');
      body = await req.arrayBuffer();
      if (body.byteLength > MAX) return say(413, 'fichier trop gros');
    } else if (req.method === 'GET' && /^\/[^/]+\/[A-Za-z0-9_-]{1,64}\/delete$/.test(path)) {
      // retrait d'un message (bouton « Annuler »)
      if (!TOPIC.test(path.split('/')[1])) return say(403, 'sujet refusé');
    } else if (req.method === 'GET' && path === '/v1/account') {
      // limites du jour, pour le diagnostic
    } else {
      return say(404, 'inconnu');
    }

    // ntfy.sh répond parfois mal aux serveurs de Cloudflare (limite atteinte, connexion qui traîne) :
    // on réessaie jusqu'à 3 fois, 5 secondes au plus chacune.
    let r = null;
    for (let i = 0; i < 3 && !r; i++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 5000);
      try {
        const x = await fetch(NTFY + path + url.search, {
          method: req.method,
          body,
          headers: body instanceof ArrayBuffer ? { 'Content-Type': 'application/octet-stream' } : {},
          signal: ac.signal,
        });
        if ((x.status === 429 || x.status >= 500) && i < 2) await x.body?.cancel();
        else r = x;
      } catch (e) {
        if (i === 2) return say(504, 'ntfy ne répond pas');
      } finally {
        clearTimeout(timer);
      }
    }
    return new Response(r.body, {
      status: r.status,
      headers: { ...cors, 'Content-Type': r.headers.get('Content-Type') || 'application/json' },
    });
  },
};
