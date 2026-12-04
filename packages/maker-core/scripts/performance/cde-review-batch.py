"""Independent, offline C/D/E evidence review. No benchmark or Agent is launched."""
import collections
import hashlib
import json
import math
import pathlib
import statistics
import sys

ROOT = pathlib.Path(__file__).resolve().parents[4]
base = pathlib.Path(sys.argv[1]).resolve()
out = pathlib.Path(sys.argv[2]).resolve()
base.relative_to((ROOT / "../../outputs/cindy-performance-benchmark").resolve())
out.relative_to((ROOT / "../../outputs/cindy-performance-benchmark").resolve())
out.mkdir()  # Never overwrite existing review output.
def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))
def sha(p):
    h = hashlib.sha256()
    with p.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()
def same(a, b):
    assert a == b, (a, b)
def verify_claude_tool_outcomes(samples, spans):
    fixture = "mcp__cde_fixture__fixture"
    def by_start(span):
        return int(span["startTimeUnixNano"])
    def children(parent, name):
        return sorted((s for s in spans if s["name"] == name and s["traceId"] == parent["traceId"]
                       and s.get("parentSpanId") == parent["spanId"]), key=by_start)
    turns = sorted((s for s in spans if s["name"] == "task.turn"), key=by_start)
    same([s["scenario"] for s in samples], ["success", "failure"])
    same(len(turns), 2)
    assert turns[0]["traceId"] != turns[1]["traceId"]
    assert int(turns[0]["endTimeUnixNano"]) <= by_start(turns[1])
    total = 0
    for generation, (sample, turn) in enumerate(zip(samples, turns), 1):
        call_id, scenario = sample["callId"], sample["scenario"]
        expected, codes = [], []
        if sample.get("discoveryIssued"):
            expected.append(("ToolSearch", call_id + "-discover", {"query": "select:" + fixture}))
            codes.append(1)
        expected.append((fixture, call_id, {"callId": call_id, "scenario": scenario}))
        codes.append(2 if scenario == "failure" else 1)
        same(sample["nativeToolUseId"], call_id)
        same(sample["advertisedToolName"], fixture)
        uses = [e for e in sample["events"] if e["type"] == "tool_use"]
        assert all(e["generation"] == generation for e in uses)
        same([(e["data"]["toolName"], e["data"]["toolUseId"], e["data"]["input"]) for e in uses], expected)
        results = [e for e in sample["events"] if e["type"] == "tool_result_full" and e["data"]["toolUseId"] == call_id]
        same(len(results), 1)
        same(results[0]["generation"], generation)
        normalized = sample["normalizedResultIsError"]
        assert results[0]["data"].get("isError") is normalized
        if normalized is not None:
            assert normalized is (scenario == "failure") and sample["normalizedErrorMatchesFixture"] is True
        sdk = children(turn, "agent.sdk_turn.claude-code")
        same(len(sdk), 1)
        tools = children(sdk[0], "agent.tool.observed")
        same([tool["status"]["code"] for tool in tools], codes)
        for index, tool in enumerate(tools):
            if index:
                assert int(tools[index - 1]["endTimeUnixNano"]) <= by_start(tool)
            callbacks = children(tool, "agent.tool.callback_outcome")
            same(len(callbacks), 1)
            callback = callbacks[0]
            same(callback["status"]["code"], codes[index])
            same(callback["startTimeUnixNano"], tool["endTimeUnixNano"])
            same(callback["endTimeUnixNano"], tool["endTimeUnixNano"])
        total += len(tools)
    for name in ["agent.tool.observed", "agent.tool.callback_outcome"]:
        same(sum(s["name"] == name for s in spans), total)

def path_below(parent, child):
    p = pathlib.Path(child).resolve()
    p.relative_to(parent.resolve())
    return p
def span(s):
    for v in s.values():
        if isinstance(v, float):
            assert math.isfinite(v)
    start = s.get("startMs", s.get("start"))
    end = s.get("endMs", s.get("end"))
    elapsed = s.get("elapsedMs", s.get("ms"))
    assert end >= start and elapsed >= 0
    assert abs(end-start-elapsed) < 1e-6
def stat_add(f, name, value):
    if value is None:
        return
    assert isinstance(value, (int, float)) and math.isfinite(value) and value >= 0, (name, value)
    f["measurementsMs"].setdefault(name, []).append(value)
batch = read(base/"batch.json")
plan = read(base/"plan.json")
same(sha(base/"plan.json"), batch["planSha256"])
same(batch["sourceBefore"], batch["sourceAfter"])
same(batch["sourceBefore"], plan["sources"])
assert batch["sourceUnchanged"]
families = {}
artifact_count = identity_count = 0
profiles = []
findings = []
def family_of(name):
    if name not in families:
        families[name] = {"profiles": [], "warmupProfiles": 0, "measuredProfiles": 0,
                          "measuredUnits": 0, "outcomes": {}, "measurementsMs": {},
                          "loadReceipts": [], "nullBoundaries": []}
    return families[name]
def outcome(f, name):
    f["outcomes"][name] = f["outcomes"].get(name, 0) + 1
def hash_pairs(report):
    pairs = []
    for obj in [report, report.get("meta", {})]:
        for a,b in [("hashBefore","hashAfter"),("sha256","sha256After")]:
            if a in obj and b in obj:
                same(obj[a],obj[b])
                pairs.append([a,b])
    return pairs
for run in batch["runs"]:
    if run["state"] == "not-runnable":
        assert run["reportSha256"] is None
        continue
    same(run["state"], "collected")
    same(run["process"]["code"], 0)
    same(run["process"]["signal"], None)
    directory = path_below(base, run["resultDirectory"])
    same(sha(directory/"report.json"), run["reportSha256"])
    artifacts = {}
    for a in run["artifacts"]:
        file = path_below(directory, directory/a["path"])
        same(sha(file), a["sha256"])
        assert a["path"] not in artifacts
        artifacts[a["path"]] = a["sha256"]
        artifact_count += 1
    cached = {}
    receipt_keys = set()
    for r in run["identityReceipts"]:
        key = (r["artifact"], r["field"])
        assert key not in receipt_keys
        receipt_keys.add(key)
        if r["artifact"] not in cached:
            cached[r["artifact"]] = read(path_below(directory, directory/r["artifact"]))
        value = cached[r["artifact"]]
        for part in r["field"][2:].split("."):
            value = value[int(part)] if isinstance(value, list) else value[part]
        same(value, r["value"])
        identity_count += 1
    report = read(directory/"report.json")
    pairs = hash_pairs(report)
    assert report.get("passed") is not False
    profiles.append({"id":run["id"],"family":run["family"],"role":run["role"],"pid":run["process"]["pid"],
                     "reportSha256":run["reportSha256"],"artifactsVerified":len(artifacts),
                     "identityReceiptsVerified":len(receipt_keys),"primitiveHashPairs":pairs})
    f = family_of(run["family"])
    f["profiles"].append(run["id"])
    measured = run["role"] != "warmup"
    f["measuredProfiles" if measured else "warmupProfiles"] += 1
    name = run["family"]
    if name.startswith("sdk-"):
        target_keys = []
        for descriptor in report["samples"]:
            same(descriptor["code"], 0)
            row = read(path_below(directory,directory/descriptor["path"]))
            target = row.get("target", row.get("toolBytes"))
            target_keys.append(target)
            assert row["terminal"] in ["accepted-by-fixture", "append-and-read-verified"]
            if name == "sdk-preparation":
                same(row["inputMessages"],20);same(row["inputBytes"],target*4)
                same(len(row["calls"]),1)
                same(row["calls"][0]["wireBytes"],row["serializedBytes"])
                same(row["calls"][0]["wireSha256"],row["serializedSha256"])
                same(row["calls"][0]["id"],row["id"]);same(row["returnedResponseId"],row["id"])
                assert row["acceptedProviderTokens"] is None
                for s in row["totalSpans"] + row["localSpans"]:
                    span(s);same(s["requestId"],row["id"])
                    if measured: stat_add(f,str(target)+"/"+s["name"],s["elapsedMs"])
                for counter in row["counters"].values():
                    assert counter["actualProviderTokens"] is None
                if measured:
                    f["loadReceipts"].append({"target":target,"inputBytes":row["inputBytes"],"messages":20,
                        "serializedBytes":row["serializedBytes"],"sourceSha256":row["sourceSha256"],
                        "piCountOutput":row["counters"]["pi"]["output"],
                        "cindyCountOutput":row["counters"]["cindy"]["output"]})
            elif name == "sdk-result-append":
                same(len(row["encoderCalls"]),1);same(row["capturedNonTargetCalls"],0)
                span(row["encoderCalls"][0])
                assert row["appendSpan"]["startMs"] <= row["encoderCalls"][0]["startMs"] <= row["encoderCalls"][0]["endMs"] <= row["appendSpan"]["endMs"]
                span(row["appendSpan"]);span(row["readSpan"])
                candidates=list(directory.rglob(row["transcriptFile"]))
                same(len(candidates),1)
                transcript = path_below(directory,candidates[0])
                data = transcript.read_bytes()
                same(len(data),row["afterBytes"]);same(sha(transcript),row["fullFileSha256"])
                same(row["afterBytes"]-row["beforeBytes"],row["fileGrowthBytes"])
                tail = data[row["beforeBytes"]:]
                same(len(tail),row["persistedLineBytes"])
                same(hashlib.sha256(tail).hexdigest(),row["persistedLineSha256"])
                same(row["persistedToolBytes"],target)
                same(row["jsonUtf8Bytes"]+1,len(tail))
                entry=json.loads(tail.decode("utf-8"))
                same(entry["id"],row["entryId"])
                text="".join(b.get("text","") for b in entry["message"]["content"])
                same(len(text.encode("utf-8")),target)
                same(hashlib.sha256(text.encode("utf-8")).hexdigest(),row["toolSha256"])
                assert row["utf8EncodingMs"] is None and row["fsyncConfirmed"] is None
                if measured:
                    for key,value in [("encode",row["encoderCalls"][0]["elapsedMs"]),
                                      ("append",row["appendSpan"]["elapsedMs"]),("read",row["readSpan"]["elapsedMs"])]:
                        stat_add(f,str(target)+"/"+key,value)
                    if "encodingSpan" not in row:
                        # The actual production encoding span is nested in the append observation.
                        f["loadReceipts"].append({"target":target,"keys":list(row),"appendSpan":row["appendSpan"],
                            "jsonUtf8Bytes":row["jsonUtf8Bytes"],"fileGrowthBytes":row["fileGrowthBytes"],"toolSha256":row["toolSha256"]})
            else:
                same(len(row["calls"]),1)
                same(row["calls"][0]["wireBytes"],row["serializedBytes"])
                same(row["calls"][0]["wireSha256"],row["serializedSha256"])
                same(row["calls"][0]["id"],row["id"]);same(row["responseId"],row["id"])
                assert not row["truncated"] and not row["compacted"] and row["compactionEntries"] == 0
                same(row["calls"][0]["intact"],True)
                same(row["calls"][0]["toolContentBytes"],target if target else 16)
                if target: same(row["calls"][0]["toolContentSha256"],row["toolSha256"])
                assert row["providerTokens"] is None
                if measured:
                    for key in ["restoreMs","buildSessionContextMs","convertToLlmMs","streamToPayloadReadyMs"]:
                        stat_add(f,str(target)+"/"+key,row[key])
                    f["loadReceipts"].append({"target":target,"serializedBytes":row["serializedBytes"],
                        "wirePlaceholderForZeroBytes":target==0,"sourceMessageSha256":row["sourceMessageSha256"]})
            if measured:
                f["measuredUnits"] += 1
                outcome(f,row["terminal"])
        same(sorted(target_keys),[10000,100000,500000] if name=="sdk-preparation" else [0,65536,1048576,4194304])
    elif name == "host-stdio":
        row = read(directory/report["runs"][0]["file"])
        same(len(row["calls"]),12)
        counts=collections.Counter(c["status"] for c in row["calls"])
        same(dict(counts),{"ok":10,"rpc-error":1,"cancelled":1})
        pid=row["server"]["pid"]
        for call in row["calls"]:
            req=call["requestId"]
            if call.get("replyId") is not None: same(req,call["replyId"])
            same(len([e for e in row["server"]["events"] if e["stage"]=="received" and e["id"]==req]),1)
        for group in row["groups"]: same(group["serverMaxInFlight"],4 if group["phase"]=="parallel" else 1)
        if measured:
            f["measuredUnits"] += 12
            for status,count in counts.items():
                f["outcomes"][status]=f["outcomes"].get(status,0)+count
            for k,v in row["startup"].items():stat_add(f,"startup/"+k,v)
            for call in row["calls"]:stat_add(f,"call/"+call["label"],call["elapsedMs"])
            for group in row["groups"]:stat_add(f,"group/"+group["phase"],group["elapsedMs"])
        if any(u["identity"]==c["label"] and u["identity"]!=c["requestId"] for u,c in zip(run["operationSummary"]["units"],row["calls"])):
            findings.append({"run":run["id"],"kind":"summary-identity-display"})
    elif name == "pi-mcp-chain":
        profile=report["samples"][0]
        same(len(profile["calls"]),2)
        for call in profile["calls"]:
            fail=call["scenario"]=="failure";id=call["callId"]
            same(len(call["model"]),3);same(call["returnedToolResult"]["tool_use_id"],id)
            same(call["returnedToolResult"]["is_error"],fail)
            use=[e for e in call["events"] if e["type"]=="tool_use" and e["data"]["toolUseId"]==id]
            result=[e for e in call["events"] if e["type"]=="tool_result_full" and e["data"]["toolUseId"]==id]
            same(len(use),1);same(len(result),1);same(result[0]["data"]["isError"],fail)
            same(call["http"]["callId"],id);same(call["http"]["responses"][0]["id"],call["http"]["rpcId"])
            same(call["http"]["responses"][0]["result"]["isError"],fail)
            same(call["stdio"][0]["rpcId"],call["stdio"][1]["rpcId"])
            same(call["stdio"][1]["isError"],fail)
            assert abs(call["toolReceiptMs"]-(result[0]["at"]-use[0]["at"]))<1e-6
            same(len([s for s in call["requestStages"] if s["stage"]=="provider-request-prepared"]),3)
            assert all(m["upstreamHttpRequestId"] is None for m in call["model"])
            if measured:
                f["measuredUnits"]+=1;outcome(f,call["scenario"])
                for key in ["toolReceiptMs","modelToolCallWrittenToResultReceivedMs","httpReceiveToFinishMs","hostCallbackMs"]:
                    stat_add(f,call["scenario"]+"/"+key,call[key])
    elif name.startswith("native-compaction"):
        compactions=report["samples"][0]["compactions"]
        same([c["outcome"] for c in compactions],["success","fail","cancel"] if name=="native-compaction" else ["success","success","success","fail","cancel"])
        assert len(set(c["rpcId"] for c in compactions))==len(compactions)
        for c in compactions:
            assert abs(c["endReceiptMs"]-c["startReceiptMs"]-c["receiptMs"])<1e-6
            if c["outcome"]=="success": assert c["rpcSuccess"] and not c["terminalAborted"] and not c["terminalHasError"]
            if c["outcome"]=="fail": assert c["terminalHasError"]
            if c["outcome"]=="cancel": assert c["terminalAborted"]
            if name=="native-compaction":
                assert c["reconstructionMs"] is None and c["httpSendStartMs"] is None
                for request in c["summaryRequests"]:
                    assert abs(request["finishAt"]-request["serverReceivedAt"]-request["serverReceiveToFinishMs"])<1e-6
                    same(len([h for h in c["hooks"] if h.get("requestIdentity")==request["requestIdentity"] and h["hook"]=="before_provider_headers"]),1)
                    if measured:stat_add(f,c["outcome"]+"/summaryServerReceiveToFinish",request["serverReceiveToFinishMs"])
                if c["outcome"]=="success":same(c["nextRequest"]["summaryVisible"],True)
                if measured:
                    for k in ["endReceiptToNextBodyReceivedMs","childContextToPayloadMs","childHeaderToPayloadMs"]:
                        stat_add(f,c["outcome"]+"/"+k,c[k])
            elif c["outcome"]=="success": same(c["activeSummaryCount"],1);same(c["verifiedActiveSummary"],"matches-returned")
            if measured:
                f["measuredUnits"]+=1;outcome(f,c["outcome"])
                stat_add(f,str(c["ordinal"])+"/"+c["outcome"]+"/receipt",c["receiptMs"])
        if any(u["identity"] is None for u in run["operationSummary"]["units"]):
            findings.append({"run":run["id"],"kind":"summary-missing-compaction-rpc-identity","rawComplete":True})
    else:
        assert name in ["codex-native-stdio","claude-native-stdio"]
        assert report["passed"] and report["nativeProcessesExited"] and report["cleanupSucceeded"]
        same(len(report["samples"]),2)
        for req in [e for e in report["stdioLifecycle"] if e["stage"]=="received" and e["method"] in ["initialize","tools/list","tools/call"]]:
            same(len([e for e in report["stdioLifecycle"] if e["stage"]=="write-called"
                and (e["pid"],e["rpcId"],e["method"])==(req["pid"],req["rpcId"],req["method"])]),1)
        for c in report["samples"]:
            fail=c["scenario"]=="failure";same(c["fixtureResultIsError"],fail)
            same([e["stage"] for e in c["stdio"]],["received","sent"])
            same(c["stdio"][0]["rpcId"],c["stdio"][1]["rpcId"]);same(c["stdio"][1]["isError"],fail)
            use=[e for e in c["events"] if e["type"]=="tool_use" and e["data"]["toolUseId"]==c["nativeToolUseId"]]
            result=[e for e in c["events"] if e["type"]=="tool_result_full" and e["data"]["toolUseId"]==c["nativeToolUseId"]]
            same(len(use),1);same(len(result),1)
            assert abs(c["observedToolUseToResultMs"]-(result[0]["at"]-use[0]["at"]))<1e-6
            if name.startswith("codex"):
                same(c["returnedInnerMcpIsError"],fail);same(c["normalizedResultIsError"],False)
                same(c["returnedToolResult"]["call_id"],c["modelCallId"]);same(c["normalizedErrorMatchesFixture"],not fail)
            else:
                if measured:
                    f["loadReceipts"].append({"scenario": c["scenario"], "normalizedEventIsError": c["normalizedResultIsError"]})
                same(c["returnedToolResult"]["tool_use_id"],c["callId"])
                if fail: same(c["returnedToolResult"].get("is_error"),True)
                else: assert c["returnedToolResult"].get("is_error") in [None,False]
            if measured:
                f["measuredUnits"]+=1;outcome(f,c["scenario"])
                stat_add(f,c["scenario"]+"/toolUseToResultReceipt",c["observedToolUseToResultMs"])
                a,b=c["stdio"]
                stat_add(f,c["scenario"]+"/stdioReceivedToSent",b["childMs"]-a["childMs"])
        if name.startswith("claude"):
            spans=report["trace"]["resourceSpans"][0]["scopeSpans"][0]["spans"]
            verify_claude_tool_outcomes(report["samples"], spans)
nulls = {
    "sdk-preparation": ["providerActualTokens","nativePiInternalContextMs","completeClaudeCodexPreparationMs","cpuTimeMs"],
    "sdk-result-append": ["utf8TranscodeMs","fsyncMs","physicalDiskWriteBytes","desktopSqliteAppendMs"],
    "sdk-next-turn": ["nativeEngineHistoryReconstructionMs","providerActualTokens","coldPhysicalDiskReadMs","realWindowValidation"],
    "host-stdio": ["realRemoteMcpRttMs","approvalWaitMs","tcpTlsMs","cpuTimeMs"],
    "pi-mcp-chain": ["upstreamHttpRequestId","realModelGenerationMs","approvalWaitMs","cpuTimeMs"],
    "native-compaction": ["reconstructionMs","httpSendStartMs","realSummaryGenerationMs"],
    "native-compaction-sequence": ["reconstructionMs","realSummaryGenerationMs","longTermDegradation"],
    "codex-native-stdio": ["desktopHttpBridgeRttMs","upstreamHttpRequestId","approvalWaitMs","pureMcpClientInternalMs"],
    "claude-native-stdio": ["desktopHttpBridgeRttMs","upstreamHttpRequestId","callbackOutcomeRttMs"],
}
for name,f in families.items():
    same(f["warmupProfiles"],1);same(f["measuredProfiles"],3)
    same(sorted(p["role"] for p in profiles if p["family"]==name),["measured-1","measured-2","measured-3","warmup"])
    f["nullBoundaries"]={key:None for key in nulls[name]}
    if name in ["sdk-preparation","sdk-next-turn"]:
        grouped=collections.defaultdict(set)
        for load in f["loadReceipts"]:
            grouped[load["target"]].add(json.dumps(load["sourceSha256"] if name=="sdk-preparation" else load["sourceMessageSha256"]))
        assert all(len(signatures)==1 for signatures in grouped.values())
        f["sameContentShaPerMeasuredTier"]=True
    f["measurementsMs"]={k:{"n":len(v),"values":v,"median":statistics.median(v),"min":min(v),"max":max(v)}
                         for k,v in f["measurementsMs"].items()}
same(len(profiles),36);same(sum(p["role"]=="warmup" for p in profiles),9)
same(sum(p["role"]!="warmup" for p in profiles),27)
same(len([r for r in batch["runs"] if r["state"]=="not-runnable"]),8)
same(len(families),9)
same(len(set(p["id"] for p in profiles)),36)
same(set(p["id"] for p in profiles),set(s["id"] for s in plan["slots"] if s["state"]=="planned"))
report={"purpose":"independent-offline-review","batchSha256":sha(base/"batch.json"),"planSha256":sha(base/"plan.json"),
        "reviewScriptSha256":sha(pathlib.Path(__file__).resolve()),"profilesVerified":36,"uniqueParentPids":len(set(p["pid"] for p in profiles)),"warmup":9,"measured":27,"processFailures":0,"notRunnable":8,
        "artifactFilesVerified":artifact_count,"identityReceiptsVerified":identity_count,
        "batchSourceFilesMatched":len(batch["sourceBefore"]),"families":families,"profiles":profiles,
        "findings":findings,"newMeasurementsRun":0,"wholeMetricCompletionAsserted":False,
        "boundaries":{"reconstructionMs":None,"providerTokens":None,"realSummaryGenerationMs":None,
                      "tcpTlsMs":None,"fsync":None,"callbackOutcomeRttMs":None}}
(out/"review.json").write_text(json.dumps(report,indent=2,ensure_ascii=True),encoding="utf-8")
print(json.dumps({"review":str(out/"review.json"),"sha256":sha(out/"review.json"),"families":len(families),
                  "artifactsVerified":artifact_count,"identityReceiptsVerified":identity_count,"findings":len(findings)}))
