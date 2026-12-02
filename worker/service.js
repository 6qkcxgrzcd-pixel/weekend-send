// Weekend Send — Copyright (C) 2026 Weekend Web. GPL-3.0, no warranty.
import { presignR2 } from './sigv4.js';
export const MAX_BYTES = 10 * 1024 * 1024;
const CAPACITY = 1024 ** 3;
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
      if (row) { deleted++; try { await this.remove(row); } catch { /* retry on next alarm */ } }
    }
    for (const [key, value] of await this.store.list({ prefix: 'rate:' })) if (value.until < Date.now()) await this.store.delete(key);
    if ((await this.store.list({ prefix: 't:', limit: 1 })).size) await this.store.setAlarm(Date.now() + 60000);
  }
  async remove(row) {
    await storageFor(this.env).delete(`weekend-send/${row.id}`);
    await this.store.transaction(async tx => {
      if (!(await tx.get(`t:${row.id}`))) return;
      const stats = await tx.get('stats') || { bytes: 0, count: 0 };
      stats.bytes -= row.size; stats.count -= 1;
      await tx.put('stats', stats); await tx.delete(`t:${row.id}`);
    });
  }
  async rate(ip, upload = false) {
    const now = Date.now();
    await this.store.transaction(async tx => {
      const rules = [[`all:${Math.floor(now / 60000)}`, 300, 60000], [`ip:${ip}:${Math.floor(now / 60000)}`, 30, 60000]];
      if (upload) rules.push([`upload:${ip}:${Math.floor(now / 3600000)}`, 10, 3600000], [`daily:${Math.floor(now / 86400000)}`, 100, 86400000]);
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
        if (!input || typeof input !== 'object') fail('Invalid transfer request.');
        if (!Number.isInteger(input.size) || input.size < 53 || input.size > MAX_BYTES + 52 || ![3600, 86400, 259200].includes(input.ttl)) fail('Choose a file up to 10 MiB and a supported expiry.');
        const id = token(), owner = token();
        const row = { id, ownerHash: await hash(owner), size: input.size, expires: Date.now() + input.ttl * 1000, deadline: Date.now() + 900000, status: 'pending' };
        // Set an alarm before recording a reservation, so interrupted requests are swept.
        await this.store.setAlarm(Date.now() + 60000);
        await this.store.transaction(async tx => {
          const stats = await tx.get('stats') || { bytes: 0, count: 0 };
          if (stats.bytes + row.size > CAPACITY || stats.count >= 1000) fail('Storage is full. Please try again later.', 503);
          stats.bytes += row.size; stats.count++;
          await tx.put('stats', stats); await tx.put(`t:${id}`, row);
        });
        return json({ id, owner, expires: row.expires }, 201);
      }
      const match = url.pathname.match(/^\/api\/transfers\/([a-f0-9]{32})(\/data)?$/);
      if (!match) return json({ error: 'Not found.' }, 404);
      const [, id, data] = match, key = `t:${id}`;
      const ownerHash = await hash(request.headers.get('Authorization')?.replace(/^Bearer /, '') || '');
      let row = await this.store.get(key);
      if (!row || Date.now() >= row.deadline || row.status === 'deleting') fail('Transfer expired or unavailable.', 410);
      if (request.method === 'PUT' && data) {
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
        await this.remove(row); return json({ ok: true });
      }
      if (request.method !== 'GET' || row.status !== 'ready') fail('Transfer unavailable.', 410);
      if (!data) return json({ expires: row.expires, size: row.size });
      await this.store.transaction(async tx => {
        const day = Math.floor(Date.now() / 86400000), usage = await tx.get('egress') || { day, bytes: 0 };
        if (usage.day !== day) { usage.day = day; usage.bytes = 0; }
        if (usage.bytes + row.size > 2 * CAPACITY) fail('Daily download limit reached.', 429);
        usage.bytes += row.size; await tx.put('egress', usage);
      });
      const object = await storageFor(this.env).get(`weekend-send/${id}`);
      return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(row.size) } });
    } catch (error) {
      if (!error.status) console.error('Weekend Send unexpected failure', safeError(error, this.env));
      return json({ error: error.status ? error.message : 'Request failed. Please try again.' }, error.status || 500);
    }
  }
}
