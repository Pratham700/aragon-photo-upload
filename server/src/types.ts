// Shared types: the database row, and the three interfaces that have a demo and a scale implementation.
import type { Detection } from '../../face-service/detect.js';

export type ImageStatus = 'uploading' | 'pending' | 'processing' | 'accepted' | 'rejected' | 'failed';

export interface Reason {
  code: string;
  message: string;
}

/** One row of the `images` table. */
export interface ImageRow {
  id: string;
  owner_id: string;
  original_name: string;
  declared_type: string;
  status: ImageStatus;
  rejection_reasons: Reason[];
  original_key: string;
  processed_key: string | null;
  size_bytes: number | null;
  width: number | null;
  height: number | null;
  blur_score: number | null;
  face_count: number | null;
  phash: string | null;
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

declare module 'knex/types/tables' {
  interface Tables {
    images: ImageRow;
  }
}

declare global {
  namespace Express {
    interface Request {
      /** Set by the owner middleware on every /api request. */
      ownerId: string;
    }
  }
}

export interface UploadTarget {
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
}

export interface Storage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  size(key: string): Promise<number>;
  remove(key: string): Promise<void>;
  /** URL the browser can load the image from. */
  readUrl(key: string): Promise<string>;
  /** Where the browser should PUT the original bytes. */
  uploadTarget(image: ImageRow): Promise<UploadTarget>;
}

export interface Job {
  imageId: string;
}

export interface Queue {
  send(job: Job): Promise<void>;
  /** Runs handler for each job. A throw means "try again later". */
  consume(handler: (job: Job) => Promise<void>): Promise<void>;
}

// The face service owns the shape of its own response.
export type { Detection } from '../../face-service/detect.js';

export interface FaceDetector {
  detect(jpeg: Buffer): Promise<Detection>;
}
