# Photo upload with validation

Upload photos; each one is checked in the background and lands in **Accepted** or **Rejected** with the reason.

## Run it

TypeScript everywhere (API, worker, face service, React app, tests), `strict` mode. Needs Node 22+, pnpm 10 and Docker.

```bash
pnpm infra        # Postgres + S3 emulator + SQS emulator
pnpm bootstrap    # install + create schema
pnpm demo         # or: pnpm scale
```

Open http://localhost:5173. Test photos for every rule are in `test-images/`.

```bash
pnpm typecheck    # tsc --noEmit in all three packages
pnpm test         # unit tests for the rules, blur score and image hash
pnpm qa           # end-to-end against the running app: 10 photos, live updates, upload-security checks, API checks
```

## One codebase, two modes

`APP_MODE` picks an implementation behind each interface (strategy + factory). The interfaces `Storage`, `Queue` and `FaceDetector` are in `server/src/types.ts`; the two implementations of each are in `server/src/adapters/`.
The API routes, the worker pipeline and the React app are identical in both.

| Piece | `demo` (all local) | `scale` |
|---|---|---|
| Storage | disk folder | S3, private bucket, signed URLs, optional SSE-KMS |
| Upload path | browser → API → disk | browser → S3 directly (presigned PUT) |
| Queue | in-process | SQS, long polling, dead-letter queue after 3 tries |
| Worker | inside the API process | separate process, run N copies |
| Face detection | in-process | separate HTTP service (`face-service/`) |
| Database | Postgres | Postgres |
| Live updates | SSE | SSE (Postgres LISTEN/NOTIFY fans out to every API instance) |

Locally, `scale` talks to emulators (adobe/s3mock, ElasticMQ). For real AWS set `S3_ENDPOINT=""`, `SQS_ENDPOINT=""`, bucket/queue names and credentials. No code change.

## Architecture

```mermaid
flowchart LR
    B["Browser<br/>React app"]
    A["API<br/>stateless, many copies"]
    S[("Storage<br/>disk or S3")]
    Q[["Queue<br/>memory or SQS"]]
    DLQ[["Dead-letter queue"]]
    W["Worker<br/>runs all checks"]
    F["Face service"]
    D[("Postgres")]

    B -- "(1) create, (3) complete" --> A
    B -- "(2) photo bytes" --> S
    A -- "row" --> D
    A -- "job" --> Q
    Q -- "(4) deliver" --> W
    Q -. "after 3 failures" .-> DLQ
    W -- "read, write" --> S
    W -- "faces" --> F
    W -- "(5) result + NOTIFY" --> D
    D -. "LISTEN" .-> A
    A -. "(6) SSE push" .-> B
```

In demo mode the photo bytes go through the API to disk, the queue is in memory, and the worker and face detection run inside the API process. The boxes and arrows stay the same.

## Flow

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant A as API
    participant S as Storage
    participant Q as Queue
    participant W as Worker
    participant F as Face service
    participant D as Postgres

    B->>A: POST /api/images (name, type, size)
    A->>D: insert row, status uploading
    A-->>B: image + upload target (method, url)
    B->>S: PUT photo bytes
    B->>A: POST /api/images/{id}/complete
    A->>D: status pending
    A->>Q: job (imageId)
    A-->>B: 202 Accepted
    Q->>W: deliver job, at least once
    W->>S: read original
    Note over W: magic bytes, HEIC to JPEG, re-encode,<br/>blur score, image hash
    W->>F: detect faces
    F-->>W: face boxes
    W->>S: write re-encoded JPEG
    W->>D: accepted or rejected + reasons, NOTIFY (one transaction)
    D-->>A: notification (LISTEN)
    A-->>B: SSE event with the result
```

## API

| Method | Path | Does |
|---|---|---|
| POST | `/api/images` | create 1–20 images, returns an upload target for each |
| PUT | `/api/images/:id/content` | demo only: receive the bytes |
| POST | `/api/images/:id/complete` | bytes are stored, start processing (202) |
| GET | `/api/images?status=&limit=&cursor=` | list, newest first, keyset pagination |
| GET | `/api/images/:id` | one image |
| GET | `/api/events` | Server-Sent Events stream of status changes |
| DELETE | `/api/images/:id` | delete row and files |

## Validation rules

All thresholds are in `server/src/config.ts`. Rules are a list in `server/src/validation.ts`; a new rule is one entry.

| Rule | How |
|---|---|
| Wrong format | browser checks extension/type; server reads the file's magic bytes |
| Too small | under 10 KB or under 400×400 |
| Blurry | variance of the Laplacian on a 512px greyscale copy, below 30 |
| Too similar | 64-bit difference hash; ≤ 6 differing bits vs the same owner's accepted photos |
| No face / multiple faces | SSD MobileNet face detector, confidence ≥ 0.5 |
| Face too small | largest face box under 4% of the image area |

## Decisions and trade-offs

- **All checks run in the worker on the stored file.** The upload transport (API vs presigned S3) can change without touching validation, and a client cannot skip a check.
- **Row first, then queue message.** These are two writes and cannot be atomic. If the message is lost, a sweeper re-enqueues rows stuck in `pending`/`processing`. An outbox table would be the stricter version.
- **Workers are idempotent.** SQS delivers at least once. A job claims the row with one `UPDATE … WHERE status IN (pending, processing)`; a finished row is a no-op.
- **Similarity check is race-safe.** "Find a similar accepted image, then accept" runs in one transaction under a per-owner advisory lock, so two near-identical photos processed together cannot both pass.
- **Face detection is its own service.** It is the heaviest step, so it scales (or moves to GPU / Rekognition) independently. Stateless: bytes in, boxes out.
- **Server-Sent Events, not polling or WebSockets.** Updates only flow server → browser, so SSE is enough: plain HTTP, auto-reconnect built into the browser. The worker publishes with Postgres `NOTIFY` inside the same transaction that changes the status, so an event is sent only if the change commits. Every API instance `LISTEN`s and forwards to the browsers it holds. No Redis needed.
- **Missed events are recovered.** `NOTIFY` is not stored. A browser refetches the list when it reconnects, and when an API instance's own listener reconnects it tells its browsers to refetch.

## Security

Audited against the OWASP "Unrestricted File Upload" page and Tyk's file-upload API guidance. Each row is covered by a check in `pnpm qa` unless marked otherwise.

| Risk | What the app does |
|---|---|
| Dangerous file types | Allowlist only: JPG, PNG, HEIC. The extension must be on the list and agree with the declared type. `shell.php`, `logo.svg`, `photo.jpg` sent as PNG → 422. |
| Lying about the type | The worker reads the file's magic bytes. `shell.php.jpg` with PHP inside → rejected. The Content-Type header is never trusted. |
| Code hidden inside a real image | Every image is decoded and re-encoded to a new JPEG. Appended scripts and EXIF (including GPS) do not survive. Only the re-encoded file is ever served. |
| File name attacks (path traversal, null bytes, invisible characters) | The name is display text only. Storage keys are server-made UUIDs, so nothing can be overwritten or placed elsewhere. The name is still cleaned and capped at 255 characters. |
| Oversized files | 15 MB cap checked on the declared size (422), on the body (413, states the limit), and again by the worker. In scale mode the presigned URL signs Content-Length, so S3 refuses any other size. |
| Tiny files | Under 10 KB or 400×400 → rejected. |
| Decompression bombs | Dimensions are read from the header before any pixel is decoded; over 50 MP → rejected. Covers HEIC. |
| Served files used for XSS | `Content-Disposition: attachment`, fixed `image/jpeg` type, `nosniff`. In scale mode files come from the S3 domain, not the app's origin. |
| Raw uploads reachable | Raw uploads live under `originals/` and are never served. The bucket is private; read URLs are signed for 15 minutes. |
| Replacing a file after validation | Demo: the upload route closes once the file is submitted. Scale: what is served is the worker's own re-encoded copy, so a later overwrite of the original changes nothing visible. |
| Reading or deleting someone else's files | Every query is scoped by owner → 404. |
| Flooding | 60 create requests per minute per owner (429 + Retry-After), 20 files per request, 500 photos per owner, 5 live-update connections per owner. |
| SSRF | The API never accepts a URL to fetch. It takes bytes only. |
| CSRF | No cookies. Every call needs a custom header, which a cross-site form cannot send. |
| Leaking internals | Errors return a generic message. Storage keys and paths are never in a response. |
| Audit trail | One JSON log line per decision (image, owner, result, reason codes). JSON escaping prevents forged log lines. |
| Encryption at rest | `S3_KMS_KEY_ID` turns on SSE-KMS for server writes; browser uploads rely on the bucket's default-encryption rule. Not verified, see below. |

Deliberate differences from the OWASP page:

- **PUT instead of POST for the bytes.** OWASP's advice targets web servers with the HTTP PUT method left open. Here PUT is an application route (demo) or a signed, single-object, 5-minute S3 URL (scale).
- **No virus scanner.** Re-encoding removes anything that is not pixels, and raw uploads are never served. For defence in depth, add S3 malware scanning (GuardDuty) or ClamAV on `originals/`.

## Known limits

- TypeScript runs through `tsx` (no compile step). `tsc` is used for type checking only. A production image would compile to JavaScript first.
- `x-owner-id` is a browser-generated id, not authentication. No rate limiting. The SSE route takes it as `?owner=` because EventSource cannot send headers; with real auth this becomes a cookie.
- Each API instance holds one long-lived HTTP response per open tab and one Postgres LISTEN connection. Behind a load balancer, idle timeouts must be longer than the 25 s heartbeat.
- SSE-KMS: the request carries the KMS settings, but no encrypted write has been verified (the local emulator rejected the test key). Needs a check against real AWS.
- The local S3 emulator does not check signatures, so "S3 refuses a different size" is verified only as far as the URL signing Content-Length. Needs a check against real AWS.
- The rate limit is in each API instance's memory and keyed by owner id. With several instances, or to limit by IP, put it in the API gateway / WAF.
- Dependency audit (`pnpm audit`) has not been run.
- No TLS locally. In production terminate HTTPS at the load balancer; the API already sends HSTS.
- S3 bucket settings are not in code: block public access, default KMS encryption, CORS limited to the app's origin and PUT.
- An upload that was started but never finished is deleted after one hour by the worker. An S3 lifecycle rule should still cover objects that have no row at all.
- Demo mode serves previews as plain static files, so a preview URL works for anyone who has it. Scale mode uses signed URLs that expire after 15 minutes.
- Blur is measured on the whole image and the threshold was tuned on a handful of photos. Portraits with a soft background may need the score taken on the face box.
- Similarity is a linear scan of one owner's accepted photos. Fine for hundreds per owner; beyond that use a BK-tree or pgvector index.
- The demo queue is in memory: restart loses in-flight jobs (the sweeper re-enqueues them on boot).
- Thumbnails are not generated; the grid loads the full normalised JPEG. Add a resized variant and a CDN.
