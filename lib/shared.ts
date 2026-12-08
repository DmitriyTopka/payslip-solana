// Many people open the same thing at once: a shared example link, or judges pressing "Try a demo
// wallet" in one evening. A finished answer is kept for a few minutes and given to everyone who
// asks for the same key; a run in progress is joined, not started again. In memory, per server
// instance. The run does not depend on the request that started it, so one visitor closing the
// tab does not cancel it for the others.
type Answer = { status: string };
const MAX_ENTRIES = 100;

export class Shared<T extends Answer> {
  private finished = new Map<string, { t: number; ttl: number; value: T }>();
  private running = new Map<string, Promise<T>>();
  private ttlMs: number;
  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
  }

  result(key: string, now = Date.now()): T | null {
    const hit = this.finished.get(key);
    if (!hit) return null;
    if (now - hit.t > hit.ttl) {
      this.finished.delete(key);
      return null;
    }
    return hit.value;
  }
  live(key: string): Promise<T> | null {
    return this.running.get(key) ?? null;
  }
  // Starts the run for `key`, or returns the one already running. Only a finished ("ready")
  // answer is kept; a "computing" one is not, so the next request continues the work. `ttlMs`
  // overrides the default, e.g. a short one for a period that ends today and still grows.
  start(key: string, run: () => Promise<T>, ttlMs = this.ttlMs): Promise<T> {
    const live = this.running.get(key);
    if (live) return live;
    const p = run()
      .then((value) => {
        if (value.status === "ready") {
          this.finished.delete(key); // re-insert at the end: eviction goes by freshness
          this.finished.set(key, { t: Date.now(), ttl: ttlMs, value });
          while (this.finished.size > MAX_ENTRIES) this.finished.delete(this.finished.keys().next().value as string);
        }
        return value;
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, p);
    return p;
  }
}
