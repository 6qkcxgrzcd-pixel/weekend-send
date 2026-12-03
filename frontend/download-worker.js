// Copyright (C) 2026 Weekend Web. GPL-3.0. No caching or background downloads.
const pending = new Map();
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  const { token, name, size } = event.data || {}, port = event.ports[0];
  if (!port || !/^[a-f0-9-]{36}$/.test(token) || !Number.isSafeInteger(size) || size < 1 || size > 2_000_000_000 || typeof name !== 'string') return;
  const timer = setTimeout(() => { pending.delete(token); port.postMessage('cancel'); port.close(); }, 120000);
  pending.set(token, { port, name, size, timer, clientId: event.source?.id });
  port.postMessage('ready');
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/download/')) return;
  const token = url.pathname.slice('/download/'.length), item = pending.get(token);
  if (!item || event.request.method !== 'GET') {
    event.respondWith(new Response('Download expired. Return to the shared link and click Download.', { status: 410 })); return;
  }
  pending.delete(token); clearTimeout(item.timer);
  const { port, name, size } = item;
  let received = 0, wait, timer;
  const clear = () => clearTimeout(timer);
  const stream = new ReadableStream({
    start(controller) {
      port.onmessage = ({ data }) => {
        clear();
        if (data.error) { controller.error(Error(data.error)); wait?.(); port.close(); }
        else if (data.done) {
          if (received !== size) controller.error(Error('Incomplete download.')); else controller.close();
          port.postMessage('done'); wait?.(); port.close();
        } else if (data.bytes instanceof Uint8Array && data.bytes.byteLength <= 8 * 1024 * 1024 && received + data.bytes.byteLength <= size) {
          received += data.bytes.byteLength; controller.enqueue(data.bytes);
          if (received === size) { controller.close(); port.postMessage('done'); port.close(); }
          wait?.();
        } else { controller.error(Error('Invalid download data.')); port.postMessage('cancel'); wait?.(); port.close(); }
      };
    },
    pull(controller) {
      return new Promise(resolve => {
        wait = resolve;
        timer = setTimeout(() => { controller.error(Error('Download interrupted.')); port.postMessage('cancel'); resolve(); port.close(); }, 120000);
        port.postMessage('pull');
      });
    },
    cancel() { clear(); port.postMessage('cancel'); wait?.(); port.close(); },
  }, { highWaterMark: 0 });
  const filename = encodeURIComponent(name.replace(/[\x00-\x1f\x7f/\\]/g, '_')).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
  event.respondWith(new Response(stream, { headers: {
    'Content-Type': 'application/octet-stream', 'Content-Length': String(size),
    'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${filename}`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  } }));
});
