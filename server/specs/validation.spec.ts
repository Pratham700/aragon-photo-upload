import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { config } from '../src/config.js';
import { blurScore, dhash, evaluate, type Facts } from '../src/validation.js';

// Bits that differ between two hashes. Production does the same with bit_count() in Postgres.
const hammingDistance = (a: string, b: string): number => [...a].filter((bit, i) => bit !== b[i]).length;

const noise = (sigma: number): Promise<Buffer> =>
  sharp({ create: { width: 600, height: 600, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma } } }).jpeg().toBuffer();
const good: Facts = { sizeBytes: 500_000, width: 1000, height: 1000, blur: 500, duplicateOf: undefined, faceCount: 1, largestFaceRatio: 0.2 };
const codes = (facts: Partial<Facts>): string[] => evaluate({ ...good, ...facts }, config.limits).map((r) => r.code);

test('blur score drops when an image is blurred', async () => {
  const sharpImage = await noise(60);
  const blurred = await sharp(sharpImage).blur(6).jpeg().toBuffer();
  const [a, b] = [await blurScore(sharpImage), await blurScore(blurred)];
  assert.ok(a > config.limits.minBlurScore, `sharp image scored ${a}`);
  assert.ok(b < config.limits.minBlurScore, `blurred image scored ${b}`);
});

test('dhash: a resized re-encode stays close, a different image is far', async () => {
  const svg = '<svg width="800" height="600"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient></defs><rect width="800" height="600" fill="url(#g)"/><circle cx="200" cy="300" r="120" fill="#444"/></svg>';
  const gradient = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#000' } })
    .composite([{ input: Buffer.from(svg) }])
    .jpeg()
    .toBuffer();
  const copy = await sharp(gradient).resize(400).jpeg({ quality: 60 }).toBuffer();
  const flipped = await sharp(gradient).flop().jpeg().toBuffer();
  const [h1, h2, h3] = await Promise.all([dhash(gradient), dhash(copy), dhash(flipped)]);
  assert.equal(h1.length, 64);
  assert.ok(hammingDistance(h1, h2) <= config.limits.maxHashDistance);
  assert.ok(hammingDistance(h1, h3) > config.limits.maxHashDistance);
});

test('rules: one code per broken rule', () => {
  assert.deepEqual(codes({}), []);
  assert.deepEqual(codes({ width: 100 }), ['TOO_SMALL']);
  assert.deepEqual(codes({ blur: 1 }), ['BLURRY']);
  assert.deepEqual(codes({ duplicateOf: 'a.jpg' }), ['TOO_SIMILAR']);
  assert.deepEqual(codes({ faceCount: 0, largestFaceRatio: 0 }), ['NO_FACE']);
  assert.deepEqual(codes({ faceCount: 3 }), ['MULTIPLE_FACES']);
  assert.deepEqual(codes({ largestFaceRatio: 0.01 }), ['FACE_TOO_SMALL']);
  assert.deepEqual(codes({ width: 100, blur: 1 }), ['TOO_SMALL', 'BLURRY']);
});
