"""Review the anonymous native-object proof receipt; never reconstruct raw native IDs."""
import hashlib
import importlib.util
import json
import sys
from pathlib import Path

assert len(sys.argv) == 3, 'BATCH NEW_JSON'
batch, out = (Path(p).resolve() for p in sys.argv[1:])
assert not out.exists(), 'refuse existing output'
helper = Path(__file__).with_name('cde-review-codex-input-confirmation.py')
spec = importlib.util.spec_from_file_location('input_review', helper)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
result = module.review(batch, Path.cwd())
otel = json.loads((batch / '1-codex-success-otel.json').read_text(encoding='utf-8'))
spans = [s for r in otel['resourceSpans'] for sc in r['scopeSpans'] for s in sc['spans']]
root = next(s for s in spans if s['name'] == 'task.turn')
names = ['task.sdk_input_confirmation.codex', 'agent.ui.final_native_attempt_bound',
         'agent.ui.final_broadcast', 'agent.ui.final_product_terminal', 'agent.ui.final_settled_row']
receipts = []
for name in names:
    matches = [s for s in spans if s['name'] == name]
    assert len(matches) == 1, name
    row = matches[0]
    assert row['traceId'] == root['traceId'] and row['parentSpanId'] == root['spanId']
    assert row['status']['code'] == 1 and row.get('attributes', []) == []
    assert row['startTimeUnixNano'] == row['endTimeUnixNano']
    receipts.append({'name': name, 'atUnixNano': row['startTimeUnixNano']})
times = [int(r['atUnixNano']) for r in receipts]
assert times == sorted(times)
counts = result['layoutObservation']['counts']
assert counts == {'ambiguous': 0, 'broadcast': 1, 'ingress_receipt': 0, 'settled_row': 1,
                  'product_terminal': 1, 'layout_receipt': 0, 'layout_epoch': 0}
assert result['layoutObservation']['reason'] == 'missing-ingress-receipt'
result['anonymousNativeObjectProof'] = {
    'receipts': receipts,
    'source': 'Main-only capture plus original-object WeakMap; anonymous receipt only',
    'rawIdentityReplay': None, 'rendererFinalReceipt': None, 'layout': None,
}
result['reviewerSha256'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
result['helperSha256'] = hashlib.sha256(helper.read_bytes()).hexdigest()
with out.open('x', encoding='utf-8') as f:
    json.dump(result, f, indent=2)
    f.write('\n')
print(hashlib.sha256(out.read_bytes()).hexdigest())
