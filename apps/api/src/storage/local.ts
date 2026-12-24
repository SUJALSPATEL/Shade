import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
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
} from './types.js';

/**
 * Filesystem storage for development and single-machine installs. The API and
 * the worker must see the same directory; deployments on separate machines use
 * the S3 adapter.
 */
export class LocalStorage implements StorageService {
  readonly driver = 'local' as const;
  private readonly root: string;

  constructor(root: string = config.storage.localRoot) {
    this.root = resolve(root);
  }

  /** Two independent checks: the key grammar, then the resolved location. */
  private resolveKey(key: string): string {
    assertSafeKey(key);
    const absolute = resolve(this.root, key);
    if (!absolute.startsWith(this.root.endsWith(sep) ? this.root : `${this.root}${sep}`)) {
      throw new StorageError('Storage key resolves outside the storage root', key);
    }
    return absolute;
  }

  /** Writes beside the target and renames, so readers never see half a file. */
  private async writeAtomically(key: string, write: (path: string) => Promise<void>): Promise<string> {
    const absolute = this.resolveKey(key);
    const temporary = `${absolute}.tmp-${process.pid}-${Date.now()}`;
    try {
      await mkdir(dirname(absolute), { recursive: true });
      await write(temporary);
      await rename(temporary, absolute);
      return absolute;
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (error instanceof StorageError) throw error;
      throw new StorageError(`Failed to write object: ${(error as Error).message}`, key, { cause: error });
    }
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    await this.writeAtomically(input.key, (path) => writeFile(path, input.body));
    return { key: input.key, sizeBytes: Buffer.byteLength(input.body), lastModified: new Date() };
  }

  async putStream(input: { key: string; stream: Readable; contentType: string; maxBytes: number }): Promise<StoredObject> {
    let sizeBytes = 0;
    await this.writeAtomically(input.key, (path) =>
      pipeline(
        input.stream,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            sizeBytes += chunk.length;
            if (sizeBytes > input.maxBytes) throw new ObjectTooLargeError(input.key, input.maxBytes);
            yield chunk;
          }
        },
        createWriteStream(path),
      ),
    );
    return { key: input.key, sizeBytes, lastModified: new Date() };
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.resolveKey(key)).catch((error) => this.fail(error, key));
  }

  async getStart(key: string, length: number): Promise<Buffer> {
    const file = await open(this.resolveKey(key)).catch((error) => this.fail(error, key));
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }

  async getStream(key: string): Promise<ObjectStream> {
    const absolute = this.resolveKey(key);
    const info = await stat(absolute).catch((error) => this.fail(error, key));
    return { stream: createReadStream(absolute), sizeBytes: info.size };
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const info = await stat(this.resolveKey(key));
      return { key, sizeBytes: info.size, lastModified: info.mtime };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }

  async deletePrefix(prefix: string): Promise<void> {
    if (!prefix.endsWith('/')) throw new StorageError('A prefix must end in "/"', prefix);
    await rm(this.resolveKey(prefix.slice(0, -1)), { recursive: true, force: true });
  }

  /** Null: uploads go through the API's signed upload route. */
  async createUploadTarget(): Promise<null> {
    return null;
  }

  private fail(error: unknown, key: string): never {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ObjectNotFoundError(key);
    throw new StorageError(`Failed to read object: ${(error as Error).message}`, key, { cause: error });
  }
}
