import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { completeImage, createImages, deleteImage, listImages, openEvents, putBytes } from './api';
import { type ImageStatus, type ImageView, isLocal, type Item, type LocalItem, type ServerItem } from './types';
import { canPreviewLocally, validateFile } from './validateFile';

const IN_FLIGHT: ReadonlySet<ImageStatus> = new Set<ImageStatus>(['pending', 'processing']);
const BATCH = 20; // server accepts at most 20 files per request
const clientReason = (message: string) => [{ code: 'CLIENT', message }];
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : 'Something went wrong');

export interface UseImages {
  working: Item[];
  accepted: ServerItem[];
  rejected: Item[];
  error: string | null;
  addFiles: (files: FileList) => Promise<void>;
  remove: (item: Item) => Promise<void>;
}

/**
 * Owns the whole upload lifecycle:
 *   local (validating / uploading / rejected in the browser)  ->  server (pending -> accepted | rejected)
 */
export function useImages(): UseImages {
  const [serverImages, setServerImages] = useState<ImageView[]>([]);
  const [localItems, setLocalItems] = useState<LocalItem[]>([]); // not on the server (yet): uploading, or rejected before upload
  const [error, setError] = useState<string | null>(null);
  const previews = useRef(new Map<string, string>()); // image id -> preview URL, kept stable so thumbnails never flicker

  const patchLocal = (key: string, patch: Partial<LocalItem>) => setLocalItems((items) => items.map((i) => (i.key === key ? { ...i, ...patch } : i)));
  const dropLocal = (key: string) => setLocalItems((items) => items.filter((i) => i.key !== key));

  const refresh = useCallback(async () => {
    try {
      const { items } = await listImages();
      // A live event may have arrived while this request was in the air. Keep the finished
      // version we already have rather than going back to "checking".
      setServerImages((current) => {
        const finished = new Map(current.filter((i) => !IN_FLIGHT.has(i.status)).map((i) => [i.id, i]));
        return items.filter((i) => i.status !== 'uploading').map((i) => (IN_FLIGHT.has(i.status) ? finished.get(i.id) ?? i : i));
      });
      setError(null);
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  // Insert or update one image. A finished image never goes back to "checking": the live
  // event can arrive before the upload call's own response does.
  const upsert = useCallback((image: ImageView) => setServerImages((images) => {
    const current = images.find((i) => i.id === image.id);
    if (!current) return [image, ...images];
    if (!IN_FLIGHT.has(current.status) && IN_FLIGHT.has(image.status)) return images;
    return images.map((i) => (i.id === image.id ? image : i));
  }), []);

  // The list loads on its own, so the page still works if the live stream cannot open.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live updates: the server pushes each status change. No polling.
  useEffect(() => {
    const events = openEvents();
    let opened = false;
    events.onopen = () => {
      if (opened) void refresh(); // reconnected: catch up on anything missed while offline
      opened = true;
    };
    events.addEventListener('image', (event) => upsert(JSON.parse((event as MessageEvent<string>).data) as ImageView));
    events.addEventListener('resync', () => void refresh()); // the server may have missed events
    events.onerror = () => {
      // CLOSED = the browser gave up (for example the server refused the stream). CONNECTING = it is retrying.
      if (events.readyState === EventSource.CLOSED) setError('Live updates are unavailable. Reload the page to see new results.');
    };
    return () => events.close();
  }, [refresh, upsert]);

  const addFiles = useCallback(async (fileList: FileList) => {
    const picked = Array.from(fileList).map((file): LocalItem => {
      const check = validateFile(file);
      const key = crypto.randomUUID();
      return check.ok
        ? { key, file, name: file.name, type: check.type, status: 'uploading', reasons: [], preview: canPreviewLocally(check.type) ? URL.createObjectURL(file) : null }
        : { key, file, name: file.name, status: 'rejected', reasons: clientReason(check.error), preview: null };
    });
    setLocalItems((items) => [...picked, ...items]);

    const valid = picked.filter((i): i is LocalItem & { type: string } => i.status === 'uploading' && Boolean(i.type));
    for (let start = 0; start < valid.length; start += BATCH) {
      const batch = valid.slice(start, start + BATCH);
      let created: Awaited<ReturnType<typeof createImages>>['items'];
      try {
        created = (await createImages(batch.map((i) => ({ name: i.name, type: i.type, size: i.file.size })))).items;
      } catch (err) {
        batch.forEach((i) => patchLocal(i.key, { status: 'failed', reasons: clientReason(messageOf(err)) }));
        continue;
      }
      // Each file uploads independently: one failure never blocks the others.
      await Promise.all(batch.map(async (item, n) => {
        const slot = created[n];
        try {
          if (!slot) throw new Error('Server did not return an upload slot');
          await putBytes(slot.upload, item.file);
          const pending = await completeImage(slot.image.id);
          if (item.preview) previews.current.set(slot.image.id, item.preview);
          upsert(pending);
          dropLocal(item.key);
        } catch (err) {
          patchLocal(item.key, { status: 'failed', reasons: clientReason(messageOf(err)) });
          // Do not leave a half-made image on the server: it would count against the photo limit.
          if (slot) void deleteImage(slot.image.id).catch(() => {});
        }
      }));
    }
  }, [upsert]);

  const remove = useCallback(async (item: Item) => {
    if (isLocal(item)) {
      dropLocal(item.key);
      return;
    }
    try {
      await deleteImage(item.id);
      const local = previews.current.get(item.id);
      if (local?.startsWith('blob:')) URL.revokeObjectURL(local);
      previews.current.delete(item.id);
      setServerImages((images) => images.filter((i) => i.id !== item.id));
    } catch (err) {
      setError(messageOf(err));
    }
  }, []);

  const groups = useMemo(() => {
    const withPreview = serverImages.map((image): ServerItem => {
      // First URL we see for an image wins (signed URLs change on every fetch).
      if (image.previewUrl && !previews.current.has(image.id)) previews.current.set(image.id, image.previewUrl);
      return { ...image, preview: previews.current.get(image.id) ?? null };
    });
    return {
      working: [...localItems.filter((i) => i.status === 'uploading'), ...withPreview.filter((i) => IN_FLIGHT.has(i.status))],
      accepted: withPreview.filter((i) => i.status === 'accepted'),
      rejected: [...localItems.filter((i) => i.status !== 'uploading'), ...withPreview.filter((i) => i.status === 'rejected' || i.status === 'failed')],
    };
  }, [serverImages, localItems]);

  return { ...groups, error, addFiles, remove };
}
