# Upstream audit and modification record

Inspected 2026-12-01 from the current upstream Git checkout:

- Repository: https://github.com/santrancisco/relaysecret
- Branch: `master`
- Commit: `260057fcf7ba55f7fc7acbc7a9254d7ce12f59fe`
- License: GNU GPL version 3; full original `LICENSE` preserved verbatim.

This fork preserves upstream Git history. `upstream/crypto.js` and `upstream/sigv4.js` are exact snapshots of the two reused modules at this revision. `frontend/assets/crypto.js` is also unchanged. Upstream has no per-file author copyright line in those modules; attribution remains RelaySecret / santrancisco and contributors. We did not remove any notices from reused code. Unused QR code code (with its own third-party notice) is not part of this frontend.

## Findings from source, not README promises

- `frontend/assets/crypto.js`: RSv1 is whole-file AES-GCM-256 with a random salt/IV and 600,000-iteration PBKDF2 over `password + tempKey`. `randomTempKey()` uses 16 random bytes. `send.js` places this key in a URL fragment. The cryptographic module is dependency-free. Keep this implementation unchanged.
- `frontend/assets/send.js`: selects RSv2 above 500 MiB, 128 MiB chunks, multipart presigned upload, byte-range download. Large streamed download depends on browser save-file behavior; fallback can retain decrypted chunks. Not all paths have constant memory usage. `crypto.js` RSv2 parsing uses signed bitwise uint32 reads and does not enforce a final decrypted-length equality when ranges end early. RSv2's framing/total size is not included as authenticated additional data. These require further review before exposing untrusted large transfers. This fork exposes **only bounded RSv1**, so it does not rely on RSv2 or promise large-file support.
- `worker/src/util/cors.js`: origin/referer gate uses `startsWith`; a matching prefix is weaker than exact-origin comparison. Origin/referrer can also be forged by non-browser clients. CORS is not upload authorization.
- `worker/src/util/hmacGate.js`: optional time-bound HMAC upload token; absent secret or `none` bypasses the gate. A token shipped in frontend config is a reusable public token, not a per-user quota or CAPTCHA. `presignPut`, `presignTunnelPut` and `presignMultipart` check the gate in this revision. There is no authoritative shared byte/egress budget or per-IP quota.
- `presignPut.js` signs filename and delete-on-download metadata, but not a strict maximum upload length. Multipart init caps part count at 500, but it does not enforce a service-wide storage budget. The README's much larger theoretical maximum is not the route's actual configured part cap.
- `presignGet.js` HEADs the object using an R2 binding and grants a 900-second GET URL if it exists. It does not check a precise transfer expiry timestamp. `deploy/lifecycle.json` applies prefix-based bucket lifecycle expiration (1–10 days with an 11-day catchall); object presence, lifecycle timing and already-minted URLs control effective availability.
- `deleteObj.js` accepts a valid object key and deletes it; there is no independent sender capability. `send.js` requests delete-on-download after browser-side decryption. The backend does not atomically enforce one successful download; deletion is recipient-controlled and best-effort.
- R2-specific dependencies include the fixed presigner host, region binding resolution, HEAD/list/delete bindings, multipart initiation URL, and provisioning script. Replacing only a hostname would not make the entire upstream app Linode-compatible. This narrow single-file fork removes room/list/multipart/clipboard routes, uses a generic server-side S3 adapter, and stores authoritative metadata in a Durable Object.
- Original deployment script provisions three R2 buckets, KV, Worker, Pages and DNS using account tokens. It was inspected, never executed, and removed from this fork to avoid accidental provisioning. No Docker/Redis/always-on Node process is required by current upstream either.

## Our modifications (2026-12-01)

Weekend Web replaced the frontend with a standalone upload/copy/download interface, independently authored brand styling, password/expiry controls, and source/license links. The unchanged RSv1 module is reused. `worker/sigv4.js` adds optional HTTPS endpoint validation to `presignR2`; the legacy unused signing helper remains unchanged. The new API replaces upstream route wiring with one-use sender capabilities, shared transactional limits, exact origins, bounded encrypted uploads, a Linode adapter, precise expiration, manual deletion, and retrying alarm/cron cleanup. Added local emulation, checks, source packaging and configuration/deployment instructions. Upstream marketing/room/clipboard/virus lookup and automatic provisioning are removed. These modifications are GPLv3, Copyright (C) 2026 Weekend Web, without warranty.

## Update procedure

1. Ensure Git remote `upstream` points to the public repository. `git fetch upstream master` reads new source only; it does not deploy.
2. Compare the pinned revision with `upstream/master`, especially crypto, key handling, signer canonicalization, security fixes and licenses. Do not merge all old UI/routes/deploy scripts wholesale.
3. For changes to the copied cryptographic module, preserve upstream's implementation and update both `frontend/assets/crypto.js` and the exact snapshot in `upstream/crypto.js`. Keep a record of reviewed old/new revisions here. Do not silently change on-wire format.
4. Reapply the small endpoint patch to a reviewed signer update, retaining its notices. Keep the independent signature check and crypto interoperability tests passing.
5. Run unit/browser checks, `npm run build`, source-archive reproduction, and Worker dry run. Verify a restricted Linode test bucket before release. Build regenerates the matching source zip automatically. Commit changes as a reviewed fork update.

## Primary references consulted

- RelaySecret source: https://github.com/santrancisco/relaysecret/tree/260057fcf7ba55f7fc7acbc7a9254d7ce12f59fe
- GPLv3 text (also included): https://www.gnu.org/licenses/gpl-3.0.html
- Akamai S3 API and authentication: https://techdocs.akamai.com/cloud-computing/docs/aws-cli-sdks-support-details
- Akamai pricing docs: https://techdocs.akamai.com/cloud-computing/docs/object-storage-pricing
- Akamai pricing page: https://www.akamai.com/cloud/pricing/object-storage
- Cloudflare Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Durable Objects pricing: https://developers.cloudflare.com/durable-objects/platform/pricing/
- Worker rate-limit binding: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/

Akamai documents endpoint differences and AWS SDK checksum incompatibilities. This small WebCrypto signer does not add SDK checksum headers; it uses a fixed-size body, HTTPS and the existing SigV4 UNSIGNED-PAYLOAD path. Confirm the actual endpoint supports that request shape. Account-specific price/endpoint behavior still needs confirmation before deployment. No production access was needed for this source audit.

## Live deployment validation

The deployed fork at https://send.weekendwebsolutions.com/ passed browser upload/copy/download checks, wrong-password rejection, exact-byte decryption, sender deletion and missing-link checks against real Linode storage. A signed Linode HEAD request confirmed the protected test object was absent after deletion. Browser checks confirmed fragment keys and passwords were not transmitted, and the browser made no storage requests. The published source archive contains neither local private configuration nor the Linode credentials.

Live testing exposed a Workers-specific incompatibility in our S3 adapter: Workers rejects Fetch redirect mode `error`. The adapter now uses `manual` and rejects non-success redirect responses, with a regression check. Unexpected-error diagnostics redact credentials, bearer tokens and signed URLs before logging; public responses remain generic. The per-IP create allowance was raised from five to ten per hour at the owner's request; other quotas are unchanged. All 15 service/crypto checks pass.

## Large-file update (2026-12-02, pending deployment)

RSv2 chunk encryption now handles new uploads in 8 MiB parts with a decimal 2 GB plaintext cap. Existing RSv1 decryption and the original crypto/KDF functions are retained. `createChunkedDecryptContext` is an added wrapper that validates the header, fixes chunk dimensions and checks exact record lengths before calling WebCrypto. The new service worker streams authenticated plaintext to the download manager with backpressure; it does not cache data or make autonomous file requests. The separate application-level chunk storage adapter keeps all signed storage requests on the Worker, without exposing S3 credentials or signed URLs to the frontend. Cleanup persists progress and retains quota until all objects are removed.

Limits: up to five days, no per-file count cap, 1 TB storage, 10 TB daily egress and 10,000 creates per UTC day. A read-only bucket lifecycle check returned `NoSuchLifecycleConfiguration`. Local tests passed the full 2,000,000,000-byte round-trip (239 parts) with matching SHA-256, plus password failure/retry, old-link interoperability and expiry/cleanup checks. These results do not verify the new code against production Linode or all browsers. Deploy API before frontend; preserve Durable Object identity and runtime secrets.
