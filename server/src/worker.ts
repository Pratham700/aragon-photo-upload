// Background worker. Scale mode: run this file as its own process, as many copies as needed.
// Demo mode: api.ts calls startWorker() in-process.
import { fileURLToPath } from 'node:url';
import { createFaceDetector } from './adapters/faces.js';
import { createQueue } from './adapters/queue.js';
import { createStorage } from './adapters/storage.js';
import { MODE } from './config.js';
import { db } from './db.js';
import { createProcessor } from './pipeline.js';
import type { Queue, Storage } from './types.js';

const STUCK_AFTER_SECONDS = 120;
const ABANDONED_AFTER_SECONDS = 3600;

export function startWorker({ queue, storage }: { queue: Queue; storage: Storage }): void {
  const processImage = createProcessor({ db, storage, faces: createFaceDetector() });

  // Safety net for the one thing a queue cannot guarantee: the DB row was saved but the
  // message was lost (crash between the two writes, or a demo restart). Re-enqueue it.
  async function sweep(olderThanSeconds: number): Promise<void> {
    try {
      const rows = await db('images')
        .whereIn('status', ['pending', 'processing'])
        .where('updated_at', '<', db.raw('now() - make_interval(secs => ?)', [olderThanSeconds]))
        .update({ updated_at: db.fn.now() })
        .returning('id');
      for (const { id } of rows) await queue.send({ imageId: id });
      if (rows.length) console.log(`sweeper re-enqueued ${rows.length} image(s)`);
    } catch (err) {
      console.error('sweep failed', (err as Error).message);
    }
  }

  // Uploads that were started but never finished (tab closed, network failed). Without this
  // they would count against the owner's photo limit forever.
  async function removeAbandoned(): Promise<void> {
    try {
      const rows = await db('images')
        .where({ status: 'uploading' })
        .where('updated_at', '<', db.raw('now() - make_interval(secs => ?)', [ABANDONED_AFTER_SECONDS]))
        .delete()
        .returning('original_key');
      await Promise.allSettled(rows.map(({ original_key }) => storage.remove(original_key)));
      if (rows.length) console.log(`sweeper removed ${rows.length} abandoned upload(s)`);
    } catch (err) {
      console.error('abandoned-upload cleanup failed', (err as Error).message);
    }
  }

  queue.consume(processImage).catch((err: Error) => {
    console.error('worker stopped', err);
    process.exit(1);
  });
  void sweep(MODE === 'demo' ? 0 : STUCK_AFTER_SECONDS); // demo queue is in memory, so recover everything on boot
  setInterval(() => void sweep(STUCK_AFTER_SECONDS), 30_000).unref();
  void removeAbandoned();
  setInterval(() => void removeAbandoned(), 10 * 60_000).unref();
  console.log(`worker started (${MODE} mode)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  startWorker({ queue: createQueue(), storage: createStorage() });
}
