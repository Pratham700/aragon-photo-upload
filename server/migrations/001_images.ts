import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TYPE image_status AS ENUM ('uploading', 'pending', 'processing', 'accepted', 'rejected', 'failed');

    CREATE TABLE images (
      id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id          uuid NOT NULL,
      original_name     text NOT NULL,
      declared_type     text NOT NULL,
      status            image_status NOT NULL DEFAULT 'uploading',
      rejection_reasons jsonb NOT NULL DEFAULT '[]',
      original_key      text NOT NULL,
      processed_key     text,
      size_bytes        bigint,
      width             integer,
      height            integer,
      blur_score        real,
      face_count        integer,
      phash             bit(64),          -- perceptual hash for "too similar"
      attempts          integer NOT NULL DEFAULT 0,
      created_at        timestamptz(3) NOT NULL DEFAULT now(),
      updated_at        timestamptz NOT NULL DEFAULT now()
    );

    -- list page: newest first per owner, keyset pagination
    CREATE INDEX images_owner_created_idx ON images (owner_id, created_at DESC, id DESC);
    -- similarity check only scans one owner's accepted images
    CREATE INDEX images_owner_accepted_idx ON images (owner_id) WHERE status = 'accepted';
    -- sweeper finds stuck jobs and abandoned uploads without scanning the table
    CREATE INDEX images_unfinished_idx ON images (updated_at) WHERE status IN ('uploading', 'pending', 'processing');
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP TABLE images; DROP TYPE image_status;');
}
