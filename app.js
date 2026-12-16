'use strict';

// Données officielles (flux instantané prix-carburants.gouv.fr), API Opendatasoft, CORS ouvert, sans clé.
const API =
  'https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records';
const FUEL_LABELS = { sp95: 'SP95', e10: 'SP95-E10', sp98: 'SP98', gazole: 'Gazole', e85: 'E85', gplc: 'GPL' };
const STALE_DAYS = 3; // au-delà, le prix est signalé comme ancien
const PREFS_KEY = 'prixcarburant.v1';

const $ = (id) => document.getElementById(id);
const els = {
  fuel: $('fuel'), radius: $('radius'), sort: $('sort'), refresh: $('refresh'),
  status: $('status'), list: $('list'), map: $('map'), title: $('fuel-title'),
};

let position = null; // { lat, lon }
let stations = [];
let map = null;
let markersLayer = null;
let view = 'list';

// ---------- préférences ----------
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (p.fuel && FUEL_LABELS[p.fuel]) els.fuel.value = p.fuel;
    if (p.radius) els.radius.value = String(p.radius);
    // Le tri mémorisé n'est repris que s'il a été choisi explicitement (sinon : distance, le défaut).
    if (p.sort && p.sortChosen) els.sort.value = p.sort;
  } catch { /* stockage indisponible : valeurs par défaut */ }
  if (!els.radius.value) els.radius.value = '10'; // valeur mémorisée invalide
  if (!els.sort.value) els.sort.value = 'distance';
}
function savePrefs({ sortChosen = false } = {}) {
  try {
    const prev = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      fuel: els.fuel.value, radius: els.radius.value, sort: els.sort.value,
      sortChosen: sortChosen || !!prev.sortChosen,
    }));
  } catch { /* ignore */ }
}

// ---------- enseignes et logos ----------
// Le jeu de données officiel ne donne pas l'enseigne : elle vient de l'API communautaire prix-carburants.2aaz.fr
// (mêmes identifiants de station, CORS ouvert, sans clé). Mise en cache locale 30 jours par station.
const BRAND_API = 'https://api.prix-carburants.2aaz.fr';
const BRANDS_KEY = 'prixcarburant.brands.v1';
const BRAND_TTL = 30 * 86400000;
// Enseigne (normalisée, sans accents) -> nom affiché + domaine dont l'icône sert de logo.
const BRAND_LOGOS = [
  [/total/, 'TotalEnergies', 'totalenergies.fr'],
  [/leclerc/, 'E.Leclerc', 'e.leclerc'],
  [/carrefour/, 'Carrefour', 'carrefour.fr'],
  [/intermarche/, 'Intermarché', 'intermarche.com'],
  [/(^|\s)(super|hyper|systeme)\s*u$|^u\s*express$|^u$/, 'Système U', 'magasins-u.com'],
  [/auchan/, 'Auchan', 'auchan.fr'],
  [/esso/, 'Esso', 'esso.fr'],
  [/^bp\b/, 'BP', 'bp.com'],
  [/shell/, 'Shell', 'shell.fr'],
  [/avia/, 'Avia', 'avia-france.fr'],
  [/casino|geant/, 'Casino', 'casino.fr'],
  [/agip|^eni\b/, 'Eni', 'eni.com'],
  [/dyneff/, 'Dyneff', 'dyneff.fr'],
  [/netto/, 'Netto', 'netto.fr'],
  [/cora/, 'Cora', 'cora.fr'],
  [/leader\s*price/, 'Leader Price', 'leaderprice.fr'],
  [/spar/, 'Spar', 'spar.fr'],
  [/match/, 'Match', 'supermarchesmatch.fr'],
  [/colruyt/, 'Colruyt', 'colruyt.fr'],
  [/monoprix/, 'Monoprix', 'monoprix.fr'],
  [/costco/, 'Costco', 'costco.fr'],
];
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

function brandInfo(raw) {
  const n = norm(raw);
  if (!n || /sans enseigne/.test(n)) return null;
  const hit = BRAND_LOGOS.find(([re]) => re.test(n));
  return hit ? { name: hit[1], logo: `https://www.google.com/s2/favicons?domain=${hit[2]}&sz=64` } : { name: raw, logo: null };
}

function readBrandCache() {
  try { return JSON.parse(localStorage.getItem(BRANDS_KEY) || '{}'); } catch { return {}; }
}
function writeBrandCache(c) {
  try { localStorage.setItem(BRANDS_KEY, JSON.stringify(c)); } catch { /* quota : tant pis */ }
}

async function brandApi(path, range) {
  const res = await fetch(`${BRAND_API}${path}`, range ? { headers: { Range: range } } : undefined);
  if (!res.ok) throw new Error(`Enseignes : HTTP ${res.status}`);
  return res.json();
}

// Exécute les tâches avec au plus `n` requêtes simultanées (pour ménager l'API).
async function pool(tasks, n) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (i < tasks.length) { const k = i++; out[k] = await tasks[k]().catch(() => null); }
  }));
  return out;
}

// Renseigne s.brand pour chaque station ; renvoie true si des enseignes ont été ajoutées (il faut redessiner).
async function loadBrands(list, pos, radiusKm) {
  const cache = readBrandCache();
  const now = Date.now();
  const apply = () => list.forEach((s) => { const c = cache[s.id]; s.brand = c && c.b ? brandInfo(c.b) : null; });
  apply();
  const fromCache = list.some((s) => s.brand); // la liste a été dessinée avant : à redessiner
  const missing = list.filter((s) => !(cache[s.id] && now - cache[s.id].t < BRAND_TTL));
  if (!missing.length) return fromCache;

  const found = new Map();
  if (missing.length <= 8) {
    // Peu de stations : une requête par station.
    const res = await pool(missing.map((s) => () => brandApi(`/station/${s.id}?responseFields=Brand`)), 4);
    res.forEach((r) => r && found.set(String(r.id), r.Brand?.name));
  } else {
    // Sinon : stations autour du point, triées par distance, par pages de 20 jusqu'à couvrir le rayon.
    const pages = Math.min(50, Math.ceil(list.length / 20) + 2);
    const res = await pool(Array.from({ length: pages }, (_, p) => () =>
      brandApi(`/stations/around/${pos.lat},${pos.lon}?responseFields=Brand`, `station=${p * 20 + 1}-${p * 20 + 20}`)), 4);
    res.flat().forEach((r) => r && found.set(String(r.id), r.Brand?.name));
  }
  if (!found.size) return fromCache; // API indisponible : on réessaiera au prochain chargement
  for (const s of missing) cache[s.id] = { b: found.get(String(s.id)) || null, t: now };
  writeBrandCache(cache);
  apply();
  return true;
}

function initials(name) {
  return norm(name).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
}
function logoHtml(s, cls = 'logo') {
  const b = s.brand;
  if (!b) return `<span class="${cls} empty" aria-hidden="true">⛽</span>`;
  const fallback = `<span class="${cls} initials" title="${esc(b.name)}">${esc(initials(b.name))}</span>`;
  return b.logo
    ? `<img class="${cls}" src="${esc(b.logo)}" alt="${esc(b.name)}" title="${esc(b.name)}" loading="lazy" referrerpolicy="no-referrer" data-fallback="${esc(fallback)}">`
    : fallback;
}
// Logo introuvable -> pastille avec les initiales.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.dataset.fallback) img.outerHTML = img.dataset.fallback;
}, true);

// ---------- utilitaires ----------
function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle('error', isError);
}
function haversineKm(a, b) {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtPrice = (p) => p.toFixed(3).replace('.', ',');
const fmtKm = (d) => (d < 1 ? `${Math.round(d * 1000)} m` : `${d.toFixed(1).replace('.', ',')} km`);
function fmtAge(date) {
  const mins = Math.round((Date.now() - date.getTime()) / 60000);
  if (mins < 60) return `il y a ${Math.max(mins, 1)} min`;
  const h = Math.round(mins / 60);
  if (h < 24) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function titleCase(s) {
  return String(s || '').toLowerCase().replace(/(^|[\s\-'])(\p{L})/gu, (m, p, l) => p + l.toUpperCase());
}

// ---------- géolocalisation ----------
function locate() {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) return reject(new Error('Géolocalisation non disponible sur cet appareil.'));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      (err) => reject(new Error(
        err.code === 1 ? 'Accès à la position refusé. Autorisez la localisation pour ce site puis actualisez.'
          : err.code === 3 ? 'La position a mis trop de temps à arriver. Réessayez.'
          : 'Position indisponible.'
      )),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  });
}

// ---------- API ----------
// Nom du carburant dans les champs « rupture » du jeu de données.
const FUEL_DATA_NAME = { sp95: 'SP95', e10: 'E10', sp98: 'SP98', gazole: 'Gazole', e85: 'E85', gplc: 'GPLc' };
const FALLBACK = { sp95: 'sp98' }; // carburant affiché à défaut du carburant choisi
const PAGE = 100;       // maximum de l'API par requête
const MAX_STATIONS = 1000;

async function fetchPage(where, offset) {
  const params = new URLSearchParams({
    where,
    select: 'id,adresse,ville,cp,geom,sp95_prix,sp95_maj,e10_prix,e10_maj,sp98_prix,sp98_maj,gazole_prix,gazole_maj,'
      + 'e85_prix,e85_maj,gplc_prix,gplc_maj,horaires_automate_24_24,carburants_rupture_temporaire',
    order_by: 'id', // ordre stable pour la pagination
    limit: String(PAGE),
    offset: String(offset),
  });
  const res = await fetch(`${API}?${params}`);
  if (!res.ok) throw new Error(`Le service de prix a répondu ${res.status}.`);
  return res.json();
}

// Toutes les stations du rayon, qu'elles vendent ou non le carburant choisi.
async function fetchStations(pos, fuel, radiusKm) {
  const where = `within_distance(geom, geom'POINT(${pos.lon} ${pos.lat})', ${radiusKm}km)`;
  const first = await fetchPage(where, 0);
  const total = first.total_count || 0;
  const offsets = [];
  for (let o = PAGE; o < Math.min(total, MAX_STATIONS); o += PAGE) offsets.push(o);
  const rest = await Promise.all(offsets.map((o) => fetchPage(where, o)));
  const rows = [first, ...rest].flatMap((d) => d.results || []);
  const list = rows
    .filter((r) => r.geom)
    .map((r) => {
      // Sans le carburant choisi, on affiche celui de repli (SP98 pour le SP95) s'il est vendu.
      const fb = FALLBACK[fuel];
      const shown = r[`${fuel}_prix`] > 0 ? fuel : fb && r[`${fb}_prix`] > 0 ? fb : null;
      const prix = shown ? r[`${shown}_prix`] : null;
      const maj = shown && r[`${shown}_maj`] ? new Date(r[`${shown}_maj`]) : null;
      const others = Object.keys(FUEL_LABELS)
        .filter((f) => f !== fuel && f !== shown && r[`${f}_prix`] > 0)
        .map((f) => ({ fuel: f, prix: r[`${f}_prix`] }));
      return {
        id: r.id,
        adresse: titleCase(r.adresse),
        ville: titleCase(r.ville),
        cp: r.cp,
        lat: r.geom.lat,
        lon: r.geom.lon,
        prix,
        fuel: shown,              // carburant du prix affiché
        fallback: shown != null && shown !== fuel,
        maj,
        stale: prix != null && (!maj || Date.now() - maj.getTime() > STALE_DAYS * 86400000),
        rupture: String(r.carburants_rupture_temporaire || '').split(/[;,]\s*|\s+/).includes(FUEL_DATA_NAME[fuel]),
        others,
        h24: r.horaires_automate_24_24 === 'Oui',
        distance: haversineKm(pos, { lat: r.geom.lat, lon: r.geom.lon }),
      };
    });
  return { list, total };
}

// ---------- rendu ----------
function priceTiers(list) {
  // Les prix récents servent de référence : terciles bon marché / moyen / cher.
  const prices = list.filter((s) => s.prix != null && !s.stale).map((s) => s.prix).sort((a, b) => a - b);
  if (prices.length < 3) return () => '';
  const q = (f) => prices[Math.min(prices.length - 1, Math.floor(f * prices.length))];
  const lo = q(1 / 3), hi = q(2 / 3);
  return (p) => (p <= lo ? 'cheap' : p >= hi ? 'dear' : 'mid');
}

function sorted() {
  const key = els.sort.value;
  // Distance : toutes les stations par éloignement. Prix : celles avec un prix d'abord, les autres ensuite par distance.
  if (key === 'distance') return [...stations].sort((a, b) => a.distance - b.distance);
  return [...stations].sort((a, b) =>
    (a.prix == null) - (b.prix == null)
    || (a.prix == null ? a.distance - b.distance : a.prix - b.prix || a.distance - b.distance)
  );
}

const othersText = (s) => s.others.map((o) => `${FUEL_LABELS[o.fuel]} ${fmtPrice(o.prix)}`).join(' · ');

function navLinks(s) {
  const dest = `${s.lat},${s.lon}`;
  return `<a href="https://www.google.com/maps/dir/?api=1&destination=${dest}" target="_blank" rel="noopener">Google Maps</a>`;
}

// ---------- historique 7 jours ----------
// Fichiers officiels quotidiens (zip ~1 Mo, CORS ouvert) : dernier prix connu de chaque station à la fin du jour.
// J-6 à J-1 sont téléchargés une fois (Cache Storage, fichiers immuables) ; aujourd'hui = prix du flux instantané.
const HISTORY_DAYS = 7;
const DAY_URL = (ymd) => `https://donnees.roulez-eco.fr/opendata/jour/${ymd}`;
const FUEL_XML = { Gazole: 'gazole', SP95: 'sp95', E85: 'e85', GPLc: 'gplc', E10: 'e10', SP98: 'sp98' };
const dayCache = new Map(); // ymd -> Promise<Map<id, {fuel: {v, maj}}>>

const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
function pastDays() {
  const out = [];
  for (let i = HISTORY_DAYS - 1; i >= 1; i--) {
    const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - i);
    out.push(d);
  }
  return out;
}

async function fetchZip(url) {
  let cache = null;
  try { cache = await caches.open('prixcarburant-jours'); } catch { /* Cache API indisponible */ }
  let res = cache && (await cache.match(url));
  if (!res) {
    // Le CDN du site officiel sert ses copies en cache sans l'en-tête CORS : un paramètre unique force
    // une réponse de l'origine, qui l'inclut. Un nouvel essai en cas d'échec réseau.
    const get = () => fetch(`${url}?v=${Date.now()}${Math.random().toString(36).slice(2, 8)}`, { cache: 'no-store' });
    res = await get().catch(get);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (cache) await cache.put(url, res.clone()).catch(() => {});
  }
  return new Uint8Array(await res.arrayBuffer());
}

// Extrait le premier fichier d'un zip (méthode deflate) via le répertoire central.
async function unzipFirst(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip invalide');
  const cd = dv.getUint32(eocd + 16, true);
  const method = dv.getUint16(cd + 10, true);
  const csize = dv.getUint32(cd + 20, true);
  const lho = dv.getUint32(cd + 42, true);
  const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
  const data = buf.subarray(start, start + csize);
  const raw = method === 0 ? data
    : new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  return new TextDecoder('iso-8859-1').decode(raw);
}

function parseDay(xml) {
  const byId = new Map();
  const reP = /<prix nom="([^"]+)"[^>]*?maj="([^"]+)"[^>]*?valeur="([^"]+)"/g;
  for (const chunk of xml.split('<pdv id="').slice(1)) {
    const id = chunk.slice(0, chunk.indexOf('"'));
    const end = chunk.indexOf('</pdv>');
    const body = end >= 0 ? chunk.slice(0, end) : chunk;
    let m, prices = null;
    reP.lastIndex = 0;
    while ((m = reP.exec(body))) {
      const f = FUEL_XML[m[1]];
      if (f) (prices ||= {})[f] = { v: parseFloat(m[3]), maj: m[2] };
    }
    if (prices) byId.set(id, prices);
  }
  return byId;
}

function loadDay(d) {
  const key = ymd(d);
  if (!dayCache.has(key)) {
    const p = fetchZip(DAY_URL(key)).then(unzipFirst).then(parseDay);
    p.catch(() => dayCache.delete(key)); // permettre un nouvel essai
    dayCache.set(key, p);
  }
  return dayCache.get(key);
}

// Cours quotidien du Brent ($/baril) via la fonction Netlify (relais : la source n'autorise pas le CORS).
// Indisponible (hébergement sans fonctions, source en panne) -> le graphique s'affiche sans le Brent.
const BRENT_URL = '/.netlify/functions/brent';
let brentPromise = null;
function loadBrent() {
  brentPromise ||= fetch(BRENT_URL)
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => (Array.isArray(d?.days) && d.days.length ? d.days : null))
    .catch(() => null);
  return brentPromise;
}
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// Dernière clôture connue à cette date (pas de cotation le week-end : on garde celle du vendredi).
function brentAt(days, date) {
  const key = isoDay(date);
  let v = null;
  for (const d of days) { if (d.date <= key) v = d.v; else break; }
  return v;
}

async function stationHistory(s, fuel) {
  const days = pastDays();
  const [results, brent] = await Promise.all([Promise.allSettled(days.map(loadDay)), loadBrent()]);
  const points = days.map((d, i) => {
    const r = results[i];
    const p = r.status === 'fulfilled' ? r.value.get(String(s.id))?.[fuel] : null;
    return { date: d, v: p ? p.v : null, missing: r.status !== 'fulfilled' };
  });
  points.push({ date: new Date(), v: s.prix, today: true });
  if (brent) points.forEach((p) => { p.b = brentAt(brent, p.date); });
  points.fuel = fuel; // pour la légende
  return points;
}

const fmtDay = (d) => d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' }).replace('.', '');

function historyHtml(points) {
  const vals = points.filter((p) => p.v != null).map((p) => p.v);
  if (vals.length < 2) return '<p class="hist-msg">Pas assez de données sur 7 jours pour cette station.</p>';
  const min = Math.min(...vals), max = Math.max(...vals);
  // Brent sur un axe secondaire (à droite), avec sa propre échelle.
  const bKnown = points.map((p, i) => ({ v: p.b, i })).filter((p) => p.v != null);
  const hasBrent = bKnown.length >= 2;
  const W = 320, H = 120, padL = 24, padR = hasBrent ? 44 : 24, padTop = 22, padBot = 26;
  const span = max - min;
  const mid = (padTop + H - padBot) / 2;
  const x = (i) => padL + (i * (W - padL - padR)) / (points.length - 1);
  const y = (v) => (span ? padTop + ((max - v) * (H - padTop - padBot)) / span : mid);
  let brentSvg = '', brentText = '';
  if (hasBrent) {
    const bVals = bKnown.map((p) => p.v);
    const bMin = Math.min(...bVals), bMax = Math.max(...bVals), bSpan = bMax - bMin;
    const by = (v) => (bSpan ? padTop + ((bMax - v) * (H - padTop - padBot)) / bSpan : mid);
    const fmtB = (v) => v.toFixed(1).replace('.', ',');
    const ax = W - padR + 10;
    const bPath = bKnown.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${by(p.v).toFixed(1)}`).join(' ');
    brentSvg = `
      <path class="brent" d="${bPath}"/>
      ${bKnown.map((p) => `<circle class="brent" cx="${x(p.i)}" cy="${by(p.v)}" r="2"/>`).join('')}
      <line class="axis" x1="${ax}" y1="${padTop}" x2="${ax}" y2="${H - padBot}"/>
      <text class="b" x="${ax + 3}" y="${by(bMax) + 3}">${fmtB(bMax)}</text>
      ${bSpan ? `<text class="b" x="${ax + 3}" y="${by(bMin) + 3}">${fmtB(bMin)}</text>` : ''}
      <text class="b" x="${ax + 3}" y="${padTop - 10}">$/bl</text>`;
    const b0 = bKnown[0].v, b1 = bKnown[bKnown.length - 1].v, pct = ((b1 - b0) / b0) * 100;
    const bTrend = Math.abs(pct) < 0.05 ? 'stable'
      : `${pct > 0 ? '▲ +' : '▼ −'}${Math.abs(pct).toFixed(1).replace('.', ',')} %`;
    brentText = `<p class="hist-msg legend"><span class="key price"></span>Prix ${esc(FUEL_LABELS[points.fuel] || '')} (€/L)
      <span class="key brent"></span>Brent ($/baril) : ${fmtB(b0)} → ${fmtB(b1)}
      <span class="${pct > 0.05 ? 'up' : pct < -0.05 ? 'down' : ''}">${bTrend}</span></p>`;
  }
  const known = points.map((p, i) => ({ ...p, i })).filter((p) => p.v != null);
  const path = known.map((p, k) => `${k ? 'L' : 'M'}${x(p.i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const dots = known.map((p) => {
    const prev = known[known.indexOf(p) - 1];
    const label = !prev || prev.v !== p.v || p.today; // n'étiqueter que les changements
    return `<circle cx="${x(p.i)}" cy="${y(p.v)}" r="3.5"/>` +
      (label ? `<text x="${x(p.i)}" y="${y(p.v) - 8}" text-anchor="middle" class="v">${fmtPrice(p.v)}</text>` : '');
  }).join('');
  const days = points.map((p, i) =>
    `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" class="d">${p.today ? 'auj.' : fmtDay(p.date)}</text>`).join('');
  const first = known[0].v, last = known[known.length - 1].v, diff = last - first;
  const trend = Math.abs(diff) < 0.0005 ? 'stable sur 7 jours'
    : `${diff > 0 ? '▲ +' : '▼ '}${fmtPrice(diff).replace('-', '−')} € sur 7 jours`;
  return `
    <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Évolution du prix sur 7 jours${hasBrent ? ' et du cours du Brent' : ''}">
      ${brentSvg}<path class="price" d="${path}"/>${dots}${days}
    </svg>
    <p class="hist-msg"><span class="${diff > 0.0005 ? 'up' : diff < -0.0005 ? 'down' : ''}">${trend}</span>
      · min ${fmtPrice(min)} · max ${fmtPrice(max)}
      ${points.some((p) => p.missing) ? ' · certains jours indisponibles' : ''}</p>${brentText}`;
}

async function toggleHistory(li) {
  const box = li.querySelector('.hist');
  if (!box.hidden) { box.hidden = true; li.classList.remove('open'); return; }
  box.hidden = false; li.classList.add('open');
  const s = stations.find((x) => String(x.id) === li.dataset.id);
  if (!s) return;
  const fuel = s.fuel || els.fuel.value; // historique du carburant affiché (SP98 en repli)
  const needDownload = pastDays().some((d) => !dayCache.has(ymd(d)));
  box.innerHTML = `<p class="hist-msg">${needDownload ? 'Téléchargement de l\'historique officiel (une seule fois, ~7 Mo)…' : 'Chargement…'}</p>`;
  try {
    const points = await stationHistory(s, fuel);
    if (box.isConnected) box.innerHTML = historyHtml(points); // la liste a pu être redessinée entre-temps
  } catch (e) {
    box.innerHTML = `<p class="hist-msg error">Historique indisponible : ${esc(e.message)}</p>`;
  }
}

function renderList() {
  const tier = priceTiers(stations);
  const label = FUEL_LABELS[els.fuel.value];
  els.list.innerHTML = sorted().map((s) => `
    <li class="station${s.prix == null ? ' without' : ''}" data-id="${esc(s.id)}" tabindex="0" aria-label="Afficher l'historique des prix">
      <div class="addr">${logoHtml(s)}<span>${s.brand ? `<span class="brand">${esc(s.brand.name)}</span>` : ''}${esc(s.adresse)}</span></div>
      ${s.prix != null
        ? `<div class="price ${s.stale ? 'stale' : tier(s.prix)}">${s.fallback ? `<span class="fb">${esc(FUEL_LABELS[s.fuel])}</span> ` : ''}${fmtPrice(s.prix)} <small>€/L</small></div>`
        : `<div class="price none">${s.rupture ? 'Rupture' : `Pas de ${esc(label)}`}</div>`}
      <div class="city">${esc(s.cp)} ${esc(s.ville)}</div>
      <div class="meta">
        <span>📍 ${fmtKm(s.distance)}</span>
        ${s.prix != null ? `<span class="${s.stale ? 'stale' : ''}">🕑 ${s.maj ? fmtAge(s.maj) : 'date inconnue'}</span>` : ''}
        ${s.stale ? '<span class="badge">prix ancien</span>' : ''}
        ${s.fallback ? `<span class="badge">${s.rupture ? 'rupture' : 'pas'} de ${esc(label)}</span>` : ''}
        ${s.h24 ? '<span class="badge">24/24</span>' : ''}
      </div>
      ${s.others.length ? `<div class="others">${esc(othersText(s))}</div>` : ''}
      <div class="go">${navLinks(s)}<span class="hint">📈 Historique 7 j</span></div>
      <div class="hist" hidden></div>
    </li>`).join('');
}

function ensureMap() {
  if (map || typeof L === 'undefined') return;
  map = L.map(els.map, { zoomControl: true });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  markersLayer = L.layerGroup().addTo(map);
}

function renderMap() {
  ensureMap();
  if (!map || !position) return;
  markersLayer.clearLayers();
  const tier = priceTiers(stations);
  const me = L.marker([position.lat, position.lon], {
    icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }),
    zIndexOffset: 1000,
  }).bindPopup('Vous êtes ici');
  markersLayer.addLayer(me);
  const bounds = [[position.lat, position.lon]];
  for (const s of stations) {
    const has = s.prix != null;
    const cls = !has ? 'none' : s.stale ? 'stale' : tier(s.prix);
    const fbTag = s.fallback ? `<sup>${s.fuel === 'sp98' ? '98' : esc(FUEL_LABELS[s.fuel])}</sup>` : '';
    const w = (has ? (s.fallback ? 64 : 52) : 24) + 18; // + logo
    const icon = L.divIcon({ className: '', html: `<div class="pin ${cls}">${logoHtml(s, 'plogo')}${has ? fmtPrice(s.prix) + fbTag : '—'}</div>`,
      iconSize: [w, 20], iconAnchor: [w / 2, 10] });
    L.marker([s.lat, s.lon], { icon, zIndexOffset: has ? 100 : 0 })
      .bindPopup(`${s.brand ? `<b>${esc(s.brand.name)}</b> · ` : ''}<b>${esc(s.adresse)}</b><br>${esc(s.cp)} ${esc(s.ville)}<br>
        <b>${has ? (s.fallback ? esc(FUEL_LABELS[s.fuel]) + ' ' : '') + fmtPrice(s.prix) + ' €/L' : (s.rupture ? 'Rupture de ' : 'Pas de ') + esc(FUEL_LABELS[els.fuel.value])}</b> · ${fmtKm(s.distance)}<br>
        ${s.fallback ? `<small>${s.rupture ? 'Rupture' : 'Pas'} de ${esc(FUEL_LABELS[els.fuel.value])}</small><br>` : ''}
        <small>${s.maj ? 'Mis à jour ' + fmtAge(s.maj) : esc(othersText(s))}</small><br>${navLinks(s)}`)
      .addTo(markersLayer);
    bounds.push([s.lat, s.lon]);
  }
  map.invalidateSize();
  if (bounds.length > 1) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 15 });
  else map.setView([position.lat, position.lon], 13);
}

function render() {
  if (view === 'list') renderList(); else renderMap();
}

function setView(v) {
  view = v;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v)));
  els.list.hidden = v !== 'list';
  els.map.hidden = v !== 'map';
  render();
}

// ---------- chargement ----------
let loading = false;
async function load({ relocate = false } = {}) {
  if (loading) return;
  loading = true;
  els.refresh.classList.add('spin');
  const fuel = els.fuel.value;
  els.title.textContent = FUEL_LABELS[fuel];
  try {
    if (!position || relocate) {
      setStatus('Recherche de votre position…');
      position = await locate();
    }
    setStatus(`Recherche des stations ${FUEL_LABELS[fuel]}…`);
    const { list, total } = await fetchStations(position, fuel, Number(els.radius.value));
    stations = list;
    const selling = list.filter((s) => s.prix != null);
    const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
    const more = total > list.length ? ` (${list.length} premières sur ${total})` : '';
    if (!list.length) {
      setStatus(`Aucune station dans un rayon de ${els.radius.value} km. Élargissez le rayon.`);
    } else if (!selling.length) {
      setStatus(`${plural(list.length, 'station')}${more}, aucune ne vend du ${FUEL_LABELS[fuel]}. Élargissez le rayon.`);
    } else {
      const fresh = selling.filter((s) => !s.stale);
      const best = (fresh.length ? fresh : selling).reduce((a, b) => (b.prix < a.prix ? b : a));
      const direct = selling.filter((s) => !s.fallback).length;
      const fb = selling.length - direct;
      const fbText = fb ? `, ${fb} avec ${FUEL_LABELS[FALLBACK[fuel]]} à défaut` : '';
      setStatus(`${plural(list.length, 'station')}${more} : ${direct} avec ${FUEL_LABELS[fuel]}${fbText} · meilleur prix ${best.fallback ? FUEL_LABELS[best.fuel] + ' ' : ''}${fmtPrice(best.prix)} € à ${fmtKm(best.distance)}`);
    }
    render();
    // Enseignes en arrière-plan : la liste s'affiche sans les attendre.
    loadBrands(list, position, Number(els.radius.value))
      .then((changed) => { if (changed && stations === list) render(); })
      .catch(() => { /* enseignes facultatives */ });
  } catch (e) {
    stations = [];
    render();
    setStatus(e.message || 'Erreur inattendue.', true);
  } finally {
    loading = false;
    els.refresh.classList.remove('spin');
  }
}

// ---------- événements ----------
els.fuel.addEventListener('change', () => { savePrefs(); load(); });
els.radius.addEventListener('change', () => { savePrefs(); load(); });
els.sort.addEventListener('change', () => { savePrefs({ sortChosen: true }); render(); });
els.refresh.addEventListener('click', () => load({ relocate: true }));
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
els.list.addEventListener('click', (e) => {
  const li = e.target.closest('.station');
  if (li && !e.target.closest('a, .hist')) toggleHistory(li);
});
els.list.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('station')) {
    e.preventDefault();
    toggleHistory(e.target);
  }
});

loadPrefs();
load();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
