import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { config } from '../config/env.js';
import {
  ObjectNotFoundError,
  StorageError,
  assertSafeKey,
  type ObjectStream,
  type PutObjectInput,
  type StorageService,
  type StoredObject,
  type UploadTarget,
} from './types.js';

/**
 * Filesystem-backed object storage for local development.
 *
 * Two properties make this safe to run on a developer's machine:
 *
 *  1. Every key is resolved against the storage root and then re-checked to be
 *     inside it, so a key containing `..` cannot escape — even though
 *     `assertSafeKey` already rejects those.
 *  2. Content type is stored in a sidecar file rather than guessed from the
 *     extension, so the API can round-trip an artifact's real MIME type.
 *
 * Deliberately not implemented: the local adapter has no notion of presigned
 * URLs. `createUploadTarget` returns a same-origin API endpoint instead, which
 * keeps the browser flow identical to the S3 one without pretending the
 * filesystem is a signing authority.
 */

const META_SUFFIX = '.shademeta.json';

interface SidecarMetadata {
  contentType: string;
  metadata: Record<string, string>;
}

export class LocalStorage implements StorageService {
  readonly driver = 'local' as const;
  private readonly root: string;

  constructor(root: string = config.storage.localRoot) {
    this.root = resolve(root);
  }

  /** Resolves a key to an absolute path, refusing anything outside the root. */
  private resolveKey(key: string): string {
    assertSafeKey(key);
    const absolute = resolve(this.root, key);
    const rootWithSep = this.root.endsWith(sep) ? this.root : `${this.root}${sep}`;
    if (absolute !== this.root && !absolute.startsWith(rootWithSep)) {
      throw new StorageError('Storage key resolves outside the storage root', key);
    }
    return absolute;
  }

  private sidecarPath(absolute: string): string {
    return `${absolute}${META_SUFFIX}`;
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    const absolute = this.resolveKey(input.key);
    const body = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : input.body;

    try {
      await mkdir(dirname(absolute), { recursive: true });
      // Write to a temporary sibling and rename, so a crash mid-write cannot
      // leave a half-written artifact that later reads would treat as valid.
      const temporary = `${absolute}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(temporary, body);

      const sidecar: SidecarMetadata = {
        contentType: input.contentType,
        metadata: input.metadata ?? {},
      };
      await writeFile(this.sidecarPath(temporary), JSON.stringify(sidecar), 'utf8');

      const { rename } = await import('node:fs/promises');
      await rename(temporary, absolute);
      await rename(this.sidecarPath(temporary), this.sidecarPath(absolute));
    } catch (error) {
      throw new StorageError(`Failed to write object: ${(error as Error).message}`, input.key, {
        cause: error,
      });
    }

    return {
      key: input.key,
      sizeBytes: body.byteLength,
      contentType: input.contentType,
      etag: createHash('sha256').update(body).digest('hex').slice(0, 32),
      lastModified: new Date(),
    };
  }

  private async readSidecar(absolute: string): Promise<SidecarMetadata> {
    try {
      const raw = await readFile(this.sidecarPath(absolute), 'utf8');
      const parsed = JSON.parse(raw) as Partial<SidecarMetadata>;
      return {
        contentType: parsed.contentType ?? 'application/octet-stream',
        metadata: parsed.metadata ?? {},
      };
    } catch {
      return { contentType: 'application/octet-stream', metadata: {} };
    }
  }

  async get(key: string): Promise<Buffer> {
    const absolute = this.resolveKey(key);
    try {
      return await readFile(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ObjectNotFoundError(key);
      }
      throw new StorageError(`Failed to read object: ${(error as Error).message}`, key, {
        cause: error,
      });
    }
  }

  async getStream(key: string): Promise<ObjectStream> {
    const absolute = this.resolveKey(key);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ObjectNotFoundError(key);
      }
      throw new StorageError(`Failed to stat object: ${(error as Error).message}`, key, {
        cause: error,
      });
    }
    const { contentType } = await this.readSidecar(absolute);
    return { stream: createReadStream(absolute), sizeBytes: info.size, contentType };
  }

  async head(key: string): Promise<StoredObject | null> {
    const absolute = this.resolveKey(key);
    try {
      const info = await stat(absolute);
      const { contentType } = await this.readSidecar(absolute);
      return {
        key,
        sizeBytes: info.size,
        contentType,
        etag: null,
        lastModified: info.mtime,
      };
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.head(key)) !== null;
  }

  async delete(key: string): Promise<void> {
    const absolute = this.resolveKey(key);
    await rm(absolute, { force: true });
    await rm(this.sidecarPath(absolute), { force: true });
  }

  /**
   * The local filesystem has no signing authority, so there is no presigned
   * URL to hand out. Returning `null` is the honest answer: the presign
   * service then issues a ticket and points the client at the API's own
   * `/api/uploads/direct/:ticketId` endpoint, where ownership, size and
   * content-type are validated against the ticket row before the bytes land.
   */
  async createUploadTarget(_input: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
    maxBytes: number;
  }): Promise<UploadTarget | null> {
    return null;
  }

  /** Absolute path for an object — for local tooling and tests only. */
  pathFor(key: string): string {
    return this.resolveKey(key);
  }

  /** Root directory, exposed so logs and the README can describe the layout. */
  get rootPath(): string {
    return this.root;
  }
}
