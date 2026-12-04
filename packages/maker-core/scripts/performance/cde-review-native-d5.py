# Independent D5 literal byte/identity/append audit. Reclassifies marker-bearing result strings only; no new model requests.
import hashlib,json,re,sys
from pathlib import Path
assert len(sys.argv)==3,'RAW_ROOT NEW_OUTPUT'
raw,out=map(lambda p:Path(p).resolve(),sys.argv[1:]);out.mkdir()
sha=lambda b:hashlib.sha256(b).hexdigest()
load=lambda p:json.loads(p.read_text(encoding='utf-8'))
review={'purpose':'independent-native-D5-functional-review','newAgentExecutions':0,'newModelRequests':0,'formalSamples':0,'profiles':[],'artifacts':[],'unknown':{'internalReconstructionMs':None,'historyRestoreMs':None,'messageProjectionMs':None,'fsync':None,'diskReadProof':None}}
def artifact(p):review['artifacts'].append({'path':str(p.relative_to(raw)),'sha256':sha(p.read_bytes())})
def strings(v,p='$',decodedDepth=0):
 if isinstance(v,str):
  yield p,v
  if decodedDepth<4 and v.lstrip().startswith(('{','[')):
   try:decoded=json.loads(v)
   except (ValueError,TypeError):decoded=None
   if isinstance(decoded,(dict,list)):yield from strings(decoded,p+'#json',decodedDepth+1)
 elif isinstance(v,list):
  for i,x in enumerate(v):yield from strings(x,p+'.'+str(i),decodedDepth)
 elif isinstance(v,dict):
  for k,x in v.items():yield from strings(x,p+'.'+k,decodedDepth)
def observe(v,text,marker):
 rows=[]
 for p,s in strings(v):
  if marker not in s:continue
  rows.append({'path':p,'bytes':len(s.encode()),'sha256':sha(s.encode()),'fullFixtureVisible':text in s,
   'explicitTruncation':s.startswith('Warning: truncated output (') or bool(re.search(r'\d+ (?:chars|tokens) truncated',s)),
   'externalizedPreview':'<persisted-output>' in s and 'Output too large (' in s})
 return {'fullFixtureVisible':any(r['fullFixtureVisible'] for r in rows),'markerVisible':bool(rows),'explicitTruncation':any(r['explicitTruncation'] for r in rows),'externalizedPreview':any(r['externalizedPreview'] for r in rows),'strings':rows}
for engine,number,size,suffix in [('codex','02',65536,''),('claude','01',65536,''),('codex','01',4096,'-4k'),('claude','01',4096,'-4k')]:
 folder=raw/f'cde-native-d5-{engine}{suffix}-diag-{number}';p=folder/'report.json';r=load(p);artifact(p)
 assert r['passed'] and r['cleanupSucceeded'] and r['nativeProcessesExited'] and r['hashBefore']==r['hashAfter']
 assert len(r['samples'])==2 and r['providerUsage'] is None and r['quantitativeValidation']=='not-run'
 text=(folder/'fixture-result.txt').read_text(encoding='utf-8');artifact(folder/'fixture-result.txt');marker=r['fixture']['marker']
 assert len(text.encode())==size and sha(text.encode())==r['fixture']['textSha256']
 stdio=folder/'stdio-events.jsonl';artifact(stdio);rows=[json.loads(l) for l in stdio.read_text(encoding='utf-8').splitlines() if l]
 writes=[e for e in rows if e['stage']=='tool-result-write-called'];assert len(writes)==1;w=writes[0]
 assert w['textBytes']==size and w['textSha256']==sha(text.encode()) and w['callId']==r['samples'][0]['callId']
 response={'jsonrpc':'2.0','id':w['rpcId'],'result':{'content':[{'type':'text','text':text}],'isError':False}}
 wire=(json.dumps(response,separators=(',',':'))+'\n').encode();assert len(wire)==w['responseBytes'] and sha(wire)==w['responseSha256']
 tool,nextTurn=r['samples'];assert tool['instanceId']==r['sameSession']['instanceId'];assert tool['generation']==1
 assert nextTurn['terminal']['sessionInstanceId']==tool['instanceId'] and nextTurn['terminal']['sessionTurnGeneration']==2
 for sample in r['samples']:
  e=sample['terminal'];assert e['type']=='done' and e['data'].get('is_error') is not True and e['data'].get('cancelled') is not True and e['data'].get('raw',{}).get('status') not in ['interrupted','failed']
 uses=[e for e in tool['events'] if e['type']=='tool_use' and e['data'].get('input',{}).get('callId')==w['callId']];assert len(uses)==1 and uses[0]['data']['toolUseId']==tool['nativeToolUseId']
 assert uses[0]['generation']==1 and uses[0]['sessionInstanceId']==tool['instanceId']
 results=[e for e in tool['events'] if e['type']=='tool_result_full' and e['data']['toolUseId']==tool['nativeToolUseId']];assert len(results)==1
 local=observe(results[0]['data'],text,marker)
 requests=[]
 for sample in r['samples']:
  for row in sample['model']:
   p=folder/row['rawFile'];data=p.read_bytes();artifact(p);assert len(data)==row['bytes'] and sha(data)==row['sha256']
   requests.append({'file':row['rawFile'],'phase':sample['phase'],'bytes':len(data),'sha256':sha(data),'result':observe(json.loads(data),text,marker)})
 nextRequest=[v for v in requests if v['phase']=='next'];assert len(nextRequest)==1;seen=nextRequest[0]['result'];assert seen['markerVisible']
 # Match the historical tool result's native call ID, not a marker that happens to occur in prompts.
 payload=load(folder/nextRequest[0]['file']);callId=tool.get('modelCallId') if engine=='codex' else tool['callId']
 if engine=='codex':blocks=[b for b in payload['input'] if b.get('type')=='custom_tool_call_output' and b.get('call_id')==callId]
 else:blocks=[b for m in payload['messages'] for b in m.get('content',[]) if isinstance(b,dict) and b.get('type')=='tool_result' and b.get('tool_use_id')==callId] if all(not isinstance(m.get('content'),str) for m in payload['messages']) else []
 if engine=='claude':
  blocks=[]
  for m in payload['messages']:
   if isinstance(m.get('content'),list):blocks += [b for b in m['content'] if isinstance(b,dict) and b.get('type')=='tool_result' and b.get('tool_use_id')==callId]
 assert len(blocks)==1;scoped=observe(blocks[0],text,marker);assert scoped['markerVisible']
 if size==4096:assert scoped['fullFixtureVisible'] and local['fullFixtureVisible']
 elif engine=='codex':assert scoped['explicitTruncation'] and not scoped['fullFixtureVisible'] and local['fullFixtureVisible']
 else:assert scoped['externalizedPreview'] and not scoped['fullFixtureVisible']
 snapshots={};appends=[]
 for snap in r['snapshots']:
  snapshot={}
  for f in snap['files']:
   p=folder/f['copy'];data=p.read_bytes();artifact(p);assert len(data)==f['bytes'] and sha(data)==f['sha256'];records=[json.loads(l) for l in data.decode().splitlines() if l]
   snapshot[f['path']]={'copy':f['copy'],'bytes':len(data),'sha256':sha(data),'result':observe(records,text,marker),'data':data}
  snapshots[snap['label']]=snapshot
 previous={}
 for label in ['before-tool','after-tool-turn','after-next-turn','after-close']:
  current=snapshots[label]
  for name,f in current.items():
   before=previous.get(name);old=before['data'] if before else b'';assert f['data'].startswith(old),'Not an append-only snapshot: '+name
   appends.append({'phase':label,'nativePath':name,'bytesBefore':len(old),'bytesAfter':f['bytes'],'addedBytes':f['bytes']-len(old),'prefixMatched':True,'sourceCopy':f['copy'],'result':f['result']})
  previous=current
 transcript=[name for name,f in snapshots['after-tool-turn'].items() if f['result']['markerVisible']];assert len(transcript)==1
 nativePath=transcript[0];assert r['sameSession']['nativeHandleId'] in nativePath;file1=snapshots['after-tool-turn'][nativePath];file2=snapshots['after-next-turn'][nativePath]
 assert file2['bytes']>file1['bytes'] and file2['data'].startswith(file1['data'])
 saved=None
 if engine=='claude' and size==65536:
  assert file1['result']['fullFixtureVisible']
  content=blocks[0]['content'];assert isinstance(content,str)
  match=re.search(r'Full output saved to: (.+)',content);assert match
  target=Path(match.group(1).strip()).resolve();home=(folder/'native-home').resolve();target.relative_to(home) # ValueError rejects any saved-output path outside this isolated home
  body=target.read_bytes();parsed=json.loads(body);assert parsed[0]['text']==text
  copy=out/'claude-native-saved-tool-result.json';copy.write_bytes(body)
  saved={'pathRelativeToProfile':str(target.relative_to(folder)),'copy':copy.name,'bytes':len(body),'sha256':sha(body),'textSha256':sha(parsed[0]['text'].encode()),'fullResultVerified':True}
 preparation=[]
 for generation in [1,2]:
  pending={}
  for e in r['stages']:
   if e.get('generation')!=generation or e.get('outcome') is None:continue
   if e['outcome']=='start':assert e['stage'] not in pending;pending[e['stage']]=e['at']
   else:
    assert e['stage'] in pending;start=pending.pop(e['stage']);assert e['at']>=start
    preparation.append({'generation':generation,'stage':e['stage'],'startAt':start,'endAt':e['at'],'durationMs':e['at']-start,'outcome':e['outcome'],'source':'paired Session lifecycle callbacks; functional-only, not a benchmark','internalRestore':False})
  assert not pending
 corrected='full-result-next-request' if size==4096 else 'explicit-native-truncation-next-request' if engine=='codex' else 'native-externalized-preview-next-request'
 review['profiles'].append({'engine':engine,'nativeSessionId':r['sameSession']['nativeHandleId'],'sessionInstanceId':tool['instanceId'],'toolGeneration':1,'nextGeneration':2,
  'fixtureBytes':size,'fixtureSha256':sha(text.encode()),'stdioResponseBytes':w['responseBytes'],'stdioResponseSha256':w['responseSha256'],'stdioPid':w['pid'],'stdioRpcId':w['rpcId'],
  'nativeToolUseId':tool['nativeToolUseId'],'modelCallId':callId,'normalizedResult':local,'nextRequest':nextRequest[0],'scopedNextToolResult':scoped,
  'transcriptPath':nativePath,'transcriptBytesAfterTool':file1['bytes'],'transcriptBytesAfterNext':file2['bytes'],'transcriptAddedBytes':file2['bytes']-file1['bytes'],'transcriptResult':file1['result'],
  'appendReceipts':appends,'savedOutput':saved,'directPreparationCallbacks':preparation,'observedStatus':corrected,'originalCollectorStatus':r['validationStatus'],
  'collectorClassificationCorrection':'Codex 4KiB nested JSON source is decoded independently; old partial-marker label does not mean truncation. Original report retained.' if size==4096 and engine=='codex' else None if size==4096 else 'Original broad string matcher counted unrelated descriptions; scoped native output distinguishes truncation and externalized preview. Original reports not overwritten.',
  'fingerprintCount':len(r['hashBefore']),'sourceUnchangedAtCollection':True,'diskReloadOrProcessResumeExecuted':False,'nativeProcessesExited':True})
review['denominators']={'engineProfiles':4,'nativeSessions':4,'productTurns':8,'toolCalls':4,'nextRequestsWithResultMarker':4,'nextRequestsWithFullResult':2,'explicitNativeTruncations':1,'externalizedPreviews':1,'processFailures':0,'formalSamples':0,
 'preNativeConstructionFailures':1}
review['preNativeConstructionFailure']='codex-diag-01: payload construction assertion 65535 vs65536 before Vite/native/model startup; empty generated directory retained'
review['status']='verified-limited-native-D5-boundaries';review['reviewerSha256']=sha(Path(__file__).read_bytes())
p=out/'review.json';p.write_text(json.dumps(review,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'status':review['status'],'reviewSha256':sha(p.read_bytes()),'denominators':review['denominators'],'artifacts':len(review['artifacts'])}))
