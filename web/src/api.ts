// Thin client for the REST API. The browser never needs to know whether the
// server is in demo or scale mode: it PUTs bytes wherever the server says.
import type { ImageView, UploadTarget } from './types';

// Anonymous per-browser id (stand-in for a logged-in user).
const ownerId = localStorage.getItem('ownerId') || crypto.randomUUID();
localStorage.setItem('ownerId', ownerId);

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { 'x-owner-id': ownerId, ...init.headers } });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return (res.status === 204 ? null : await res.json()) as T;
}

export interface FileIntent {
  name: string;
  type: string;
  size: number;
}

// Server-Sent Events stream of status changes. EventSource reconnects on its own.
export const openEvents = (): EventSource => new EventSource(`/api/events?owner=${ownerId}`);

export const listImages = () => request<{ items: ImageView[]; nextCursor: string | null }>('/api/images?limit=100');
export const createImages = (files: FileIntent[]) =>
  request<{ items: { image: ImageView; upload: UploadTarget }[] }>('/api/images', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files }),
  });
export const completeImage = (id: string) => request<ImageView>(`/api/images/${id}/complete`, { method: 'POST' });
export const deleteImage = (id: string) => request<null>(`/api/images/${id}`, { method: 'DELETE' });

export async function putBytes(target: UploadTarget, file: File): Promise<void> {
  const ownApi = target.url.startsWith('/'); // demo: our API. scale: presigned S3 URL (no extra headers allowed)
  const res = await fetch(target.url, { method: target.method, headers: { ...target.headers, ...(ownApi && { 'x-owner-id': ownerId }) }, body: file });
  if (!res.ok) throw new Error(res.status === 413 ? 'File is larger than 15 MB.' : `Upload failed (${res.status})`);
}
