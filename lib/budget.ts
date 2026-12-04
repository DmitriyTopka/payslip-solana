// Per-request budget: external calls, deadline and client abort, checked before each network call.

export class BudgetError extends Error {
  kind: "calls" | "deadline" | "aborted";
  constructor(kind: "calls" | "deadline" | "aborted") {
    super(`request budget exhausted: ${kind}`);
    this.kind = kind;
  }
}

export class Budget {
  calls = 0;
  maxCalls: number;
  signal?: AbortSignal;
  private deadline: number;
  private parent?: Budget;
  constructor(maxCalls: number, deadlineMs: number, signal?: AbortSignal, parent?: Budget) {
    this.maxCalls = maxCalls;
    this.signal = signal;
    this.deadline = Date.now() + deadlineMs;
    this.parent = parent;
  }
  remainingMs(): number {
    const own = this.deadline - Date.now();
    return this.parent ? Math.min(own, this.parent.remainingMs()) : own;
  }
  // Throws if the next network call is not allowed.
  check() {
    if (this.signal?.aborted) throw new BudgetError("aborted");
    this.parent?.check();
    if (this.remainingMs() <= 0) throw new BudgetError("deadline");
    if (this.calls >= this.maxCalls) throw new BudgetError("calls");
  }
  spend() {
    this.check();
    this.calls++;
    this.parent?.spend();
  }
  // A narrower budget (own call cap and deadline) that also counts against this one.
  child(maxCalls: number, deadlineMs: number): Budget {
    return new Budget(maxCalls, deadlineMs, this.signal, this);
  }
}
