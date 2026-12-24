import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import { config } from '../config/env.js';
import {
  ObjectNotFoundError,
  ObjectTooLargeError,
  StorageError,
  assertSafeKey,
  type ObjectStream,
  type PutObjectInput,
  type StorageService,
  type StoredObject,
  type UploadTarget,
} from './types.js';

/**
 * S3-compatible storage: AWS S3, Cloudflare R2, MinIO, Google Cloud Storage in
 * interoperability mode. Browsers upload straight to the bucket, which needs a
 * CORS rule allowing PUT from the web origin.
 */
export class S3Storage implements StorageService {
  readonly driver = 's3' as const;
  private readonly bucket = config.storage.s3.bucket;
  private readonly client: S3Client;

  constructor() {
    const { region, endpoint, accessKeyId, secretAccessKey, forcePathStyle } = config.storage.s3;
    this.client = new S3Client({
      region,
      forcePathStyle,
      ...(endpoint ? { endpoint } : {}),
      // Without explicit keys the SDK uses its normal chain (instance roles).
      ...(accessKeyId ? { credentials: { accessKeyId, secretAccessKey } } : {}),
      // The newer default checksums are rejected by several S3-compatible stores.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private target(key: string): { Bucket: string; Key: string } {
    assertSafeKey(key);
    return { Bucket: this.bucket, Key: key };
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    const body = Buffer.from(input.body);
    await this.client
      .send(new PutObjectCommand({ ...this.target(input.key), Body: body, ContentType: input.contentType }))
      .catch((error) => this.fail(error, input.key));
    return { key: input.key, sizeBytes: body.length, lastModified: new Date() };
  }

  /** Only used when a client uploads through the API although the bucket could take it directly. */
  async putStream(input: { key: string; stream: Readable; contentType: string; maxBytes: number }): Promise<StoredObject> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input.stream as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > input.maxBytes) throw new ObjectTooLargeError(input.key, input.maxBytes);
      chunks.push(chunk);
    }
    return this.put({ key: input.key, body: Buffer.concat(chunks), contentType: input.contentType });
  }

  private read(key: string, range?: string): Promise<GetObjectCommandOutput> {
    return this.client
      .send(new GetObjectCommand({ ...this.target(key), ...(range ? { Range: range } : {}) }))
      .catch((error) => this.fail(error, key));
  }

  private async readAll(key: string, range?: string): Promise<Buffer> {
    const { Body } = await this.read(key, range);
    return Body ? Buffer.from(await Body.transformToByteArray()) : Buffer.alloc(0);
  }

  get(key: string): Promise<Buffer> {
    return this.readAll(key);
  }

  getStart(key: string, length: number): Promise<Buffer> {
    return this.readAll(key, `bytes=0-${length - 1}`);
  }

  async getStream(key: string): Promise<ObjectStream> {
    const { Body, ContentLength } = await this.read(key);
    if (!(Body instanceof Readable)) throw new StorageError('Object has no readable body', key);
    return { stream: Body, sizeBytes: ContentLength ?? 0 };
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const found = await this.client.send(new HeadObjectCommand(this.target(key)));
      return { key, sizeBytes: found.ContentLength ?? 0, lastModified: found.LastModified ?? null };
    } catch (error) {
      if (isMissing(error)) return null;
      return this.fail(error, key);
    }
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand(this.target(key))).catch((error) => this.fail(error, key));
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!prefix.endsWith('/')) throw new StorageError('A prefix must end in "/"', prefix);
    assertSafeKey(prefix.slice(0, -1));
    try {
      for (;;) {
        // Always the first page: the previous one has just been deleted.
        const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix }));
        const keys = (page.Contents ?? []).flatMap(({ Key }) => (Key ? [{ Key }] : []));
        if (keys.length === 0) return;
        const result = await this.client.send(
          new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }),
        );
        if (result.Errors?.length) throw new Error(result.Errors[0]?.Message ?? 'some objects were not deleted');
        if (!page.IsTruncated) return;
      }
    } catch (error) {
      this.fail(error, prefix);
    }
  }

  /** The signature covers the declared length, so the bucket refuses any other size. */
  async createUploadTarget(input: { key: string; contentType: string; expiresInSeconds: number; sizeBytes: number }): Promise<UploadTarget> {
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({ ...this.target(input.key), ContentType: input.contentType, ContentLength: input.sizeBytes }),
      { expiresIn: input.expiresInSeconds, signableHeaders: new Set(['content-type', 'content-length']) },
    );
    return {
      url,
      method: 'PUT',
      headers: { 'content-type': input.contentType },
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }

  private fail(error: unknown, key: string): never {
    if (error instanceof StorageError) throw error;
    if (isMissing(error)) throw new ObjectNotFoundError(key);
    throw new StorageError(`Object storage request failed: ${(error as Error).name}`, key, { cause: error });
  }
}

function isMissing(error: unknown): boolean {
  const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return name === 'NoSuchKey' || name === 'NotFound' || $metadata?.httpStatusCode === 404;
}
