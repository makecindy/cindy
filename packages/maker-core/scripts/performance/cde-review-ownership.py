# Offline evidence checks: literal native fields and byte hashes, no Agent or new measurements.
import hashlib,json,sys
from pathlib import Path
assert len(sys.argv)==3, 'RAW_ROOT NEW_OUTPUT'
raw,out=map(lambda x:Path(x).resolve(),sys.argv[1:]);out.mkdir()
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
load=lambda p:json.loads(p.read_text(encoding='utf-8'))
result={'purpose':'independent-native-ownership-review','newMeasurements':0,'profiles':[],'artifacts':[],
 'unknown':{'lateNativeReceipt':None,'codexOuterToolIdReuse':None,'fullDesktopTask':None,'internalReconstructionMs':None}}
def artifact(p):
 result['artifacts'].append({'path':str(p.relative_to(raw)), 'sha256':sha(p)})
def cancelled(e):
 d=e['data'];return d.get('cancelled') is True or d.get('status')=='cancelled' or d.get('raw',{}).get('status')=='interrupted' or d.get('terminal_reason')=='aborted_tools'
identities=0
for engine in ['pi','codex','claude']:
 folder=raw/('cde-ownership-'+engine+'-diag-01');aggregate=load(folder/'report.json');artifact(folder/'report.json')
 assert aggregate['status']=='functional-observed' and not aggregate.get('error')
 assert aggregate['quantitativeSamples']==0 and aggregate['providerUsage'] is None
 assert aggregate['denominators']==dict(intendedSessions=2,createdSessions=2,intendedCancelAttempts=1,actualCancelAttempts=1,intendedTurns=3,heldTurns=3,terminals=3,probeFailures=0)
 reports={}
 for item in aggregate['artifacts']:
  p=folder/item['path'];assert sha(p)==item['sha256'];artifact(p);d=load(p);reports[d['label']]=d
  assert d['sourceUnchanged'] and d['hashBefore']==d['hashAfter'] and d['nativeProcessesExited'] and not d['cleanupErrors']
  stdio=folder/d['label']/'stdio.jsonl';rows=[json.loads(l) for l in stdio.read_text().splitlines() if l];artifact(stdio)
  # Original report snapshots predate two Claude cleanup exit rows. Verify an immutable prefix,
  # require every extra row to be an exit receipt in cleanup, and verify the full raw file.
  snapshot=d['allStdio'];assert rows[:len(snapshot)]==snapshot
  tail=rows[len(snapshot):];assert all(e['phase']=='cleanup' and e['stage'] in ['stdin_closed','process_exit'] for e in tail)
  heldPids={e['pid'] for e in rows if e['stage']=='tool_received_and_held'}
  d['stdioExitReceipts']={str(pid):True if any(e['pid']==pid and e['stage']=='process_exit' for e in rows) else None for pid in heldPids}
  d['reviewedCleanupExitTailRows']=len(tail)
  for e in d['events']:
   assert e['sessionInstanceId']==d['instanceId'];assert e['generation'] in [1,2]
   native=[n for n in d['rawEvents'] if n['ordinal']==e['rawObjectOrdinal']]
   assert len(native)==1 and native[0]['type']==e['type'] and native[0]['data']==e['data'];identities+=1
  for r in d['rounds']:
   b=r['barrier'];assert b['eventInstanceId']==d['instanceId'] and b['generation']==r['round']
   held=[e for e in rows if e['stage']=='tool_received_and_held' and e['pid']==b['stdioPid'] and e['rpcId']==b['stdioRpcId'] and e['callId']==r['callId']];assert len(held)==1
   uses=[e for e in d['events'][r['eventStart']:] if e['type']=='tool_use' and e['data']['toolUseId']==b['nativeToolUseId'] and e['generation']==b['generation'] and e['data']['input'].get('callId')==r['callId']];assert len(uses)==1
   terminal=[e for e in d['events'] if e['type']=='done' and e['generation']==b['generation']];assert len(terminal)==1 and terminal[0]==r['terminal']
 A,B=reports['A'],reports['B'];assert A['instanceId']!=B['instanceId'];assert B['sessionAbort'] is None and B['adapterAbort'] is None
 a1,a2=A['rounds'];b1=B['rounds'][0]
 assert A['adapterAbort']['returnedAt']>=A['adapterAbort']['enteredAt']>=a1['barrier']['observedAt']
 assert A['sessionAbort']['settledAt']>=A['sessionAbort']['calledAt']>=a1['barrier']['observedAt']
 assert cancelled(a1['terminal']) and not cancelled(a2['terminal']) and not cancelled(b1['terminal'])
 for participant,r,marker in [(A,a2,'A-2'),(B,b1,'B-1')]:
  d=r['terminal']['data'];assert d.get('is_error') is not True and d.get('status') not in ['failed','error']
  matches=[e for e in participant['events'] if e['type']=='tool_result_full' and e['generation']==r['barrier']['generation'] and e['data']['toolUseId']==r['barrier']['nativeToolUseId']]
  assert len(matches)==1;content=matches[0]['data']['fullText'];assert '"callId":"'+marker+'"' in content and '"callId":"A-1"' not in content
 after=next(s for s in aggregate['stages'] if s['stage']=='after-A-cancel');assert after['B']['running'] and after['B']['abortCalls']==0 and after['B']['control']['turnGeneration']==1
 assert b1['terminal']['at']>after['B']['at'];assert a2['barrier']['observedAt']>a1['terminal']['at']
 reuse=a1['barrier']['nativeToolUseId']==a2['barrier']['nativeToolUseId'];assert reuse==aggregate['nativeToolIdReuse']['actual']
 if engine!='codex':assert reuse and a1['barrier']['nativeToolUseId']==b1['barrier']['nativeToolUseId']
 late=None
 if engine=='pi':
  reply=a1['controlledRelease']['reply'];assert reply['callId']=='A-1' and reply['pid']==a1['barrier']['stdioPid']
  assert a1['controlledRelease']['at']>a2['barrier']['observedAt']
  assert any(s['stage']=='old-backend-reply-written' and s['A']['running'] and s['A']['control']['turnGeneration']==2 for s in aggregate['stages'])
  late={'backendWriteObserved':True,'nativeForwardingReceipt':None,'nextTurnOwnResultMatched':True}
 assert all(not row['errors'] and row['nativeProcessesExited'] and row['sourceUnchanged'] for row in aggregate['cleanup'])
 result['profiles'].append({'engine':engine,'status':'verified-limited-boundaries','sessions':2,'turns':3,'cancelAttempts':1,
  'nativeCancelledTerminals':1,'normalCompletedTerminals':2,'nativeToolIdReuse':reuse,'sameIdReuseLayer':'native normalized tool ID' if reuse else 'wire response call_id only; native exec tool ID is generated',
  'lateBackend':late,'fingerprintCounts':{label:len(d['hashBefore']) for label,d in reports.items()},'postSnapshotCleanupExitRows':{label:d['reviewedCleanupExitTailRows'] for label,d in reports.items()},'stdioExitReceipts':{label:d['stdioExitReceipts'] for label,d in reports.items()}})
contractFolder=raw/'cde-ownership-recorder-diag-01';contract=load(contractFolder/'report.json');artifact(contractFolder/'report.json')
assert contract['status']=='passed' and contract['sourceUnchanged'] and contract['hashBefore']==contract['hashAfter']
assert contract['actualAgentExecution'] is False and contract['nativeReceipts'] is False and len(contract['cases'])==9
value=lambda span,key: next((next(iter(a['value'].values())) for a in span['attributes'] if a['key']==key),None)
for case in contract['cases']:
 p=contractFolder/case['file'];assert sha(p)==case['sha256'];artifact(p);data=load(p)
 rows=data['trace']['resourceSpans'][0]['scopeSpans'][0]['spans'];assert len([r for r in rows if r['name']=='task.turn'])==3
 for spanId in [case['currentRootSpanId'],case['bRootSpanId']]:
  rootSpan=next(r for r in rows if r['spanId']==spanId)
  sdk=next(r for r in rows if r.get('parentSpanId')==spanId and r['name'].startswith('agent.sdk_turn.'))
  tools=[r for r in rows if r.get('parentSpanId')==sdk['spanId'] and r['name']=='agent.tool.observed'];assert len(tools)==1
  if case['expectedTruncation']:
   assert value(rootSpan,'cindy.recording_truncated') is True and value(tools[0],'cindy.recording_truncated') is True
  else:
   assert rootSpan['status']['code']==1 and value(tools[0],'cindy.recording_truncated') is None and value(tools[0],'task.unfinished') is None
 labels={o['label'] for o in data['operations']}
 assert {'late-A1-own-closed-turn','late-A1-through-current-identity','wrong-instance-through-current-identity','missing-generation','background','unknown-generation'}<=labels
result['recorderContracts']={'cases':9,'passed':9,'actualAgentExecution':False,'nativeReceipts':False,'sourceUnchanged':True,'intentionallyTruncatedCases':6}
result['denominators']={'engineProfiles':3,'sessions':6,'turns':9,'cancelAttempts':3,'nativeCancelledTerminals':3,'normalCompletedTerminals':6,'probeFailures':0,'identityReceipts':identities,'formalQuantitativeSamples':0}
result['reviewImplementationSha256']=sha(Path(__file__).resolve())
result['status']='verified-limited-boundaries'
(out/'review.json').write_text(json.dumps(result,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
print(json.dumps({'status':result['status'],'denominators':result['denominators'],'sha256':sha(out/'review.json')}))
