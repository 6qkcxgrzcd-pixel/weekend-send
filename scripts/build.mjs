// Copyright (C) 2026 Weekend Web. GPL-3.0. Local build only; never deploys.
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const frontend = path.join(root, 'frontend');
const target = path.join(root, 'dist');
const api = process.env.PUBLIC_WEEKEND_SEND_API_URL || '';
if (api && (new URL(api).origin !== api || !api.startsWith('https://'))) throw Error('PUBLIC_WEEKEND_SEND_API_URL must be an HTTPS origin without a trailing slash');
// Keep the deployable frontend entirely independent from Astro and site code.
await fs.rm(target, { recursive: true, force: true }); await fs.cp(frontend, target, { recursive: true });
await fs.mkdir(path.join(target, 'assets'), { recursive: true });
await fs.writeFile(path.join(target, 'assets/config.js'), `// Generated public API origin. Never put secrets here.\nexport const API_BASE = ${JSON.stringify(api)};\n`);
const headers = `/*\n  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; worker-src 'self'; frame-src 'self'; img-src 'self' data:; connect-src 'self'${api ? ' ' + api : ''}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n  Cache-Control: no-store\n  X-Robots-Tag: noindex, nofollow\n`;
await fs.writeFile(path.join(target, '_headers'), headers);
await fs.writeFile(path.join(target, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
// Archive only the self-contained GPL application; never the proprietary site,
// runtime state, .dev.vars, secrets, or generated output. jszip is build-time only.
const { default: JSZip } = await import('jszip');
const zip = new JSZip();
async function add(dir, prefix) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (['dist', '.wrangler', 'source.zip'].includes(entry.name) || entry.name.startsWith('.dev.vars')) continue;
    const absolute = path.join(dir, entry.name), relative = `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) throw Error('Unexpected symlink in source');
    if (entry.isDirectory()) await add(absolute, relative);
    else zip.file(relative, await fs.readFile(absolute));
  }
}
for (const dir of ['frontend', 'worker', 'scripts', 'tests', 'upstream', '.github']) await add(path.join(root, dir), `weekend-send/${dir}`);
for (const file of ['README.md', 'LICENSE', 'UPSTREAM.md', 'package.json', 'package-lock.json', 'wrangler.jsonc', 'wrangler.local.jsonc', '.node-version', '.gitignore']) zip.file(`weekend-send/${file}`, await fs.readFile(path.join(root, file)));
zip.file('weekend-send/BUILD-CONFIG.json', JSON.stringify({ PUBLIC_WEEKEND_SEND_API_URL: api }, null, 2));
await fs.writeFile(path.join(target, 'source.zip'), await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
console.log(`Weekend Send ready in ${target}; API: ${api || 'same-origin (local preview default)'}`);
