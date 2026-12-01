// Client-side gate: instant feedback and no wasted upload. The server re-checks the real bytes.
const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif' };
const ALLOWED_TYPES: ReadonlySet<string> = new Set(Object.values(TYPE_BY_EXTENSION));
const MAX_BYTES = 15 * 1024 * 1024;
export const ACCEPT = '.jpg,.jpeg,.png,.heic,.heif,image/jpeg,image/png,image/heic,image/heif';

export type FileCheck = { ok: true; type: string } | { ok: false; error: string };

export function validateFile(file: File): FileCheck {
  const extension = file.name.includes('.') ? (file.name.split('.').pop() ?? '').toLowerCase() : '';
  const type: string | undefined = TYPE_BY_EXTENSION[extension];
  // Browsers often report an empty type for HEIC, so the extension decides and the type must not contradict it.
  if (!type || (file.type && !ALLOWED_TYPES.has(file.type))) return { ok: false, error: 'Unsupported format. Only JPG, PNG and HEIC are allowed.' };
  if (file.size === 0) return { ok: false, error: 'File is empty.' };
  if (file.size > MAX_BYTES) return { ok: false, error: 'File is larger than 15 MB.' };
  return { ok: true, type };
}

export const canPreviewLocally = (type: string): boolean => type === 'image/jpeg' || type === 'image/png';
