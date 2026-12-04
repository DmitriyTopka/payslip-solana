// Background jobs that outlive one HTTP request. A job belongs to one statement request
// (address, period, currency) from one client. Several people behind one NAT share an IP, so a
// client may run up to MAX_PER_CLIENT different statements at once; a new one never cancels
// another. Only a job nobody polled for STALE_MS is cancelled.

export const MAX_JOBS = 3; // across all clients, same as the route's statement limit
export const MAX_PER_CLIENT = 2;
export const STALE_MS = 90_000; // a job nobody asked about for this long is cancelled

type Job<T> = { id: string; client: string; key: string; done: Promise<T>; ctrl: AbortController; polledAt: number; progress: Record<string, number> };

// id = client|statement. One job per id; `key` is the frozen input the job runs on.
const byId = new Map<string, Job<unknown>>();

export class JobsBusy extends Error {} // the whole service is at its limit
export class ClientBusy extends Error {} // this client already runs MAX_PER_CLIENT other statements

export const statementKey = (address: string, from: string, to: string, currency: string) => `${address}:${from}:${to}:${currency}`;
export const jobId = (client: string, statement: string) => `${client}|${statement}`;

// Returns the running job of this statement, or starts one. If the statement's job runs on an
// older input (its frozen transaction list expired), that job is replaced: it is the same statement.
export function startOrJoin<T>(
  client: string,
  statement: string,
  key: string,
  run: (signal: AbortSignal, progress: Record<string, number>) => Promise<T>,
  now = Date.now(),
): Job<T> {
  const id = jobId(client, statement);
  const existing = byId.get(id) as Job<T> | undefined;
  if (existing && existing.key === key && !existing.ctrl.signal.aborted) {
    existing.polledAt = now;
    return existing;
  }
  if (existing) {
    existing.ctrl.abort();
    byId.delete(id);
  } else {
    if (statementsOf(client).size >= MAX_PER_CLIENT) throw new ClientBusy("too many statements from this client");
    if (byId.size >= MAX_JOBS) throw new JobsBusy("too many background jobs");
  }
  const ctrl = new AbortController();
  const progress: Record<string, number> = {};
  const job: Job<T> = { id, client, key, done: undefined as unknown as Promise<T>, ctrl, polledAt: now, progress };
  job.done = run(ctrl.signal, progress);
  byId.set(id, job);
  // Remove only after the job has fully settled (all its workers stopped).
  const drop = () => {
    if (byId.get(id) === job) byId.delete(id);
  };
  job.done.then(drop, drop);
  return job;
}

// Cancels jobs nobody polled for STALE_MS. Called on a timer and from tests with a fake clock.
export function reapStale(now = Date.now()) {
  for (const job of byId.values()) if (now - job.polledAt > STALE_MS) job.ctrl.abort();
}
if (typeof setInterval === "function") setInterval(() => reapStale(), 15_000).unref?.();

export const jobIds = () => new Set(byId.keys());
export const jobCount = () => byId.size;
export function statementsOf(client: string) {
  const out = new Set<string>();
  for (const j of byId.values()) if (j.client === client) out.add(j.id.slice(client.length + 1));
  return out;
}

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
