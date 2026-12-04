import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 5500);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

const ROUTE_MAP = {
  '/': '/index.html',
  '/home': '/index.html',
  '/cockpit': '/cockpit.html',
  '/cockpit/': '/cockpit.html',
  '/live': '/live.html',
  '/live/': '/live.html',
  '/features': '/features.html',
  '/features/': '/features.html',
  '/admin': '/admin.html',
  '/admin/': '/admin.html'
};

function buildLocalConfigOverride() {
  const rawWorker = String(process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
  const fbPath = String(process.env.FIREBASE_WEB_CONFIG_FILE || '').trim();
  const lines = [];
  if (rawWorker) {
    try {
      const u = new URL(rawWorker);
      const safe =
        u.protocol === 'https:' ||
        (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
      if (safe && !u.username && !u.password) {
        const envName =
          u.hostname === 'localhost' || u.hostname === '127.0.0.1'
            ? 'local'
            : u.hostname.includes('staging')
              ? 'staging'
              : 'production';
        lines.push(`window.ECOROVER_CONFIG.WORKER_URL = ${JSON.stringify(rawWorker)};`);
        lines.push(`window.ECOROVER_CONFIG.PREFER_CONFIGURED_WORKER = true;`);
        lines.push(`window.ECOROVER_CONFIG.ENVIRONMENT = ${JSON.stringify(envName)};`);
      }
    } catch {}
  }
  if (fbPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fbPath, 'utf8'));
      const allowed = ['apiKey', 'authDomain', 'databaseURL', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'];
      const clean = {};
      for (const k of allowed) {
        if (typeof parsed[k] === 'string' && parsed[k].trim()) clean[k] = parsed[k].trim();
      }
      if (clean.apiKey && clean.projectId && clean.databaseURL) {
        lines.push(`window.ECOROVER_CONFIG.FIREBASE_CONFIG = ${JSON.stringify(clean)};`);
      }
    } catch {}
  }
  return lines.length ? `\n// Local dev-server runtime sync (non-secret)\n${lines.join('\n')}\n` : '';
}

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', `http://localhost:${PORT}`);
  const mappedPath = ROUTE_MAP[urlObj.pathname] || urlObj.pathname;
  const safeRelPath = path.normalize(mappedPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(__dirname, safeRelPath);

  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`404 Not Found: ${urlObj.pathname}`);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const body =
      mappedPath === '/config.js'
        ? Buffer.concat([content, Buffer.from(buildLocalConfigOverride(), 'utf8')])
        : content;
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(body);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[EcoRover Web] Đang chạy tại:`);
  console.log(`  -> Trang chủ:  http://localhost:${PORT}/`);
  console.log(`  -> Buồng lái:  http://localhost:${PORT}/cockpit`);
  console.log(`  -> Trực tiếp:  http://localhost:${PORT}/live`);
  console.log(`  -> Quản trị:   http://localhost:${PORT}/admin`);
});
