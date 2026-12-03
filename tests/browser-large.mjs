// Copyright (C) 2026 Weekend Web. GPL-3.0.
// Full-size test is local-only: ~4 GB disk while running; never uploads to production.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
const base = process.env.SEND_BASE_URL || 'http://127.0.0.1:8787';
if (new URL(base).hostname !== '127.0.0.1' && new URL(base).hostname !== 'localhost') throw Error('Full-size test must use local storage.');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weekend-send-large-'));
const filename = path.join(dir, 'weekend-send-2gb.bin');
const size = 2_000_000_000;
const file = await fs.open(filename, 'w'); await file.truncate(size);
await file.write(Buffer.from('Weekend Send: first bytes'), 0, 25, 0);
await file.write(Buffer.from('Weekend Send: final bytes'), 0, 25, size - 25); await file.close();
async function digest(filename) { const hash=createHash('sha256');for await (const chunk of createReadStream(filename)) hash.update(chunk);return hash.digest('hex'); }
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
let page;
try {
  const context=await browser.newContext({acceptDownloads:true}), errors=[];
  page=await context.newPage();page.setDefaultTimeout(300000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);
  await page.locator('#file').setInputFiles(filename);
  await page.locator('#ttl').selectOption('432000');
  await page.locator('#password').fill('large-file-password');
  console.log('Uploading 2,000,000,000 bytes in 239 encrypted parts…');
  await page.locator('#upload').click();await page.locator('#shared').waitFor({state:'visible'});
  const link=await page.locator('#share-link').inputValue();
  const recipient=await context.newPage();recipient.setDefaultTimeout(300000);
  let fetched=0;recipient.on('request',r=>{if(r.url().includes('/parts/'))fetched++;});
  await recipient.goto(link);await recipient.locator('#download:enabled').waitFor();
  assert.equal(fetched,0,'Opening link must not download any bytes');
  await recipient.locator('#receive-password').fill('large-file-password');
  console.log('Downloading and decrypting progressively…');
  const waiting=recipient.waitForEvent('download');await recipient.locator('#download').click();
  const download=await waiting, saved=await download.path();
  assert.equal(download.suggestedFilename(),'weekend-send-2gb.bin');
  assert.equal((await fs.stat(saved)).size,size);
  assert.equal(await digest(saved),await digest(filename));
  assert.equal(fetched,239);
  console.log('PASS: full 2 GB round-trip; exact SHA-256; 239 parts; no automatic file fetch on link visit.');
  await page.locator('#delete').click();await page.getByText('Transfer deleted. The link no longer works.').waitFor();
  await recipient.reload();await recipient.getByText('Transfer expired or unavailable.',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
} catch(error) {
  if(page)console.error('Sender status:',await page.locator('#status').textContent().catch(()=>''));
  throw error;
} finally { await browser.close();await fs.rm(dir,{recursive:true,force:true}); }
