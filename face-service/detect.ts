// Face detection core. Used two ways:
//  - demo mode: imported in-process by the server
//  - scale mode: wrapped by index.ts as its own HTTP service
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as FaceApi from '@vladmandic/face-api';
import sharp from 'sharp';

// face-api's node-wasm build is CommonJS and must share one tfjs instance with us.
const require = createRequire(import.meta.url);
const tf = require('@tensorflow/tfjs') as typeof import('@tensorflow/tfjs');
require('@tensorflow/tfjs-backend-wasm');
const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js') as typeof FaceApi;

const MODEL_DIR = fileURLToPath(new URL('./node_modules/@vladmandic/face-api/model', import.meta.url));
const MIN_CONFIDENCE = Number(process.env.FACE_MIN_CONFIDENCE || 0.5);
const MAX_EDGE = 1024; // detector does not need more pixels than this

export interface Face {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

export interface Detection {
  /** Size of the image the boxes refer to (after downscaling to MAX_EDGE). */
  width: number;
  height: number;
  faces: Face[];
}

let ready: Promise<void> | undefined;
function init(): Promise<void> {
  ready ??= (async () => {
    await tf.setBackend('wasm');
    await tf.ready();
    await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODEL_DIR);
  })().catch((err: unknown) => {
    ready = undefined; // a failed load must not be cached: the next request tries again
    throw err;
  });
  return ready;
}

/** @param image JPEG or PNG bytes */
export async function detectFaces(image: Buffer): Promise<Detection> {
  await init();
  const { data, info } = await sharp(image)
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const tensor = tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3], 'int32');
  try {
    // face-api bundles its own copy of the tfjs types, so the tensor type needs a cast.
    const found = await faceapi.detectAllFaces(tensor as unknown as FaceApi.TNetInput, new faceapi.SsdMobilenetv1Options({ minConfidence: MIN_CONFIDENCE }));
    return {
      width: info.width,
      height: info.height,
      faces: found.map(({ box, score }) => ({ x: box.x, y: box.y, width: box.width, height: box.height, score })),
    };
  } finally {
    tensor.dispose();
  }
}
