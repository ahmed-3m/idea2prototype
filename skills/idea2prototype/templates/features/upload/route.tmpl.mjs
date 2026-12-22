// Idea2Prototype feature: upload — multipart/form-data file uploads with a
// zero-dependency parser. Files land in uploads/, served back by id.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// uploads/ sits in the project folder (this file lives in routes/), not in the
// shell's working directory — `node my-app/server.mjs` from the parent folder
// must store and serve the same files. With I2P_DATA_DIR set they live under
// it instead — `check` points it at a throwaway directory, so a check never
// writes the live uploads/.
const PROJECT_DIR = fileURLToPath(new URL('..', import.meta.url));
const UPLOAD_DIR = join(process.env.I2P_DATA_DIR ? resolve(process.env.I2P_DATA_DIR) : PROJECT_DIR, 'uploads');
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// Uploads are served from the app's own origin, so anything a browser would
// EXECUTE (html, svg, js) must never come back as active content — that is
// stored XSS riding the user's session. Only these passive types render
// inline; everything else is sent as application/octet-stream + attachment.
// Every response also carries nosniff + a sandboxing CSP (belt and braces).
const INLINE_MIME = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const SAFE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
};

// Parse a multipart/form-data buffer into parts. Minimal per RFC 7578: each
// part is headers + blank line + body, delimited by --boundary lines.
function parseMultipart(buffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let start = buffer.indexOf(delimiter);
  while (start !== -1) {
    const next = buffer.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    let part = buffer.subarray(start + delimiter.length, next);
    if (part.slice(0, 2).toString('utf8') === '\r\n') part = part.subarray(2);
    if (part.slice(-2).toString('utf8') === '\r\n') part = part.subarray(0, -2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headerText = part.subarray(0, headerEnd).toString('utf8');
      const data = part.subarray(headerEnd + 4);
      const name = /name="([^"]*)"/.exec(headerText)?.[1] ?? '';
      const filename = /filename="([^"]*)"/.exec(headerText)?.[1] ?? '';
      const contentType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() ?? '';
      parts.push({ name, filename, contentType, data });
    }
    start = next;
  }
  return parts;
}

function safeName(filename) {
  const base = filename.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-64);
  return `${randomUUID().slice(0, 8)}-${cleaned || 'file'}`;
}

export default [
  {
    path: '/api/uploads',
    methods: {
      POST: async ({ req, rawBody }) => {
        const contentType = req.headers['content-type'] ?? '';
        const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
        const boundary = (match?.[1] ?? match?.[2] ?? '').trim();
        if (!boundary) return [400, { error: 'multipart/form-data with boundary required' }];
        const parts = parseMultipart(rawBody ?? Buffer.alloc(0), boundary.trim());
        const file = parts.find((p) => p.filename);
        if (!file) return [400, { error: 'no file part in form data' }];
        if (file.data.length > MAX_FILE_BYTES) return [413, { error: 'file exceeds 5MB limit' }];
        const stored = safeName(file.filename);
        await mkdir(UPLOAD_DIR, { recursive: true });
        await writeFile(join(UPLOAD_DIR, stored), file.data);
        return [201, { url: `/api/uploads/${stored}`, filename: file.filename, size: file.data.length }];
      },
    },
  },
  {
    path: '/api/uploads/:name',
    methods: {
      GET: async ({ params }) => {
        const full = join(UPLOAD_DIR, params.name);
        // sep-boundary: without it, a sibling like uploads-x/ would pass the prefix check
        if (!full.startsWith(UPLOAD_DIR + sep)) return [400, { error: 'bad path' }];
        try {
          const fileStat = await stat(full);
          if (!fileStat.isFile()) return [404, { error: 'not found' }];
        } catch {
          return [404, { error: 'not found' }];
        }
        const data = await readFile(full);
        const inline = INLINE_MIME[extname(full).toLowerCase()];
        return [200, data, inline
          ? { ...SAFE_HEADERS, 'content-type': inline }
          : {
              ...SAFE_HEADERS,
              'content-type': 'application/octet-stream',
              // re-sanitized: files dropped into uploads/ by hand skip safeName()
              'content-disposition': `attachment; filename="${basename(full).replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
            }];
      },
    },
  },
];
