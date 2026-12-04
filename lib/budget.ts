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
  constructor(maxCalls: number, deadlineMs: number, signal?: AbortSignal) {
    this.maxCalls = maxCalls;
    this.signal = signal;
    this.deadline = Date.now() + deadlineMs;
  }
  // Throws if the next network call is not allowed.
  check() {
    if (this.signal?.aborted) throw new BudgetError("aborted");
    if (Date.now() > this.deadline) throw new BudgetError("deadline");
    if (this.calls >= this.maxCalls) throw new BudgetError("calls");
  }
  spend() {
    this.check();
    this.calls++;
  }
  // A narrower budget (own deadline) that also counts against this one.
  child(maxCalls: number, deadlineMs: number): Budget {
    const parent = this;
    const c = new Budget(maxCalls, deadlineMs, this.signal);
    const own = c.spend.bind(c);
    c.spend = () => {
      parent.check();
      own();
      parent.calls++;
    };
    return c;
  }
}
