// Offline scoped receipt interpretation. No clocks, request sequences, SDK groups or host acceptance are promoted to native acceptance.
export function inspectDesktopInputSpans(spans,engine){
 const roots=spans.filter(s=>s.name==='task.turn');
 const result={root:null,localInputConversion:null,hostOnAccepted:null,sdkGrouping:null,sdkInputAcceptance:null,sessionInstanceId:null,sessionTurnGeneration:null,
  configuredModelIsActualResponseModel:false,actualResponseModel:null,conversionToSdkAcceptedMs:null,conversionToFirstRequestMs:null,reconstructionMs:null,reasons:[]};
 if(roots.length!==1){result.reasons.push('root-not-unique');return result;}
 const root=roots[0];result.root={traceId:root.traceId,spanId:root.spanId};
 const children=spans.filter(s=>s.traceId===root.traceId&&s.parentSpanId===root.spanId);
 function select(name){const rows=children.filter(s=>s.name===name);if(rows.length!==1){result.reasons.push(name+':missing-or-duplicate');return null;}
  const s=rows[0];let start,end;try{start=BigInt(s.startTimeUnixNano);end=BigInt(s.endTimeUnixNano);}catch{result.reasons.push(name+':invalid-time');return null;}
  if(end<start){result.reasons.push(name+':negative-time');return null;}
  const truncated=s.attributes?.some(a=>a.key==='cindy.recording_truncated'&&a.value?.boolValue===true);
  if(truncated){result.reasons.push(name+':truncated');return null;}
  return {name,traceId:s.traceId,spanId:s.spanId,parentSpanId:s.parentSpanId,startNs:String(start),endNs:String(end),durationMs:Number(end-start)/1e6,statusCode:s.status?.code??0,clock:'Main local OTel interval'};
 }
 result.localInputConversion=select('task.local_input_conversion');result.hostOnAccepted=select('task.prepare.input_acceptance');result.sdkGrouping=select('agent.sdk_turn.'+engine);
 result.hostAcceptanceEndsBeforeConversion=!!(result.hostOnAccepted&&result.localInputConversion&&BigInt(result.hostOnAccepted.endNs)<=BigInt(result.localInputConversion.startNs));
 result.sdkGroupingStartsBeforeConversion=!!(result.sdkGrouping&&result.localInputConversion&&BigInt(result.sdkGrouping.startNs)<=BigInt(result.localInputConversion.startNs));
 result.nativeAcceptanceReceiptSpanCount=children.filter(s=>s.name==='task.native_input.accepted').length;
 result.reasons.push('host-onAccepted-is-before-conversion-not-SDK-acceptance','sdk-turn-is-dispatch-group-not-SDK-acceptance','no-direct-scoped-native-acceptance-in-audited-schema');
 return result;
}
export function inspectDesktopInputRequests(receipts,row){
 const scoped=receipts.filter(r=>r.engine===row.engine&&r.windowAttemptId===row.attemptId);
 const primary=scoped.filter(r=>r.scope==='primary'&&r.attemptId===row.attemptId);
 const ids=primary.map(r=>r.requestId),valid=primary.every(r=>typeof r.requestId==='string'&&r.requestId&&Number.isFinite(r.receivedAtMs))&&new Set(ids).size===ids.length;
 const first=valid&&primary.length?[...primary].sort((a,b)=>a.receivedAtMs-b.receivedAtMs)[0]:null;
 return {onlinePrimaryCount:primary.length,onlineOtherCount:scoped.filter(r=>r.scope==='other').length,windowRequestCount:scoped.length,
  onlineRequestIds:primary.map(r=>r.requestId),firstObservedPrimary:first?{requestId:first.requestId,receivedAtMs:first.receivedAtMs,status:first.status,
    source:'fixture server receive; driver monotonic clock; original online scope unchanged'}:null,
  firstPrimaryClientFetchStart:null,firstActualNativeRequest:null,conversionToRequestMs:null,clockJoinValidated:false,
  reason:primary.length&&!valid?'invalid-or-duplicate-primary-receipt':primary.length?'original-fixture-primary-identity-only':'no-online-primary-receipt'};
}

export function isRecordedNativeUser(entry,engine,attemptId){
 const expected=engine==='codex'?'response_item':engine==='pi'?'message':'user';
 if(entry?.type!==expected)return false;
 const message=engine==='codex'?entry.payload:entry.message;
 return message?.role==='user'&&typeof attemptId==='string'&&attemptId.length>0&&JSON.stringify(message.content??null).includes(attemptId);
}
