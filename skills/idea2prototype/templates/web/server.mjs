// Idea2Prototype web template — zero-dependency app server (Node >= 18)
// Route modules in routes/*.mjs export route definitions; handlers return
// [status, payload] and the server sends them as JSON.
import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, extname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';

// The project folder is where this file lives — not the shell's working
// directory, so `node my-app/server.mjs` from the parent folder (process
// managers, Dockerfiles, IDE run configs) still finds routes/ and public/.
const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, 'public');
const ROUTES_DIR = join(ROOT, 'routes');

// HOST: loopback by default, so only this machine can reach the prototype.
// HOST=0.0.0.0 npm start opens it to your network (a phone on the same Wi-Fi,
// a container's port mapping) — anyone who can reach that address can use it.
// Only `npm start` (this file run directly) reads HOST: start() called from
// a test binds loopback, so a HOST left in the shell cannot move the server
// the test fetches from 127.0.0.1.
const HOST = process.env.HOST || '127.0.0.1';
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::']);

// Where a person can open the app: loopback for a wildcard bind (the host's
// own browser), brackets for a literal IPv6 address.
function urlHost(host) {
  if (WILDCARD_HOSTS.has(host)) return '127.0.0.1';
  return host.includes(':') ? `[${host}]` : host;
}

// Non-internal IPv4 addresses, for the "on your network" lines.
function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && !a.internal && (a.family === 'IPv4' || a.family === 4))
    .map((a) => a.address);
}

// Content types for public/. Browsers refuse a module script (.mjs) served
// as anything but JavaScript, and many will not render fonts or images sent
// as application/octet-stream — the fallback for an extension not listed here.
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

// The route contract (AGENTS.md rule 5): an object with a `path` string and
// a `methods` object of handler functions. Returns why a route cannot be
// served, or null when it can.
function routeDefect(route) {
  if (!route || typeof route !== 'object' || Array.isArray(route)) return 'route is not an object';
  if (typeof route.path !== 'string') return 'route object has no path string';
  if (!route.methods || typeof route.methods !== 'object' || Array.isArray(route.methods)) return 'methods is not an object';
  for (const [method, handler] of Object.entries(route.methods)) {
    if (typeof handler !== 'function') return `${method} handler is not a function`;
  }
  return null;
}

async function loadApiRoutes() {
  const routes = [];
  let files = [];
  try {
    files = await readdir(ROUTES_DIR);
  } catch {
    return routes; // no routes yet — static + health only
  }
  // matchRoute runs inside the request handler, so one bad object used to
  // answer 500 on every URL no earlier route served, including ones later
  // routes serve. Skip that file or object and keep serving the rest.
  for (const file of files.filter((f) => f.endsWith('.mjs')).sort()) {
    let mod;
    try {
      mod = await import(pathToFileURL(join(ROUTES_DIR, file)).href);
    } catch (err) {
      console.error(`routes/${file}: skipped — import failed: ${String(err?.message ?? err)}`);
      continue;
    }
    if (!Object.hasOwn(mod, 'default')) continue;
    const defs = mod.default;
    for (const route of Array.isArray(defs) ? defs : [defs]) {
      let defect;
      try {
        defect = routeDefect(route);
      } catch (err) {
        console.error(`routes/${file}: skipped — ${String(err?.message ?? err)}`);
        continue;
      }
      if (defect) {
        console.error(`routes/${file}: skipped — ${defect}`);
        continue;
      }
      routes.push(route);
    }
  }
  return routes;
}

function matchRoute(route, url) {
  const routeParts = route.path.split('/').filter(Boolean);
  const urlParts = url.pathname.split('/').filter(Boolean);
  if (routeParts.length !== urlParts.length) return null;
  const params = {};
  for (let i = 0; i < routeParts.length; i++) {
    if (routeParts[i].startsWith(':')) params[routeParts[i].slice(1)] = decodeURIComponent(urlParts[i]);
    else if (routeParts[i] !== urlParts[i]) return null;
  }
  return params;
}

function readRawBody(req, limit = 10e6) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      // Oversize policy: drain up to 2x limit so a clean 413 can still be
      // delivered at end(); past 2x, destroy the socket to bound the cost of
      // absorbing junk — those clients see a connection reset, deliberately.
      if (size > limit) {
        tooLarge = true;
        if (size > limit * 2) {
          req.destroy();
          const err = new Error('body too large');
          err.code = 'BODY_TOO_LARGE';
          reject(err);
        }
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('body too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', reject);
  });
}

// JSON.parse accepts nesting that JSON.stringify cannot write back (it
// recurses): a route that stores a 20k-deep body answers 500 "Maximum call
// stack size exceeded" on every later response that serializes it. Real
// payloads are a few levels deep — cap where bodies enter. Scans the raw text
// BEFORE parsing: linear, constant memory, nothing allocated for a hostile body.
const MAX_JSON_DEPTH = 100;
function jsonTooDeep(text) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++; // skip the escaped character
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      if (++depth > MAX_JSON_DEPTH) return true;
    } else if (c === '}' || c === ']') depth--;
  }
  return false;
}

function sendJson(res, status, payload, headers = {}) {
  // Handlers are user code — a bogus status must degrade to a clean 500, not
  // throw inside writeHead and leak Node internals ("Invalid status code: b").
  if (!Number.isInteger(status) || status < 100 || status > 599) status = 500;
  if (status === 204 || status === 304) {
    res.writeHead(status, headers);
    return res.end();
  }
  if (Buffer.isBuffer(payload)) {
    res.writeHead(status, { 'content-length': payload.length, ...headers });
    return res.end(payload);
  }
  // [status] with no payload serializes as null — JSON.stringify(undefined)
  // returns undefined and Buffer.byteLength would throw on it.
  const data = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
}

export async function start(requestedPort = Number(process.env.PORT ?? 3000), maxRetries = 10, host = '127.0.0.1') {
  const apiRoutes = await loadApiRoutes();

  const server = createServer(async (req, res) => {
    try {
      // Malformed request targets ("//%5c..", "/%E0%A4%A") are client errors:
      // new URL and decodeURIComponent throw on them, and an escaped throw here
      // is an unhandled rejection that kills the whole server. Validating the
      // full pathname once also covers every segment matchRoute decodes.
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
        decodeURIComponent(url.pathname);
      } catch {
        return sendJson(res, 400, { error: 'bad request path' });
      }
      if (url.pathname === '/api/health') {
        return sendJson(res, 200, { status: 'ok', uptime: Math.round(process.uptime() * 1000) });
      }
      for (const route of apiRoutes) {
        const params = matchRoute(route, url);
        if (!params) continue;
        const handler = route.methods?.[req.method];
        if (!handler) return sendJson(res, 405, { error: 'method not allowed' });
        const ctx = { url, params, req, res };
        if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
          let raw;
          try {
            raw = await readRawBody(req);
          } catch (err) {
            if (err.code === 'BODY_TOO_LARGE') {
              return sendJson(res, 413, { error: 'body too large' });
            }
            return sendJson(res, 400, { error: String(err?.message ?? err) });
          }
          // Always expose the exact request bytes — webhook signature checks
          // (HMAC over the raw body) need them for every content type (#101).
          ctx.rawBody = raw;
          const contentType = (req.headers['content-type'] ?? '').toLowerCase();
          if (contentType.includes('multipart/form-data')) {
            // multipart stays raw-only: the upload feature parses ctx.rawBody itself.
          } else if (contentType.includes('application/x-www-form-urlencoded') && raw.length) {
            // HTML <form method="POST"> bodies. Values arrive as strings, just
            // like query strings (no type coercion; repeated keys keep the last).
            ctx.body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
          } else if (contentType && !contentType.includes('json') && raw.length) {
            // An explicitly-labelled non-JSON body (text/xml, text/plain, ...)
            // stays raw-only like multipart: the handler reads ctx.rawBody.
            // Guessing JSON on it used to 400 "invalid JSON body" before the
            // handler ever ran.
          } else if (raw.length) {
            const text = raw.toString('utf8');
            if (jsonTooDeep(text)) return sendJson(res, 400, { error: `JSON body nested too deeply (max ${MAX_JSON_DEPTH} levels)` });
            try {
              ctx.body = JSON.parse(text);
            } catch {
              return sendJson(res, 400, { error: 'invalid JSON body' });
            }
          }
        }
        const result = await handler(ctx);
        // Streaming escape hatch: a handler that wrote chunks directly to
        // ctx.res (e.g. Server-Sent Events) returns nothing — the stream
        // stays open past this request; don't try to send a JSON response.
        if (res.headersSent || res.writableEnded) return;
        // Contract-violating returns (a bare string, undefined, ...) must be
        // a clean 500 — destructuring them would leak parser plumbing
        // ("result is not iterable") into the response.
        if (!Array.isArray(result)) {
          return sendJson(res, 500, { error: 'handler returned an invalid result (expected [status, payload, headers?])' });
        }
        const [status, payload, headers] = result;
        return sendJson(res, status, payload, headers);
      }
      // await, not a bare return: a rejection must land in the catch below.
      if (req.method === 'GET' || req.method === 'HEAD') return await serveStatic(req, url, res);
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      // Streaming handlers may have sent headers before throwing — sendJson
      // would then throw ERR_HTTP_HEADERS_SENT inside this catch and crash
      // the process. Kill the socket instead; the response is already broken.
      if (res.headersSent || res.writableEnded) {
        res.destroy();
        return;
      }
      return sendJson(res, 500, { error: String(err?.message ?? err) });
    }
  });

  async function serveStatic(req, url, res) {
    let filePath = decodeURIComponent(url.pathname);
    if (filePath === '/' || filePath === '') filePath = '/index.html';
    const full = join(PUBLIC_DIR, filePath);
    // sep-boundary: without it, a sibling directory like public-x/ would pass the prefix check
    if (!full.startsWith(PUBLIC_DIR + sep)) return sendJson(res, 400, { error: 'bad path' });
    let fileStat;
    try {
      fileStat = await stat(full);
    } catch {
      return sendJson(res, 404, { error: 'not found' });
    }
    if (!fileStat.isFile()) return sendJson(res, 404, { error: 'not found' });
    const data = await readFile(full);
    res.writeHead(200, { 'content-type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream' });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  // Listen with a one-shot error handler: a busy port emits 'error' on the
  // server, and without a listener Node kills the process with a raw stack.
  const tryListen = (p) =>
    new Promise((resolveListen, rejectListen) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(p, host);
    });

  // Port hunting: with no explicit PORT, a busy 3000 falls forward to 3001,
  // 3002, ... (Vite-style) so two prototypes can run side by side. An
  // explicit PORT and start(0) never hunt — they asked for that port (or
  // the OS's choice).
  const isExplicitPort = Boolean(process.env.PORT);
  let port = requestedPort;
  for (let attempts = 0; ; attempts++) {
    try {
      await tryListen(port);
      break;
    } catch (err) {
      if (err?.code === 'EADDRINUSE' && !isExplicitPort && requestedPort !== 0 && attempts < maxRetries) {
        port++;
        continue;
      }
      if (err?.code === 'EADDRINUSE') {
        throw new Error(`Port ${port} is already in use. Run with PORT=<number> npm start, or free port ${port}.`);
      }
      if (['ENOTFOUND', 'EAI_AGAIN', 'EADDRNOTAVAIL'].includes(err?.code)) {
        throw new Error(`Cannot listen on HOST=${host} (${err.code}). Unset HOST to serve this machine only, or set HOST=0.0.0.0 to serve your network.`);
      }
      throw err;
    }
  }
  return {
    server,
    port: server.address().port,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  try {
    let hasEnvLoader = false;
    try {
      hasEnvLoader = (await stat(join(ROOT, 'env.mjs'))).isFile();
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (hasEnvLoader) {
      const { loadEnv } = await import(pathToFileURL(join(ROOT, 'env.mjs')).href);
      loadEnv();
    }
    const listenHost = process.env.HOST || HOST;
    const app = await start(undefined, undefined, listenHost);
    // Silent hunt by design: when the port fell forward, this URL line is
    // the single signal of where the app actually landed.
    console.log(`Idea2Prototype app running at http://${urlHost(listenHost)}:${app.port}`);
    if (listenHost !== '127.0.0.1' && listenHost !== 'localhost' && listenHost !== '::1') {
      if (WILDCARD_HOSTS.has(listenHost)) {
        for (const addr of lanAddresses()) console.log(`  on your network: http://${addr}:${app.port}`);
      }
      console.log(`  HOST=${listenHost}: reachable beyond this machine — stop the server when the demo is over`);
    }
    let shuttingDown = false;
    for (const sig of ['SIGTERM', 'SIGINT']) {
      process.on(sig, () => {
        if (shuttingDown) return;
        shuttingDown = true;
        app.server.closeIdleConnections?.();
        const forceTimer = setTimeout(() => {
          app.server.closeAllConnections?.();
          process.exit(1);
        }, 10_000);
        forceTimer.unref?.();
        app.server.close((err) => {
          clearTimeout(forceTimer);
          process.exit(err ? 1 : 0);
        });
      });
    }
  } catch (err) {
    console.error(String(err?.message ?? err));
    process.exit(1);
  }
}
