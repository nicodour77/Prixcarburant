// Cours de clôture quotidien du Brent (contrat à terme BZ=F, $/baril) sur environ un mois.
// Appel : /.netlify/functions/brent -> { source, unit, days: [{ date: 'AAAA-MM-JJ', v }] }
// Les sources gratuites (Yahoo Finance) n'autorisent pas les appels depuis un navigateur (pas de CORS) :
// cette fonction sert de relais, avec un cache CDN d'une heure.
const SOURCE = 'https://query1.finance.yahoo.com/v8/finance/chart/BZ=F?range=1mo&interval=1d';

const json = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache,
    'Netlify-CDN-Cache-Control': cache,
  },
});

export default async () => {
  try {
    const res = await fetch(SOURCE, { headers: { 'User-Agent': 'Mozilla/5.0 (prixcarburant)' } });
    if (!res.ok) return json({ error: `Source ${res.status}` }, 502);
    const r = (await res.json())?.chart?.result?.[0];
    const ts = r?.timestamp || [];
    const close = r?.indicators?.quote?.[0]?.close || [];
    // Date de séance dans le fuseau de la bourse (gmtoffset en secondes).
    const offset = (r?.meta?.gmtoffset || 0) * 1000;
    const days = ts
      .map((t, i) => ({ date: new Date(t * 1000 + offset).toISOString().slice(0, 10), v: close[i] }))
      .filter((d) => typeof d.v === 'number')
      .map((d) => ({ date: d.date, v: Math.round(d.v * 100) / 100 }));
    if (!days.length) return json({ error: 'Aucune donnée' }, 502);
    return json({ source: 'Yahoo Finance (BZ=F)', unit: '$/baril', days }, 200, 'public, max-age=3600');
  } catch (e) {
    return json({ error: String(e?.message || e) }, 502);
  }
};
