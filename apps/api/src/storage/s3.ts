import { config } from '../config/env.js';
import {
  StorageError,
  type ObjectStream,
  type PutObjectInput,
  type StorageService,
  type StoredObject,
  type UploadTarget,
} from './types.js';

/**
 * S3 / MinIO adapter — interface complete, implementation deferred.
 *
 * This class exists now, rather than as a comment, so the boundary is real:
 * the shape of every call the rest of the API makes against storage is already
 * fixed and already compiled. Filling it in is a change to this one file.
 *
 * To finish it (next milestone):
 *
 *   1. `npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner -w @shade/api`
 *   2. Build a `S3Client` from `config.storage.s3` — note `forcePathStyle` must
 *      be true for MinIO and false for real S3.
 *   3. `put`             → `PutObjectCommand({ Bucket, Key, Body, ContentType })`
 *   4. `get`             → `GetObjectCommand` + `transformToByteArray()`
 *   5. `getStream`       → `GetObjectCommand` + `response.Body` (an IncomingMessage)
 *   6. `head`            → `HeadObjectCommand`; map a 404/NotFound to `null`
 *   7. `delete`          → `DeleteObjectCommand`
 *   8. `createUploadTarget` → `getSignedUrl(client, new PutObjectCommand({...}),
 *      { expiresIn })`. Unlike the local adapter this returns a real target, so
 *      the presign service stops falling back to the API-mediated path.
 *
 * Everything else — key layout, ownership checks, artifact metadata, the
 * storage rule that keeps bytes out of PostgreSQL — is already in place and
 * does not change.
 */

const NOT_IMPLEMENTED_MESSAGE =
  'The S3 storage adapter is not implemented in this milestone. Set STORAGE_DRIVER=local, or complete apps/api/src/storage/s3.ts (see the class docstring for the exact steps).';

export class S3Storage implements StorageService {
  readonly driver = 's3' as const;

  constructor() {
    // Fail loudly and early rather than at the first upload: a misconfigured
    // bucket should surface at boot, not three requests into a user's session.
    if (!config.storage.s3.bucket) {
      throw new StorageError('S3_BUCKET is not configured', '');
    }
  }

  private notImplemented(operation: string): never {
    throw new StorageError(`${operation}: ${NOT_IMPLEMENTED_MESSAGE}`, '');
  }

  async put(_input: PutObjectInput): Promise<StoredObject> {
    this.notImplemented('put');
  }

  async get(_key: string): Promise<Buffer> {
    this.notImplemented('get');
  }

  async getStream(_key: string): Promise<ObjectStream> {
    this.notImplemented('getStream');
  }

  async head(_key: string): Promise<StoredObject | null> {
    this.notImplemented('head');
  }

  async exists(_key: string): Promise<boolean> {
    this.notImplemented('exists');
  }

  async delete(_key: string): Promise<void> {
    this.notImplemented('delete');
  }

  async createUploadTarget(_input: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
    maxBytes: number;
  }): Promise<UploadTarget | null> {
    this.notImplemented('createUploadTarget');
  }
}
