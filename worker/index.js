// Copyright (C) 2026 Weekend Web. GPL-3.0, no warranty.
export { TransferService } from './service.js';
const hash = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, '0')).join('');
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not found', { status: 404 });
    const origin = request.headers.get('Origin');
    const allowed = env.FRONTEND_ORIGIN;
    const headers = { 'Access-Control-Allow-Origin': allowed, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
    if (origin && origin !== allowed) return new Response('Origin not allowed', { status: 403 });
    if (request.method === 'OPTIONS') return new Response(null, { headers: { ...headers, 'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '600' } });
    if (env.EDGE_RATE && !(await env.EDGE_RATE.limit({ key: request.headers.get('CF-Connecting-IP') || 'local' })).success) return new Response('Too many requests', { status: 429, headers });
    if (env.STORAGE_MODE !== 'local' && (!env.IP_HASH_SECRET || !env.EDGE_RATE)) return new Response('Service is not configured', { status: 503, headers });
    const forwarded = new Headers(request.headers);
    // Do not trust caller-supplied internal headers. Hash IPs; never store raw IPs.
    forwarded.set('X-Client-Hash', await hash(`${env.IP_HASH_SECRET || 'local-only'}:${request.headers.get('CF-Connecting-IP') || 'local'}`));
    const stub = env.TRANSFERS.get(env.TRANSFERS.idFromName('weekend-send-v1'));
    const response = await stub.fetch(new Request(request, { headers: forwarded }));
    const result = new Response(response.body, response);
    for (const [key, value] of Object.entries(headers)) result.headers.set(key, value);
    return result;
  },
  async scheduled(event, env) {
    const response = await env.TRANSFERS.get(env.TRANSFERS.idFromName('weekend-send-v1')).fetch('https://internal/internal/cleanup');
    if (!response.ok) throw new Error('Cleanup failed');
  },
};
