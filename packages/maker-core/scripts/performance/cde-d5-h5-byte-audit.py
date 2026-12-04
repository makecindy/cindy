# Read-only original H5/D5 byte-layer audit. Never accepts resource coverage or modifies original verdicts.
import hashlib,json,re,sys
from pathlib import Path
assert len(sys.argv)==3,'H5_BATCH NEW_OUTPUT'
batch,out=map(lambda p:Path(p).resolve(),sys.argv[1:]);out.mkdir()
sha=lambda b:hashlib.sha256(b).hexdigest()
load=lambda p:json.loads(p.read_text(encoding='utf-8'))
report={'purpose':'D5-byte-layer-cross-check-on-H5-functional-originals','profiles':[],'artifacts':[],'resourceEvidenceAccepted':None,'newNativeExecutions':0,'newModelRequests':0,'formalSamples':0}
def evidence(p):report['artifacts'].append({'path':str(p.relative_to(batch)),'sha256':sha(p.read_bytes())})
def strings(v,p='$',depth=0):
 if isinstance(v,str):
  yield p,v
  if depth<4 and v.lstrip().startswith(('{','[')):
   try:d=json.loads(v)
   except ValueError:d=None
   if isinstance(d,(list,dict)):yield from strings(d,p+'#json',depth+1)
 elif isinstance(v,list):
  for i,d in enumerate(v):yield from strings(d,p+'.'+str(i),depth)
 elif isinstance(v,dict):
  for k,d in v.items():yield from strings(d,p+'.'+k,depth)
for engine in ['codex','claude']:
 folder=batch/(engine+'-64k');d=load(folder/'report.json');h=load(folder/'h5-resources.json');v=load(folder/'verification.json')
 for f in ['report.json','h5-resources.json','verification.json','fixture-result.txt','stdio-events.jsonl']:evidence(folder/f)
 assert d['passed'] and d['cleanupSucceeded'] and d['nativeProcessesExited'] and d['hashBefore']==d['hashAfter']
 fixture=(folder/'fixture-result.txt').read_text(encoding='utf-8');fixtureSha=sha(fixture.encode());assert len(fixture.encode())==65536==d['fixture']['textBytes'] and fixtureSha==d['fixture']['textSha256']
 tool=next(s for s in d['samples'] if s['phase']=='tool');matches=[r for r in tool['events'] if r['type']=='tool_result_full' and r['data']['toolUseId']==tool['nativeToolUseId']];assert len(matches)==1
 text=matches[0]['data']['fullText'];assert len(text.encode())==tool['resultReceipt']['bytes'] and sha(text.encode())==tool['resultReceipt']['sha256']
 observed=[e for e in h['events'] if e['stage']=='tool-result' and e.get('fixtureTool')];assert len(observed)==1;o=observed[0]
 assert o['callId']==tool['callId'] and o['nativeToolUseId']==tool['nativeToolUseId'] and o['sessionInstanceId']==tool['instanceId'] and o['generation']==tool['generation'] and o['resultBytes']==len(text.encode())
 rows=[json.loads(l) for l in (folder/'stdio-events.jsonl').read_text(encoding='utf-8').splitlines() if l];writes=[r for r in rows if r['stage']=='tool-result-write-called'];assert len(writes)==1;sent=writes[0]
 assert sent['textBytes']==65536 and sent['textSha256']==fixtureSha and sent['callId']==tool['callId']
 framed=(json.dumps({'jsonrpc':'2.0','id':sent['rpcId'],'result':{'content':[{'type':'text','text':fixture}],'isError':False}},separators=(',',':'))+'\n').encode()
 assert len(framed)==sent['responseBytes'] and sha(framed)==sent['responseSha256']
 nxt=next(s for s in d['samples'] if s['phase']=='next');assert len(nxt['model'])==1;req=nxt['model'][0];p=folder/req['rawFile'];body=p.read_bytes();evidence(p);assert len(body)==req['bytes'] and sha(body)==req['sha256'];payload=json.loads(body)
 callId=tool['modelCallId'] if engine=='codex' else tool['callId']
 if engine=='codex':blocks=[b for b in payload['input'] if b.get('type')=='custom_tool_call_output' and b.get('call_id')==callId]
 else:blocks=[b for m in payload['messages'] if isinstance(m.get('content'),list) for b in m['content'] if isinstance(b,dict) and b.get('type')=='tool_result' and b.get('tool_use_id')==callId]
 assert len(blocks)==1;resultStrings=[(p,s) for p,s in strings(blocks[0]) if d['fixture']['marker'] in s];assert resultStrings
 nextRows=[{'path':p,'bytes':len(s.encode()),'sha256':sha(s.encode()),'fullFixtureVisible':fixture in s,'explicitTruncation':s.startswith('Warning: truncated output ('),'externalizedPreview':'<persisted-output>' in s and 'Output too large (' in s} for p,s in resultStrings]
 sidecar=None
 if engine=='claude':
  assert len(text.encode())<65536 and '<persisted-output>' in text and 'Output too large (' in text
  content=blocks[0]['content'];assert isinstance(content,str);match=re.search(r'Full output saved to: (.+)',content);assert match
  target=Path(match.group(1).strip()).resolve();target.relative_to((folder/'native-home').resolve());saved=target.read_bytes();parsed=json.loads(saved);assert parsed[0]['text']==fixture;evidence(target)
  sidecar={'path':str(target.relative_to(folder)),'serializedBytes':len(saved),'serializedSha256':sha(saved),'textBytes':65536,'textSha256':sha(parsed[0]['text'].encode()),'fullFixtureMatched':True}
  assert all(not r['fullFixtureVisible'] for r in nextRows) and any(r['externalizedPreview'] for r in nextRows)
 else:assert fixture==text and any(r['explicitTruncation'] and not r['fullFixtureVisible'] for r in nextRows)
 report['profiles'].append({'engine':engine,'callId':tool['callId'],'nativeToolUseId':tool['nativeToolUseId'],'sessionInstanceId':tool['instanceId'],'generation':tool['generation'],
  'fixture':{'textBytes':65536,'textSha256':fixtureSha},'stdio':{'pid':sent['pid'],'rpcId':sent['rpcId'],'textBytes':sent['textBytes'],'textSha256':sent['textSha256'],'responseBytes':sent['responseBytes'],'responseSha256':sent['responseSha256']},
  'normalizedLocalResult':{'bytes':len(text.encode()),'sha256':sha(text.encode())},'h5ObservedResultBytes':o['resultBytes'],'h5MatchesNormalizedResult':True,'rawFixtureAndNormalizedAreDistinctLayers':len(text.encode())!=65536,
  'nextRequestBytes':len(body),'nextRequestSha256':sha(body),'nextResultStrings':nextRows,'nativeSidecar':sidecar,
  'originalResourceVerdict':{'validFunctionalEvidence':v['validFunctionalEvidence'],'issues':v['issues'],'memoryPhaseCoverage':v['memoryPhaseCoverage'],'memoryPhaseIssues':v['memoryPhaseIssues'],'denominator':v['denominator']},
  'thisAuditAcceptsOnlyByteProvenance':True,'resourceEvidenceAccepted':None,'nativeHeap':None})
report['status']='byte-layers-verified-resource-verdict-unchanged';report['reviewerSha256']=sha(Path(__file__).read_bytes())
p=out/'audit.json';p.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps({'status':report['status'],'profiles':len(report['profiles']),'artifacts':len(report['artifacts']),'sha256':sha(p.read_bytes()),'resourceEvidenceAccepted':None}))
