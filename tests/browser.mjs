// Copyright (C) 2026 Weekend Web. GPL-3.0.
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const base = process.env.SEND_BASE_URL || 'http://127.0.0.1:8787';
await fs.mkdir('artifacts', { recursive: true });
const browser = await chromium.launch({headless:true, executablePath:process.env.CHROMIUM_PATH});
const context = await browser.newContext({viewport:{width:1440,height:1050}, permissions:['clipboard-read','clipboard-write']});
const page = await context.newPage(), errors=[], requests=[];
page.on('pageerror',error=>errors.push(error.message));
context.on('request',r=>requests.push({url:r.url(),body:r.postData()||''}));
try {
  for (const password of ['', 'weekend-correct-password']) {
    await page.goto(base);
    const content=Buffer.from('A private Weekend Send file.\nBinary bytes: \0\xff');
    await page.locator('#file').setInputFiles({name:'sample.txt',mimeType:'text/plain',buffer:content});
    await page.locator('#password').fill(password);
    await page.locator('#ttl').selectOption('432000');
    await page.locator('#upload').click();
    await page.locator('#shared').waitFor({state:'visible'});
    const link=await page.locator('#share-link').inputValue(), key=new URLSearchParams(new URL(link).hash.slice(1)).get('k');
    assert.match(key,/^[a-f0-9]{32}$/);
    await page.locator('#copy').click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),link);
    const recipient=await context.newPage(); await recipient.goto(link);
    await recipient.locator('#download:enabled').waitFor();
    if(password) {
      await recipient.locator('#receive-password').fill('wrong-password'); await recipient.locator('#download').click();
      await recipient.getByText(/Unable to decrypt/).waitFor();
      assert.equal(await recipient.locator('#download').isEnabled(),true);
      await recipient.locator('#receive-password').fill(password);
    }
    const downloaded=recipient.waitForEvent('download'); await recipient.locator('#download').click();
    const download=await downloaded; assert.equal(download.suggestedFilename(),'sample.txt');
    assert.deepEqual(await fs.readFile(await download.path()),content);
    await page.locator('#delete').click(); await page.getByText('Transfer deleted. The link no longer works.').waitFor();
    await recipient.reload(); await recipient.getByText('Transfer expired or unavailable.',{exact:true}).waitFor();
    assert.equal(await recipient.locator('#download').isDisabled(),true);
    await recipient.close();
    assert.ok(!requests.some(r=>r.url.includes(key)), 'fragment key must never enter any HTTP request URL');
    assert.ok(!requests.some(r=>r.body.includes(password || 'impossible-sentinel-1234')), 'password must not be posted');
  }
  await page.goto(base); await page.screenshot({path:'artifacts/desktop.png',fullPage:true});
  for(const width of [320,390,768]) {
    await page.setViewportSize({width,height:900});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`No horizontal overflow at ${width}`);
  }
  await page.screenshot({path:'artifacts/mobile.png',fullPage:true});
  await page.emulateMedia({colorScheme:'dark'}); await page.screenshot({path:'artifacts/mobile-dark.png',fullPage:true});
  await page.goto(base+'/?id='+'a'.repeat(32)); await page.getByText(/This link is incomplete/).waitFor();
  assert.equal(await page.locator('#download').isDisabled(),true);
  assert.deepEqual(errors,[]);
  console.log('PASS: real Worker upload → copy → download; password failure/retry; exact downloaded bytes; sender deletion; incomplete link; no key/password transmission; responsive layouts.');
} finally { await browser.close(); }
