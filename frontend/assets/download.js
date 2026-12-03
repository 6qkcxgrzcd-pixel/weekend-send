// Copyright (C) 2026 Weekend Web. GPL-3.0.
// Stream decrypted bytes to the browser's download manager with backpressure.
// Nothing is cached. Keep the recipient tab open until the download finishes.
export async function prepareDownloadWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    await navigator.serviceWorker.register('/download-worker.js', { type: 'module', scope: '/' });
    const registration = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Download worker unavailable.')), 10000);
        navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
        if (navigator.serviceWorker.controller) { clearTimeout(timer); resolve(); }
      });
    }
    return navigator.serviceWorker.controller || registration.active;
  } catch { return null; }
}
export async function saveStream(worker, iterator, name, size) {
  const channel = new MessageChannel(), token = crypto.randomUUID();
  let finished = false;
  const frame = document.createElement('iframe'); frame.hidden = true; frame.title = 'File download';
  return new Promise((resolve, reject) => {
    let timer;
    const finish = error => {
      if (finished) return;
      finished = true; clearTimeout(timer); channel.port1.close();
      setTimeout(() => frame.remove(), 1000);
      iterator.return?.();
      if (error) reject(error); else resolve();
    };
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => finish(Error('Download interrupted. Keep this tab open and try again.')), 120000); };
    channel.port1.onmessage = async ({ data }) => {
      arm();
      if (data === 'ready') {
        frame.src = `/download/${token}`; document.body.append(frame);
      } else if (data === 'pull') {
        try {
          const { value, done } = await iterator.next();
          if (done) channel.port1.postMessage({ done: true });
          else channel.port1.postMessage({ bytes: value }, [value.buffer]);
        } catch (error) { channel.port1.postMessage({ error: 'Unable to decrypt or download this file.' }); finish(error); }
      } else if (data === 'done') finish();
      else if (data === 'cancel') finish(Error('Download cancelled.'));
    };
    arm();
    worker.postMessage({ token, name, size }, [channel.port2]);
  });
}
