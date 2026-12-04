# Independent byte-pinned review of process-cold resume. No process/model is started here.
import hashlib,json,re,sys
from pathlib import Path
assert len(sys.argv)==3,'RAW_ROOT NEW_OUTPUT'
raw,out=map(lambda p:Path(p).resolve(),sys.argv[1:]);out.mkdir()
sha=lambda b:hashlib.sha256(b).hexdigest()
load=lambda p:json.loads(p.read_text(encoding='utf-8'))
review={'purpose':'independent-D5-process-cold-resume-review','profiles':[],'artifacts':[], 'newNativeExecutions':0,'newModelRequests':0,'formalSamples':0,
 'unknown':{'physicalDiskReadSyscall':None,'physicalCacheCold':None,'internalHistoryRestoreMs':None,'messageProjectionMs':None,'E3ReconstructionMs':None,'fsync':None}}
def artifact(p):
 review['artifacts'].append({'path':str(p.relative_to(raw)),'sha256':sha(p.read_bytes())})
def strings(v,p='$',depth=0):
 if isinstance(v,str):
  yield p,v
  if depth<4 and v.lstrip().startswith(('{','[')):
   try:d=json.loads(v)
   except (ValueError,TypeError):d=None
   if isinstance(d,(dict,list)):yield from strings(d,p+'#json',depth+1)
 elif isinstance(v,list):
  for i,x in enumerate(v):yield from strings(x,p+'.'+str(i),depth)
 elif isinstance(v,dict):
  for k,x in v.items():yield from strings(x,p+'.'+k,depth)
def observation(v,text,marker):
 rows=[]
 for p,s in strings(v):
  if marker in s:rows.append({'path':p,'bytes':len(s.encode()),'sha256':sha(s.encode()),'fullResult':text in s,
   'explicitTruncation':s.startswith('Warning: truncated output (') or bool(re.search(r'\d+ (?:chars|tokens) truncated',s)),
   'externalizedPreview':'<persisted-output>' in s and 'Output too large (' in s})
 return {'markerVisible':bool(rows),'fullResultVisible':any(r['fullResult'] for r in rows),'truncated':any(r['explicitTruncation'] for r in rows),'externalized':any(r['externalizedPreview'] for r in rows),'strings':rows}
for engine in ['codex','claude']:
 for size,label in [(4096,'4k'),(65536,'64k')]:
  folder=raw/f'cde-d5-cold-{engine}-{label}-diag-01';driver=load(folder/'report.json');artifact(folder/'report.json')
  assert driver['passed'] and not driver.get('error') and driver['formalSamples']==0 and driver['providerUsage'] is None
  assert driver['physicalDiskCacheEviction'] is False and driver['directDiskSyscallObservation'] is False
  assert len(driver['phases'])==2;first,second=driver['phases']
  assert first['phase']=='seed' and second['phase']=='resume' and second['startedAt']>first['closedAt']
  assert first['observerExited'] and second['observerExited'] and first['observerPid']!=second['observerPid']
  assert first['nativeHandleId']==second['nativeHandleId'] and not (set(first['nativePids'])&set(second['nativePids']))
  workers={}
  for d in driver['phases']:
   phase=d['phase'];p=folder/d['report']['path'];assert sha(p.read_bytes())==d['report']['sha256'];artifact(p);w=load(p);workers[phase]=w
   assert w['observerPid']==d['observerPid'] and w['nativeHandleId']==d['nativeHandleId'] and w['phase']==phase
   assert w['passed'] and w['cleanupSucceeded'] and w['nativeProcessesExited'] and w['stdioProcessesExited']
   assert w['hashBefore']==w['hashAfter'] and w['physicalDiskCacheFlushed'] is False
   assert all(p['unregistered'] for p in w['processes']) and all(p['absent'] for p in w['stdioExitChecks'])
   assert len(w['samples'])==1;sample=w['samples'][0];terminal=sample['terminal']
   assert terminal['type']=='done' and terminal['sessionTurnGeneration']==1
   assert terminal['data'].get('is_error') is not True and terminal['data'].get('cancelled') is not True and terminal['data'].get('raw',{}).get('status') not in ['failed','interrupted']
   assert terminal['sessionInstanceId']==f'cde-native-d5-cold-instance-{phase}-{engine}'
  seed,resume=workers['seed'],workers['resume'];assert seed['hashBefore']==resume['hashBefore'],'Source drift between seed and resume'
  oldPids={p['pid'] for p in seed['processes']}|{p['pid'] for p in seed['stdioExitChecks']}
  assert oldPids=={p['pid'] for p in driver['preResumeExitChecks']} and all(p['absent'] for p in driver['preResumeExitChecks'])
  same=resume['sameNativeSession'];assert same['requested']==same['restored']==seed['nativeHandleId']
  assert same['seedInstance']!=same['resumeInstance'] and same['seedGeneration']==same['resumeGeneration']==1 and same['requireNativeResume'] is True
  assert resume['openInvocation']['requestedResumeId']==seed['nativeHandleId'] and resume['openInvocation']['requireNativeResume'] is True
  fixture=folder/'fixture-result.txt';text=fixture.read_text(encoding='utf-8');artifact(fixture);marker=seed['fixture']['marker']
  assert len(text.encode())==size and sha(text.encode())==seed['fixture']['textSha256']==resume['fixture']['textSha256']
  assert marker not in resume['sentUserMessage'] and text not in resume['sentUserMessage']
  assert resume['sentUserMessage']==f'CDE_D5_COLD_RESUME_INPUT_{engine}_{size}: continue this resumed session without calling tools.'
  seedSample=seed['samples'][0];resumeSample=resume['samples'][0]
  assert not any(e['type']=='tool_use' for e in resumeSample['events'])
  toolId=seedSample['nativeToolUseId'];callId=seedSample['modelCallId'] if engine=='codex' else seedSample['callId']
  stdio={}
  for phase in ['seed','resume']:
   p=folder/phase/'stdio-events.jsonl'
   if p.exists():artifact(p);stdio[phase]=[json.loads(l) for l in p.read_text(encoding='utf-8').splitlines() if l]
   else:stdio[phase]=[]
  writes=[r for r in stdio['seed'] if r['stage']=='tool-result-write-called'];assert len(writes)==1
  assert not [r for r in stdio['resume'] if r['stage']=='tool-result-write-called']
  w=writes[0];assert w['textBytes']==size and w['textSha256']==sha(text.encode()) and w['callId']==seedSample['callId']
  encoded=(json.dumps({'jsonrpc':'2.0','id':w['rpcId'],'result':{'content':[{'type':'text','text':text}],'isError':False}},separators=(',',':'))+'\n').encode()
  assert len(encoded)==w['responseBytes'] and sha(encoded)==w['responseSha256']
  requests=[]
  for phase,w in workers.items():
   for row in w['samples'][0]['model']:
    p=folder/phase/row['rawFile'];body=p.read_bytes();artifact(p);assert len(body)==row['bytes'] and sha(body)==row['sha256']
    requests.append({'phase':phase,'file':phase+'/'+row['rawFile'],'bytes':len(body),'sha256':sha(body),'payload':json.loads(body)})
  cold=[r for r in requests if r['phase']=='resume'];assert len(cold)==1;payload=cold[0]['payload']
  assert any(resume['sentUserMessage'] in s for _,s in strings(payload))
  if engine=='codex':blocks=[b for b in payload['input'] if b.get('type')=='custom_tool_call_output' and b.get('call_id')==callId]
  else:blocks=[b for m in payload['messages'] if isinstance(m.get('content'),list) for b in m['content'] if isinstance(b,dict) and b.get('type')=='tool_result' and b.get('tool_use_id')==callId]
  assert len(blocks)==1;seen=observation(blocks[0],text,marker);assert seen['markerVisible']
  if size==4096:assert seen['fullResultVisible']
  elif engine=='codex':assert seen['truncated']
  else:assert seen['externalized']
  snapshots={}
  for phase,w in workers.items():
   snapshots[phase]={}
   for snap in w['snapshots']:
    files={}
    for f in snap['files']:
     p=folder/phase/f['copy'];body=p.read_bytes();artifact(p);assert len(body)==f['bytes'] and sha(body)==f['sha256']
     entries=[json.loads(l) for l in body.decode().splitlines() if l]
     files[f['path']]={'copy':phase+'/'+f['copy'],'body':body,'bytes':len(body),'sha256':sha(body),'result':observation(entries,text,marker)}
    snapshots[phase][snap['label']]=files
  candidates=[name for name,f in snapshots['seed']['after-close'].items() if f['result']['markerVisible'] and seed['nativeHandleId'] in name]
  assert len(candidates)==1;nativePath=candidates[0]
  seedClosed=snapshots['seed']['after-close'][nativePath];before=snapshots['resume']['before-open'][nativePath];after=snapshots['resume']['after-close'][nativePath]
  assert seedClosed['body']==before['body'],'Persisted history changed between closed seed and fresh resume before-open'
  assert after['body'].startswith(before['body']) and after['bytes']>before['bytes'],'Resume was not append-only'
  saved=None
  if engine=='claude' and size==65536:
   content=blocks[0]['content'];assert isinstance(content,str);match=re.search(r'Full output saved to: (.+)',content);assert match
   target=Path(match.group(1).strip()).resolve();target.relative_to((folder/'native-home').resolve())
   body=target.read_bytes();parsed=json.loads(body);assert parsed[0]['text']==text
   copy=out/'claude-64k-native-saved-result.json';copy.write_bytes(body);saved={'copy':copy.name,'bytes':len(body),'sha256':sha(body),'textSha256':sha(text.encode())}
  pairs=[]
  for phase,w in workers.items():
   pending={}
   for e in w['stages']:
    if not e.get('outcome'):continue
    key=(e['generation'],e['stage'])
    if e['outcome']=='start':assert key not in pending;pending[key]=e['at']
    else:
     start=pending.pop(key);assert e['at']>=start;pairs.append({'phase':phase,'generation':e['generation'],'stage':e['stage'],'startAt':start,'endAt':e['at'],'durationMs':e['at']-start,'scope':'direct local-input callback only; not native disk restore'})
   assert not pending
  for r in requests:r.pop('payload')
  review['profiles'].append({'engine':engine,'fixtureBytes':size,'fixtureSha256':sha(text.encode()),'seedNodePid':first['observerPid'],'resumeNodePid':second['observerPid'],
   'seedNativePids':first['nativePids'],'resumeNativePids':second['nativePids'],'nativeSessionId':seed['nativeHandleId'],'seedInstance':same['seedInstance'],'resumeInstance':same['resumeInstance'],
   'seedGeneration':1,'resumeGeneration':1,'nativeToolUseId':toolId,'modelCallId':callId,'stdioPid':writes[0]['pid'],'stdioRpcId':writes[0]['rpcId'],
   'closedDiskSnapshot':{'bytes':before['bytes'],'sha256':before['sha256'],'seedCopy':seedClosed['copy'],'resumeCopy':before['copy'],'identical':True},
   'postResumeSnapshot':{'bytes':after['bytes'],'sha256':after['sha256'],'addedBytes':after['bytes']-before['bytes'],'prefixMatched':True,'copy':after['copy']},
   'sourceGuardCountPerWorker':len(seed['hashBefore']),'sameSourceAcrossBothWorkers':True,'resumeRequest':cold[0],'resumedToolResult':seen,'savedOutput':saved,'directInputCallbacks':pairs,
   'processColdNativeResumeConfirmed':True,'operatingSystemCacheColdProved':False,'internalReconstructionMs':None})
review['denominators']={'profiles':4,'seedNodes':4,'resumeNodes':4,'seedNativeSessions':4,'sameIdNativeResumes':4,'seedToolCalls':4,'resumeToolCalls':0,'completedProductTurns':8,
 'resumeRequestsWithHistoricalResult':4,'fullResultsVisible':2,'explicitTruncations':1,'externalizedPreviews':1,'unexpectedFailures':0,'formalSamples':0}
review['status']='verified-process-cold-resume-with-limited-boundaries';review['reviewerSha256']=sha(Path(__file__).read_bytes())
p=out/'review.json';p.write_text(json.dumps(review,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'status':review['status'],'reviewSha256':sha(p.read_bytes()),'artifacts':len(review['artifacts']),'denominators':review['denominators']}))
