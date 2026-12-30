import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3';

export interface StoredObject {
  body: Buffer;
  contentType: string;
}

export class TooLargeError extends Error {}
/** At most this much of a file is held in memory at a time while it is written to the bucket (also the size of one part of a multipart upload). */
export const PART_BYTES = 8 * 1024 * 1024;

/** Minimal object-storage port. Production uses S3-compatible storage (Garage); tests use memory. */
export interface ObjectStore {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<StoredObject | undefined>;
  /** Writes a stream without ever holding the whole file in memory. Throws TooLargeError (and keeps nothing) when it is longer than maxBytes. Returns the size. */
  putStream(key: string, body: AsyncIterable<Buffer>, contentType: string, maxBytes: number): Promise<number>;
  /** Reads an object as a stream (the whole file is never in memory). */
  getStream(key: string): Promise<{ stream: AsyncIterable<Buffer> & Readable; contentType: string; size?: number } | undefined>;
  delete(key: string): Promise<void>;
}

export interface S3Settings {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  forcePathStyle: boolean;
}

export class S3Store implements ObjectStore {
  private readonly client: S3Client;
  constructor(private readonly s: S3Settings) {
    this.client = new S3Client({
      endpoint: s.endpoint,
      region: s.region,
      forcePathStyle: s.forcePathStyle,
      credentials: { accessKeyId: s.accessKey, secretAccessKey: s.secretKey },
      // Garage does not implement the SDK's newer default checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.s.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  async putStream(key: string, body: AsyncIterable<Buffer>, contentType: string, maxBytes: number): Promise<number> {
    let total = 0;
    let buf: Buffer[] = [];
    let held = 0;
    let upload: { id: string; parts: { ETag: string; PartNumber: number }[] } | undefined;
    const flush = async () => {
      if (!upload) {
        const r = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.s.bucket, Key: key, ContentType: contentType }));
        upload = { id: r.UploadId!, parts: [] };
      }
      const n = upload.parts.length + 1;
      const r = await this.client.send(new UploadPartCommand({ Bucket: this.s.bucket, Key: key, UploadId: upload.id, PartNumber: n, Body: Buffer.concat(buf) }));
      upload.parts.push({ ETag: r.ETag!, PartNumber: n });
      buf = [];
      held = 0;
    };
    try {
      for await (const chunk of body) {
        total += chunk.length;
        if (total > maxBytes) throw new TooLargeError('too large');
        buf.push(chunk);
        held += chunk.length;
        if (held >= PART_BYTES) await flush();
      }
      if (!upload) {
        await this.put(key, Buffer.concat(buf), contentType); // a small file: one request
        return total;
      }
      if (held) await flush();
      await this.client.send(new CompleteMultipartUploadCommand({ Bucket: this.s.bucket, Key: key, UploadId: upload.id, MultipartUpload: { Parts: upload.parts } }));
      return total;
    } catch (e) {
      if (upload) await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.s.bucket, Key: key, UploadId: upload.id })).catch(() => undefined);
      throw e;
    }
  }

  async getStream(key: string): Promise<{ stream: AsyncIterable<Buffer> & Readable; contentType: string; size?: number } | undefined> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.s.bucket, Key: key }));
      return { stream: r.Body as unknown as AsyncIterable<Buffer> & Readable, contentType: r.ContentType ?? 'application/octet-stream', ...(r.ContentLength !== undefined ? { size: r.ContentLength } : {}) };
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return undefined;
      throw e;
    }
  }

  async get(key: string): Promise<StoredObject | undefined> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.s.bucket, Key: key }));
      return { body: Buffer.from(await r.Body!.transformToByteArray()), contentType: r.ContentType ?? 'application/octet-stream' };
    } catch (e) {
      if ((e as { name?: string }).name === 'NoSuchKey') return undefined;
      throw e;
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.s.bucket, Key: key }));
  }
}

export class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
  }
  async get(key: string): Promise<StoredObject | undefined> {
    return this.objects.get(key);
  }
  async putStream(key: string, body: AsyncIterable<Buffer>, contentType: string, maxBytes: number): Promise<number> {
    const parts: Buffer[] = [];
    let total = 0;
    for await (const c of body) {
      total += c.length;
      if (total > maxBytes) throw new TooLargeError('too large');
      parts.push(c);
    }
    this.objects.set(key, { body: Buffer.concat(parts), contentType });
    return total;
  }
  async getStream(key: string): Promise<{ stream: AsyncIterable<Buffer> & Readable; contentType: string; size?: number } | undefined> {
    const o = this.objects.get(key);
    return o ? { stream: Readable.from([o.body]) as AsyncIterable<Buffer> & Readable, contentType: o.contentType, size: o.body.length } : undefined;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

/** Contract key layout: <env>/<app>/<yyyy>/<uuid>. */
export const objectKey = (env: string, now = new Date()): string => `${env}/crisper-one/${now.getUTCFullYear()}/${randomUUID()}`;
