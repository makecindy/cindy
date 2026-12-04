// Report-only classification from explicit, scoped receipts. No event or product state is changed.
export function explicitCancellation(terminal){
  if(!terminal)return {value:null,source:null};
  const d=terminal.data??{};
  if(terminal.source==="claude-code" && d.terminal_reason==="aborted_tools")
    return {value:true,source:"Claude SDK result.terminal_reason=aborted_tools"};
  if(d.cancelled===true)return {value:true,source:"event.data.cancelled"};
  if(d.interrupted===true)return {value:true,source:"event.data.interrupted"};
  if(["cancelled","interrupted"].includes(d.status))return {value:true,source:"event.data.status"};
  if(["cancelled","interrupted"].includes(d.raw?.status))return {value:true,source:"event.data.raw.status"};
  return {value:null,source:null};
}
export function cancellationReceipts(report){
  const barrier=report.toolBarrier;
  const identityValid=!!barrier&&Number.isInteger(barrier.generation)&&barrier.generation>0
    &&typeof barrier.nativeToolUseId==="string"&&barrier.nativeToolUseId.length>0
    &&Number.isInteger(barrier.stdioPid)&&barrier.stdioPid>0
    &&["string","number"].includes(typeof barrier.stdioRpcId)
    &&report.events?.some(e=>e.type==="tool_use"&&e.phase==="observation"&&e.generation===barrier.generation
      &&e.data?.toolUseId===barrier.nativeToolUseId&&e.data?.input?.callId===report.callId);
  const terminal=identityValid?(report.events?.find(e=>["done","error"].includes(e.type)&&e.phase==="observation"
    &&e.generation===barrier?.generation&&e.turnScope!=="background")??null):null;
  const cancellation=explicitCancellation(terminal);
  const rawTerminal=terminal?.rawObjectOrdinal==null?null:report.rawEvents?.find(e=>e.ordinal===terminal.rawObjectOrdinal&&e.type===terminal.type)??null;
  const nativeCancellation=explicitCancellation(rawTerminal);
  const notification=identityValid?(report.observationStdio?.find(e=>e.stage==="cancel_notification_received"&&e.matched
    &&e.callId===report.callId&&e.cancelTarget===barrier?.stdioRpcId&&e.pid===barrier?.stdioPid&&e.phase==="observation")??null):null;
  const originalRpcError=identityValid?(report.observationStdio?.find(e=>e.stage==="cancelled_tool_error_write_called"
    &&e.rpcId===barrier?.stdioRpcId&&e.pid===barrier?.stdioPid&&e.callId===report.callId&&e.phase==="observation")??null):null;
  const returned=report.sessionAbort?.settlePhase==="observation"&&report.adapterAbort?.returnPhase==="observation";
  const hostSignal=report.host?.find(h=>h.callId===report.callId&&h.signalAbortPhase==="observation");
  const disposal=identityValid&&report.hostScopeSignal===true&&!!hostSignal&&report.stdioPidExitedBeforeCleanup===true;
  return {identityValid:!!identityValid,terminal,explicitTaskCancellation:cancellation.value,explicitCancellationSource:cancellation.source,
    rawTerminalObjectReceipt:rawTerminal,terminalRawObjectMatched:!!rawTerminal,
    nativeExplicitCancellation:nativeCancellation.value,nativeCancellationSource:nativeCancellation.source,
    fixtureCancellation:notification,originalToolRpcErrorWrite:originalRpcError,
    // Notification is one-way. write-called is not proof the client consumed its reply.
    notificationAcknowledgement:null,clientResponseReadAt:null,
    transportDisposalConfirmed:disposal?true:null,
    endToEndCancellationConfirmed:returned&&cancellation.value===true&&nativeCancellation.value===true&&notification&&originalRpcError?true:null,
    declaredDisposalPathConfirmed:returned&&cancellation.value===true&&nativeCancellation.value===true&&disposal?true:null};
}
