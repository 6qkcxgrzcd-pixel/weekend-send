// Weekend Send — Copyright (C) 2026 Weekend Web. GPL-3.0, without warranty.
import { decryptBlob, randomTempKey, createChunkedEncryptContext, createChunkedDecryptContext } from './crypto.js';
import { prepareDownloadWorker, saveStream } from './download.js';
import { API_BASE } from './config.js';
const $ = id => document.getElementById(id);
const MAX = 2_000_000_000, CHUNK = 8 * 1024 * 1024, MEMORY_DOWNLOAD_MAX = 64 * 1024 * 1024;
const downloadWorker = prepareDownloadWorker();
let receiveInfo;
let transfer, owner, downloadUrl;
const status = message => { $('status').textContent = message; };
async function api(path, options = {}) {
  const response = await fetch(API_BASE + '/api/transfers' + path, { ...options, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'The transfer service is unavailable. Please try again later.');
  }
  return response;
}
function chosen() {
  const file = $('file').files[0];
  $('file-label').textContent = file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MiB` : 'or drop it here · up to 2 GB';
}
$('file').addEventListener('change', chosen);
$('drop').addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('drag'); });
$('drop').addEventListener('dragleave', () => $('drop').classList.remove('drag'));
$('drop').addEventListener('drop', e => {
  e.preventDefault(); $('drop').classList.remove('drag');
  if (e.dataTransfer.files.length !== 1) return status('Choose one file at a time.');
  $('file').files = e.dataTransfer.files; chosen();
});
$('upload-form').addEventListener('submit', async event => {
  event.preventDefault();
  const file = $('file').files[0];
  if (!file || file.size < 1 || file.size > MAX) return status('Choose a file between 1 byte and 2 GB.');
  $('upload').disabled = true;
  try {
    status('Encrypting in your browser…');
    const key = randomTempKey(), password = $('password').value;
    const context = await createChunkedEncryptContext(password, key, CHUNK, file.size);
    const header = [...context.header].map(b => b.toString(16).padStart(2, '0')).join('');
    status('Reserving your transfer…');
    const result = await (await api('', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format: 2, plainSize: file.size, header, ttl: Number($('ttl').value) }) })).json();
    transfer = result.id; owner = result.owner;
    for (let offset = 0, part = 0; offset < file.size; offset += CHUNK, part++) {
      status(`Encrypting and uploading… ${Math.floor(offset / file.size * 100)}%`);
      const plain = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
      const cipher = await context.encryptChunk(plain, part);
      await api(`/${transfer}/parts/${part}`, { method: 'PUT', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/octet-stream' }, body: cipher });
    }
    await api(`/${transfer}/complete`, { method: 'POST', headers: { Authorization: `Bearer ${owner}` } });
    const link = new URL(location.href); link.search = ''; link.hash = '';
    link.searchParams.set('id', transfer);
    link.hash = new URLSearchParams({ k: key, n: file.name.slice(0, 200), p: password ? '1' : '0' }).toString();
    $('share-link').value = link.href;
    $('expiry').textContent = `Available until ${new Date(result.expires).toLocaleString()}.`;
    $('upload-form').hidden = true; $('shared').hidden = false;
    $('password').value = ''; $('file').value = ''; status('Your private link is ready.');
  } catch (error) {
    if (transfer && owner) await api(`/${transfer}`, { method: 'DELETE', headers: { Authorization: `Bearer ${owner}` } }).catch(() => {});
    status(error.message);
  } finally { $('upload').disabled = false; }
});
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('share-link').value); status('Link copied. Share it privately.'); }
  catch { $('share-link').select(); status('Select and copy the full link above.'); }
});
$('delete').addEventListener('click', async () => {
  $('delete').disabled = true;
  try { await api(`/${transfer}`, { method: 'DELETE', headers: { Authorization: `Bearer ${owner}` } }); $('share-link').value = ''; $('copy').disabled = true; status('Transfer deleted. The link no longer works.'); }
  catch (error) { $('delete').disabled = false; status(error.message); }
});
const id = new URL(location.href).searchParams.get('id');
const fragment = new URLSearchParams(location.hash.slice(1));
if (id) {
  $('upload-form').hidden = true; $('receive').hidden = false;
  const valid = /^[a-f0-9]{32}$/.test(id) && /^[a-f0-9]{32}$/.test(fragment.get('k') || '');
  if (!valid) status('This link is incomplete. Ask the sender for the full link, including the part after #.');
  else {
    $('receive-name').textContent = fragment.get('n') || 'Your private delivery.';
    if (fragment.get('p') === '1') $('receive-password-label').firstChild.textContent = 'Password required ';
    try {
      const info = receiveInfo = await (await api(`/${id}`)).json();
      $('receive-info').textContent = `Available until ${new Date(info.expires).toLocaleString()}.`;
      $('download').disabled = false;
    } catch (error) { $('receive-info').textContent = error.message; }
  }
}
$('receive').addEventListener('submit', async event => {
  event.preventDefault(); $('download').disabled = true;
  try {
    if (receiveInfo?.format === 2) {
      const info = receiveInfo;
      if (!Number.isSafeInteger(info.plainSize) || info.plainSize < 1 || info.plainSize > MAX || info.chunkSize !== CHUNK || info.parts !== Math.ceil(info.plainSize / CHUNK) || !/^[a-f0-9]{96}$/.test(info.header)) throw Error('Invalid transfer details.');
      const worker = await downloadWorker;
      if (!worker && info.plainSize > MEMORY_DOWNLOAD_MAX) throw Error('Large downloads need service workers enabled. Open this link in a supported browser with service workers enabled.');
      const header = Uint8Array.from(info.header.match(/../g), h => parseInt(h, 16));
      const decrypt = await createChunkedDecryptContext(header, $('receive-password').value, fragment.get('k'), info.plainSize, CHUNK);
      async function part(index) {
        const expected = Math.min(CHUNK, info.plainSize - index * CHUNK) + 20;
        const response = await api(`/${id}/parts/${index}`);
        const bytes = await boundedBytes(response, expected);
        try { return await decrypt(bytes, index); }
        catch { throw Error('Unable to decrypt. Check the password and the full link. The file may also have been changed.'); }
      }
      status('Checking password and preparing your download…');
      // Authenticate the first chunk before opening the browser download dialog.
      let first = await part(0);
      async function* chunks() {
        yield first; first = null;
        for (let index = 1; index < info.parts; index++) {
          status(`Downloading and decrypting… ${Math.floor(index / info.parts * 100)}%. Keep this tab open.`);
          yield await part(index);
        }
      }
      const filename = (fragment.get('n') || 'download').replace(/[\x00-\x1f/\\]/g, '_');
      if (worker) await saveStream(worker, chunks(), filename, info.plainSize);
      else {
        const parts = []; for await (const bytes of chunks()) parts.push(bytes);
        if (downloadUrl) URL.revokeObjectURL(downloadUrl);
        downloadUrl = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
        const a = document.createElement('a'); a.href = downloadUrl; a.download = filename; a.click();
      }
      $('receive-password').value = ''; status('File decrypted. Check your browser’s downloads for the saved file.');
      return;
    }
    status('Downloading encrypted file…');
    const response = await api(`/${id}/data`);
    // Bound even malformed responses before decryption; no untrusted HTML previews.
    const reader = response.body.getReader(), chunks = []; let size = 0;
    while (true) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > 10 * 1024 * 1024 + 52) { await reader.cancel(); throw new Error('Download exceeds the size limit.'); } chunks.push(value); }
    const cipher = new Uint8Array(size); let offset = 0; for (const c of chunks) { cipher.set(c, offset); offset += c.length; }
    status('Decrypting on your device…');
    let plain;
    try { plain = await decryptBlob(cipher, $('receive-password').value, fragment.get('k')); }
    catch { throw new Error('Unable to decrypt. Check the password and the full link. The file may also have been changed.'); }
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(new Blob([plain], { type: 'application/octet-stream' }));
    const a = document.createElement('a'); a.href = downloadUrl; a.download = (fragment.get('n') || 'download').replace(/[\x00-\x1f/\\]/g, '_'); a.click();
    $('receive-password').value = ''; status('File decrypted. Your download is ready.');
  } catch (error) { status(error.message); }
  finally { $('download').disabled = false; }
});
window.addEventListener('pagehide', () => { if (downloadUrl) URL.revokeObjectURL(downloadUrl); });

async function boundedBytes(response, limit) {
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw Error('Download exceeds the expected part size.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (size !== limit) throw Error('Incomplete download. Please try again.');
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
