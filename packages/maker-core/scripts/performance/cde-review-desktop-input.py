# Independent offline review. No collector helper is imported, no process/model/measurement is started.
import hashlib,json,sys
from pathlib import Path
assert len(sys.argv)==3,'AUDIT_JSON NEW_OUTPUT'
auditPath,out=map(lambda p:Path(p).resolve(),sys.argv[1:]);out.mkdir();raw=Path.cwd()/'../../outputs/cindy-performance-benchmark';raw=raw.resolve()
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
load=lambda p:json.loads(p.read_text(encoding='utf-8'))
a=load(auditPath);assert a['status']=='audited-partial-chain-with-explicit-null-boundaries'
assert a['newDesktopStarts']==a['newNativeExecutions']==a['newModelRequests']==a['newPerformanceSamples']==0
ledger={}
for item in a['artifacts']:
 if item['scope']=='raw':p=raw/item['collection']/item['path']
 else:p=auditPath.parent/item['snapshot']
 assert sha(p)==item['sha256'];ledger[(item['collection'],item['path'])]=item
for g in a['sourceGuards']:
 p=Path.cwd()/g['file'];assert sha(p)==g['currentSha256']==g['sampledSha256'];assert g['matches']
for e in a['sourceExcerpts']:
 lines=(Path.cwd()/e['file']).read_text(encoding='utf-8').splitlines();assert '\n'.join(lines[e['startLine']-1:e['endLine']])==e['source'] and sha(Path.cwd()/e['file'])==e['sha256']
planned=dispatched=primary=other=retro=0
records=[]
for collection in ['s2-mock-local-stable-07','s2-mock-local-claude-08']:
 matrix=load(raw/collection/'matrix.json');http=load(raw/collection/'server-receipts.json');before=load(raw/collection/'source-before.json');after=load(raw/collection/'source-after.json');assert before==after
 for i,row in enumerate(matrix['rows'],1):
  planned+=1;r=next(x for x in a['rows'] if x['collection']==collection and x['engine']==row['engine'] and x['intended']==row['intended'])
  if row['dispatch']!='acknowledged':assert r['localInputConversion'] is None;continue
  dispatched+=1;base=str(i)+'-'+row['engine']+'-'+row['intended'];envelope=load(raw/collection/(base+'-report.json'));otel=load(raw/collection/(base+'-otel.json'))
  assert sha(raw/collection/(base+'-report.json'))==row['reportSha'];assert sha(raw/collection/(base+'-otel.json'))==row['otelSha'];assert envelope['otel']['resourceSpans']==otel['resourceSpans']
  spans=[s for resource in otel['resourceSpans'] for scope in resource['scopeSpans'] for s in scope['spans']];roots=[s for s in spans if s['name']=='task.turn'];assert len(roots)==1;root=roots[0]
  assert r['root']=={'traceId':root['traceId'],'spanId':root['spanId']}
  children=[s for s in spans if s['traceId']==root['traceId'] and s.get('parentSpanId')==root['spanId']]
  selected={}
  for field,name in [('localInputConversion','task.local_input_conversion'),('hostOnAccepted','task.prepare.input_acceptance'),('sdkGrouping','agent.sdk_turn.'+row['engine'])]:
   found=[s for s in children if s['name']==name];assert len(found)==1;s=found[0];reported=r[field]
   assert reported['spanId']==s['spanId'];assert int(reported['startNs'])==int(s['startTimeUnixNano']);assert int(reported['endNs'])==int(s['endTimeUnixNano'])
   assert abs(reported['durationMs']-(int(s['endTimeUnixNano'])-int(s['startTimeUnixNano']))/1e6)<1e-12;selected[field]=s
  assert int(selected['hostOnAccepted']['endTimeUnixNano'])<=int(selected['localInputConversion']['startTimeUnixNano']);assert r['hostAcceptanceEndsBeforeConversion']
  assert int(selected['sdkGrouping']['startTimeUnixNano'])<=int(selected['localInputConversion']['startTimeUnixNano']);assert r['sdkGroupingStartsBeforeConversion']
  assert r['sdkInputAcceptance'] is None and r['sessionInstanceId'] is None and r['sessionTurnGeneration'] is None and r['conversionToSdkAcceptedMs'] is None and r['conversionToFirstRequestMs'] is None and r['actualResponseModel'] is None and r['wholeChainComplete'] is False
  window=[h for h in http['requests'] if h['engine']==row['engine'] and h['windowAttemptId']==row['attemptId']];ps=[h for h in window if h['scope']=='primary' and h['attemptId']==row['attemptId']];os=[h for h in window if h['scope']=='other'];primary+=len(ps);other+=len(os)
  assert r['onlineRequestAudit']['onlinePrimaryCount']==len(ps) and r['onlineRequestAudit']['onlineOtherCount']==len(os)
  if ps:assert r['onlineRequestAudit']['firstObservedPrimary']['requestId']==min(ps,key=lambda h:h['receivedAtMs'])['requestId']
  else:assert r['onlineRequestAudit']['firstObservedPrimary'] is None
  assert r['onlineRequestAudit']['conversionToRequestMs'] is None and r['onlineRequestAudit']['clockJoinValidated'] is False
  source=r['inputRecordedInNativeTranscript'];artifact=ledger[(collection,source['file'])];assert artifact['scope']=='isolated-sdk-jsonl' and artifact['sha256']==source['sha256']
  native=[json.loads(l) for l in (auditPath.parent/artifact['snapshot']).read_text(encoding='utf-8').splitlines() if l]
  expected='response_item' if row['engine']=='codex' else 'message' if row['engine']=='pi' else 'user';inputs=[]
  for e in native:
   message=e.get('payload') if row['engine']=='codex' else e.get('message');message=message or {}
   if e.get('type')==expected and message.get('role')=='user' and row['attemptId'] in json.dumps(message.get('content')):inputs.append(e)
  assert len(inputs)==1;user=inputs[0];userId=user.get('uuid') or user.get('id') or (user.get('payload') or {}).get('id');assert userId==source['userId']
  if row['engine']=='claude-code':
   byId={e['uuid']:e for e in native if e.get('uuid')}
   for join in r['retrospectiveResponseJoins']:
    assert join['originalOnlineScope']=='other';assert any(h['requestId']==join['requestId'] and h['scope']=='other' for h in window)
    answers=[e for e in native if e.get('type')=='assistant' and (e.get('message') or {}).get('id')=='msg_'+join['requestId']];assert len(answers)==1
    e=answers[0];hops=0;seen=set()
    while e and e.get('uuid') not in seen and e.get('uuid')!=userId:seen.add(e.get('uuid'));e=byId.get(e.get('parentUuid'));hops+=1
    assert e and e['uuid']==userId and hops==join['ancestorHops'];retro+=1
  records.append({'collection':collection,'engine':row['engine'],'intended':row['intended'],'traceId':root['traceId'],'rootSpanId':root['spanId'],'conversionMs':r['localInputConversion']['durationMs'],
   'hostOnAcceptedMs':r['hostOnAccepted']['durationMs'],'sdkAcceptance':None,'earliestPrimary':r['onlineRequestAudit']['firstObservedPrimary'],'clockJoinMs':None})
assert (planned,dispatched,primary,other,retro)==(12,8,7,4,2)
result={'status':'verified-partial-Desktop-input-chain','auditSha256':sha(auditPath),'sourceArtifactsVerified':len(a['artifacts']),'copiedIsolatedSdkTranscripts':len([x for x in a['artifacts'] if x['scope']=='isolated-sdk-jsonl']),
 'sourceGuardsVerified':len(a['sourceGuards']),'sourceExcerptsVerified':len(a['sourceExcerpts']),'rows':records,'denominators':a['denominators'],'newMeasurements':0,
 'sdkInputAcceptance':None,'conversionToFirstRequestMs':None,'completeWholeMetric':False,'reviewerSha256':sha(Path(__file__).resolve())}
p=out/'review.json';p.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'status':result['status'],'reviewSha256':sha(p),'artifacts':result['sourceArtifactsVerified'],'copiedSdkFiles':result['copiedIsolatedSdkTranscripts'],'rows':len(records)}))
