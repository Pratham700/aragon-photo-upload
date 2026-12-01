import { fileURLToPath } from 'node:url';

const env = process.env;

// demo  = everything local (disk storage, in-memory queue, in-process face detection)
// scale = S3 + SQS + presigned uploads + face-detection microservice
export const MODE: 'demo' | 'scale' = env.APP_MODE === 'scale' ? 'scale' : 'demo';

export const config = {
  port: Number(env.PORT || 4000),
  databaseUrl: env.DATABASE_URL || 'postgres://aragon:aragon@localhost:5433/aragon',
  localDir: env.LOCAL_STORAGE_DIR || fileURLToPath(new URL('../data', import.meta.url)),
  s3: {
    bucket: env.S3_BUCKET || 'aragon-images',
    region: env.AWS_REGION || 'us-east-1',
    endpoint: env.S3_ENDPOINT ?? 'http://localhost:9090', // set to '' for real AWS
    kmsKeyId: env.S3_KMS_KEY_ID || '', // set to turn on SSE-KMS
  },
  sqs: {
    endpoint: env.SQS_ENDPOINT ?? 'http://localhost:9324', // set to '' for real AWS
    queueName: env.SQS_QUEUE || 'image-processing',
    maxReceives: 3, // then the message goes to the dead-letter queue
  },
  faceServiceUrl: env.FACE_SERVICE_URL || 'http://localhost:4100',
  // Every validation threshold lives here so it can be tuned without touching logic.
  limits: {
    maxBytes: 15 * 1024 * 1024,
    maxPixels: 50_000_000, // decompression-bomb guard
    minBytes: 10 * 1024,
    minWidth: 400,
    minHeight: 400,
    minBlurScore: Number(env.MIN_BLUR_SCORE || 30), // Laplacian variance at 512px
    maxHashDistance: 6, // of 64 bits; <= this means "too similar"
    minFaceAreaRatio: 0.04, // largest face box / image area
    maxAttempts: 3,
    maxFilesPerRequest: 20,
    maxImagesPerOwner: Number(env.MAX_IMAGES_PER_OWNER || 500), // storage-exhaustion guard
    createRequestsPerMinute: Number(env.CREATE_REQUESTS_PER_MINUTE || 60), // per owner, per API instance
    maxStreamsPerOwner: 5, // open live-update connections
  },
};

export type Limits = typeof config.limits;

// Allowlist (never a blocklist). The extension must be on it AND agree with the declared type.
export const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif' };
export const ALLOWED_MIME: ReadonlySet<string> = new Set(Object.values(TYPE_BY_EXTENSION));
