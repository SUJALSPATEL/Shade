import { config } from '../config/env.js';
import { LocalStorage } from './local.js';
import { S3Storage } from './s3.js';
import type { StorageService } from './types.js';

/**
 * Storage factory.
 *
 * One instance per process, chosen by `STORAGE_DRIVER`. Everything downstream
 * depends on the `StorageService` interface, so switching drivers is an
 * environment change rather than a code change.
 */

let instance: StorageService | null = null;

export function getStorage(): StorageService {
  if (instance) return instance;

  switch (config.storage.driver) {
    case 's3':
      instance = new S3Storage();
      break;
    case 'local':
    default:
      instance = new LocalStorage();
      break;
  }

  return instance;
}

/** Test seam — lets a suite inject a fake without touching the environment. */
export function setStorage(storage: StorageService | null): void {
  instance = storage;
}

export * from './types.js';
export { LocalStorage } from './local.js';
export { S3Storage } from './s3.js';
