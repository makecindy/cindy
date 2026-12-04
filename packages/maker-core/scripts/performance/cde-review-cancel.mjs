// Offline verification of cancellation receipts. No Agent, native process or benchmark is launched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cancellationReceipts } from "./cde-cancel-observation.mjs";
const root=process.cwd(),base=path.resolve(root,"../../outputs/cindy-performance-benchmark"),out=path.resolve(process.argv[2]??"");
assert(process.argv[2]&&path.relative(base,out)!==""&&!path.relative(base,out).startsWith(".."));
await mkdir(out);
const sha=b=>createHash("sha256").update(b).digest("hex");
const profiles=[
  ["codex-native","cde-cancel-codex-diag-01"],
  ["claude-native","cde-cancel-claude-diag-01"],
  ["pi-baseline-glue","cde-cancel-pi-diag-01"],
  ["pi-production-api-scope","cde-cancel-pi-scope-diag-01"],
];
const review={purpose:"independent-cancellation-receipt-review",newMeasurementsRun:0,formalQuantitativeSamples:0,
  profiles:[],denominators:{localStopAttempts:4,unexpectedProbeFailures:0,adapterApiErrors:0,
    sameGenerationNativeCancellationTerminals:0,matchedMcpCancellationNotifications:0,confirmedConnectionScopeDisposals:0,
    baselineStdioCancellationUnknown:0},unknownBoundaries:{nativeInterruptRpcId:null,notificationAck:null,
    originalRpcClientReadReceipt:null,internalContextReconstructionMs:null,postCancelNextTurnOwnership:null}};
for(const [variant,folder] of profiles){
  const directory=path.join(base,folder),reportFile=path.join(directory,"report.json"),bytes=await readFile(reportFile);
  const source=JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(source.hashBefore,source.hashAfter);assert(source.sourceUnchanged);
  assert(!source.probeError);assert.deepEqual(source.cleanupErrors,[]);assert(source.nativeProcessesExited);
  const b=source.toolBarrier;assert(b&&b.generation===1&&b.control.turnGeneration===1&&b.control.active);
  assert(b.control.activeToolCount>=1);
  assert(source.sessionAbort.calledAt>=b.observedAt);assert(source.adapterAbort.enteredAt>=source.sessionAbort.calledAt);
  assert(source.adapterAbort.error===null&&source.sessionAbort.error===null);
  assert(source.adapterAbort.returnPhase==="observation"&&source.sessionAbort.settlePhase==="observation");
  assert(source.sessionAbort.settledAt<source.observationEndedAt&&source.observationEndedAt<source.cleanupStartedAt);
  const stdioBytes=await readFile(path.join(directory,"stdio.jsonl"));
  const stdio=stdioBytes.toString("utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(stdio.slice(0,source.observationStdio.length),source.observationStdio);
  const held=source.observationStdio.filter(e=>e.stage==="tool_received_and_held"&&e.callId===source.callId);
  assert.equal(held.length,1);assert.equal(held[0].rpcId,b.stdioRpcId);assert.equal(held[0].pid,b.stdioPid);
  const uses=source.events.filter(e=>e.type==="tool_use"&&e.data.toolUseId===b.nativeToolUseId&&e.generation===b.generation);
  assert.equal(uses.length,1);assert.equal(uses[0].data.input.callId,source.callId);
  const terminals=source.events.filter(e=>["done","error"].includes(e.type)&&e.phase==="observation"&&e.generation===b.generation);
  assert.equal(terminals.length,1);
  const terminal=terminals[0],raw=source.rawEvents.find(e=>e.ordinal===terminal.rawObjectOrdinal);
  assert(raw&&raw.type===terminal.type&&raw.source===terminal.source);
  // Check literal native provenance independently before using the report helper.
  if(source.engine==="codex"){assert.equal(raw.data.cancelled,true);assert.equal(raw.data.raw.status,"interrupted");}
  else if(source.engine==="claude"){assert.equal(raw.data.terminal_reason,"aborted_tools");assert.equal(raw.data.subtype,"error_during_execution");}
  else assert.equal(raw.data.status,"cancelled");
  const derived=cancellationReceipts(source);
  assert(derived.identityValid&&derived.terminalRawObjectMatched&&derived.nativeExplicitCancellation===true);
  review.denominators.sameGenerationNativeCancellationTerminals++;
  if(variant.endsWith("native")){
    assert(derived.fixtureCancellation&&derived.originalToolRpcErrorWrite&&derived.endToEndCancellationConfirmed===true);
    const n=derived.fixtureCancellation;assert.equal(n.cancelTarget,b.stdioRpcId);assert.equal(n.pid,b.stdioPid);
    review.denominators.matchedMcpCancellationNotifications++;
  }else{
    const httpCall=source.http.find(h=>h.method==="tools/call"&&h.callId===source.callId);
    assert(httpCall);const notification=source.http.find(h=>h.method==="notifications/cancelled"&&h.cancelTarget===httpCall.rpcId&&h.phase==="observation");
    assert(notification&&notification.status===202);
    const host=source.host.find(h=>h.callId===source.callId);
    assert(host&&host.rpcId===httpCall.rpcId&&host.signalAbortPhase==="observation");
    assert.equal(derived.fixtureCancellation,null);assert.equal(derived.originalToolRpcErrorWrite,null);
    if(source.hostScopeSignal){
      assert.equal(source.stdioPidExitedBeforeCleanup,true);
      assert(source.observationStdio.some(e=>e.stage==="stdin_closed"&&e.pid===b.stdioPid&&e.phase==="observation"));
      assert(source.observationStdio.some(e=>e.stage==="process_exit"&&e.pid===b.stdioPid&&e.phase==="observation"));
      assert.equal(derived.declaredDisposalPathConfirmed,true);
      review.denominators.confirmedConnectionScopeDisposals++;
    }else{
      assert(!source.observationStdio.some(e=>e.stage==="diagnostic_cleanup_release"));
      assert(stdio.some(e=>e.stage==="diagnostic_cleanup_release"&&e.callId===source.callId&&e.phase==="cleanup"));
      assert.equal(derived.endToEndCancellationConfirmed,null);
      review.denominators.baselineStdioCancellationUnknown++;
    }
  }
  const rawToolResults=source.events.filter(e=>e.type==="tool_result_full"&&e.data.toolUseId===b.nativeToolUseId)
    .map(e=>({generation:e.generation,phase:e.phase,isError:typeof e.data.isError==="boolean"?e.data.isError:null,
      fullTextSha256:typeof e.data.fullText==="string"?sha(e.data.fullText):null}));
  review.profiles.push({variant,folder,reportSha256:sha(bytes),stdioSha256:sha(stdioBytes),
    sourceFingerprints:Object.keys(source.hashBefore).length,sourceUnchanged:true,
    cancellationCallActuallyEntered:true,adapterApiReturnedDuringObservation:true,
    nativeToolUseId:b.nativeToolUseId,stdioPid:b.stdioPid,stdioRpcId:b.stdioRpcId,generation:b.generation,
    rawTerminalObjectOrdinal:raw.ordinal,terminalType:raw.type,nativeTerminalStatus:raw.data.raw?.status??raw.data.status??null,
    sdkTerminalReason:raw.data.terminal_reason??null,reportedIsError:raw.data.is_error??null,
    originalCollectorClassification:source.validationStatus,derivedExplicitCancellationSource:derived.nativeCancellationSource,
    matchedMcpCancelNotification:!!derived.fixtureCancellation,originalToolRpcErrorWriteObserved:!!derived.originalToolRpcErrorWrite,
    connectionScopeDisposalConfirmed:derived.declaredDisposalPathConfirmed,
    rawToolResults,notificationAcknowledgement:null,clientOriginalRpcReadReceipt:null,
    singleSessionPerProfile:true,independentEventSessionInstanceFieldCaptured:false});
}
review.classificationSourceSha256=sha(await readFile(fileURLToPath(new URL("./cde-cancel-observation.mjs",import.meta.url))));
review.reviewSourceSha256=sha(await readFile(fileURLToPath(import.meta.url)));
const sdkTypes=fileURLToPath(new URL("./sdk.d.ts",import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
const types=await readFile(sdkTypes);assert(types.toString().includes("'aborted_tools'"));review.sdkPublicTypesSha256=sha(types);
await writeFile(path.join(out,"review.json"),JSON.stringify(review,null,2),{flag:"wx"});
console.log(JSON.stringify({report:path.join(out,"review.json"),sha256:sha(JSON.stringify(review,null,2)),denominators:review.denominators}));
