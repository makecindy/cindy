export const RETRY_ESCALATION_MAX_COUNT = 30;
export const RETRY_ESCALATION_MAX_ELAPSED_MS = 120_000;

export interface RetryEscalationDecision {
  escalate: boolean;
  retryCount: number;
  elapsedMs: number;
}

export interface OutboundPathFact {
  source: 'env' | 'system';
  kind: 'proxy' | 'direct' | 'unsupported' | 'unknown';
  proxy?: string;
  reason?: string;
  upstream: string;
  at?: number;
}

export function describeOutboundPath(fact: OutboundPathFact): string {
  if (fact.kind === 'proxy') {
    const from = fact.source === 'env' ? 'proxy env vars' : 'system proxy settings';
    return (
      `Cindy's outbound path for ${fact.upstream}: via ${fact.proxy ?? '(unknown address)'} ` +
      `(from ${from}). If that proxy is down or cannot reach the upstream, this is where it fails.`
    );
  }
  if (fact.kind === 'unsupported') {
    if (fact.source === 'env') {
      return (
        `Cindy's outbound path for ${fact.upstream}: direct connection — a proxy env var is set, ` +
        `but its value is not a form Cindy can use (an https:// TLS-to-proxy or socks4:// URL), ` +
        `so it was rejected and the request went out directly. Use an http:// or socks5:// proxy URL.`
      );
    }
    return (
      `Cindy's outbound path for ${fact.upstream}: direct connection — the system proxy ` +
      `settings do list a proxy for this upstream, but in a form Cindy cannot use (an HTTPS/` +
      `TLS-to-proxy entry, or SOCKS4), so the request went out directly. Switch that entry to ` +
      `an HTTP or SOCKS5 proxy to route Cindy through it.`
    );
  }
  if (fact.kind === 'direct') {
    if (fact.source === 'env') {
      return (
        `Cindy's outbound path for ${fact.upstream}: direct connection — proxy env vars are set, ` +
        `but none of them applies to this upstream (NO_PROXY exempts it, or no variable covers ` +
        `its scheme), so the configured proxy is being bypassed. On a network that needs a proxy ` +
        `to reach the upstream, that bypass alone explains the failure.`
      );
    }
    return (
      `Cindy's outbound path for ${fact.upstream}: direct connection — no proxy env var is set, ` +
      `and the system proxy resolver returned a direct route for this upstream (a system proxy ` +
      `may still be configured but bypassing this host). On a network that needs a proxy or VPN ` +
      `to reach the upstream, this explains the failure.`
    );
  }
  return (
    `Cindy could not determine the outbound path for ${fact.upstream} ` +
    `(${fact.reason ?? 'unknown reason'}) and fell back to a direct connection. ` +
    `That fallback is a guess, not a confirmed "no proxy" — on a network that needs a proxy it fails.`
  );
}

export class TurnRetryTracker {
  private turnId: string | null = null;
  private count = 0;
  private firstAt = 0;

  reset(): void {
    this.turnId = null;
    this.count = 0;
    this.firstAt = 0;
  }

  track(turnId: string, now: number): RetryEscalationDecision {
    if (this.turnId !== turnId) {
      this.turnId = turnId;
      this.count = 0;
      this.firstAt = now;
    }
    this.count += 1;
    const elapsedMs = now - this.firstAt;
    return {
      escalate:
        this.count >= RETRY_ESCALATION_MAX_COUNT ||
        elapsedMs >= RETRY_ESCALATION_MAX_ELAPSED_MS,
      retryCount: this.count,
      elapsedMs,
    };
  }
}

export function buildBackendUnreachableMessage(opts: {
  isRemote: boolean;
  remoteHostId?: string;
  retryCount: number;
  elapsedMs: number;
  lastError: string;
  outboundPath?: OutboundPathFact | null;
}): string {
  const last = opts.lastError.trim().replace(/\s+/g, ' ').slice(0, 300) || '(no error detail)';
  const elapsedS = Math.round(opts.elapsedMs / 1000);
  const head =
    `Codex backend unreachable — the daemon retried ${opts.retryCount} times over ${elapsedS}s ` +
    `without success (last error: "${last}").`;
  if (!opts.isRemote) {
    if (opts.outboundPath) {
      return (
        `${head}\nThe Codex backend (chatgpt.com) is not responding.\n` +
        `${describeOutboundPath(opts.outboundPath)}`
      );
    }
    return (
      `${head}\nThe Codex backend (chatgpt.com) is not responding. Likely causes: network outage, ` +
      `proxy/VPN required, request blocked (403), or timeout. Check your connection and retry.`
    );
  }
  const host = opts.remoteHostId ? ` "${opts.remoteHostId}"` : '';
  return (
    `${head}\nThe remote host${host} cannot reach the Codex backend (chatgpt.com) directly. ` +
    `Likely causes: proxy/VPN required on the remote, outbound blocked (403), timeout, or websocket unreachable.\n` +
    `Hint: in Settings → SSH remote hosts, edit this host and enable "Route agent traffic via local proxy" ` +
    `to tunnel agent traffic back to a proxy on this machine, or fix the remote network, then retry.`
  );
}
