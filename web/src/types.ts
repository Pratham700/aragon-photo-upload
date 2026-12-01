export type ImageStatus = 'uploading' | 'pending' | 'processing' | 'accepted' | 'rejected' | 'failed';

export interface Reason {
  code: string;
  message: string;
}

/** An image as the API returns it. */
export interface ImageView {
  id: string;
  name: string;
  status: ImageStatus;
  reasons: Reason[];
  width: number | null;
  height: number | null;
  createdAt: string;
  previewUrl: string | null;
}

/** Where the server told us to PUT the bytes: its own API (demo) or a presigned S3 URL (scale). */
export interface UploadTarget {
  method: string;
  url: string;
  headers: Record<string, string>;
}

/** A file that exists only in this browser: still uploading, or rejected before upload. */
export interface LocalItem {
  key: string;
  file: File;
  name: string;
  type?: string;
  status: 'uploading' | 'rejected' | 'failed';
  reasons: Reason[];
  preview: string | null;
}

/** A server image plus the thumbnail URL we show for it. */
export type ServerItem = ImageView & { preview: string | null };

export type Item = LocalItem | ServerItem;
export const isLocal = (item: Item): item is LocalItem => 'key' in item;
