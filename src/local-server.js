import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeSqliteAdapter } from './db/node-sqlite-adapter.js';
import { handleApiRequest } from './core/http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const migrationsDir = path.join(rootDir, 'migrations');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const DB_PATH = process.env.DB_PATH || path.join(rootDir, 'data', 'local.sqlite');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const db = createNodeSqliteAdapter(DB_PATH, migrationsDir);

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);

    if (reqUrl.pathname.startsWith('/api/')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuffer = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) headers.set(k, v.join(', '));
        else if (v !== undefined) headers.set(k, v);
      }

      const webRequest = new Request(reqUrl.toString(), {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuffer,
      });

      const webResponse = await handleApiRequest(webRequest, {
        db,
        env: {
          ADMIN_API_KEY: process.env.ADMIN_API_KEY || '',
          REQUIRE_AUTH_FOR_READ: process.env.REQUIRE_AUTH_FOR_READ || 'false',
          DEFAULT_ROOM_NAME: process.env.DEFAULT_ROOM_NAME || 'Management Room — 候選卡管理空間',
        },
        runtime: 'node-local-sqlite',
      });

      res.writeHead(webResponse.status, Object.fromEntries(webResponse.headers.entries()));
      const respBuf = Buffer.from(await webResponse.arrayBuffer());
      res.end(respBuf);
      return;
    }

    // Serve static assets from public/
    const safePath = path.normalize(reqUrl.pathname).replace(/^(\.\.[/\\])+/, '');
    let filePath = path.join(publicDir, safePath === '/' ? 'index.html' : safePath);
    if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(publicDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[local-server] error:', err);
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Local server error' }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Management Room local server listening at http://${HOST}:${PORT}`);
  console.log(`SQLite DB: ${DB_PATH}`);
});

process.on('SIGINT', () => {
  db.close();
  server.close(() => process.exit(0));
});
