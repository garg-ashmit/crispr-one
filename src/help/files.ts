// What may be attached to a help request, and how it may be served back. Decided by the file's extension AND its first bytes, never by the
// Content-Type the browser sent. A file is never served as a page: only pictures and videos open inline, everything else downloads, and nothing is HTML or SVG.

export const MAX_FILES = 5;
export const MAX_BYTES = 50 * 1024 * 1024; // every kind, pictures and PDF too
/** The whole request: five files and the small fields. The reverse proxy allows the same (260m). */
export const MAX_BODY = MAX_FILES * MAX_BYTES + 10 * 1024 * 1024;
/** How many uploads are read at the same time (the container has little memory), and how long one waits for its turn. */
export const UPLOADS_AT_ONCE = 2;
export const UPLOAD_WAIT_MS = 120_000;
export const HEAD_BYTES = 8192;

interface Kind { type: string; inline: boolean; video?: boolean; sniff: (b: Buffer) => boolean }
const starts = (b: Buffer, hex: string, at = 0): boolean => b.length >= at + hex.length / 2 && b.subarray(at, at + hex.length / 2).toString('hex') === hex;
const text = (b: Buffer): boolean => !b.subarray(0, 8192).includes(0);

const KINDS: Record<string, Kind> = {
  png: { type: 'image/png', inline: true, sniff: (b) => starts(b, '89504e470d0a1a0a') },
  jpg: { type: 'image/jpeg', inline: true, sniff: (b) => starts(b, 'ffd8ff') },
  jpeg: { type: 'image/jpeg', inline: true, sniff: (b) => starts(b, 'ffd8ff') },
  gif: { type: 'image/gif', inline: true, sniff: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  webp: { type: 'image/webp', inline: true, sniff: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  mp4: { type: 'video/mp4', inline: true, video: true, sniff: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' },
  mov: { type: 'video/quicktime', inline: false, video: true, sniff: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp' || b.subarray(4, 8).toString('latin1') === 'moov' },
  webm: { type: 'video/webm', inline: true, video: true, sniff: (b) => starts(b, '1a45dfa3') },
  pdf: { type: 'application/pdf', inline: false, sniff: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  zip: { type: 'application/zip', inline: false, sniff: (b) => starts(b, '504b0304') || starts(b, '504b0506') },
  txt: { type: 'text/plain; charset=utf-8', inline: false, sniff: text },
  log: { type: 'text/plain; charset=utf-8', inline: false, sniff: text },
  md: { type: 'text/plain; charset=utf-8', inline: false, sniff: text },
  csv: { type: 'text/plain; charset=utf-8', inline: false, sniff: text },
};

export const extOf = (name: string): string => /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase() ?? '';

/** A name safe to store and show: no path, no control characters, at most 120 characters. */
export function cleanFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f<>"']/g, '').replace(/\s+/g, ' ').trim();
  return base.slice(-120) || 'file';
}

export type FileCheck = { ok: true; type: string; video: boolean } | { ok: false; why: string };

/** Name and first bytes (at most HEAD_BYTES of the file): the kind and its signature. The size is limited by the stream, not here. */
export function checkHead(name: string, head: Buffer): FileCheck {
  const kind = KINDS[extOf(name)];
  if (!kind) return { ok: false, why: `${cleanFileName(name)}: this kind of file is not accepted. Use a picture, video, PDF, text file or zip.` };
  if (head.length === 0) return { ok: false, why: `${cleanFileName(name)} is empty.` };
  if (!kind.sniff(head)) return { ok: false, why: `${cleanFileName(name)} does not look like a ${extOf(name).toUpperCase()} file.` };
  return { ok: true, type: kind.type, video: !!kind.video };
}

/** The whole file in memory (tests, small data): the same rules plus the size. */
export function checkFile(name: string, data: Buffer): FileCheck {
  if (data.length > MAX_BYTES) return { ok: false, why: `${cleanFileName(name)} is too large (50 MB at most).` };
  return checkHead(name, data.subarray(0, HEAD_BYTES));
}

/** Headers to serve a checked file with. The type comes from the extension table, never from what was stored from the browser. */
export function serveHeaders(name: string): { type: string; disposition: string } {
  const kind = KINDS[extOf(name)];
  const safe = cleanFileName(name).replace(/[^A-Za-z0-9._ -]/g, '_');
  if (!kind) return { type: 'application/octet-stream', disposition: `attachment; filename="${safe}"` };
  return { type: kind.type, disposition: `${kind.inline ? 'inline' : 'attachment'}; filename="${safe}"` };
}

/** The apps a request can be about: a short id (stored, used by the staff filter) and the name people know. */
export const HELP_APPS: readonly { id: string; name: string }[] = [
  { id: 'crisper-one', name: 'Crispr One' }, { id: 'content-portal', name: 'Course portal' }, { id: 'rental-service', name: 'Rentals' }, { id: 'campus-drop', name: 'Campus Drop' },
  { id: 'techpulse', name: 'TechPulse' }, { id: 'campus-git', name: 'Git' }, { id: 'authbahn', name: 'AuthBahn' }, { id: 'staff-hub', name: 'Moderator portal' }, { id: 'other', name: 'Other' },
];
export const helpAppName = (id: string): string => HELP_APPS.find((a) => a.id === id)?.name ?? id;
export const HELP_TYPES = { bug: 'Report a bug', feature: 'Request or suggest a feature', feedback: 'Feedback' } as const;
export const DAILY_HELP_LIMIT = 5;
