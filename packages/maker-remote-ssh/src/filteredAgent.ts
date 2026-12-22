import crypto from 'node:crypto';
import ssh2, { type BaseAgent, type ParsedKey, type PublicKeyEntry, type SignCallback, type SigningRequestOptions } from 'ssh2';

export function rawFingerprintOfPublicKey(blob: Buffer): string {
  return crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
}

export function sshFingerprint(key: ParsedKey): string {
  return `SHA256:${rawFingerprintOfPublicKey(key.getPublicSSH())}`;
}

function asParsedKey(item: ParsedKey | PublicKeyEntry): ParsedKey | null {
  const candidate = item as unknown as { getPublicSSH?: unknown; pubKey?: unknown };
  if (typeof candidate.getPublicSSH === 'function') {
    return candidate as unknown as ParsedKey;
  }
  const inner = candidate.pubKey as unknown as { getPublicSSH?: unknown; pubKey?: unknown };
  if (inner && typeof inner.getPublicSSH === 'function') {
    return inner as unknown as ParsedKey;
  }
  if (inner && inner.pubKey && typeof (inner.pubKey as { getPublicSSH?: unknown }).getPublicSSH === 'function') {
    return inner.pubKey as unknown as ParsedKey;
  }
  return null;
}

export class FilteredAgent extends ssh2.BaseAgent<ParsedKey> {
  private readonly upstream: BaseAgent<ParsedKey>;
  private readonly allowedFingerprints: string[];
  lastOfferedCount: number | null = null;
  signedCount = 0;
  signFailureCount = 0;

  constructor(upstream: BaseAgent<ParsedKey>, allowedFingerprints: string | readonly string[]) {
    super();
    this.upstream = upstream;
    const values = typeof allowedFingerprints === 'string'
      ? [allowedFingerprints]
      : [...allowedFingerprints];
    this.allowedFingerprints = values.filter((value, index) => values.indexOf(value) === index);
    if (this.allowedFingerprints.length === 0) {
      throw new Error('FilteredAgent requires at least one allowed fingerprint');
    }
  }

  getIdentities(cb: (err: Error | undefined, publicKeys?: ParsedKey[]) => void): void {
    this.upstream.getIdentities((err, keys) => {
      if (err) {
        this.lastOfferedCount = null;
        return cb(err);
      }
      const byFingerprint = new Map<string, ParsedKey>();
      for (const item of keys ?? []) {
        const key = asParsedKey(item);
        if (key) byFingerprint.set(sshFingerprint(key), key);
      }
      const matches = this.allowedFingerprints
        .map((fingerprint) => byFingerprint.get(fingerprint))
        .filter((key): key is ParsedKey => key !== undefined);
      this.lastOfferedCount = matches.length;
      this.signedCount = 0;
      this.signFailureCount = 0;
      cb(undefined, matches);
    });
  }

  sign(pubKey: ParsedKey, data: Buffer, options: SigningRequestOptions, cb?: SignCallback): void;
  sign(pubKey: ParsedKey, data: Buffer, cb: SignCallback): void;
  sign(
    pubKey: ParsedKey,
    data: Buffer,
    optsOrCb: SigningRequestOptions | SignCallback,
    cb?: SignCallback,
  ): void {
    const done: SignCallback = typeof optsOrCb === 'function' ? optsOrCb : cb!;
    const track: SignCallback = (err, signature) => {
      if (err) this.signFailureCount += 1;
      else this.signedCount += 1;
      done(err, signature);
    };
    if (typeof optsOrCb === 'function') {
      this.upstream.sign(pubKey, data, track);
    } else {
      this.upstream.sign(pubKey, data, optsOrCb, track);
    }
  }
}

export function createFilteredAgentFromFingerprints(
  fingerprints: readonly string[],
  agentEndpoint: string,
): FilteredAgent {
  const upstream = ssh2.createAgent(agentEndpoint) as BaseAgent<ParsedKey>;
  return new FilteredAgent(upstream, fingerprints);
}
