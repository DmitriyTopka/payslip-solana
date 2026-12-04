// Per-request budget: external calls, deadline and client abort, checked before each network call.

export class BudgetError extends Error {
  constructor(public kind: "calls" | "deadline" | "aborted") {
    super(`request budget exhausted: ${kind}`);
  }
}

export class Budget {
  calls = 0;
  private deadline: number;
  constructor(public maxCalls: number, deadlineMs: number, public signal?: AbortSignal) {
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
