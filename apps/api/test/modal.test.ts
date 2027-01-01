import './helpers.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { JobEnvelope } from '@shade/shared';
import { Server as GrpcServer, ServerCredentials, status, type UntypedServiceImplementation } from '@grpc/grpc-js';
import type { ModalCall, ModalResult, ModalSdk } from '../src/queue/modal-thread.js';

const { ModalDispatchError, ModalJobDispatcher, runModalThread } = await import('../src/queue/modal.js');
const { spawnCalls } = await import('../src/queue/modal-thread.js');
const { parseConfig, schedulerIntervalMs } = await import('../src/config/env.js');

const settings = { tokenId: 'ak-test', tokenSecret: 'as-very-secret', appName: 'shade-worker', environment: '' };
const job = (jobId: string) => ({ jobId, attempt: 1 }) as JobEnvelope;

/* ── What is asked of the SDK ────────────────────────────────────────────── */

/** A fake SDK that records each call. `get` would mean waiting for the job. */
function fakeSdk(behaviour: { lookUp?: Error; spawn?: (args: unknown[]) => void } = {}) {
  const calls: unknown[][] = [];
  const client: ModalSdk = {
    functions: {
      async fromName(...args) {
        calls.push(['fromName', ...args]);
        if (behaviour.lookUp) throw behaviour.lookUp;
        return {
          async spawn(args: unknown[]) {
            calls.push(['spawn', args]);
            behaviour.spawn?.(args);
            return { functionCallId: `fc-${String(args[0])}`, get: () => assert.fail('waited for the result') };
          },
        };
      },
    },
    close: () => void calls.push(['close']),
  };
  return { client, calls };
}

test('a job is spawned by app, function and job id, and the client is closed', async () => {
  const { client, calls } = fakeSdk();
  const results = await spawnCalls(client, settings, [{ functionName: 'run_job', args: ['job_1'] }, { functionName: 'run_job', args: ['job_2'] }]);
  assert.deepEqual(results, [{ functionCallId: 'fc-job_1' }, { functionCallId: 'fc-job_2' }]);
  assert.deepEqual(calls, [['fromName', 'shade-worker', 'run_job', {}], ['spawn', ['job_1']], ['spawn', ['job_2']], ['close']]);
});

test('the environment is passed on when there is one', async () => {
  const { client, calls } = fakeSdk();
  await spawnCalls(client, { ...settings, environment: 'staging' }, [{ functionName: 'run_job', args: ['job_1'] }]);
  assert.deepEqual(calls[0], ['fromName', 'shade-worker', 'run_job', { environment: 'staging' }]);
});

test('the client is closed after failures, and one refused call does not stop another', async () => {
  const missing = fakeSdk({ lookUp: Object.assign(new Error('no such app'), { name: 'NotFoundError' }) });
  assert.deepEqual(await spawnCalls(missing.client, settings, [{ functionName: 'run_job', args: ['job_1'] }]), [
    { error: { name: 'NotFoundError', message: 'no such app', code: null } },
  ]);
  assert.deepEqual(missing.calls.at(-1), ['close']);

  const partly = fakeSdk({ spawn: ([id]) => { if (id === 'job_1') throw Object.assign(new Error('busy'), { code: 14 }); } });
  const [first, second] = await spawnCalls(partly.client, settings, [{ functionName: 'run_job', args: ['job_1'] }, { functionName: 'run_job', args: ['job_2'] }]);
  assert.ok(first && 'error' in first);
  assert.deepEqual(second, { functionCallId: 'fc-job_2' });
  assert.equal(partly.calls.filter(([name]) => name === 'close').length, 1);
});

/* ── The dispatcher ──────────────────────────────────────────────────────── */

function dispatcherWith(run: (calls: ModalCall[]) => Promise<ModalResult[]>) {
  const batches: ModalCall[][] = [];
  const logs: Array<{ level: string; fields: Record<string, unknown> }> = [];
  const dispatcher = new ModalJobDispatcher(
    (calls) => { batches.push(calls); return run(calls); },
    (level, fields) => void logs.push({ level, fields }),
  );
  return { dispatcher, batches, logs };
}
const accept = async (calls: ModalCall[]): Promise<ModalResult[]> => calls.map(({ args }) => ({ functionCallId: `fc-${String(args[0])}` }));

test('jobs go to run_job in one batch and the call ids are logged', async () => {
  const { dispatcher, batches, logs } = dispatcherWith(accept);
  await dispatcher.send([job('job_1'), job('job_2')]);
  assert.deepEqual(batches, [[{ functionName: 'run_job', args: ['job_1'] }, { functionName: 'run_job', args: ['job_2'] }]]);
  assert.deepEqual(logs[0], { level: 'info', fields: { jobId: 'job_1', attempt: 1, modalFunction: 'run_job', functionCallId: 'fc-job_1' } });
  assert.equal(dispatcher.kind, 'modal');
  await dispatcher.send([]);
  assert.equal(batches.length, 1, 'nothing to send opens no connection');
});

test('a retry recovery becomes recover_after with whole seconds', async () => {
  const { dispatcher, batches } = dispatcherWith(accept);
  await dispatcher.scheduleRetryRecovery(6.2);
  await dispatcher.scheduleRetryRecovery(-3);
  assert.deepEqual(batches, [[{ functionName: 'recover_after', args: [7] }], [{ functionName: 'recover_after', args: [0] }]]);
});

test('jobs created during a dispatch share the next one, and closing waits for them', async () => {
  let active = 0;
  const { dispatcher, batches } = dispatcherWith(async (calls) => {
    active += 1;
    assert.equal(active, 1, 'two threads at once');
    await sleep(20);
    active -= 1;
    return accept(calls);
  });
  const first = dispatcher.send([job('job_0')]);
  await sleep(5);
  const rest = Promise.all(Array.from({ length: 30 }, (_, n) => dispatcher.send([job(`job_${n + 1}`)])));
  await dispatcher.close();
  await Promise.all([first, rest]);
  assert.deepEqual(batches.map((batch) => batch.length), [1, 30]);
});

test('errors say what is wrong and keep the token out', async () => {
  const cases: Array<[{ name: string; message: string; code: number | null }, string]> = [
    [{ name: 'NotFoundError', message: 'gone', code: null }, 'not_deployed'],
    [{ name: 'ClientError', message: 'bad token', code: 16 }, 'unauthorized'],
    [{ name: 'ClientError', message: 'no route', code: 14 }, 'unavailable'],
    [{ name: 'ClientError', message: 'odd', code: 3 }, 'failed'],
  ];
  for (const [error, reason] of cases) {
    const { dispatcher, logs } = dispatcherWith(async (calls) => calls.map(() => ({ error })));
    await assert.rejects(dispatcher.send([job('job_1')]), (thrown: unknown) => thrown instanceof ModalDispatchError && thrown.reason === reason);
    assert.equal(logs[0]?.fields.reason, reason);
  }
  // One refused job fails the send, so every job in it stays due.
  const { dispatcher } = dispatcherWith(async () => [{ functionCallId: 'fc-1' }, { error: { name: 'X', message: 'no', code: null } }]);
  await assert.rejects(dispatcher.send([job('job_1'), job('job_2')]));
});

/* ── The real SDK against a local server ─────────────────────────────────── */

const field = (number: number, value: Buffer | string): Buffer => {
  const body = Buffer.from(value);
  const tag = (number << 3) | 2;
  const varint = tag < 128 ? [tag] : [(tag & 127) | 128, tag >> 7];
  return Buffer.concat([Buffer.from([...varint, body.length]), body]);
};
const jwt = ['{}', JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }), 'x'].map((part) => Buffer.from(part).toString('base64url')).join('.');

/** Just enough of Modal's control plane for a look-up and a spawn. Counts open sockets. */
async function fakeModal(answer: { functionGet?: number } = {}) {
  const requests: Array<{ method: string; body: Buffer }> = [];
  const raw = { requestSerialize: (b: Buffer) => b, requestDeserialize: (b: Buffer) => b, responseSerialize: (b: Buffer) => b, responseDeserialize: (b: Buffer) => b };
  const replies: Record<string, Buffer> = {
    AuthTokenGet: field(1, jwt),
    // handle_metadata.supported_input_formats = [CBOR]
    FunctionGet: Buffer.concat([field(1, 'fu-1'), field(2, field(50, Buffer.from([4])))]),
    FunctionMap: field(1, 'fc-real'),
  };
  const grpc = new GrpcServer();
  const implementation: UntypedServiceImplementation = {};
  const definition: Parameters<GrpcServer['addService']>[0] = {};
  for (const [method, reply] of Object.entries(replies)) {
    (definition as Record<string, unknown>)[method] = { path: `/modal.client.ModalClient/${method}`, requestStream: false, responseStream: false, ...raw };
    implementation[method] = (call: { request: Buffer }, done: (error: object | null, reply?: Buffer) => void) => {
      requests.push({ method, body: call.request });
      if (method === 'FunctionGet' && answer.functionGet !== undefined) done({ code: answer.functionGet, details: 'refused' });
      else done(null, reply);
    };
  }
  grpc.addService(definition, implementation);
  const grpcPort = await new Promise<number>((resolve, reject) =>
    grpc.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (error, port) => (error ? reject(error) : resolve(port))));
  const { port, open, close } = await countingProxy((socket) => {
    const upstream = connect(grpcPort, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    for (const [one, other] of [[socket, upstream], [upstream, socket]] as const) one.on('error', () => other.destroy()).on('close', () => other.destroy());
  });
  return { port, open, requests, stop: async () => { await close(); grpc.forceShutdown(); } };
}

async function countingProxy(onSocket: (socket: Socket) => void) {
  const open = new Set<Socket>();
  let seen = 0;
  const server: Server = createServer((socket) => {
    seen += 1;
    open.add(socket);
    socket.on('close', () => open.delete(socket)).on('error', () => undefined);
    onSocket(socket);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  return {
    port, open: { get count() { return open.size; }, get seen() { return seen; } },
    close: () => new Promise<void>((resolve) => { for (const socket of open) socket.destroy(); server.close(() => resolve()); }),
  };
}

const settled = async (open: { count: number }) => { for (let i = 0; i < 40 && open.count > 0; i += 1) await sleep(25); return open.count; };
after(() => void delete process.env.MODAL_SERVER_URL);

test('the real SDK starts the call, and no connection to Modal is left open', async () => {
  const modal = await fakeModal();
  process.env.MODAL_SERVER_URL = `http://127.0.0.1:${modal.port}`;
  try {
    const results = await runModalThread({ ...settings, environment: 'staging' }, [{ functionName: 'run_job', args: ['job_42'] }]);
    assert.deepEqual(results, [{ functionCallId: 'fc-real' }]);
    assert.ok(modal.open.seen > 0);
    assert.equal(await settled(modal.open), 0);

    const sent = (method: string) => modal.requests.find((request) => request.method === method)!.body.toString('latin1');
    for (const value of ['shade-worker', 'run_job', 'staging']) assert.ok(sent('FunctionGet').includes(value), value);
    assert.ok(sent('FunctionMap').includes('job_42'));
    assert.ok(modal.requests.every(({ method }) => ['AuthTokenGet', 'FunctionGet', 'FunctionMap'].includes(method)), 'nothing waited for the result');
  } finally {
    await modal.stop();
  }
});

test('connections are closed after a refused look-up too', async () => {
  const modal = await fakeModal({ functionGet: status.NOT_FOUND });
  process.env.MODAL_SERVER_URL = `http://127.0.0.1:${modal.port}`;
  try {
    const [result] = await runModalThread(settings, [{ functionName: 'run_job', args: ['job_1'] }]);
    assert.ok(result && 'error' in result);
    assert.equal(result.error.name, 'NotFoundError');
    assert.ok(!JSON.stringify(result).includes(settings.tokenSecret));
    assert.equal(await settled(modal.open), 0);
  } finally {
    await modal.stop();
  }
});

test('a Modal that never answers times out and is disconnected', async () => {
  // It must read, or it would not notice the client leaving.
  const silent = await countingProxy((socket) => void socket.resume());
  process.env.MODAL_SERVER_URL = `http://127.0.0.1:${silent.port}`;
  try {
    await assert.rejects(runModalThread(settings, [{ functionName: 'run_job', args: ['job_1'] }], 3_000), /did not answer within 3 seconds/);
    assert.ok(silent.open.seen > 0);
    assert.equal(await settled(silent.open), 0);
  } finally {
    await silent.close();
  }
});

/* ── Settings ────────────────────────────────────────────────────────────── */

test('modal mode needs its token and shared storage, needs no Redis and runs no timer', () => {
  const base = { DATABASE_URL: 'postgres://x', SHADE_SECRET: 'a-secret-long-enough', QUEUE_DRIVER: 'modal' };
  assert.throws(() => parseConfig(base), /MODAL_TOKEN_ID is required[\s\S]*MODAL_TOKEN_SECRET is required[\s\S]*STORAGE_DRIVER: must be s3/);
  const env = parseConfig({ ...base, MODAL_TOKEN_ID: 'ak-1', MODAL_TOKEN_SECRET: 'as-1', STORAGE_DRIVER: 's3' });
  assert.equal(env.MODAL_APP_NAME, 'shade-worker');
  assert.equal(schedulerIntervalMs(env), 0);
  assert.equal(schedulerIntervalMs(parseConfig({ ...base, QUEUE_DRIVER: 'redis' })), 5_000);
  assert.throws(() => parseConfig({ ...base, QUEUE_DRIVER: 'cloud-run' }), /QUEUE_DRIVER/);
});
