import type { Readable } from 'node:stream';

/**
 * Object storage abstraction.
 *
 * Every byte the platform touches — raw uploads, generated Markdown, generated
 * JSON, extracted figures — goes through this interface. PostgreSQL stores the
 * keys; this stores the payloads.
 *
 * The interface holds only the operations the product performs.
 */

export interface PutObjectInput {
  key: string;
  body: Buffer | string;
  contentType: string;
}

export interface StoredObject {
  key: string;
  sizeBytes: number;
  lastModified: Date | null;
}

export interface ObjectStream {
  stream: Readable;
  sizeBytes: number;
}

export class StorageError extends Error {
  readonly key: string;

  constructor(message: string, key: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageError';
    this.key = key;
  }
}

export class ObjectNotFoundError extends StorageError {
  constructor(key: string) {
    super(`Object not found: ${key}`, key);
    this.name = 'ObjectNotFoundError';
  }
}

export class ObjectTooLargeError extends StorageError {
  constructor(key: string, readonly maxBytes: number) {
    super(`Object exceeds ${maxBytes} bytes`, key);
    this.name = 'ObjectTooLargeError';
  }
}

export interface UploadTarget {
  url: string;
  method: 'PUT' | 'POST';
  headers: Record<string, string>;
  expiresAt: Date;
}

export interface StorageService {
  readonly driver: 'local' | 's3';

  /** Writes an object, overwriting any existing value at `key`. */
  put(input: PutObjectInput): Promise<StoredObject>;

  /** Writes a stream, failing with ObjectTooLargeError past `maxBytes`. Leaves nothing behind on failure. */
  putStream(input: { key: string; stream: Readable; contentType: string; maxBytes: number }): Promise<StoredObject>;

  /** Reads the whole object into memory. For artifacts, which are bounded. */
  get(key: string): Promise<Buffer>;

  /** The first `length` bytes, for checking what a file really is. */
  getStart(key: string, length: number): Promise<Buffer>;

  /** Reads an object as a stream. Used for raw uploads and downloads. */
  getStream(key: string): Promise<ObjectStream>;

  /** Metadata only — no payload read. Returns `null` when absent. */
  head(key: string): Promise<StoredObject | null>;

  delete(key: string): Promise<void>;
  /** Deletes every object under a prefix, which must end in "/". */
  deletePrefix(prefix: string): Promise<void>;

  /**
   * A URL the *client* can upload to directly, bypassing the API process.
   *
   * Returns `null` when uploads should not go there directly — the local
   * filesystem adapter has no signing authority, and S3_DIRECT_UPLOADS=false
   * turns it off for a bucket — so the presign service falls
   * back to the API-mediated direct-upload endpoint. Callers must handle both.
   * Anything returned is single-use and time-limited.
   */
  createUploadTarget(input: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
    /** The declared size. The upload must match it exactly. */
    sizeBytes: number;
  }): Promise<UploadTarget | null>;
}

/** Character codes below this, plus DEL, are never valid inside a key. */
const CONTROL_CHAR_LIMIT = 32;
const DELETE_CHAR = 127;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < CONTROL_CHAR_LIMIT || code === DELETE_CHAR) return true;
  }
  return false;
}

/**
 * Rejects keys that could escape the storage root or collide across owners.
 *
 * Keys are built server-side from generated ids (`storageKeys.*`), so this is
 * defence in depth rather than the primary control — but it runs on every
 * write *and* every read, which is what stops a buggy or compromised caller
 * from reaching outside its own prefix.
 */
export function assertSafeKey(key: string): void {
  if (!key || key.length > 512) {
    throw new StorageError('Storage key is empty or too long', key);
  }
  if (key.startsWith('/') || key.startsWith('\\')) {
    throw new StorageError('Storage key must be relative', key);
  }
  if (/^[a-zA-Z]:/.test(key)) {
    throw new StorageError('Storage key must not contain a drive letter', key);
  }
  if (key.includes('\\')) {
    throw new StorageError('Storage key must use forward slashes', key);
  }
  if (hasControlCharacter(key)) {
    throw new StorageError('Storage key contains control characters', key);
  }
  for (const segment of key.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new StorageError('Storage key contains an empty or relative segment', key);
    }
  }
}
