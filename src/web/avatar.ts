import sharp from 'sharp';

export const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 4000;
const MAX_PIXELS = MAX_SIDE * MAX_SIDE; // decompression-bomb guard, checked by the decoder before pixels are allocated
const TIMEOUT_MS = 10_000;

// Keep the decoder's memory small and predictable.
sharp.cache({ memory: 32, files: 0, items: 0 });
sharp.concurrency(1);

/** A problem with the uploaded picture that the person can fix (the message is safe to show). */
export class AvatarError extends Error {}

/**
 * The upload is never stored as received. It is decoded, cropped to a square, resized to 256 x 256 and re-encoded as WebP,
 * which drops EXIF (location, camera), embedded profiles and anything hidden in the original file. The format is decided by
 * decoding the bytes, never by the file name or Content-Type the browser sent.
 */
export async function processAvatar(input: Buffer): Promise<Buffer> {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new AvatarError('Processing the picture took too long. Try a smaller one.')), TIMEOUT_MS).unref());
  return Promise.race([decode(input), timeout]);
}

async function decode(input: Buffer): Promise<Buffer> {
  try {
    const img = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' });
    const meta = await img.metadata();
    if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) throw new AvatarError('Use a JPEG, PNG or WebP picture.');
    if ((meta.pages ?? 1) > 1) throw new AvatarError('Animated pictures are not allowed.');
    if ((meta.width ?? 0) > MAX_SIDE || (meta.height ?? 0) > MAX_SIDE) throw new AvatarError(`The picture is too large. Use at most ${MAX_SIDE} x ${MAX_SIDE} pixels.`);
    if (!meta.width || !meta.height || meta.width < 64 || meta.height < 64) throw new AvatarError('The picture is too small. Use at least 64 x 64 pixels.');
    return await img.rotate().resize(256, 256, { fit: 'cover', position: 'attention' }).webp({ quality: 82 }).toBuffer();
  } catch (e) {
    if (e instanceof AvatarError) throw e;
    throw new AvatarError('That file could not be read as a picture, or it is too large.');
  }
}
