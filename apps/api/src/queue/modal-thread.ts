import { parentPort, workerData } from 'node:worker_threads';
import { ModalClient } from 'modal';

/**
 * The only file that uses the Modal SDK. Runs as a worker thread that lives for
 * one batch of calls: see `runModalThread` for why.
 */

export interface ModalCall {
  functionName: string;
  args: unknown[];
}

export interface ModalSettings {
  tokenId: string;
  tokenSecret: string;
  appName: string;
  /** Empty for the workspace's default environment. */
  environment: string;
}

export type ModalResult =
  | { functionCallId: string }
  | { error: { name: string; message: string; code: number | null } };

/** The part of the SDK used here, so a test can supply its own. */
export interface ModalSdk {
  functions: {
    fromName(appName: string, name: string, params?: { environment?: string }): Promise<{
      spawn(args: unknown[]): Promise<{ functionCallId: string }>;
    }>;
  };
  close(): void;
}

/** Starts each call without waiting for its result. One failing does not stop the others. */
export async function spawnCalls(client: ModalSdk, settings: ModalSettings, calls: ModalCall[]): Promise<ModalResult[]> {
  const functions = new Map<string, ReturnType<ModalSdk['functions']['fromName']>>();
  const lookUp = (name: string) => {
    const known = functions.get(name);
    if (known) return known;
    const found = client.functions.fromName(settings.appName, name, settings.environment ? { environment: settings.environment } : {});
    functions.set(name, found);
    return found;
  };
  try {
    return await Promise.all(calls.map(async ({ functionName, args }): Promise<ModalResult> => {
      try {
        const { functionCallId } = await (await lookUp(functionName)).spawn(args);
        return { functionCallId };
      } catch (error) {
        const { name, message, code } = error as { name?: string; message?: string; code?: unknown };
        return { error: { name: name ?? 'Error', message: message ?? String(error), code: typeof code === 'number' ? code : null } };
      }
    }));
  } finally {
    client.close();
  }
}

const request = workerData as { modal?: { settings: ModalSettings; calls: ModalCall[] } } | null;
if (parentPort && request?.modal) {
  const { settings, calls } = request.modal;
  const client = new ModalClient({
    tokenId: settings.tokenId,
    tokenSecret: settings.tokenSecret,
    ...(settings.environment ? { environment: settings.environment } : {}),
  });
  parentPort.postMessage(await spawnCalls(client, settings, calls));
}
