// Serveur de développement local, sans dépendance : sert les fichiers de l'appli et exécute les fonctions
// Netlify de netlify/functions/ (format `export default async (req) => Response`), comme en production.
// Usage : node dev-server.mjs [port]   (défaut 8124) puis http://localhost:8124
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname);
const PORT = Number(process.argv[2]) || 8124;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon',
};

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    // Fonctions : /.netlify/functions/<nom> -> netlify/functions/<nom>.mjs (rechargée à chaque appel)
    const fn = url.pathname.match(/^\/\.netlify\/functions\/([\w-]+)$/);
    if (fn) {
      const file = join(ROOT, 'netlify', 'functions', `${fn[1]}.mjs`);
      const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
      const out = await mod.default(new Request(url, { method: req.method, headers: req.headers }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
      return;
    }
    // Fichiers statiques (sans cache, pour voir les modifications tout de suite)
    let path = normalize(join(ROOT, decodeURIComponent(url.pathname)));
    if (!path.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    if ((await stat(path).catch(() => null))?.isDirectory()) path = join(path, 'index.html');
    const body = await readFile(path);
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch (e) {
    const notFound = e?.code === 'ENOENT' || e?.code === 'ERR_MODULE_NOT_FOUND';
    res.writeHead(notFound ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(notFound ? 'Introuvable' : String(e?.stack || e));
  }
}).listen(PORT, () => console.log(`Prixcarburant : http://localhost:${PORT}`));
