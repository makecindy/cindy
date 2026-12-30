const SCAN_START_BUDGET_MS = 12_000;
const IMPORT_START_BUDGET_MS = 20_000;

export class ProbeStartBudget {
  readonly decodedProjects = new Map<string, string>();
  private waiting = 0;
  private since = 0;

  constructor(private left: number) {}

  get remainingMs(): number {
    return Math.max(0, this.left - (this.waiting > 0 ? performance.now() - this.since : 0));
  }

  beginWait(): void {
    if (this.waiting === 0) this.since = performance.now();
    this.waiting += 1;
  }

  endWait(): void {
    this.left = this.remainingMs;
    this.since = performance.now();
    this.waiting -= 1;
  }

  exhaust(): void {
    this.left = 0;
  }

  continueFrom(other: ProbeStartBudget): void {
    this.left = Math.min(this.left, other.remainingMs);
    for (const [name, directory] of other.decodedProjects) this.decodedProjects.set(name, directory);
  }
}

export const scanStartBudget = () => new ProbeStartBudget(SCAN_START_BUDGET_MS);
export const importStartBudget = () => new ProbeStartBudget(IMPORT_START_BUDGET_MS);
