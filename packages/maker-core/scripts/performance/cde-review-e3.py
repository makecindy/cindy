# Independent offline audit of byte-pinned interface excerpts and translator outputs.
import hashlib,json,sys
from pathlib import Path
assert len(sys.argv)==3,'REPORT_JSON NEW_OUTPUT'
source,out=map(lambda p:Path(p).resolve(),sys.argv[1:]);out.mkdir()
root=Path.cwd();raw=json.loads(source.read_text(encoding='utf-8'))
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
assert raw['status']=='passed' and raw['sourceUnchanged'] and raw['hashBefore']==raw['hashAfter']
assert raw['actualAgentExecution'] is False and raw['nativeProcessesStarted']==0 and raw['modelRequestsDispatched']==0 and raw['formalSamples']==0
assert raw['providerUsage'] is None
assert len(raw['e3'])==3 and all(r['reconstructionMs'] is None for r in raw['e3'])
checked=[]
for e in raw['evidence']:
 p=root/e['file'];assert sha(p)==e['sha256']==raw['hashBefore'][e['file']]
 lines=p.read_text(encoding='utf-8').splitlines();text='\n'.join(lines[e['startLine']-1:e['endLine']]);assert text==e['source']
 checked.append({'id':e['id'],'file':e['file'],'startLine':e['startLine'],'sha256':e['sha256']})
assert len(checked)==19
cases={c['id']:c for c in raw['contracts']};assert len(cases)==10
for c in cases.values():assert c['status']=='passed' and c['reconstructionMs'] is None and c['upstreamHttpRequestId'] is None
response=lambda c:[e['data']['responseObservation'] for e in c['events'] if e.get('data',{}).get('responseObservation')]
for name,expected in [('pi-response-model-present','reported-model'),('pi-response-model-missing',None),('claude-response-authority-true','reported-model'),('claude-response-authority-false',None)]:
 observations=response(cases[name]);assert observations
 observed=next(e for e in observations if e['phase']==('end' if name.startswith('pi') else 'start'))
 assert observed.get('model')==expected and observed['sequence']==1
for name in ['pi-native-retry-counter','claude-retry-counter-true','claude-retry-counter-false']:
 c=cases[name];r=next(e['data']['retryObservation'] for e in c['events'] if e.get('data',{}).get('retryObservation'))
 assert r['attempt']==2 and r['plannedDelayMs']==17 and 'requestId' not in r
for name in ['codex-compaction-paired','codex-compaction-completion-only']:
 c=cases[name];b=next(e['data'] for e in c['events'] if e['type']=='compact_boundary');assert b['boundaryId']=='synthetic-compact'
 if name.endswith('paired'):assert b['durationMs']>=0
 else:assert 'durationMs' not in b
 assert 'reconstructionMs' not in b
c=cases['codex-retry-item-identity'];failure=next(e['data']['assistantAttemptFailure'] for e in c['events'] if e.get('data',{}).get('assistantAttemptFailure'))
assert failure['agentMessageIds']==['synthetic-assistant-item'] and failure['threadId']=='synthetic-thread' and failure['turnId']=='synthetic-turn' and failure['attempt']==1 and 'requestId' not in failure
result={'status':'verified-limited-interface-contracts','sourceReport':str(source),'sourceReportSha256':sha(source),'reviewerSha256':sha(Path(__file__).resolve()),
 'evidence':checked,'contractsVerified':10,'currentExcerptHashesMatched':19,'newMeasurements':0,'modelRequestsDispatched':0,
 'reconstructionMs':{'pi':None,'codex':None,'claude':None},'doesNotProveAbsenceOfFutureUpstreamInstrumentation':True}
p=out/'review.json';p.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'status':result['status'],'contracts':10,'excerpts':19,'reviewSha256':sha(p)}))
