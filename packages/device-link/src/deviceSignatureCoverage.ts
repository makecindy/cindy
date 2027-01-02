const REPORT_INTERVAL_MS = 60 * 60_000;
const MAX_GROUPS = 32;
const MAX_DESCRIBED_PEERS = 256;

export interface DeviceSignatureCoverageOptions {
  report(line: string): void;
  monotonicNow(): number;
}

function label(value: unknown, pattern: RegExp): string {
  return typeof value === 'string' && pattern.test(value) ? value : 'unknown';
}

export class DeviceSignatureCoverage {
  private readonly sources = new Map<string, string>();
  private readonly groups = new Map<string, { signed: number; unsigned: number }>();
  private since: number | null = null;

  constructor(private readonly options: DeviceSignatureCoverageOptions) {}

  describe(peer: string, platform: unknown, appVersion: unknown): void {
    this.sources.delete(peer);
    if (this.sources.size >= MAX_DESCRIBED_PEERS) this.sources.delete(this.sources.keys().next().value!);
    this.sources.set(peer, `platform=${label(platform, /^[a-z0-9_-]{1,16}$/i)} version=${label(appVersion, /^[0-9][0-9A-Za-z.+-]{0,31}$/)}`);
  }

  note(peer: string, signed: boolean): void {
    const now = this.options.monotonicNow();
    this.since ??= now;
    const source = this.sources.get(peer) ?? 'platform=unknown version=unknown';
    const name = this.groups.has(source) || this.groups.size < MAX_GROUPS ? source : 'platform=other version=other';
    const group = this.groups.get(name) ?? { signed: 0, unsigned: 0 };
    group[signed ? 'signed' : 'unsigned'] += 1;
    this.groups.set(name, group);
    if (now - this.since < REPORT_INTERVAL_MS) return;
    this.since = now;
    for (const [key, count] of this.groups) {
      this.options.report(`device-link request signatures ${key} signed=${count.signed} unsigned=${count.unsigned}`);
    }
    this.groups.clear();
  }
}
