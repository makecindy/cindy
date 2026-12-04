// Report contract: actual explicit fields only, no inferred cancellation from errors or deadlines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { explicitCancellation, cancellationReceipts } from "./cde-cancel-observation.mjs";
function sample(){
  const terminal={type:"done",source:"codex",generation:1,phase:"observation",rawObjectOrdinal:2,
    data:{cancelled:true,raw:{status:"interrupted"}}};
  return {callId:"call",toolBarrier:{generation:1,stdioPid:55,stdioRpcId:3,nativeToolUseId:"native"},
    sessionAbort:{settlePhase:"observation"},adapterAbort:{returnPhase:"observation"},
    events:[{type:"tool_use",generation:1,phase:"observation",data:{toolUseId:"native",input:{callId:"call"}}},terminal],
    rawEvents:[{...terminal,generation:null,ordinal:2}],
    observationStdio:[
      {stage:"cancel_notification_received",matched:true,callId:"call",cancelTarget:3,pid:55,phase:"observation"},
      {stage:"cancelled_tool_error_write_called",rpcId:3,callId:"call",pid:55,phase:"observation"},
    ]};
}
test("explicit SDK aborted_tools reason is cancellation provenance, generic error or timeout is not",()=>{
  assert.equal(explicitCancellation({source:"claude-code",data:{terminal_reason:"aborted_tools",is_error:true}}).value,true);
  for(const data of [{is_error:true,subtype:"error_during_execution"},{terminal_reason:"api_error"},{error:"cancel timeout"}])
    assert.equal(explicitCancellation({source:"claude-code",data}).value,null);
  assert.equal(explicitCancellation({source:"unknown",data:{terminal_reason:"aborted_tools"}}).value,null);
});
test("same-generation native terminal object and same-PID RPC cancellation are all required",()=>{
  const report=sample(),result=cancellationReceipts(report);
  assert.equal(result.endToEndCancellationConfirmed,true);assert.equal(result.terminalRawObjectMatched,true);
  assert.equal(result.notificationAcknowledgement,null);assert.equal(result.clientResponseReadAt,null);
});
for(const mode of ["stale","missing-native","wrong-rpc","cleanup","missing-barrier"]){
  test("keeps missing or ambiguous stage unknown: "+mode,()=>{
    const report=sample();
    if(mode==="stale")report.events[1].generation=2;
    if(mode==="missing-native")report.rawEvents=[];
    if(mode==="wrong-rpc")report.observationStdio[0].cancelTarget=4;
    if(mode==="cleanup")for(const event of report.observationStdio)event.phase="cleanup";
    if(mode==="missing-barrier")delete report.toolBarrier;
    assert.equal(cancellationReceipts(report).endToEndCancellationConfirmed,null);
  });
}
test("connection-scope disposal is distinct from an MCP notification/reply acknowledgement",()=>{
  const report=sample();report.observationStdio=[];report.hostScopeSignal=true;report.stdioPidExitedBeforeCleanup=true;
  report.host=[{callId:"call",signalAbortPhase:"observation"}];
  const result=cancellationReceipts(report);
  assert.equal(result.declaredDisposalPathConfirmed,true);assert.equal(result.endToEndCancellationConfirmed,null);
  assert.equal(result.fixtureCancellation,null);assert.equal(result.originalToolRpcErrorWrite,null);
});
