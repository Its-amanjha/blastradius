const MiB = 1024 * 1024;

export class BudgetExceeded extends Error {}

export interface AnalysisLimits {
  milliseconds?: number;
  files?: number;
  rssMiB?: number;
}

export class AnalysisBudget {
  private deadline = Infinity;
  private rssBytes = Infinity;
  private nextProgress: number;
  private timer?: NodeJS.Timeout;
  private files?: number;
  private percent = 0;
  private reason?: string;
  private stopped = false;
  private readonly skipped = new Set<string>();

  constructor(private readonly start: number, private readonly progress?: (line: string) => void) {
    this.nextProgress = start + 5000;
    if (progress) this.timer = setInterval(() => this.emit(), 500).unref();
  }

  configure(mode: "changed" | "uses" | "map", count: number, limits: AnalysisLimits): void {
    this.files = count;
    // Defaults guard against hangs and runaway memory; they are not speed targets.
    const large = count >= 10_000;
    const normal = mode === "uses" && !large ? Infinity : 180_000;
    this.deadline = this.start + (limits.milliseconds ?? normal);
    this.rssBytes = (limits.rssMiB ?? (mode === "map" || large ? 1536 : Infinity)) * MiB;
    this.emit();
  }

  checkpoint(percent?: number): boolean {
    if (percent !== undefined) this.percent = Math.max(this.percent, percent);
    this.emit();
    if (this.stopped) return false;
    const reason = performance.now() >= this.deadline ? "time limit" :
      this.rssBytes !== Infinity && process.memoryUsage.rss() >= this.rssBytes ? "memory limit" : undefined;
    if (reason) {
      this.stopped = true;
      this.reason = this.reason ? this.reason + ", " + reason : reason;
    }
    return !this.stopped;
  }

  remaining(defaultMilliseconds: number): number {
    return Math.max(1, Math.floor(Math.min(defaultMilliseconds, this.deadline - performance.now())));
  }

  assertAvailable(): void {
    if (!this.checkpoint()) throw new BudgetExceeded();
  }

  omit(files: Iterable<string>, reason = this.reason ?? "file limit"): void {
    this.reason ??= reason;
    for (const file of files) this.skipped.add(file);
  }

  get exhausted(): boolean { return this.stopped; }

  get partial(): boolean { return this.skipped.size > 0; }

  warning(): string | undefined {
    if (!this.partial) return undefined;
    const files = [...this.skipped].sort();
    const shown = files.slice(0, 10).map(file => JSON.stringify(file)).join(", ");
    const more = files.length > 10 ? `, and ${files.length - 10} more` : "";
    return `Partial analysis (${this.reason}): ${files.length} files were not analysed, so dependents may be missing. Skipped: ${shown}${more}.`;
  }

  close(): void { if (this.timer) clearInterval(this.timer); }

  private emit(): void {
    const now = performance.now();
    if (!this.progress || now < this.nextProgress) return;
    this.nextProgress = now + 5000;
    this.progress(this.files === undefined ? "Discovering project files…" :
      `Analysing ${this.files.toLocaleString("en-US")} files… ${this.percent}%`);
  }
}
