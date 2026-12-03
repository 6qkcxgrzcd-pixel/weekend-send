// Weekend Send — Copyright (C) 2026 Weekend Web. GPL-3.0, no warranty.
import { presignR2 } from './sigv4.js';
export const MAX_BYTES = 2_000_000_000;
export const LEGACY_MAX_BYTES = 10 * 1024 * 1024;
export const CHUNK_BYTES = 8 * 1024 * 1024;
export const CAPACITY = 1_000_000_000_000;
export const DAILY_EGRESS = 10_000_000_000_000;
const EXPIRIES = [3600, 86400, 259200, 432000];
const PART_LEASE = 180000;
const UPLOAD_IDLE = 1800000;
const partKey = (id, part) => `weekend-send/${id}/parts/${part}`;
function validateV2(input) {
  if (!Number.isInteger(input.plainSize) || input.plainSize < 1 || input.plainSize > MAX_BYTES ||
      typeof input.header !== 'string' || !/^[a-f0-9]{96}$/.test(input.header)) fail('Choose a file up to 2 GB.');
  const header = Uint8Array.from(input.header.match(/../g), h => parseInt(h, 16));
  const view = new DataView(header.buffer);
  if (new TextDecoder().decode(header.slice(0, 8)) !== 'RSv2\0\0\0\0' ||
      view.getUint32(8, true) !== CHUNK_BYTES || view.getBigUint64(12, true) !== BigInt(input.plainSize)) fail('Invalid encrypted file header.');
  const parts = Math.ceil(input.plainSize / CHUNK_BYTES);
  return { format: 2, plainSize: input.plainSize, header: input.header, parts, nextPart: 0,
    size: input.plainSize + parts * 20 + 48 };
}
const json = (value, status = 200) => Response.json(value, { status });
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const token = () => crypto.randomUUID().replaceAll('-', '');
const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, '0')).join('');
export async function boundedBody(request, limit) {
  if (Number(request.headers.get('content-length')) > limit) fail('File exceeds the upload limit.', 413);
  const reader = request.body?.getReader();
  if (!reader) fail('Missing upload body.');
  const chunks = []; let length = 0;
  const timeout = setTimeout(() => reader.cancel('Upload timed out.'), 60000);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); fail('File exceeds the upload limit.', 413); }
      chunks.push(value);
    }
  } finally { clearTimeout(timeout); reader.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
export function storageFor(env) {
  if (env.STORAGE_MODE === 'local' && env.LOCAL_BUCKET) return env.LOCAL_BUCKET;
  if (env.STORAGE_MODE !== 'linode' || !env.S3_ENDPOINT || !env.S3_REGION || !env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) fail('Storage is not configured.', 503);
  const call = async (method, key, body) => {
    const headers = method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {};
    const signed = await presignR2({ method, endpoint: env.S3_ENDPOINT, region: env.S3_REGION, bucket: env.S3_BUCKET, key,
      accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY, expiresIn: 60, signedHeaders: headers });
    // Signed URLs and storage credentials remain entirely server-side. No redirects.
    const response = await fetch(signed.url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    if (!response.ok && !(method === 'DELETE' && response.status === 404)) fail('Storage temporarily unavailable.', 503);
    return response;
  };
  return {
    put: (key, bytes) => call('PUT', key, bytes),
    get: async key => { const r = await call('GET', key); return { body: r.body }; },
    delete: key => call('DELETE', key),
  };
}
// Log only unexpected failures, never request bodies, headers, or signed URLs.
export function safeError(error, env) {
  let message = String(error.message || 'Unknown failure');
  for (const [name, value] of Object.entries(env)) {
    if (/(?:KEY|SECRET)/.test(name) && typeof value === 'string' && value) message = message.split(value).join('[redacted]');
  }
  message = message.replace(/https?:\/\/[^\s]+/g, '[redacted-url]').replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]');
  return { name: ['Error', 'TypeError', 'RangeError', 'DOMException'].includes(error.name) ? error.name : 'Error', message: message.slice(0, 500) };
}
export class TransferService {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.store = ctx.storage; }
  async alarm() { await this.cleanup(); }
  async cleanup() {
    // Records stay reserved until deletion succeeds. Retry after outages, including ambiguous PUTs.
    const records = await this.store.list({ prefix: 't:' });
    // Arm the retry before network work; even a runtime interruption must retry.
    if (records.size) await this.store.setAlarm(Date.now() + 60000);
    let deleted = 0;
    for (const [key] of records) {
      if (deleted >= 10) break;
      const row = await this.store.transaction(async tx => {
        const r = await tx.get(key);
        if (!r || Date.now() < r.deadline) return null;
        r.status = 'deleting'; await tx.put(key, r); return r;
      });
      if (row) { deleted += row.format === 2 ? 10 : 1; try { await this.remove(row); } catch { /* retry on next alarm */ } }
    }
    for (const [key, value] of await this.store.list({ prefix: 'rate:' })) if (value.until < Date.now()) await this.store.delete(key);
    if ((await this.store.list({ prefix: 't:', limit: 1 })).size) await this.store.setAlarm(Date.now() + 60000);
  }
  async remove(row) {
    const bucket = storageFor(this.env);
    if (row.format === 2) {
      // Include the in-flight part after an ambiguous PUT; never release quota early.
      const count = Math.min(row.parts, row.nextPart + (row.inFlight ? 1 : 0));
      let cursor = row.deleteCursor || 0;
      const end = Math.min(count, cursor + 10);
      for (; cursor < end; cursor++) await bucket.delete(partKey(row.id, cursor));
      if (cursor < count) {
        await this.store.transaction(async tx => {
          const current = await tx.get(`t:${row.id}`);
          if (current) { current.deleteCursor = Math.max(current.deleteCursor || 0, cursor); await tx.put(`t:${row.id}`, current); }
        });
        return false;
      }
    } else await bucket.delete(`weekend-send/${row.id}`);
    await this.store.transaction(async tx => {
      if (!(await tx.get(`t:${row.id}`))) return;
      const stats = await tx.get('stats') || { bytes: 0, count: 0 };
      stats.bytes -= row.size; stats.count -= 1;
      await tx.put('stats', stats); await tx.delete(`t:${row.id}`);
    });
    return true;
  }
  async rate(ip, upload = false) {
    const now = Date.now();
    await this.store.transaction(async tx => {
      const rules = [[`all:${Math.floor(now / 60000)}`, 1200, 60000], [`ip:${ip}:${Math.floor(now / 60000)}`, 600, 60000]];
      if (upload) rules.push([`upload:${ip}:${Math.floor(now / 3600000)}`, 100, 3600000], [`daily:${Math.floor(now / 86400000)}`, 10000, 86400000]);
      const updates = [];
      for (const [key, limit, window] of rules) {
        const r = await tx.get(`rate:${key}`) || { count: 0, until: now + window };
        if (r.count >= limit) fail('Service limit reached. Please try again later.', 429);
        r.count++; updates.push([`rate:${key}`, r]);
      }
      for (const [key, value] of updates) await tx.put(key, value);
    });
  }
  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/internal/cleanup') { await this.cleanup(); return json({ ok: true }); }
      const create = url.pathname === '/api/transfers' && request.method === 'POST';
      await this.rate(request.headers.get('X-Client-Hash') || 'local', create);
      if (create) {
        if (this.env.UPLOADS_ENABLED !== 'true') fail('Uploads are paused.', 503);
        let input;
        try { input = JSON.parse(new TextDecoder().decode(await boundedBody(request, 1024))); } catch (error) { fail('Invalid transfer request.', error.status || 400); }
        if (!input || typeof input !== 'object' || !EXPIRIES.includes(input.ttl)) fail('Choose a supported expiry, up to 5 days.');
        if (input.format !== undefined && input.format !== 2) fail('Unsupported transfer format.');
        const chunked = input.format === 2 ? validateV2(input) : null;
        if (!chunked && (!Number.isInteger(input.size) || input.size < 53 || input.size > LEGACY_MAX_BYTES + 52)) fail('Legacy uploads support up to 10 MiB.');
        const id = token(), owner = token();
        const row = { id, ownerHash: await hash(owner), size: chunked?.size ?? input.size, ...(chunked || {}), expires: Date.now() + input.ttl * 1000, deadline: Date.now() + 900000, status: 'pending' };
        // Set an alarm before recording a reservation, so interrupted requests are swept.
        await this.store.setAlarm(Date.now() + 60000);
        await this.store.transaction(async tx => {
          const stats = await tx.get('stats') || { bytes: 0, count: 0 };
          if (stats.bytes + row.size > CAPACITY || stats.count >= 10000) fail('Storage is full. Please try again later.', 503);
          stats.bytes += row.size; stats.count++;
          await tx.put('stats', stats); await tx.put(`t:${id}`, row);
        });
        return json({ id, owner, expires: row.expires }, 201);
      }
      const match = url.pathname.match(/^\/api\/transfers\/([a-f0-9]{32})(\/data|\/parts\/(?:0|[1-9][0-9]{0,2})|\/complete)?$/);
      if (!match) return json({ error: 'Not found.' }, 404);
      const [, id, data] = match, key = `t:${id}`;
      const ownerHash = await hash(request.headers.get('Authorization')?.replace(/^Bearer /, '') || '');
      let row = await this.store.get(key);
      if (!row || Date.now() >= row.deadline || row.status === 'deleting') fail('Transfer expired or unavailable.', 410);
      if (row.format === 2 && data?.startsWith('/parts/') && request.method === 'PUT') {
        const part = Number(data.slice(7));
        row = await this.store.transaction(async tx => {
          const r = await tx.get(key);
          if (!r || r.ownerHash !== ownerHash) fail('Upload authorization required.', 403);
          if (!['pending', 'uploading'].includes(r.status) || Date.now() >= r.deadline || r.inFlight || part !== r.nextPart || part >= r.parts) fail('Upload part already used or unavailable.', 409);
          const active = await tx.list({ prefix: 't:' });
          if (r.status !== 'uploading' && [...active.values()].filter(t => t.status === 'uploading').length >= 2) fail('Uploads are busy. Try again shortly.', 429);
          r.status = 'uploading'; r.inFlight = true; r.deadline = Math.min(r.expires, Date.now() + PART_LEASE);
          await tx.put(key, r); return r;
        });
        let storageStarted = false;
        try {
          const expected = Math.min(CHUNK_BYTES, row.plainSize - part * CHUNK_BYTES) + 20;
          const bytes = await boundedBody(request, expected);
          if (bytes.length !== expected || new DataView(bytes.buffer).getUint32(0, true) !== expected - 4) fail('Invalid encrypted upload part.');
          storageStarted = true;
          await storageFor(this.env).put(partKey(id, part), bytes);
          await this.store.transaction(async tx => {
            const r = await tx.get(key);
            if (!r || r.status !== 'uploading' || Date.now() >= r.deadline) fail('Upload timed out.', 410);
            r.nextPart++; r.inFlight = false; r.deadline = Math.min(r.expires, Date.now() + UPLOAD_IDLE);
            await tx.put(key, r);
          });
          return json({ ok: true });
        } catch (error) {
          row.status = 'deleting'; row.deadline = Date.now() + (storageStarted ? PART_LEASE : 0);
          await this.store.put(key, row);
          throw error;
        }
      }
      if (row.format === 2 && data === '/complete' && request.method === 'POST') {
        await this.store.transaction(async tx => {
          const r = await tx.get(key);
          if (!r || r.ownerHash !== ownerHash) fail('Upload authorization required.', 403);
          if (r.status !== 'uploading' || r.inFlight || r.nextPart !== r.parts || Date.now() >= r.deadline) fail('Upload incomplete or unavailable.', 409);
          r.status = 'ready'; r.deadline = r.expires; await tx.put(key, r);
        });
        return json({ ok: true });
      }
      if (request.method === 'PUT' && data === '/data' && row.format !== 2) {
        row = await this.store.transaction(async tx => {
          const r = await tx.get(key);
          if (!r || r.ownerHash !== ownerHash) fail('Upload authorization required.', 403);
          if (r.status !== 'pending' || Date.now() >= r.deadline) fail('Upload already used or expired.', 409);
          const active = await tx.list({ prefix: 't:' });
          if ([...active.values()].filter(t => t.status === 'uploading').length >= 2) fail('Uploads are busy. Try again shortly.', 429);
          r.status = 'uploading'; r.deadline = Date.now() + 180000; await tx.put(key, r); return r;
        });
        let storageStarted = false;
        try {
          const bytes = await boundedBody(request, row.size);
          if (bytes.length !== row.size || new TextDecoder().decode(bytes.slice(0, 8)) !== 'RSv1\0\0\0\0') fail('Invalid encrypted upload.');
          storageStarted = true;
          await storageFor(this.env).put(`weekend-send/${id}`, bytes);
          if (Date.now() >= row.expires) fail('Transfer expired.', 410);
          await this.store.transaction(async tx => {
            const current = await tx.get(key);
            if (!current || current.status !== 'uploading') fail('Upload timed out.', 410);
            row.status = 'ready'; row.deadline = row.expires; await tx.put(key, row);
          });
          return json({ ok: true });
        } catch (error) {
          // Persist deletion intent before cleanup; storage outages must not release quota.
          row.status = 'deleting'; row.deadline = Date.now() + (storageStarted ? 180000 : 0); await this.store.put(key, row);
          if (!storageStarted) { try { await this.remove(row); } catch { /* alarm retries */ } }
          throw error;
        }
      }
      if (request.method === 'DELETE' && !data) {
        row = await this.store.transaction(async tx => {
          const current = await tx.get(key);
          if (!current || current.ownerHash !== ownerHash) fail('Sender authorization required.', 403);
          if (current.status === 'uploading') fail('Upload is still in progress.', 409);
          current.status = 'deleting'; current.deadline = Date.now(); await tx.put(key, current); return current;
        });
        const removed = await this.remove(row); return json({ ok: true, removed }, removed ? 200 : 202);
      }
      if (!['GET', 'HEAD'].includes(request.method) || row.status !== 'ready') fail('Transfer unavailable.', 410);
      if (!data) return request.method === 'HEAD' ? new Response(null) : json({ expires: row.expires, size: row.size, ...(row.format === 2 ? { format: 2, plainSize: row.plainSize, header: row.header, chunkSize: CHUNK_BYTES, parts: row.parts } : {}) });
      let objectKey = `weekend-send/${id}`, downloadSize = row.size;
      if (row.format === 2) {
        if (!data.startsWith('/parts/')) fail('Not found.', 404);
        const part = Number(data.slice(7));
        if (part >= row.parts) fail('Not found.', 404);
        objectKey = partKey(id, part);
        downloadSize = Math.min(CHUNK_BYTES, row.plainSize - part * CHUNK_BYTES) + 20;
      } else if (data !== '/data') fail('Not found.', 404);
      if (request.method === 'HEAD') return new Response(null, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(downloadSize) } });
      await this.store.transaction(async tx => {
        const day = Math.floor(Date.now() / 86400000), usage = await tx.get('egress') || { day, bytes: 0 };
        if (usage.day !== day) { usage.day = day; usage.bytes = 0; }
        if (usage.bytes + downloadSize > DAILY_EGRESS) fail('Daily download limit reached.', 429);
        usage.bytes += downloadSize; await tx.put('egress', usage);
      });
      const object = await storageFor(this.env).get(objectKey);
      return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(downloadSize) } });
    } catch (error) {
      if (!error.status) console.error('Weekend Send unexpected failure', safeError(error, this.env));
      return json({ error: error.status ? error.message : 'Request failed. Please try again.' }, error.status || 500);
    }
  }
}
