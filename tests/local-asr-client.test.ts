import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  LocalAsrWorkerClient,
  type LocalAsrWorkerResponse,
  type WorkerProcessLike,
} from '../src/main/pipeline/local-asr-client';

class FakeWorkerProcess extends EventEmitter implements WorkerProcessLike {
  readonly sentMessages: Array<Record<string, unknown>> = [];
  killed = false;

  postMessage(message: unknown): void {
    this.sentMessages.push(message as Record<string, unknown>);
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  emitMessage(msg: LocalAsrWorkerResponse): void {
    this.emit('message', msg);
  }

  emitExit(code: number): void {
    this.emit('exit', code);
  }
}

describe('LocalAsrWorkerClient concurrency & cancellation isolation', () => {
  it('cancelling a queued request does NOT kill or disturb the active worker request', async () => {
    const workers: FakeWorkerProcess[] = [];
    const client = new LocalAsrWorkerClient({
      forkWorker: () => {
        const w = new FakeWorkerProcess();
        workers.push(w);
        return w;
      },
      idleShutdownMs: 60_000,
    });

    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = client.runSileroVad(
      { sileroVadModelPath: '/m/vad.onnx', wavPath: '/a/1.wav' },
      { signal: ac1.signal },
    );
    const p2 = client.runSileroVad(
      { sileroVadModelPath: '/m/vad.onnx', wavPath: '/a/2.wav' },
      { signal: ac2.signal },
    );

    expect(workers).toHaveLength(1);
    expect(workers[0].sentMessages).toHaveLength(1);
    const req1Id = String(workers[0].sentMessages[0].reqId);

    // Cancel queued p2 while p1 is still running.
    ac2.abort();
    await expect(p2).rejects.toThrow('USER_CANCELLED');

    // Active worker must remain alive and p1 must complete cleanly.
    expect(workers[0].killed).toBe(false);
    expect(workers[0].sentMessages.some((m) => m.type === 'shutdown')).toBe(false);

    workers[0].emitMessage({
      reqId: req1Id,
      type: 'done',
      vadSegments: [{ startMs: 0, endMs: 1200 }],
    });
    await expect(p1).resolves.toEqual([{ startMs: 0, endMs: 1200 }]);
    client.shutdown();
  });

  it('cancelling the active request respawns a clean worker for queued requests instead of rejecting them', async () => {
    const workers: FakeWorkerProcess[] = [];
    const client = new LocalAsrWorkerClient({
      forkWorker: () => {
        const w = new FakeWorkerProcess();
        workers.push(w);
        return w;
      },
      idleShutdownMs: 60_000,
    });

    const ac1 = new AbortController();
    const p1 = client.runSileroVad(
      { sileroVadModelPath: '/m/vad.onnx', wavPath: '/a/1.wav' },
      { signal: ac1.signal },
    );
    const p2 = client.runSileroVad({
      sileroVadModelPath: '/m/vad.onnx',
      wavPath: '/a/2.wav',
    });

    expect(workers).toHaveLength(1);

    // Cancel active p1 -> worker 0 gets shutdown, worker 1 is spawned for p2.
    ac1.abort();
    await expect(p1).rejects.toThrow('USER_CANCELLED');

    expect(workers).toHaveLength(2);
    expect(workers[0].sentMessages.some((m) => m.type === 'shutdown')).toBe(true);
    const req2Id = String(workers[1].sentMessages[0].reqId);

    workers[1].emitMessage({
      reqId: req2Id,
      type: 'done',
      vadSegments: [{ startMs: 500, endMs: 1800 }],
    });
    await expect(p2).resolves.toEqual([{ startMs: 500, endMs: 1800 }]);
    client.shutdown();
  });

  it('shutdown() rejects both active and queued requests cleanly', async () => {
    const workers: FakeWorkerProcess[] = [];
    const client = new LocalAsrWorkerClient({
      forkWorker: () => {
        const w = new FakeWorkerProcess();
        workers.push(w);
        return w;
      },
      idleShutdownMs: 60_000,
    });

    const p1 = client.ping();
    const p2 = client.ping();
    client.shutdown();

    await expect(p1).rejects.toThrow('USER_CANCELLED');
    await expect(p2).rejects.toThrow('USER_CANCELLED');
    expect(workers[0].sentMessages.some((m) => m.type === 'shutdown')).toBe(true);
  });
});
