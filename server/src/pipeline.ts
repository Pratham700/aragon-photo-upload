// The job a worker runs for one image. Identical in demo and scale mode: only the
// injected storage / face detector differ.
import { fileTypeFromBuffer } from 'file-type';
import heicConvert from 'heic-convert';
import type { Knex } from 'knex';
import sharp from 'sharp';
import { ALLOWED_MIME, config } from './config.js';
import { publish } from './events.js';
import type { FaceDetector, ImageRow, ImageStatus, Job, Reason, Storage } from './types.js';
import { blurScore, dhash, evaluate } from './validation.js';

const { limits } = config;
const reason = (code: string, message: string): Reason[] => [{ code, message }];
const jsonb = (db: Knex, value: unknown) => db.raw('?::jsonb', [JSON.stringify(value)]);

// Audit trail: who uploaded what and what we decided. JSON.stringify escapes newlines,
// so a crafted file name cannot forge extra log lines.
const audit = (image: ImageRow, status: ImageStatus, reasons: Reason[]) =>
  console.log(JSON.stringify({ event: 'image.decided', imageId: image.id, ownerId: image.owner_id, name: image.original_name, status, codes: reasons.map((r) => r.code) }));

interface Dependencies {
  db: Knex;
  storage: Storage;
  faces: FaceDetector;
}

export function createProcessor({ db, storage, faces }: Dependencies): (job: Job) => Promise<void> {
  // Status change + "tell the browser" commit together.
  async function finish(image: ImageRow, status: ImageStatus, reasons: Reason[], fields: { size_bytes?: number } = {}): Promise<void> {
    await db.transaction(async (trx) => {
      await trx('images').where({ id: image.id }).update({ status, rejection_reasons: jsonb(trx, reasons), ...fields, updated_at: trx.fn.now() });
      await publish(trx, image);
    });
    audit(image, status, reasons);
  }

  async function run(image: ImageRow): Promise<void> {
    // 1. Cheap guards before we pull bytes into memory.
    const sizeBytes = await storage.size(image.original_key);
    if (sizeBytes > limits.maxBytes) {
      await storage.remove(image.original_key);
      return finish(image, 'rejected', reason('FILE_TOO_LARGE', `File is larger than ${limits.maxBytes / 1024 / 1024} MB.`), { size_bytes: sizeBytes });
    }
    const original = await storage.get(image.original_key);

    // 2. Trust the bytes, not the file name or the Content-Type the client sent.
    const type = await fileTypeFromBuffer(original);
    if (!type || !ALLOWED_MIME.has(type.mime)) {
      await storage.remove(image.original_key);
      return finish(image, 'rejected', reason('UNSUPPORTED_FORMAT', 'Only JPG, PNG and HEIC images are allowed.'), { size_bytes: sizeBytes });
    }

    // 2b. Decompression-bomb guard: read the dimensions from the header BEFORE decoding any
    //     pixels. A few-KB file can claim billions of pixels. Works for HEIC too.
    const header = await sharp(original).metadata().catch(() => null);
    if (!header?.width || !header?.height) {
      return finish(image, 'rejected', reason('UNREADABLE', 'This file could not be read as an image.'), { size_bytes: sizeBytes });
    }
    if (header.width * header.height > limits.maxPixels) {
      await storage.remove(image.original_key);
      return finish(image, 'rejected', reason('IMAGE_TOO_LARGE', `Image dimensions are too large (${header.width}×${header.height}).`), { size_bytes: sizeBytes });
    }

    // 3. Normalise: HEIC -> JPEG, fix rotation, re-encode. Re-encoding drops EXIF (GPS!) and
    //    anything hidden in the file, so only pixels we produced are ever served back.
    let jpeg: Buffer;
    let width: number;
    let height: number;
    try {
      const decoded = type.mime === 'image/jpeg' || type.mime === 'image/png'
        ? original
        : Buffer.from(await heicConvert({ buffer: original, format: 'JPEG', quality: 0.92 }));
      const out = await sharp(decoded, { limitInputPixels: limits.maxPixels })
        .rotate()
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 88 })
        .toBuffer({ resolveWithObject: true });
      jpeg = out.data;
      width = out.info.width;
      height = out.info.height;
    } catch {
      return finish(image, 'rejected', reason('UNREADABLE', 'This file could not be read as an image.'), { size_bytes: sizeBytes });
    }

    // 4. Measure. Independent steps run in parallel.
    const processedKey = `processed/${image.id}.jpg`;
    const [, blur, hash, detection] = await Promise.all([
      storage.put(processedKey, jpeg, 'image/jpeg'),
      blurScore(jpeg),
      dhash(jpeg),
      faces.detect(jpeg),
    ]);
    const largestFace = Math.max(0, ...detection.faces.map((f) => f.width * f.height));

    // 5. Decide. The per-owner lock makes "check for a similar image, then accept" atomic,
    //    so two near-identical photos processed at the same moment cannot both pass.
    const reasons = await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?::text))', [image.owner_id]);
      const duplicate = await trx('images')
        .where({ owner_id: image.owner_id, status: 'accepted' })
        .whereNot({ id: image.id })
        .whereRaw('bit_count(phash # ?::bit(64)) <= ?', [hash, limits.maxHashDistance])
        .first('original_name');
      const broken = evaluate({
        sizeBytes, width, height, blur,
        duplicateOf: duplicate?.original_name,
        faceCount: detection.faces.length,
        largestFaceRatio: largestFace / (detection.width * detection.height),
      }, limits);
      const updated = await trx('images').where({ id: image.id }).update({
        status: broken.length ? 'rejected' : 'accepted',
        rejection_reasons: jsonb(trx, broken),
        processed_key: processedKey,
        size_bytes: sizeBytes,
        width,
        height,
        blur_score: blur,
        face_count: detection.faces.length,
        phash: trx.raw('?::bit(64)', [hash]),
        updated_at: trx.fn.now(),
      });
      if (!updated) return null; // the user deleted the image while we were working on it
      await publish(trx, image);
      return broken;
    });
    if (!reasons) {
      // DELETE already removed the row, so nothing points at these files any more.
      await Promise.allSettled([storage.remove(processedKey), storage.remove(image.original_key)]);
      return;
    }
    audit(image, reasons.length ? 'rejected' : 'accepted', reasons);
  }

  /** Queue handler. Safe to call twice for the same image (queues deliver at-least-once). */
  return async function processImage({ imageId }: Job): Promise<void> {
    const [image] = await db('images')
      .where({ id: imageId })
      .whereIn('status', ['pending', 'processing'])
      .update({ status: 'processing', attempts: db.raw('attempts + 1'), updated_at: db.fn.now() })
      .returning('*');
    if (!image) return; // already finished or deleted
    // A job that kills the process never reaches the catch below, and the sweeper would
    // re-enqueue it forever. Stop here once it has used up its attempts.
    if (image.attempts > limits.maxAttempts) {
      await finish(image, 'failed', reason('PROCESSING_ERROR', 'We could not process this image. Please try again.'));
      return;
    }
    try {
      await run(image);
    } catch (err) {
      if (image.attempts < limits.maxAttempts) throw err; // let the queue retry
      console.error(`image ${image.id} failed permanently`, err);
      await finish(image, 'failed', reason('PROCESSING_ERROR', 'We could not process this image. Please try again.'));
    }
  };
}
