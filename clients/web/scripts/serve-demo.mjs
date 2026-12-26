import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

const TRAILING_SLASH_REDIRECTS = new Set([
  '/demo',
  '/apps',
  '/apps/jam303',
  '/apps/jam909',
  '/apps/jamFM',
  '/apps/jamBREAKZ',
  '/apps/jamBASS',
]);

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/') {
    res.writeHead(302, { Location: '/demo/' });
    res.end();
    return;
  }
  if (TRAILING_SLASH_REDIRECTS.has(urlPath)) {
    res.writeHead(302, { Location: `${urlPath}/` });
    res.end();
    return;
  }

  const relativePath = urlPath.endsWith('/') ? `${urlPath}index.html` : urlPath;
  const resolved = path.resolve(ROOT_DIR, `.${relativePath}`);
  if (!resolved.startsWith(ROOT_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const body = await readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`JamConnect Web Demo running at http://localhost:${PORT}/demo/`);
  console.log(`JamConnect Migrated Apps running at http://localhost:${PORT}/apps/`);
  console.log('Open two browser tabs to test Host <-> Guest WebRTC sync via JC1:/JA1: copy/paste or QR.');
});
