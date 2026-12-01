// End-to-end QA. Drives the API exactly like the browser does, in whichever mode is running.
//   pnpm qa        (app must be up; API_URL defaults to http://localhost:4000)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { detectFaces } from '../../face-service/detect.js';

interface Reason {
  code: string;
  message: string;
}
interface ImageView {
  id: string;
  name: string;
  status: string;
  reasons: Reason[];
  previewUrl: string | null;
}
interface UploadTarget {
  method: string;
  url: string;
  headers: Record<string, string>;
}
interface Created {
  items: { image: ImageView; upload: UploadTarget }[];
}
interface Page {
  items: ImageView[];
  nextCursor: string | null;
}
type Case = [label: string, type: string, bytes: Buffer, expected: string];

const API = process.env.API_URL || 'http://localhost:4000';
const SAMPLES = fileURLToPath(new URL('../../face-service/node_modules/@vladmandic/face-api/demo/', import.meta.url));
const owner = crypto.randomUUID();

const call = (url: string, init: RequestInit = {}, as: string = owner): Promise<Response> =>
  fetch(API + url, { ...init, headers: { 'x-owner-id': as, ...(init.headers as Record<string, string> | undefined) } });
const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const body = (bytes: Buffer): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);
const absolute = (url: string): string => (url.startsWith('http') ? url : API + url);
const noise = (size: number) => sharp({ create: { width: size, height: size, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma: 50 } } });

// Cut a single-person headshot out of a bundled group photo.
async function headshot(sample: string, faceIndex = 0, margin = 2.4): Promise<Buffer> {
  const photo = await readFile(path.join(SAMPLES, sample));
  const meta = await sharp(photo).metadata();
  const [width, height] = [meta.width ?? 0, meta.height ?? 0];
  const found = await detectFaces(photo);
  const scale = width / found.width;
  const face = found.faces.sort((a, b) => a.x - b.x)[faceIndex];
  if (!face) throw new Error(`${sample} has no face #${faceIndex}`);
  const side = Math.min(width, height, Math.round(Math.max(face.width, face.height) * scale * margin)); // crop side = face size x margin, in native pixels
  const left = Math.max(0, Math.min(width - side, Math.round((face.x + face.width / 2) * scale - side / 2)));
  const top = Math.max(0, Math.min(height - side, Math.round((face.y + face.height / 2) * scale - side / 2)));
  return sharp(photo).extract({ left, top, width: side, height: side }).jpeg({ quality: 92 }).toBuffer();
}

async function toHeic(jpeg: Buffer): Promise<Buffer | null> {
  const dir = await mkdtemp(path.join(tmpdir(), 'qa-'));
  try {
    await writeFile(path.join(dir, 'in.jpg'), jpeg);
    await promisify(execFile)('sips', ['-s', 'format', 'heic', path.join(dir, 'in.jpg'), '--out', path.join(dir, 'out.heic')]);
    return await readFile(path.join(dir, 'out.heic'));
  } catch {
    return null; // sips is macOS only
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const create = (files: { name: string; type: string; size: number }[], as: string = owner): Promise<Response> =>
  call('/api/images', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files }) }, as);

/** Create -> PUT bytes -> complete -> wait for the final status. Same steps the browser takes. */
async function upload(name: string, type: string, bytes: Buffer): Promise<ImageView> {
  const created = await create([{ name, type, size: bytes.length }]);
  assert.equal(created.status, 201, await created.clone().text());
  const { image, upload: target } = (await json<Created>(created)).items[0]!;
  const ownApi = !target.url.startsWith('http');
  const put = await fetch(absolute(target.url), { method: target.method, headers: { ...target.headers, ...(ownApi && { 'x-owner-id': owner }) }, body: body(bytes) });
  assert.ok(put.ok, `upload PUT failed: ${put.status}`);
  assert.equal((await call(`/api/images/${image.id}/complete`, { method: 'POST' })).status, 202);
  for (let i = 0; i < 120; i++) {
    const current = await json<ImageView>(await call(`/api/images/${image.id}`));
    if (['accepted', 'rejected', 'failed'].includes(current.status)) return current;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${name} never finished`);
}

const a = await headshot('sample1.jpg', 0);
const b = await headshot('sample3.jpg', 0);
const c = await headshot('sample5.jpg', 0);
const d = await headshot('sample2.jpg', 1);
const e = await headshot('sample4.jpg', 1, 1.5); // tight crop: no neighbour's face in the frame
const heic = await toHeic(c);
const noFace = await noise(900).jpeg().toBuffer();

const cases: Case[] = [
  ['headshot.jpg (clean JPEG)', 'image/jpeg', a, 'accepted'],
  ['headshot.png (clean PNG)', 'image/png', await sharp(b).png().toBuffer(), 'accepted'],
  ...(heic ? [['headshot.heic (HEIC -> JPEG)', 'image/heic', heic, 'accepted'] satisfies Case] : []),
  ['copy-of-headshot.jpg (resized re-save)', 'image/jpeg', await sharp(a).resize(480).jpeg({ quality: 70 }).toBuffer(), 'TOO_SIMILAR'],
  ['blurry.jpg', 'image/jpeg', await sharp(d).blur(9).jpeg().toBuffer(), 'BLURRY'],
  ['tiny.jpg (200x200)', 'image/jpeg', await sharp(d).resize(200, 200).jpeg().toBuffer(), 'TOO_SMALL'],
  ['group.jpg', 'image/jpeg', await readFile(path.join(SAMPLES, 'sample6.jpg')), 'MULTIPLE_FACES'],
  ['landscape.jpg (no face)', 'image/jpeg', noFace, 'NO_FACE'],
  // One face on a plain background: large enough to be found every time, yet under 4% of the picture.
  ['far-away.jpg (small face)', 'image/jpeg', await sharp({ create: { width: 2400, height: 2400, channels: 3, background: '#c9c9c9' } }).composite([{ input: await sharp(e).resize(560, 560).toBuffer(), left: 920, top: 920 }]).jpeg().toBuffer(), 'FACE_TOO_SMALL'],
  ['fake.jpg (text file renamed)', 'image/jpeg', Buffer.from('this is not an image '.repeat(1000)), 'UNSUPPORTED_FORMAT'],
];
const fileName = (label: string): string => label.split(' ')[0]!; // label = 'file.jpg (note)'

// SAVE_FIXTURES=1 also writes the test photos to ./test-images for manual drag-and-drop QA.
if (process.env.SAVE_FIXTURES) {
  const out = fileURLToPath(new URL('../../test-images/', import.meta.url));
  await mkdir(out, { recursive: true });
  for (const [label, , bytes] of cases) await writeFile(path.join(out, fileName(label)), bytes);
  await writeFile(path.join(out, 'animation.gif'), Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
  console.log(`saved ${cases.length + 1} test photos to ${out}`);
  process.exit(0);
}

let failures = 0;
function check(label: string, ok: boolean | undefined, detail: string | null = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  ->  ${detail}` : ''}`);
}

// ---- The validation rules ----
const results: ImageView[] = [];
for (const [label, type, bytes, expected] of cases) {
  const result = await upload(fileName(label), type, bytes);
  results.push(result);
  const codes = result.reasons.map((r) => r.code);
  const ok = expected === 'accepted' ? result.status === 'accepted' : result.status === 'rejected' && codes.includes(expected);
  check(label.padEnd(40), ok, `${result.status}${codes.length ? ` [${codes.join(', ')}]` : ''}`);
}
const first = results[0]!;
const firstPreview = absolute(first.previewUrl ?? '');
const scaleMode = first.previewUrl?.startsWith('http') ?? false;

// ---- Live updates: open the SSE stream, upload, and expect the result to be pushed to us ----
const stream = await call('/api/events');
const reader = stream.body!.getReader();
const pushed = (async (): Promise<ImageView | null> => {
  let text = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return null;
    text += new TextDecoder().decode(value);
    const match = text.match(/event: image\ndata: (.+)\n\n/);
    if (match?.[1]) return JSON.parse(match[1]) as ImageView;
  }
})();
const viaApi = await upload('sse-check.jpg', 'image/jpeg', noFace);
const viaPush = await Promise.race([pushed, new Promise<null>((resolve) => setTimeout(resolve, 10_000, null))]);
await reader.cancel();
check('SSE pushes the result to the browser', stream.headers.get('content-type')?.includes('text/event-stream') && viaPush?.id === viaApi.id && viaPush.status === 'rejected');

const tabs = await Promise.all(Array.from({ length: 5 }, () => call('/api/events')));
const sixth = await call('/api/events');
check('6th live connection for one owner -> 429', tabs.every((t) => t.status === 200) && sixth.status === 429);
await Promise.all(tabs.map((t) => t.body?.cancel()));

// ---- Upload security (OWASP Unrestricted File Upload + Tyk upload guidance) ----
const traversal = await upload('../../etc/passwd‮\u0000.jpg', 'image/jpeg', noFace);
check('file name: path and invisible characters stripped', traversal.name === 'passwd.jpg', traversal.name);
check('storage keys are never exposed to the client', !JSON.stringify(traversal).includes('originals/'));
check('executable extension (shell.php) -> 422', (await create([{ name: 'shell.php', type: 'image/jpeg', size: 100 }])).status === 422);
check('extension and declared type must agree (photo.jpg as png) -> 422', (await create([{ name: 'photo.jpg', type: 'image/png', size: 100 }])).status === 422);
check('SVG (script-capable image) -> 422', (await create([{ name: 'logo.svg', type: 'image/svg+xml', size: 100 }])).status === 422);
const tooBig = await create([{ name: 'big.jpg', type: 'image/jpeg', size: 16 * 1024 * 1024 }]);
check('declared size over 15 MB -> 422 and states the limit', tooBig.status === 422 && (await json<{ maxBytes: number }>(tooBig)).maxBytes === 15 * 1024 * 1024);

const php = await upload('shell.php.jpg', 'image/jpeg', Buffer.from('<?php system($_GET["c"]); ?>'.repeat(500)));
check('double extension with PHP inside', php.status === 'rejected' && php.reasons[0]?.code === 'UNSUPPORTED_FORMAT', php.reasons[0]?.code);

// A real JPEG carrying a script appended after the image data plus a secret in its EXIF.
const marker = 'SECRET-EXIF-MARKER';
const payload = '<script>alert(document.cookie)</script><?php system($_GET["c"]); ?>';
const polyglot = Buffer.concat([await sharp(b).withExif({ IFD0: { Copyright: marker } }).jpeg().toBuffer(), Buffer.from(payload)]);
const polyglotResult = await upload('polyglot.jpg', 'image/jpeg', polyglot);
const cleaned = Buffer.from(await (await fetch(absolute(polyglotResult.previewUrl ?? ''))).arrayBuffer());
check('polyglot: test file really carries payload + EXIF', polyglot.includes(payload) && polyglot.includes(marker));
check('polyglot: served file has neither (re-encoded)', cleaned.length > 1000 && !cleaned.includes('<script>') && !cleaned.includes('<?php') && !cleaned.includes(marker));

const bomb = await upload('bomb.png', 'image/png', await sharp({ create: { width: 8000, height: 8000, channels: 3, background: '#fff' } }).png().toBuffer());
check('pixel bomb (64 MP in a small file)', bomb.status === 'rejected' && bomb.reasons[0]?.code === 'IMAGE_TOO_LARGE', bomb.reasons[0]?.code);

const served = await fetch(firstPreview);
check('served file: Content-Disposition attachment', served.headers.get('content-disposition')?.startsWith('attachment'), served.headers.get('content-disposition'));
if (!scaleMode) {
  check('served file: X-Content-Type-Options nosniff', served.headers.get('x-content-type-options') === 'nosniff');
  check('raw uploads are not reachable over HTTP', (await fetch(`${API}/files/originals/anything`)).status === 404);
  const again = await call(`/api/images/${first.id}/content`, { method: 'PUT', body: body(noFace) });
  check('cannot replace a file after it was submitted -> 404', again.status === 404);
  // Delete a photo while the worker is still checking it: no file may be left behind.
  const racing = (await json<Created>(await create([{ name: 'race.jpg', type: 'image/jpeg', size: a.length }]))).items[0]!;
  await call(racing.upload.url, { method: 'PUT', body: body(a) });
  await call(`/api/images/${racing.image.id}/complete`, { method: 'POST' });
  await call(`/api/images/${racing.image.id}`, { method: 'DELETE' });
  await new Promise((resolve) => setTimeout(resolve, 4000));
  check('photo deleted mid-processing leaves no file', (await fetch(`${API}/files/processed/${racing.image.id}.jpg`)).status === 404);
  const made = await json<Created>(await create([{ name: 'short.jpg', type: 'image/jpeg', size: 5000 }]));
  const wrongSize = await call(made.items[0]!.upload.url, { method: 'PUT', body: body(noFace) });
  check('body larger than declared size -> 400', wrongSize.status === 400);
} else {
  const made = await json<Created>(await create([{ name: 'signed.jpg', type: 'image/jpeg', size: 5000 }]));
  check('presigned upload URL signs content-length', /SignedHeaders=[^&]*content-length/i.test(made.items[0]!.upload.url));
}
const flooder = crypto.randomUUID();
const burst = await Promise.all(Array.from({ length: 70 }, () => create([{ name: 'x.gif', type: 'image/gif', size: 1 }], flooder)));
const limited = burst.filter((r) => r.status === 429);
check('rate limit: burst of 70 creates gets 429 + Retry-After', limited.length === 10 && Number(limited[0]?.headers.get('retry-after')) > 0, `${limited.length} limited`);

// ---- API guards ----
check('no owner header -> 401', (await fetch(`${API}/api/images`)).status === 401);
check('wrong declared type -> 422', (await create([{ name: 'a.gif', type: 'image/gif', size: 10 }])).status === 422);
check('another owner cannot read my image -> 404', (await call(`/api/images/${first.id}`, {}, crypto.randomUUID())).status === 404);
check('another owner cannot delete my image -> 404', (await call(`/api/images/${first.id}`, { method: 'DELETE' }, crypto.randomUUID())).status === 404);
const page1 = await json<Page>(await call('/api/images?limit=3'));
const page2 = await json<Page>(await call(`/api/images?limit=3&cursor=${page1.nextCursor}`));
check('pagination: page 2 continues after page 1', page1.items.length === 3 && page2.items.length === 3 && !page1.items.some((x) => page2.items.some((y) => y.id === x.id)));
check('status filter', (await json<Page>(await call('/api/images?status=accepted'))).items.every((x) => x.status === 'accepted'));
check('preview URL serves a JPEG', (await fetch(firstPreview)).headers.get('content-type')?.includes('image/jpeg'));
check('delete -> 204, then 404', (await call(`/api/images/${first.id}`, { method: 'DELETE' })).status === 204 && (await call(`/api/images/${first.id}`)).status === 404);

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
