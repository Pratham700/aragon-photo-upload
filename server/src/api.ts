// REST API. Stateless: any number of copies can run behind a load balancer.
import path from 'node:path';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import helmet from 'helmet';
import { createQueue } from './adapters/queue.js';
import { createStorage } from './adapters/storage.js';
import { ALLOWED_MIME, config, MODE, TYPE_BY_EXTENSION } from './config.js';
import { db } from './db.js';
import { subscribe } from './events.js';
import type { ImageRow, ImageStatus, Reason } from './types.js';
import { startWorker } from './worker.js';

const { limits } = config;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES: ReadonlySet<string> = new Set<ImageStatus>(['uploading', 'pending', 'processing', 'accepted', 'rejected', 'failed']);

const storage = createStorage();
const queue = createQueue();

/** What the API returns for an image. Storage keys and internal fields never leave the server. */
interface ImageView {
  id: string;
  name: string;
  status: ImageStatus;
  reasons: Reason[];
  width: number | null;
  height: number | null;
  createdAt: Date;
  previewUrl: string | null;
}

const present = async (row: ImageRow): Promise<ImageView> => ({
  id: row.id,
  name: row.original_name,
  status: row.status,
  reasons: row.rejection_reasons,
  width: row.width,
  height: row.height,
  createdAt: row.created_at,
  previewUrl: row.processed_key ? await storage.readUrl(row.processed_key) : null,
});

const encodeCursor = (row: ImageRow): string => Buffer.from(`${row.created_at.toISOString()}|${row.id}`).toString('base64url');
function decodeCursor(cursor: string): [string, string] | null {
  const [at = '', id = ''] = Buffer.from(cursor, 'base64url').toString().split('|');
  return !Number.isNaN(Date.parse(at)) && UUID.test(id) ? [at, id] : null;
}
const queryString = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

// The name is display text only (it is never used as a path), but it is still cleaned:
// no directory part, no control/invisible characters, no shell or HTML specials, bounded length.
function cleanName(raw: string): string {
  const base = raw.normalize('NFC').split(/[\\/]/).pop() ?? '';
  return base.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/[;:><*%$"'`|?]/g, '_').trim().slice(0, 255);
}
const family = (type: string): string => type.replace('heif', 'heic'); // .heic and .heif are the same format
const extensionOf = (name: string): string => (name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : ''); // last dot, so a.php.jpg is "jpg"

/** One file the client wants to upload, after validation. */
interface FileIntent {
  name: string;
  type: string;
  size: number;
}

/** Validates one untrusted entry of the request body. */
function parseIntent(raw: unknown): FileIntent | { error: string } {
  const file = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const name = typeof file.name === 'string' ? cleanName(file.name) : '';
  if (!name) return { error: 'name is required' };
  const expected: string | undefined = TYPE_BY_EXTENSION[extensionOf(name)];
  if (!expected || typeof file.type !== 'string' || !ALLOWED_MIME.has(file.type) || family(expected) !== family(file.type)) {
    return { error: 'Only JPG, PNG and HEIC images are allowed' };
  }
  if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 1 || file.size > limits.maxBytes) {
    return { error: `The file size exceeds the maximum limit of ${limits.maxBytes / 1024 / 1024} MB` };
  }
  return { name, type: file.type, size: file.size };
}

// Fixed-window counter in this process's memory. It stops one client flooding this
// instance; across many instances the limit belongs in the API gateway / WAF or a shared store.
const windows = new Map<string, { count: number; resetAt: number }>(); // keyed by owner id
const rateLimit = (max: number, windowMs = 60_000): RequestHandler => (req, res, next) => {
  const now = Date.now();
  let window = windows.get(req.ownerId);
  if (!window || window.resetAt <= now) windows.set(req.ownerId, (window = { count: 0, resetAt: now + windowMs }));
  if (++window.count > max) {
    res.set('Retry-After', String(Math.ceil((window.resetAt - now) / 1000)));
    res.status(429).json({ error: 'Too many requests. Please try again shortly.' });
    return;
  }
  next();
};
setInterval(() => {
  const now = Date.now();
  for (const [key, window] of windows) if (window.resetAt <= now) windows.delete(key);
}, 60_000).unref();

const app = express();
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
if (MODE === 'demo') {
  // Only normalised JPEGs are ever served; raw uploads stay private.
  app.use('/files/processed', express.static(path.join(config.localDir, 'processed'), {
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => res.set('Content-Disposition', 'attachment'), // never rendered as a page in our origin
  }));
}

const api = express.Router();

// Stand-in for real auth. A browser-generated id scopes every query so one
// visitor can never read or delete another's images. Swap for a session/JWT user id.
api.use((req, res, next) => {
  // EventSource cannot send custom headers, so the live-updates route also accepts ?owner=.
  const fromQuery = req.path === '/events' ? queryString(req.query.owner) : undefined;
  const ownerId = req.get('x-owner-id') || fromQuery || '';
  if (!UUID.test(ownerId)) {
    res.status(401).json({ error: 'Missing or invalid x-owner-id header' });
    return;
  }
  req.ownerId = ownerId.toLowerCase();
  next();
});
api.param('id', (_req, res, next, id: string) => {
  if (UUID.test(id)) next();
  else res.status(404).json({ error: 'Image not found' });
});
const idOf = (req: Request): string => String(req.params.id);

// Live updates (Server-Sent Events). One open HTTP response per browser tab; the server
// pushes an "image" event whenever one of that owner's images changes status.
const streams = new Map<string, Set<Response>>(); // owner id -> open responses on THIS instance
subscribe(async ({ ownerId, id }) => {
  const open = streams.get(ownerId);
  if (!open?.size) return; // nobody on this instance is watching
  const row = await db('images').where({ id, owner_id: ownerId }).first();
  if (!row) return;
  const frame = `event: image\ndata: ${JSON.stringify(await present(row))}\n\n`;
  for (const res of open) res.write(frame);
}, () => {
  // This instance may have missed events: ask every connected browser to refetch its list.
  for (const open of streams.values()) for (const res of open) res.write('event: resync\ndata: {}\n\n');
});

api.get('/events', (req, res) => {
  if ((streams.get(req.ownerId)?.size ?? 0) >= limits.maxStreamsPerOwner) {
    res.status(429).json({ error: 'Too many open connections' });
    return;
  }
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 2000\n\n'); // browser reconnects by itself after 2s
  const open = streams.get(req.ownerId) ?? new Set<Response>();
  streams.set(req.ownerId, open);
  open.add(res);
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000); // keeps proxies from closing an idle stream
  req.on('close', () => {
    clearInterval(heartbeat);
    open.delete(res);
    if (!open.size) streams.delete(req.ownerId);
  });
});

// Create images. Returns, per file, where the browser must PUT the bytes:
// this API in demo mode, a presigned S3 URL in scale mode. The client code is the same.
api.post('/images', rateLimit(limits.createRequestsPerMinute), express.json({ limit: '100kb' }), async (req, res) => {
  const files: unknown = (req.body as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files) || files.length < 1 || files.length > limits.maxFilesPerRequest) {
    res.status(422).json({ error: `Send between 1 and ${limits.maxFilesPerRequest} files` });
    return;
  }
  const parsed = files.map(parseIntent);
  const errors = parsed.flatMap((p, index) => ('error' in p ? [{ index, error: p.error }] : []));
  // The error says what IS accepted, so a client can fix the request without guessing.
  if (errors.length) {
    res.status(422).json({ error: 'Invalid files', allowedTypes: [...ALLOWED_MIME], maxBytes: limits.maxBytes, details: errors });
    return;
  }
  const intents = parsed.filter((p): p is FileIntent => !('error' in p));

  const [total] = await db('images').where({ owner_id: req.ownerId }).count({ count: '*' });
  if (Number(total?.count ?? 0) + intents.length > limits.maxImagesPerOwner) {
    res.status(409).json({ error: `Photo limit reached (${limits.maxImagesPerOwner}). Delete some photos first.` });
    return;
  }

  // One INSERT for the whole batch. The storage key is a server-made UUID, never the file name.
  const rows = await db('images')
    .insert(intents.map((file) => ({
      owner_id: req.ownerId,
      original_name: file.name,
      declared_type: file.type,
      size_bytes: file.size, // declared now; replaced by the real size once the bytes arrive
      original_key: db.raw("'originals/' || gen_random_uuid()"),
    })))
    .returning('*');
  const items = await Promise.all(rows.map(async (row) => ({ image: await present(row), upload: await storage.uploadTarget(row) })));
  res.status(201).json({ items });
});

// Demo-mode upload target. In scale mode the bytes go straight to S3 and this route does not exist.
if (MODE === 'demo') {
  // The image is looked up BEFORE the body is read, so a request for an image the caller
  // does not own is refused without buffering up to 15 MB.
  const findUploading: RequestHandler = async (req, res, next) => {
    const image = await db('images').where({ id: idOf(req), owner_id: req.ownerId, status: 'uploading' }).first();
    if (!image) {
      res.status(404).json({ error: 'Image not found or already uploaded' });
      return;
    }
    res.locals.image = image;
    next();
  };
  api.put('/images/:id/content', findUploading, express.raw({ type: () => true, limit: limits.maxBytes }), async (req, res) => {
    const image = res.locals.image as ImageRow;
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || !body.length) {
      res.status(400).json({ error: 'Empty body' });
      return;
    }
    if (body.length !== image.size_bytes) {
      res.status(400).json({ error: 'Body size does not match the declared size' });
      return;
    }
    await storage.put(image.original_key, body, image.declared_type);
    res.status(204).end();
  });
}

// "The bytes are in storage, please process." On AWS an S3 event -> SQS can replace this call.
api.post('/images/:id/complete', async (req, res) => {
  const scope = { id: idOf(req), owner_id: req.ownerId };
  const image = await db('images').where(scope).first();
  if (!image) {
    res.status(404).json({ error: 'Image not found' });
    return;
  }
  if (image.status !== 'uploading') {
    res.json(await present(image)); // repeat call is a no-op
    return;
  }
  const size = await storage.size(image.original_key).catch(() => null);
  if (size == null) {
    res.status(409).json({ error: 'Upload not received yet' });
    return;
  }
  const [updated] = await db('images')
    .where({ ...scope, status: 'uploading' })
    .update({ status: 'pending', size_bytes: size, updated_at: db.fn.now() })
    .returning('*');
  // If this send fails the row is still 'pending' and the worker's sweeper re-enqueues it.
  await queue.send({ imageId: image.id }).catch((err: Error) => console.error('enqueue failed, sweeper will retry', err.message));
  res.status(202).json(await present(updated ?? image));
});

// List newest first. Keyset pagination: stays fast on page 10,000, unlike OFFSET.
api.get('/images', async (req, res) => {
  const limit = Math.min(Math.max(parseInt(queryString(req.query.limit) ?? '', 10) || 50, 1), 100);
  const query = db('images')
    .where({ owner_id: req.ownerId })
    .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
    .limit(limit + 1);
  const status = queryString(req.query.status);
  if (status) {
    if (!STATUSES.has(status)) {
      res.status(422).json({ error: 'Unknown status' });
      return;
    }
    void query.where({ status: status as ImageStatus });
  }
  const rawCursor = queryString(req.query.cursor);
  if (rawCursor) {
    const cursor = decodeCursor(rawCursor);
    if (!cursor) {
      res.status(422).json({ error: 'Invalid cursor' });
      return;
    }
    void query.whereRaw('(created_at, id) < (?::timestamptz, ?::uuid)', cursor);
  }
  const rows = await query;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  res.json({ items: await Promise.all(page.map(present)), nextCursor: rows.length > limit && last ? encodeCursor(last) : null });
});

api.get('/images/:id', async (req, res) => {
  const image = await db('images').where({ id: idOf(req), owner_id: req.ownerId }).first();
  if (!image) {
    res.status(404).json({ error: 'Image not found' });
    return;
  }
  res.json(await present(image));
});

api.delete('/images/:id', async (req, res) => {
  const [image] = await db('images').where({ id: idOf(req), owner_id: req.ownerId }).delete().returning('*');
  if (!image) {
    res.status(404).json({ error: 'Image not found' });
    return;
  }
  // Row first, files second: a failure here leaves an orphan file (cheap), never a broken row.
  const keys = [image.original_key, image.processed_key].filter((key): key is string => Boolean(key));
  await Promise.allSettled(keys.map((key) => storage.remove(key)));
  res.status(204).end();
});

app.use('/api', api);
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});
// Express 5 forwards errors thrown in async handlers to this handler.
app.use((err: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction) => {
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: `The file size exceeds the maximum limit of ${limits.maxBytes / 1024 / 1024} MB`, maxBytes: limits.maxBytes });
    return;
  }
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' }); // no internals leaked to the client
});

if (MODE === 'demo') startWorker({ queue, storage }); // scale mode runs workers as separate processes
app.listen(config.port, () => console.log(`api on :${config.port} (${MODE} mode)`));
