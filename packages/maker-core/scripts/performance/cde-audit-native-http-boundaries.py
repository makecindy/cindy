"""Pin source-only interface evidence. No credentials, sessions, network or native execution."""
import hashlib
import json
import sys
from pathlib import Path

assert len(sys.argv) == 2, 'NEW_OUTPUT'
root, out = Path.cwd(), Path(sys.argv[1]).resolve()
assert not out.exists(), 'refuse existing output'
sha = lambda raw: hashlib.sha256(raw).hexdigest()
specs = [
    ('packages/maker-core/src/agents/pi/rpc-client.ts', [
        ('RPC ID is local to pending command transport', 'const id = `c${this.nextRequestId++}`;', 4, 20),
        ('Response is delivered to pending ID, not HTTP request', 'const entry = id ? this.pending.get(id) : undefined;', 4, 36),
    ]),
    ('apps/desktop/src/main/maker-host/pi-provider-transport.ts', [
        ('Carrier contains conversation identity only', 'function nativeBridgeSessionId(', 7, 12),
        ('Fetch observation closes over adapter, not prompt RPC', 'const diagnosticFetch: typeof fetch', 10, 22),
        ('Native SDK options have session identity and injected fetch', 'try { events = adapter.streamSimple(', 0, 17),
    ]),
    ('apps/desktop/src/main/maker-host/codex-proxy-host.ts', [
        ('Gateway header selection provides thread, not native turn', 'function selectedThreadIdFromHeaders(', 0, 5),
        ('Response observation reads thread from original headers', 'function selectedThreadIdFromObserver(', 0, 22),
    ]),
    ('packages/anthropic-compat-proxy/src/types.ts', [
        ('Response observer context has reqId/headers but no turn identity contract', 'export interface ResponseObserverCtx {', 0, 30),
    ]),
    ('packages/anthropic-compat-proxy/src/server.ts', [
        ('413 recovery forwards again with the same reqId', "logger.info?.('upstream 413 attachment recovery retry'", 0, 13),
    ]),
    ('packages/anthropic-responses-bridge/src/handler.ts', [
        ('Request observer factory has no arguments', 'observeRequest?: () =>', 1, 2),
        ('Actual request observer invocation has no context', 'try { observer = opts.observeRequest?.();', 3, 7),
    ]),
    ('apps/desktop/src/main/maker-host/claude-provider-bridge.ts', [
        ('Claude carrier passes only stable session identity', 'buildHeaders: async ({ sessionId })', 0, 8),
    ]),
    ('apps/desktop/src/main/performance-trace/upstream-request.ts', [
        ('Existing observation explicitly refuses inferred task and SDK retry links', 'function beginProviderBoundary(', 0, 17),
    ]),
]
sources = []
for name, anchors in specs:
    raw = (root / name).read_bytes()
    lines = raw.decode('utf-8').splitlines()
    excerpts = []
    for claim, anchor, before, after in anchors:
        hits = [i for i, line in enumerate(lines) if anchor in line]
        assert len(hits) == 1, (name, anchor, hits)
        at = hits[0]
        first, last = max(0, at - before), min(len(lines), at + after + 1)
        excerpts.append({'claim': claim, 'anchorLine': at + 1,
                         'startLine': first + 1, 'endLine': last,
                         'source': '\n'.join(lines[first:last])})
    sources.append({'path': name, 'sha256': sha(raw), 'excerpts': excerpts})
result = {
    'scope': 'current public repository interfaces; does not claim binary private implementation coverage',
    'sources': sources,
    'nativePromptOrTurnToHttpLink': {'pi': None, 'codex': None, 'claude-code': None},
    'existingLocalLinks': ['native_adapter -> injected diagnosticFetch invocation',
                           'chat original -> explicitly passed local normalization retry'],
    'insufficientIdentities': ['thread alone', 'session alone', 'proxy reqId without native turn and forward attempt',
                               'request sequence', 'configuration model', 'temporal adjacency'],
    'minimumUpstreamContract': {
        'pi': ['process-instance epoch + prompt RPC ID', 'opaque native HTTP request ID and unique forwarding attempt ID',
               'explicit owning prompt versus auxiliary request', 'request-start callback before actual native fetch'],
        'codex': ['native process-instance epoch + threadId + turnId on each request callback',
                  'request ID plus unique attempt ID, retry parent and reason including local 413 recovery',
                  'explicit primary/auxiliary/subagent provenance; no latest-turn fallback'],
        'claude-code': ['native consumed-input/turn ID tied to local send generation',
                        'same input/turn identity on each upstream request and attempt callback'],
        'host': ['optional fail-soft local observer; no authorization or routing change',
                 'capture recording/session-instance/generation only from authoritative identity map',
                 'no user content, credentials, endpoint or raw native IDs exported',
                 'unavailable, stale, duplicate or ambiguous identity remains unknown'],
    },
    'internalReconstructionMs': None, 'newModelRequests': 0, 'newNativeExecutions': 0,
}
out.mkdir()
with (out / 'audit.json').open('x', encoding='utf-8') as f:
    json.dump(result, f, ensure_ascii=True, indent=2)
    f.write('\n')
print(sha((out / 'audit.json').read_bytes()))
