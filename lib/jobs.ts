// Background jobs that outlive one HTTP request: at most one per client, cancelled when nobody polls.

export const MAX_JOBS = 3; // across all clients, same as the route's statement limit
export const STALE_MS = 90_000; // a job nobody asked about for this long is cancelled

type Job<T> = { key: string; client: string; done: Promise<T>; ctrl: AbortController; polledAt: number; progress: Record<string, number> };

const byKey = new Map<string, Job<unknown>>();
const byClient = new Map<string, Job<unknown>>();

export class JobsBusy extends Error {}

// Returns the running job for this key, or starts one. A client's previous job with another key is cancelled.
export function startOrJoin<T>(
  client: string,
  key: string,
  run: (signal: AbortSignal, progress: Record<string, number>) => Promise<T>,
  now = Date.now(),
): Job<T> {
  const full = `${client}|${key}`;
  const existing = byKey.get(full) as Job<T> | undefined;
  if (existing) {
    existing.polledAt = now;
    return existing;
  }
  const mine = byClient.get(client);
  if (mine) mine.ctrl.abort();
  if (!mine && byClient.size >= MAX_JOBS) throw new JobsBusy("too many background jobs");
  const ctrl = new AbortController();
  const progress: Record<string, number> = {};
  const job: Job<T> = { key: full, client, done: undefined as unknown as Promise<T>, ctrl, polledAt: now, progress };
  job.done = run(ctrl.signal, progress);
  byKey.set(full, job);
  byClient.set(client, job);
  // Remove only after the job has fully settled (all its workers stopped).
  const drop = () => {
    if (byKey.get(full) === job) byKey.delete(full);
    if (byClient.get(client) === job) byClient.delete(client);
  };
  job.done.then(drop, drop);
  return job;
}

// Cancels jobs nobody polled for STALE_MS. Called on a timer and from tests with a fake clock.
export function reapStale(now = Date.now()) {
  for (const job of byClient.values()) if (now - job.polledAt > STALE_MS) job.ctrl.abort();
}
if (typeof setInterval === "function") setInterval(() => reapStale(), 15_000).unref?.();

export const jobClients = () => new Set(byClient.keys());
export const jobCount = () => byClient.size;

// Runs `n` workers over a shared queue. The first failure aborts the others; the promise
// settles only after every worker has stopped, then rethrows that first failure.
export async function runWorkers<T>(items: T[], n: number, signal: AbortSignal, fn: (item: T, signal: AbortSignal) => Promise<void>) {
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort();
  signal.addEventListener("abort", onOuter);
  if (signal.aborted) ctrl.abort();
  const queue = [...items];
  let first: unknown = null;
  const worker = async () => {
    for (let it = queue.shift(); it !== undefined; it = queue.shift()) {
      if (ctrl.signal.aborted) return;
      try {
        await fn(it, ctrl.signal);
      } catch (e) {
        if (first == null) first = e;
        ctrl.abort();
        return;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: n }, worker));
  signal.removeEventListener("abort", onOuter);
  if (first != null) throw first;
  if (signal.aborted) throw new Error("job cancelled");
}
