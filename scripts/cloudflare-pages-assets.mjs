// Cloudflare Pages limits individual static assets to 25 MiB.
// Split only oversized LibreOffice archives, and stream them back unchanged.
// All other routes remain static; PDF/document processing stays client-side.
import { readFileSync, readdirSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = 'dist/libreoffice-wasm';
const limit = 25 * 1024 * 1024;
const chunkSize = 20 * 1024 * 1024;
const manifest = {};
for (const file of readdirSync(dir)) {
  const path = join(dir, file);
  const size = statSync(path).size;
  if (!file.endsWith('.gz') || size <= limit) continue;
  const bytes = readFileSync(path);
  const chunks = [];
  for (let start = 0, i = 0; start < size; start += chunkSize, i++) {
    const chunk = file + '.part-' + i + '.bin';
    writeFileSync(join(dir, chunk), bytes.subarray(start, start + chunkSize));
    chunks.push('/libreoffice-wasm/' + chunk);
  }
  manifest['/libreoffice-wasm/' + file] = { size, chunks };
  unlinkSync(path);
  console.log('Pages asset split: ' + file + ' into ' + chunks.length + ' chunks');
}

const routes = Object.keys(manifest);
if (routes.length) {
  mkdirSync('functions/libreoffice-wasm', { recursive: true });
  const handler = `const manifest = ${JSON.stringify(manifest)};
export async function onRequest(context) {
  const request = context.request;
  const info = manifest[new URL(request.url).pathname];
  if (!info) return context.next();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const headers = {
    'Content-Type': 'application/gzip',
    'Content-Length': String(info.size),
    'Cache-Control': 'public, max-age=86400',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex'
  };
  if (request.method === 'HEAD') return new Response(null, { headers });
  let index = 0;
  let reader = null;
  const body = new ReadableStream({
    async pull(controller) {
      while (true) {
        if (!reader) {
          if (index >= info.chunks.length) { controller.close(); return; }
          const archive = new URL(info.chunks[index++], request.url);
          const res = await context.env.ASSETS.fetch(new Request(archive));
          if (!res.ok || !res.body) throw new Error('Missing archive chunk');
          reader = res.body.getReader();
        }
        const result = await reader.read();
        if (result.done) { reader.releaseLock(); reader = null; continue; }
        controller.enqueue(result.value);
        return;
      }
    },
    async cancel(reason) { if (reader) await reader.cancel(reason); }
  });
  return new Response(body, { headers });
}
`;
  writeFileSync('functions/libreoffice-wasm/[asset].js', handler);
  writeFileSync('dist/_routes.json', JSON.stringify({ version: 1, include: routes, exclude: [] }));
}
