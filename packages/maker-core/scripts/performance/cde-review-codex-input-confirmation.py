"""Read-only review of the joint Desktop fixture. No native execution or request."""
import hashlib
import json
import sys
from pathlib import Path


def review(batch, root):
    artifacts = []

    def read(name):
        raw = (batch / name).read_bytes()
        artifacts.append({'path': name, 'sha256': hashlib.sha256(raw).hexdigest()})
        return json.loads(raw.decode('utf-8'))

    matrix = read('matrix.json')
    assert len(matrix['rows']) == 1
    slot = matrix['rows'][0]
    assert (slot['engine'], slot['dispatch'], slot['terminal'], slot['requests']) == ('codex', 'acknowledged', 'success', 1)
    read('1-codex-success.json')
    read('1-codex-success-report.json')
    assert artifacts[-1]['sha256'] == slot['reportSha']
    otel = read('1-codex-success-otel.json')
    assert artifacts[-1]['sha256'] == slot['otelSha']
    before, after = read('source-before.json'), read('source-after.json')
    assert before['digest'] == after['digest'] and before['entries'] == after['entries']
    source_checks = []
    for name in [
        'packages/maker-core/src/agents/codex/index.ts',
        'packages/maker-core/src/agents/codex/native-turn-observation.ts',
        'packages/maker-core/src/session.ts',
        'apps/desktop/src/main/maker-ipc/sessionTurnObserver.ts',
        'apps/desktop/src/main/performance-trace/task-chain.ts',
    ]:
        matches = [e for e in before['entries'] if e['path'] == name]
        # An unchanged tracked source can be absent from the dirty-source entries.
        if matches:
            assert len(matches) == 1
            digest = hashlib.sha256((root / name).read_bytes()).hexdigest()
            assert matches[0]['digest'] == digest, name
            source_checks.append({'path': name, 'sha256': digest})
    assert any(x['path'].endswith('/codex/index.ts') for x in source_checks)
    adapter = (root / 'packages/maker-core/src/agents/codex/index.ts').read_text(encoding='utf-8')
    for guard in ["typeof nativeThreadId === 'string' && nativeThreadId.trim()",
                  "typeof resp.turn.id === 'string' && resp.turn.id.trim()",
                  "source: 'codex-turn-start-response'",
                  "nativeInputId: JSON.stringify([nativeThreadId, resp.turn.id])"]:
        assert guard in adapter
    spans = [s for r in otel['resourceSpans'] for sc in r['scopeSpans'] for s in sc['spans']]

    def one(name):
        found = [s for s in spans if s['name'] == name]
        assert len(found) == 1, name
        assert found[0]['status']['code'] == 1, name
        return found[0]

    turn, conversion, confirmation = [one(n) for n in [
        'task.turn', 'task.local_input_conversion', 'task.sdk_input_confirmation.codex']]
    assert conversion['traceId'] == confirmation['traceId'] == turn['traceId']
    assert conversion['parentSpanId'] == confirmation['parentSpanId'] == turn['spanId']
    start, end = (int(conversion[k]) for k in ['startTimeUnixNano', 'endTimeUnixNano'])
    at = int(confirmation['startTimeUnixNano'])
    assert int(turn['startTimeUnixNano']) <= start <= end <= at <= int(turn['endTimeUnixNano'])
    assert at == int(confirmation['endTimeUnixNano'])
    assert confirmation.get('attributes', []) == []  # No raw RPC identity exported.
    server = read('server-receipts.json')
    assert len(server['requests']) == 1
    request = server['requests'][0]
    assert request['scope'] == 'primary' and request['engine'] == 'codex'
    assert request['attemptId'] == request['windowAttemptId'] == slot['attemptId']
    assert request['status'] == 200 and request['requestAbortedAtMs'] is None
    assert slot['layout'] is None
    launch = read('report.json')
    assert launch['cleanup'] == 'stopped'
    return {
        'scope': 'one local mock Desktop Codex success; not a quantitative population',
        'artifacts': artifacts, 'sourceChecks': source_checks,
        'sourceDigest': before['digest'], 'sameRecordingRoot': True,
        'conversionMs': (end - start) / 1e6,
        'conversionEndToMainConfirmationMs': (at - end) / 1e6,
        'confirmationSpanMs': 0,
        'turnStartIdentity': {
            'source': 'sampled production adapter emits only actual turn/start response with thread/turn ID',
            'rawIdRetained': False, 'rawIdToHttpIdJoin': None,
        },
        'primaryRequests': 1, 'sameAttemptHttpIdentity': True,
        'mainToHttpMs': None, 'nativeAcceptanceStart': None,
        'internalReconstructionMs': None, 'actualResponseModel': None,
        'finalLayoutMs': None, 'layoutObservation': slot['layoutObservation'],
        'newNativeExecutions': 0, 'newModelRequests': 0,
    }


if __name__ == '__main__':
    assert len(sys.argv) == 3, 'BATCH NEW_OUTPUT'
    batch, out = (Path(p).resolve() for p in sys.argv[1:])
    assert not out.exists(), 'refuse existing output'
    result = review(batch, Path.cwd())
    out.mkdir()
    with (out / 'review.json').open('x', encoding='utf-8') as f:
        json.dump(result, f, indent=2)
        f.write('\n')
    print(hashlib.sha256((out / 'review.json').read_bytes()).hexdigest())
