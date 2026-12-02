# Weekend Send

A free Weekend Web branded encrypted file sender, forked from [RelaySecret](https://github.com/santrancisco/relaysecret), independently deployed on **Cloudflare Pages + a dedicated API Worker + a SQLite-backed Durable Object + private Linode Object Storage**. No Docker, Redis, or production Node service. Node is only a development/build dependency. The Weekend Web marketing site is a separate project and is not imported.

**Status:** live at [send.weekendwebsolutions.com](https://send.weekendwebsolutions.com/), with the separate API at `https://weekend-send.susqmailpost.workers.dev` and private Linode storage in the Newark `weekendsend` bucket. Uploads are enabled. The live browser flow verified copied links, wrong-password rejection, exact-byte password-protected downloads and sender deletion; a Linode HEAD check confirmed the test object was physically removed. The public source archive was checked for credential exclusion. Production keys are encrypted Worker runtime secrets; local keys remain in ignored `.dev.vars`. The service allows 10 creates per IP hash/hour; the other quotas below remain enforced.

## Run locally

Use Node 24 (see `.node-version`):

```sh
npm ci
npm run build
npm test
npm run dev
```

Open http://127.0.0.1:8787/. Wrangler emulates the Worker, Durable Object, and object storage on local disk in `.wrangler/`; this R2 emulator is **only a local test adapter**, with no R2 production binding or paid cloud resource. No credentials are required. This is a real upload/download through the local Worker, not a mocked browser demo. Changes to frontend assets may require restarting Wrangler. Use the exact 127.0.0.1 origin rather than localhost, or adjust `FRONTEND_ORIGIN` in the local config.

In another terminal with the dev server running:

```sh
npm run test:browser
npm run check:worker
```

The browser check uses Playwright Chromium (`npx playwright install chromium` if absent), or `CHROMIUM_PATH` for an existing binary. Screenshots and reports are saved to ignored `artifacts/`. `SEND_BASE_URL` overrides the preview URL. `check:worker` is a **dry run**, not a deployment.

If sandboxed tooling cannot write its default caches, set `npm_config_cache`, `XDG_CONFIG_HOME`, and `WRANGLER_LOG_PATH` to writable temporary locations. Never change the user's home directory or account settings to work around this.

## Transfer and privacy model

One nonempty file, up to **10 MiB plaintext**, per transfer. Browser-side encryption uses RelaySecret's **unchanged** `frontend/assets/crypto.js`: RSv1, AES-GCM-256, random 16-byte salt and 12-byte IV, PBKDF2-HMAC-SHA256 at 600,000 iterations, password concatenated with a fresh random 128-bit temporary key. We do not invent a replacement cipher or KDF. Wrong passwords, wrong keys, and changed ciphertext fail authentication.

Links have the form `https://PAGES_HOST/?id=RANDOM_ID#k=TEMP_KEY&n=FILENAME&p=0`. The key and filename remain in the fragment; only the transfer ID reaches the API. Passwords stay in the browser. Anyone with the full link can decrypt an unpassworded transfer; send passwords through a separate channel. The key can remain in browser history, copied links, or a recipient's device. Client-side encryption cannot protect against compromised client code, browser extensions, or a compromised endpoint. No third-party scripts, analytics, content preview, room mode, clipboard sync, or virus-hash submission run in this fork.

Create returns a random sender capability used once for PUT and later for DELETE. The service stores its SHA-256 hash, never includes it in the recipient link, and the browser keeps it in memory only. Closing the sender tab loses manual deletion capability; expiration still works. Filenames are downloaded as attachments using a Blob URL and never rendered as HTML. A recipient can download again until expiry; there is no misleading “delete after download” promise.

The Worker sees **ciphertext**, size, expiration, transfer ID and connection information. Storage sees opaque object keys and ciphertext. Raw IP addresses are not persisted by application code; a secret-salted hash is used in temporary rate counters. Cloudflare/Linode infrastructure may retain their own connection/access logs; review account settings. Observability is disabled in the checked-in production config. Do not enable request header/body logging or log sender tokens or keys.

## Why Linode, and why proxy ciphertext

The only upstream SigV4 change is an optional HTTPS endpoint in `worker/sigv4.js`; the signing region was already configurable. Linode's S3-compatible endpoint works with this architecture without an AWS SDK. R2-specific HEAD/delete bindings are replaced by a small storage adapter and our own authoritative transfer metadata. All signed S3 URLs are used **server-side only**, including PUT/GET/DELETE. Secret access keys and signed URLs are never returned to the browser. A public S3 access-key ID normally appears in signed URLs, but here even those URLs stay behind the Worker.

We proxy encrypted bytes to enforce exact request sizes, one-use uploads, immediate expiry, and daily download budgets. Browser-to-S3 presigned PUT alone does not provide our hard bounded upload policy. Tradeoff: an extra network hop and Worker occupancy. At the 10 MiB cap this is manageable, with at most two active uploads and no multipart state. Larger transfers should be a separately reviewed change. Linode outbound transfer is billed under the user's existing plan; R2 could avoid storage egress charges but is **not selected or provisioned**. Test actual Linode endpoint/region signing before public launch.

## Service controls

All defaults are enforced in `worker/service.js`, not just the UI:

- 10 MiB plaintext / 10 MiB + 52 bytes RSv1 ciphertext; exact declared length checked while reading streamed/chunked bodies. Only RSv1 accepted.
- Expiry choices: 1 hour, 1 day, 3 days. Metadata and download requests fail at the deadline, even when physical deletion is delayed.
- Shared transactional quotas: 1 GiB reserved/stored, 1,000 reservations, 100 creates/day, 10 creates per IP hash/hour, 30 API requests per IP hash/minute, 300 API requests globally/minute, 2 GiB downloaded ciphertext/day. Fixed windows use UTC boundaries. Failed/abandoned creates count against request quotas. Failed GETs may count against egress.
- Cloudflare edge limiter: 60 requests/IP/minute before the Durable Object (approximate per-location limit); shared Durable Object counters provide authoritative service-wide quotas. Cross-origin CORS checks are exact. They are not authentication; non-browser clients can spoof an Origin. Quotas, capabilities and the kill switch are the actual controls.
- Maximum two active uploads to bound Worker memory. Timed body reads, 30-second S3 request timeout, upload leases and delayed cleanup for ambiguous storage writes. Whole-file browser encryption uses multiple buffers; this is intentionally not a large-file sender.
- `UPLOADS_ENABLED=false` stops new reservations while existing ready downloads remain available.
- Alarms sweep every minute while transfers exist, deleting at most 10 objects per pass; a five-minute cron provides a backstop. Failed deletes retain records/quota and retry. Pending reservations expire after 15 minutes. Interrupted uploads use a three-minute lease; ambiguous PUT failure retains the tombstone for three minutes before deleting.

The public service is free for users, not guaranteed zero-cost to operate. Anonymous quotas can be exhausted maliciously. Before a broader launch add Cloudflare abuse rules/Turnstile if necessary and set account billing notifications. Application quotas bound application-authorized storage/egress, not all possible Cloudflare request charges. A single Durable Object is deliberately a low-volume coordinator, not a high-throughput architecture.

## GitHub to Cloudflare deployment settings

Production frontend: **https://send.weekendwebsolutions.com**. Use two separate Cloudflare projects connected to `6qkcxgrzcd-pixel/weekend-send`, production branch **master**. No GitHub Actions deployment token or Linode secrets in GitHub are required: Cloudflare builds directly from the repository. The checked-in GitHub Actions workflow only validates code; it does not deploy.

| Setting | Pages frontend | Dedicated API Worker |
| --- | --- | --- |
| Project name | `weekend-send` | `weekend-send` |
| Git repository | `6qkcxgrzcd-pixel/weekend-send` | Same repository |
| Production branch | `master` | `master` |
| Root directory | Repository root | Repository root |
| Framework preset | None | Worker module specified in `wrangler.jsonc` |
| Build command | `npm ci && npm run build` | `npm ci && npm test` |
| Output directory | `dist` | Not applicable |
| Deploy command | Pages handles publication | `npm run deploy:worker` |
| Node version | `NODE_VERSION=24` | `NODE_VERSION=24` |
| Public build variable | `PUBLIC_WEEKEND_SEND_API_URL=https://ACTUAL-API-WORKER.workers.dev` | None |
| Runtime secrets | None | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `IP_HASH_SECRET` |

Choose **Pages / Import an existing Git repository** for the frontend, rather than accepting a combined Worker/static-assets auto-configuration. Pages serves only `dist`; the root `wrangler.jsonc` belongs to the separate API Worker and must not be converted into a Pages Functions configuration. For the Worker, use Workers Builds and the explicit deploy command above. Do not use `wrangler.local.jsonc` for deployment. Disable automatic preview deployments initially; previews must not use production storage credentials. Keep `UPLOADS_ENABLED=false` until the controlled Linode smoke test is approved.

Once production setup is authorized, set the API Worker's three secrets under **Settings > Variables and Secrets** as encrypted secrets. Workers **build** variables are not runtime secrets. The local `.dev.vars` file never uploads itself or synchronizes to Cloudflare; enter production values directly into Cloudflare. Fill the non-secret bucket/endpoint/region placeholders in `wrangler.jsonc` before the first usable deployment. `FRONTEND_ORIGIN` is already set to `https://send.weekendwebsolutions.com`; Wrangler owns this ordinary variable and reapplies it on each deploy.

After the API Worker exists, copy its actual `workers.dev` origin (without a trailing slash) into the Pages build variable and rebuild Pages. When approved, add **send.weekendwebsolutions.com** in the Pages project's **Custom domains** flow; this is a later DNS change, not part of local preparation. The Pages-generated hostname is only an initial verification URL: production API CORS deliberately accepts the custom frontend origin. Do not create a CNAME or Worker route before approval, and do not edit the existing Weekend Web deployment.

Local keys: open `.dev.vars` in the repository root and replace only its placeholders. The file is Git-ignored, owner-readable/writable only when created by this setup, and excluded from the source archive. `npm run dev` continues to use the local storage emulator; adding keys does not contact Linode. A Linode integration test also needs the bucket's non-secret endpoint/region/name and an explicitly configured test invocation.

References: [Pages Git integration](https://developers.cloudflare.com/pages/configuration/git-integration/), [Workers Builds configuration and runtime secrets](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/).

## Deployment reference for another instance

Use **new resources only**. Do not edit the existing `weekendwebsite` Worker or its DNS/routes.

1. Use `send.weekendwebsolutions.com` for the frontend, backed by a new Pages project `weekend-send`, and a separate API Worker. The checked-in Worker name is `weekend-send`; no production routes or custom domain are defined.
2. In the existing Linode account, choose a **dedicated private bucket** for this application. Use the exact S3 endpoint hostname and signing region for that cluster. Keep versioning off, block public reads/listing, and create restricted credentials for only this bucket with GET/PUT/DELETE permissions. Do not reuse broader account credentials. Browser S3 CORS is unnecessary because only the Worker accesses storage. Do not modify other buckets or their policies.
3. Add a bucket lifecycle backstop scoped to `weekend-send/`, expiring objects after four days. Lifecycle timing is coarse; the API enforces precise expiry independently. Versioned objects, replication and backups need separate deletion policies; do not promise deletion of copies outside this application's control.
4. Set `FRONTEND_ORIGIN`, `S3_ENDPOINT`, `S3_REGION`, and `S3_BUCKET` in `wrangler.jsonc`. Leave `UPLOADS_ENABLED=false` initially. Set three **Worker-only** secrets interactively (never commit them):

   ```sh
   npx wrangler secret put S3_ACCESS_KEY_ID --config wrangler.jsonc
   npx wrangler secret put S3_SECRET_ACCESS_KEY --config wrangler.jsonc
   npx wrangler secret put IP_HASH_SECRET --config wrangler.jsonc
   ```

   Use a random 32-byte value for `IP_HASH_SECRET`. For local Linode integration testing only, use an ignored `.dev.vars` with a separately restricted test-bucket key; do not put secrets in frontend config, Pages env, URLs, screenshots or terminal output. Setting secrets on a not-yet-created Worker may create a Worker resource; this is part of the later approved deployment, not local preparation.
5. Run `npm ci`, `npm test`, and `npm run check:worker`. When approved, run `npx wrangler deploy --config wrangler.jsonc`. This creates the **new** Worker, SQLite Durable Object migration and cron, with the edge limiter. Verify these resources in the account. Cron is attached only to this new Worker.
6. Create a **new Cloudflare Pages project** for this repository. Build command: `npm ci && npm run build`; output directory: `dist`; Node: 24. Set only `PUBLIC_WEEKEND_SEND_API_URL=https://THE-NEW-WORKER.workers.dev` for the frontend build. That value is public; never add S3 credentials to Pages. Default root is this repository. The frontend is a buildless static application; build only injects API config, headers, and the complete source archive. The existing Weekend Web site is unaffected. Alternatively upload `dist` through Pages after an approved build.
7. Check production has the exact frontend origin, correct CSP `connect-src`, `Cache-Control: no-store`, no analytics, and no API responses containing storage URLs/credentials. PR previews need a separate API/test bucket, not a wildcard production origin.
8. Temporarily enable uploads on the **new service only** for a controlled smoke test after deployment approval. Test real Linode PUT/GET/DELETE, password failure/success, 10 MiB and oversized uploads, sender deletion, one-hour expiry, alarm/cron cleanup and failed-storage recovery. Confirm the bucket object disappears and quotas release. Inspect headers and logs without printing tokens. `npm run test:browser` can target this approved test origin via `SEND_BASE_URL`.
9. Enable public uploads only after the Linode integration/cleanup checks pass and source availability is verified. Add a simple link from the marketing site later, as a separate change. No existing site code needs GPL integration.

Rollback: disable new uploads, retain the Worker/alarm until stored transfers are cleaned up, then remove only the new resources. Do not destroy metadata before object deletion. If state is lost, the private bucket lifecycle is the final storage backstop. Changing the Durable Object name `weekend-send-v1` creates a new coordinator and loses access to current metadata; treat it as a migration, not a routine update.

## Costs and decisions

See the dated source links in `UPSTREAM.md`; prices are indicative and must be checked against the account/region before launch. Workers Free includes 100,000 requests/day and SQLite Durable Objects are available on Free, subject to storage/operation/CPU limits; usage can stop at plan limits. Workers Paid starts at $5/month, with additional compute/request/storage charges. Static Pages hosting can use the free plan.

Akamai's documentation lists a $5/month Object Storage base including 250 GB and an account transfer allowance; its current pricing landing page lists $0.02/GB-month and $0.005/GB outbound after the first 1 TB. These presentations differ by plan/endpoint, so use your existing account's pricing as authoritative. Since you already have storage, this service may have $0 incremental storage cost while within allowances. With the 1 GiB stored and 2 GiB/day download caps, a rough storage/egress-only estimate at those metered rates is ~$0.02/month storage plus at most ~$0.31/month outbound without allowance, plus operations and the existing plan base. Worker occupancy, abuse, and endpoint request fees are additional; this is not a hard billing cap.

Remaining choices: frontend hostname/project ownership; Linode bucket/cluster and scoped credentials; Free versus Paid Worker plan; acceptable limits/retention; whether to require Turnstile for initial public access. None requires changing the existing Weekend Web deployment.

## GPL and source delivery

This entire fork is GPLv3. See `LICENSE` and `frontend/NOTICE.txt` for the original license, no-warranty terms, attribution and modifications. Original source files used for crypto/signing are retained in `upstream/`, and the Git upstream history is preserved in the fork. The frontend provides accessible license/notice links and a downloadable **matching complete application source archive**, generated on every build. Its contents include frontend, Worker, configuration, tests, build scripts and lockfile, excluding secrets and local state. From the extracted archive run `npm ci && npm run build && npm test` to reproduce it. `BUILD-CONFIG.json` records the public API origin used for that build; set it as `PUBLIC_WEEKEND_SEND_API_URL` when reproducing a configured frontend.

Do not import GPL application modules into proprietary site code or combine their bundles without assessing GPL obligations for the combined work. Linking to an independent service keeps the intended boundary; repository or deployment separation alone cannot override license obligations if code is actually combined. Brand assets/trademarks are not separately licensed by GPL. This implementation uses independently written branding styles and system fonts, with no proprietary site modules or assets copied. GPL obligations for conveyed browser code are addressed by the source/license links; server code is included voluntarily too. This is GPL, not AGPL; network use alone is not an AGPL source trigger.

## Updating upstream

Read `UPSTREAM.md`. Never run the original upstream one-shot deploy script: it provisions buckets, DNS and other services. We removed that script from this fork. Keep upstream updates as reviewable commits and rebuild the source archive for every release.

Development dependency audit: Wrangler is pinned at 4.170.0; `ws` is overridden to patched 8.23.0 for its local emulator dependency. `npm audit` passes with zero known vulnerabilities at implementation time. There are no production runtime npm dependencies. Review the override when updating Wrangler.
