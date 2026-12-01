// Image measurements + the accept/reject rules.
import sharp from 'sharp';
import type { Limits } from './config.js';
import type { Reason } from './types.js';

/** Sharpness score: variance of the Laplacian (edge strength). Blurry photos have weak edges => low score. */
export async function blurScore(image: Buffer): Promise<number> {
  const { data, info } = await sharp(image)
    .greyscale()
    .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }) // fixed scale so one threshold fits all sizes
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  const px = (x: number, y: number) => data[(y * w + x) * c]!;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const lap = 4 * px(x, y) - px(x - 1, y) - px(x + 1, y) - px(x, y - 1) - px(x, y + 1);
      sum += lap;
      sumSq += lap * lap;
      n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

/** 64-bit difference hash as a '0'/'1' string. Similar-looking images differ in only a few bits. */
export async function dhash(image: Buffer): Promise<string> {
  const { data, info } = await sharp(image).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let bits = '';
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits += data[(y * 9 + x) * info.channels]! < data[(y * 9 + x + 1) * info.channels]! ? '1' : '0';
    }
  }
  return bits;
}

/** Everything the rules need to know about one image. */
export interface Facts {
  sizeBytes: number;
  width: number;
  height: number;
  blur: number;
  duplicateOf: string | undefined;
  faceCount: number;
  largestFaceRatio: number;
}

interface Rule {
  code: string;
  test: (facts: Facts, limits: Limits) => boolean;
  message: (facts: Facts, limits: Limits) => string;
}

// One rule = one small object. Adding a validation is adding an entry here.
const RULES: Rule[] = [
  {
    code: 'TOO_SMALL',
    test: (f, l) => f.sizeBytes < l.minBytes || f.width < l.minWidth || f.height < l.minHeight,
    message: (f, l) => `Image is too small (${f.width}×${f.height}, ${Math.round(f.sizeBytes / 1024)} KB). Minimum is ${l.minWidth}×${l.minHeight} and ${l.minBytes / 1024} KB.`,
  },
  {
    code: 'BLURRY',
    test: (f, l) => f.blur < l.minBlurScore,
    message: () => 'Image is blurry. Please upload a sharper photo.',
  },
  {
    code: 'TOO_SIMILAR',
    test: (f) => Boolean(f.duplicateOf),
    message: (f) => `Too similar to an image you already uploaded (${f.duplicateOf}).`,
  },
  {
    code: 'NO_FACE',
    test: (f) => f.faceCount === 0,
    message: () => 'No face detected.',
  },
  {
    code: 'MULTIPLE_FACES',
    test: (f) => f.faceCount > 1,
    message: (f) => `${f.faceCount} faces detected. Only one person should be in the photo.`,
  },
  {
    code: 'FACE_TOO_SMALL',
    test: (f, l) => f.faceCount === 1 && f.largestFaceRatio < l.minFaceAreaRatio,
    message: () => 'Face is too small. Move closer to the camera.',
  },
];

/** Every rule the image breaks (empty = accepted). */
export function evaluate(facts: Facts, limits: Limits): Reason[] {
  return RULES.filter((r) => r.test(facts, limits)).map((r) => ({ code: r.code, message: r.message(facts, limits) }));
}
