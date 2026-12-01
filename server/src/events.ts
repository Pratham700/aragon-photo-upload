// Live updates between processes, using what we already run: Postgres LISTEN/NOTIFY.
// A worker (any process, any machine) publishes; every API instance hears it and
// forwards it to the browsers it holds open. No Redis or extra broker needed.
import type { Knex } from 'knex';
import pg from 'pg';
import { config } from './config.js';
import type { ImageRow } from './types.js';

const CHANNEL = 'image_events';

export interface ImageEvent {
  ownerId: string;
  id: string;
}

/** Call inside the transaction that changes the image: the event is sent only if it commits. */
export const publish = (trx: Knex.Transaction, image: Pick<ImageRow, 'id' | 'owner_id'>) => {
  const event: ImageEvent = { ownerId: image.owner_id, id: image.id };
  return trx.raw('SELECT pg_notify(?, ?)', [CHANNEL, JSON.stringify(event)]);
};

/**
 * Keeps one dedicated connection listening; reconnects by itself if the database drops it.
 * NOTIFY is not stored, so events sent while we were disconnected are gone: onReconnect
 * tells the caller to make its clients re-read the current state.
 */
export function subscribe(onEvent: (event: ImageEvent) => Promise<void>, onReconnect: () => void): void {
  let connectedBefore = false;
  async function connect(): Promise<void> {
    const client = new pg.Client({ connectionString: config.databaseUrl });
    let dead = false;
    const reconnect = (err?: Error) => {
      if (dead) return;
      dead = true;
      console.error('event listener lost, reconnecting', err?.message ?? '');
      client.end().catch(() => {});
      setTimeout(connect, 1000);
    };
    client.on('error', reconnect);
    client.on('end', () => reconnect());
    client.on('notification', (message) => {
      Promise.resolve()
        .then(() => onEvent(JSON.parse(message.payload ?? '{}') as ImageEvent))
        .catch((err: Error) => console.error('event handler failed', err.message));
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      if (connectedBefore) onReconnect();
      connectedBefore = true;
    } catch (err) {
      reconnect(err as Error);
    }
  }
  void connect();
}
