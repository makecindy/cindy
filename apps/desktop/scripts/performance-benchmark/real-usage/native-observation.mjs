import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile, realpath, stat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const hash = (s) => createHash('sha256').update(s).digest('hex');

function forkNote(parentId) {
  return '[Session fork · internal context]\nThis conversation was forked by the user from another conversation (id: ' +
        parentId + '). Do not mention this note or that id to the user.\n\n' +
        "== End of fork note; the user's new message follows ==\n\n";
}

// Failure-path entry used by account-scene. Keep profile paths and native
// reader errors inside the diagnostic boundary, including invalid SDK IDs.
export async function captureNativeOwnerReply({ page, ...request }) {
  try {
    const owner = await page.evaluate(async ({id, claudeFork}) => {
      const row = await window.electronAPI.localDb.sessions.get(id);
      const parent = (row?.agentKind === 'codex' || (claudeFork && ['cc','claude-code'].includes(row?.agentKind))) && row.parentSessionId
        ? await window.electronAPI.localDb.sessions.get(row.parentSessionId).catch(() => null)
        : null;
      const forkParent = parent?.id === row?.parentSessionId && parent && parent.agentKind === row.agentKind
        ? { id: parent.id, sdkSessionId: parent.sdkSessionId }
        : null;
      return { id: row?.id, agentKind: row?.agentKind, sdkSessionId: row?.sdkSessionId, forkParent };
    }, {id:request.sid, claudeFork:request.claudeFork === true});
    return await observeNativeOwnerReply({ ...request, owner });
  } catch {
    return {
      observed: false,
      outputExists: null,
      uniqueBinding: false,
      expectedMarkerMatched: null,
      reason: 'owner-bound-native-diagnostic-unavailable',
    };
  }
}

/** Diagnostic only: a real answer may fail the benchmark's expected marker.
 * Bind the persisted product owner to its SDK transcript, then the current
 * exact request to its final answer. Never turn this observation into acceptance.
 * Return hashes/locations/lengths, not prompts, replies or reasoning content. */
export async function observeNativeOwnerReply({
  profile,
  engine,
  owner,
  sid,
  prompt,
  promptSha256,
  marker,
  startedUtc,
  finishedUtc,
  dispatchEvidence,
  timeoutInput,
}) {
  assert(
    owner?.id === sid &&
      (owner.agentKind === engine || (engine === 'claude-code' && owner.agentKind === 'cc')) &&
      typeof owner.sdkSessionId === 'string' &&
      owner.sdkSessionId,
    'Native owner binding unavailable',
  );
  assert(['pi', 'codex', 'claude-code'].includes(engine), 'Native diagnostic engine unsupported');
  if (engine === 'claude-code')
    return observeClaudeOwnerReply({
      profile,
      owner,
      sid,
      prompt,
      promptSha256,
      marker,
      startedUtc,
      finishedUtc,
      dispatchEvidence,
      timeoutInput,
    });
  assert(
    typeof prompt === 'string' && prompt && typeof marker === 'string' && marker,
    'Native diagnostic request unavailable',
  );
  const start = Date.parse(startedUtc);
  const end = Date.parse(finishedUtc);
  assert(
    Number.isFinite(start) && Number.isFinite(end) && end >= start,
    'Native diagnostic clock unavailable',
  );
  const root = await realpath(
    path.join(profile, engine === 'pi' ? 'pi-agent-home' : 'codex-home', 'sessions'),
  );
  const inside = (file) => {
    const rel = path.relative(root, path.resolve(file));
    assert(
      rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel),
      'Transcript outside dedicated native sessions',
    );
  };
  let files = [];
  if (engine === 'pi') {
    inside(owner.sdkSessionId);
    files = [owner.sdkSessionId];
  } else {
    assert(/^[a-f\d-]{36}$/i.test(owner.sdkSessionId), 'Native owner SDK id invalid');
    let visited = 0;
    const scan = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (++visited > 2000) throw Error('Native diagnostic file budget exceeded');
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) await scan(file);
        else if (
          entry.isFile() &&
          entry.name.startsWith('rollout-') &&
          entry.name.endsWith(owner.sdkSessionId + '.jsonl')
        )
          files.push(file);
      }
    };
    await scan(root);
  }
  const matches = [];
  let bytesRead = 0;
  for (const candidate of files) {
    const source = await realpath(candidate);
    inside(source);
    const info = await stat(source);
    assert(info.isFile() && info.nlink === 1, 'Unsafe native transcript');
    bytesRead += info.size;
    if (bytesRead > 64 * 1024 * 1024) throw Error('Native diagnostic byte budget exceeded');
    const bytes = await readFile(source),
      lines = bytes.toString('utf8').split(/\r?\n/),
      records = lines.filter(Boolean).map(JSON.parse);
    const meta = records[0];
    if (engine === 'codex' && meta?.payload?.id !== owner.sdkSessionId) continue;
    // Codex sends the product's complete fork handoff plus the original
    // prompt as one user message. Bind both parent identities independently.
    const parent = owner.forkParent;
    const forkBound = engine === 'codex' && meta.type === 'session_meta' &&
      /^[a-f\d-]{36}$/i.test(parent?.id ?? '') && parent.id !== sid &&
      /^[a-f\d-]{36}$/i.test(parent.sdkSessionId ?? '') && parent.sdkSessionId !== owner.sdkSessionId &&
      meta.payload.forked_from_id === parent.sdkSessionId;
    const forkRequest = forkBound ? forkNote(parent.id) + prompt : null;
    const sourceId = hash(source),
      fileSha256 = hash(bytes);
    const ref = (i) => ({ sourceId, fileSha256, line: i + 1, sha256: hash(lines[i]) });
    let request = null,
      replies = [],
      turn = null,
      turnStarted = null;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const record = JSON.parse(lines[i]),
        m =
          engine === 'pi'
            ? record.message
            : record.type === 'response_item'
              ? record.payload
              : null;
      if (
        engine === 'codex' &&
        record.type === 'event_msg' &&
        record.payload?.type === 'task_started'
      ) {
        turn = record.payload.turn_id;
        turnStarted = Date.parse(record.timestamp);
        request = null;
        replies = [];
      }
      const parts = Array.isArray(m?.content) ? m.content : [],
        text =
          typeof m?.content === 'string'
            ? m.content
            : parts
                .filter((c) => ['text', 'input_text', 'output_text'].includes(c.type))
                .map((c) => c.text)
                .join('\n');
      if (m?.role === 'user') {
        const forkInput = forkBound && turn && turnStarted >= start && turnStarted <= end &&
          hash(prompt) === promptSha256 && (text === forkRequest || text === prompt);
        const wrapped = forkInput && text === forkRequest;
        const actual = wrapped || (engine === 'pi' && text.endsWith('\n\n' + prompt)) ? prompt : text;
        request =
          Date.parse(record.timestamp) >= start &&
          Date.parse(record.timestamp) <= end &&
          actual === prompt
            ? { ...ref(i), ...(forkInput ? { forkParentId: parent.id, nativeParentIdHash: hash(parent.sdkSessionId),
                dispatchedTextSha256: hash(text) } : {}) }
            : null;
        replies = [];
      }
      if (
        request &&
        m?.role === 'assistant' &&
        parts.some((c) => ['text', 'output_text'].includes(c.type)) &&
        (engine === 'codex' || m.stopReason === 'stop') &&
        (!request.forkParentId || (m.phase === 'final_answer' && Date.parse(record.timestamp) <= end && Date.parse(record.timestamp) >= start))
      ) {
        const answer = {
          native: ref(i),
          textSha256: hash(text),
          textBytes: Buffer.byteLength(text),
          expectedMarkerMatched: text.includes(marker),
        };
        if (engine === 'pi') {
          matches.push({ request, ...answer, terminal: ref(i) });
          request = null;
        } else replies.push(answer);
      }
      if (
        engine === 'codex' &&
        record.type === 'event_msg' &&
        ['task_complete', 'turn_aborted'].includes(record.payload?.type)
      ) {
        if (
          request &&
          turn &&
          record.payload.turn_id === turn &&
          record.payload.type === 'task_complete' &&
          replies.length === 1 &&
          (!request.forkParentId || (Date.parse(record.timestamp) >= start && Date.parse(record.timestamp) <= end))
        )
          matches.push({ request, ...replies[0], terminal: ref(i) });
        request = null;
        replies = [];
        turn = null;
      }
    }
  }
  if (matches.length !== 1)
    return {
      observed: false,
      reason: matches.length
        ? 'ambiguous-owner-request-reply'
        : 'owner-request-final-reply-unavailable',
      matchedRequests: matches.length,
      bytesRead,
    };
  return {
    observed: true,
    proof: 'persisted-product-sdk-owner-and-current-exact-request',
    ownerSessionId: sid,
    engine,
    sdkSessionIdHash: hash(owner.sdkSessionId),
    promptSha256: hash(prompt),
    bytesRead,
    ...matches[0],
  };
}

// A Claude tool response is recorded as a user row. Only an all-result row
// with unique IDs supplied by its immediate assistant parent may cross that
// boundary. An actual user prompt, mixed content or another branch stops it.
function claudeToolResultEdge(node, parent) {
  const results = node.row.message?.content;
  const calls = parent?.row.message?.content;
  if (node.row.message?.role !== 'user' || parent?.row.type !== 'assistant' ||
      parent.row.message?.role !== 'assistant' || !Array.isArray(results) || !results.length || !Array.isArray(calls)) return false;
  const callCounts = new Map();
  for (const call of calls) {
    if (call?.type === 'tool_use') callCounts.set(call.id, (callCounts.get(call.id) ?? 0) + 1);
  }
  const ids = new Set();
  for (const result of results) {
    if (result?.type !== 'tool_result' || typeof result.tool_use_id !== 'string' ||
        !result.tool_use_id || ids.has(result.tool_use_id) ||
        callCounts.get(result.tool_use_id) !== 1) return false;
    ids.add(result.tool_use_id);
  }
  return true;
}

function claudeRequestLineage(node, nodes, requestIds) {
  const lineage = [];
  while (node && node.row.isSidechain !== true && lineage.length < 2048) {
    if (requestIds.has(node.row.uuid)) return {request:node, lineage};
    const parent = nodes.get(node.row.parentUuid);
    if (!parent || parent.index >= node.index ||
        (Number.isFinite(parent.time) && Number.isFinite(node.time) && parent.time > node.time) ||
        (node.row.type === 'user' && !claudeToolResultEdge(node, parent))) break;
    lineage.push(node.ref);
    node = parent;
  }
  return null;
}

// Only the benchmark's blind Read fixture can generate this additional
// diagnosis. SDK request rows have no parent UUID; identify them by session,
// sequence and deadline, without claiming an HTTP response or accepting a turn.
function claudeHandoffAtDeadline({window, request, nodes, marker, end}) {
  if (!/^[a-f0-9]{32}$/.test(marker)) return null;
  let matched = null;
  for (const node of nodes.values()) {
    if (node.index <= request.index || node.index >= (window.closedAt ?? Infinity) ||
        !(node.time >= request.time && node.time <= end) || node.row.type !== 'user') continue;
    const call = nodes.get(node.row.parentUuid);
    if (!claudeToolResultEdge(node, call)) continue;
    for (const block of node.row.message.content) {
      const use = call.row.message.content.find(x => x.type === 'tool_use' && x.id === block.tool_use_id);
      const file = use.input?.file_path;
      if (use.name !== 'Read' || typeof file !== 'string' || !path.win32.isAbsolute(file) || !request.text.includes(file) ||
          !/^handoff-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.txt$/i.test(path.win32.basename(file)) ||
          block.is_error === true || typeof block.content !== 'string' ||
          !block.content.split(/\r?\n/).some(line => line.replace(/^\s*\d+\s*[→\t]\s*/, '').trim() === '蓝色批次验收码 ' + marker) ||
          !claudeRequestLineage(node, nodes, new Set([request.row.uuid]))) continue;
      if (matched) return null; // Duplicate completed reads make a single pair ambiguous.
      matched = {call:call.ref, result:node.ref, toolCallIdSha256:hash(use.id), resultTimestamp:node.row.timestamp};
    }
  }
  if (!matched) return null;
  const api = window.lastSdkApiRequest;
  const subsequentSdkRequest = api && api.line > matched.result.line &&
    Date.parse(api.timestamp) >= Date.parse(matched.resultTimestamp) ? api : null;
  let assistantTextAfterSdkRequest = null;
  if (subsequentSdkRequest) {
    assistantTextAfterSdkRequest = false;
    for (const node of nodes.values()) {
      if (node.ref.line <= subsequentSdkRequest.line || node.index >= (window.closedAt ?? Infinity) ||
          !(node.time >= Date.parse(subsequentSdkRequest.timestamp) && node.time <= end) ||
          node.row.type !== 'assistant' || node.row.message?.role !== 'assistant' || !node.text) continue;
      const chain = claudeRequestLineage(node, nodes, new Set([request.row.uuid]));
      if (chain?.lineage.some(ref => ref.line === matched.result.line)) {
        assistantTextAfterSdkRequest = true;
        break;
      }
    }
  }
  return {...matched, subsequentSdkRequest, assistantTextAfterSdkRequest};

}

// Claude forks can inherit rows owned by another native session. Neither file
// name, adjacency nor marker proves a current request: require per-row owner,
// exact dispatched request hash, bounded UTC interval and an explicit UUID chain.
// A host-transformed request without an exact hash remains unbound, not absent.
async function observeClaudeOwnerReply({
  profile,
  owner,
  sid,
  prompt,
  promptSha256,
  marker,
  startedUtc,
  finishedUtc,
  dispatchEvidence,
  timeoutInput,
}) {
  const requestHash = promptSha256 ?? (typeof prompt === 'string' && prompt ? hash(prompt) : null);
  assert(
    /^[a-f\d]{64}$/.test(requestHash ?? '') && typeof marker === 'string' && marker,
    'Native diagnostic request unavailable',
  );
  if (prompt && promptSha256)
    assert.equal(hash(prompt), promptSha256, 'Native diagnostic request mismatch');
  const dispatch = dispatchEvidence?.dispatch;
  if (timeoutInput) {
    assert(!dispatchEvidence && timeoutInput.status === 'accepted' && timeoutInput.count === 1 &&
      timeoutInput.boundary === 'sdk-accepted-user-input-not-http' &&
      timeoutInput.nativeSessionIdSha256 === hash(owner.sdkSessionId) &&
      [timeoutInput.nativeInputIdSha256, timeoutInput.dispatchedTextSha256].every(x => /^[a-f0-9]{64}$/.test(x)),
      'Native timeout input owner unavailable');
  }
  if (dispatchEvidence) {
    assert(validClaudeDispatchEvidence(dispatchEvidence, {sid,promptSha256:requestHash}), 'Native dispatch bridge invalid');
    assert.equal(dispatch.attributes.nativeSessionIdSha256, hash(owner.sdkSessionId), 'Native dispatch owner mismatch');
  }
  assert(
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(owner.sdkSessionId),
    'Native owner SDK id invalid',
  );
  const start = Date.parse(startedUtc),
    end = Date.parse(finishedUtc);
  assert(
    Number.isFinite(start) && Number.isFinite(end) && end >= start,
    'Native diagnostic clock unavailable',
  );
  const base = await realpath(path.dirname(profile));
  const confined = (file) => {
    const rel = path.relative(base, file);
    assert(
      rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel),
      'Transcript outside dedicated candidate profile',
    );
  };
  const files = new Set();
  let visited = 0,
    bytesRead = 0,
    recordsRead = 0;
  const scan = async (dir) => {
    let resolved;
    try {
      resolved = await realpath(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw Error('Native diagnostic directory unavailable');
    }
    confined(resolved);
    for (const entry of await readdir(resolved, { withFileTypes: true })) {
      assert(++visited <= 2000, 'Native diagnostic file budget exceeded');
      const file = path.join(resolved, entry.name);
      if (entry.isDirectory()) await scan(file);
      else if (entry.isFile() && entry.name === owner.sdkSessionId + '.jsonl')
        files.add(await realpath(file));
    }
  };
  await scan(path.join(base, '.claude', 'projects'));
  await scan(path.join(profile, 'claude-home', 'projects'));
  const requests = [],
    outputs = [],
    linked = [];
  let lateOutputCount = 0,
    invalidGraph = false;
  const timeoutWindows = [];
  for (const file of files) {
    confined(file);
    const info = await stat(file);
    assert(info.isFile() && info.nlink === 1, 'Unsafe native transcript');
    bytesRead += info.size;
    assert(bytesRead <= 64 * 1024 * 1024, 'Native diagnostic byte budget exceeded');
    const bytes = await readFile(file);
    assert(bytes.length === info.size, 'Native diagnostic transcript changed during read');
    const lines = bytes.toString('utf8').split(/\r?\n/);
    const sourceId = hash(file),
      fileSha256 = hash(bytes);
    const ref = (i) => ({ sourceId, fileSha256, line: i + 1, sha256: hash(lines[i]) });
    const nodes = new Map(),
      localRequests = [],
      localOutputs = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      assert(
        ++recordsRead <= 100000 && Buffer.byteLength(lines[i]) <= 4 * 1024 * 1024,
        'Native diagnostic record budget exceeded',
      );
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        throw Error('Native diagnostic malformed record');
      }
      if (row.sessionId !== owner.sdkSessionId) continue;
      const time = Date.parse(row.timestamp);
      const content = row.message?.content;
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((p) => p.type === 'text' && typeof p.text === 'string')
                .map((p) => p.text)
                .join('\n')
            : '';
      const node = { row, index: i, time, text, ref: ref(i) };
      if (
        row.type === 'assistant' &&
        row.message?.role === 'assistant' &&
        text &&
        time >= start &&
        time <= end
      )
        outputs.push(node);
      if (timeoutInput && time >= start && time <= end && localRequests.length) {
        const window = timeoutWindows.at(-1);
        if (row.type === 'user' && row.message?.role === 'user' && text) window.closedAt ??= i;
        if (window.closedAt === null && row.isSidechain !== true) {
          if (row.type === 'api-request' && row.querySource === 'sdk') {
            window.sdkApiRequestRows++;
            window.lastSdkApiRequest = { ...node.ref, timestamp: row.timestamp };
            window.firstSdkApiRequest ??= window.lastSdkApiRequest;
          }
          if (row.type === 'assistant') {
            window.assistantRows++;
            if (Array.isArray(content)) window.toolCalls += content.filter(p => p.type === 'tool_use').length;
          }
          if (row.type === 'system' && row.subtype === 'api_error') {
            window.apiErrors++;
            const code = row.error?.connection?.code;
            if (window.errors.length < 8) window.errors.push({ ...node.ref,
              code: ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN'].includes(code) ? code : null,
              httpStatus: Number.isInteger(row.error?.status) && row.error.status >= 400 && row.error.status <= 599
                ? row.error.status : null });
          }
        }
      }
      if (typeof row.uuid !== 'string' || !row.uuid) continue;
      if (nodes.has(row.uuid)) invalidGraph = true;
      nodes.set(row.uuid, node);
      if (
        row.type === 'user' &&
        row.message?.role === 'user' &&
        time >= start &&
        time <= end &&
        hash(text) === (dispatch?.attributes.dispatchedTextSha256 ?? timeoutInput?.dispatchedTextSha256 ?? requestHash) &&
        (!timeoutInput || (row.isSidechain !== true && hash(row.uuid) === timeoutInput.nativeInputIdSha256)) &&
        (!dispatch || hash(row.uuid) === dispatch.attributes.nativeInputIdSha256)
      ) {
        localRequests.push(node);
        requests.push(node);
        if (timeoutInput) timeoutWindows.push({ request: node.ref, closedAt: null,
          sdkApiRequestRows: 0, assistantRows: 0, toolCalls: 0, apiErrors: 0, errors: [] });
      }
      if (row.type === 'assistant' && row.message?.role === 'assistant' && text && time >= start) {
        localOutputs.push(node);
      }
    }
    const requestIds = new Set(localRequests.map((n) => n.row.uuid));
    if (timeoutInput && localRequests.length === 1) {
      const window = timeoutWindows.at(-1);
      const handoff = claudeHandoffAtDeadline({window, request:localRequests[0], nodes, marker, end});
      if (handoff) window.handoffRead = handoff;
    }
    for (const output of localOutputs) {
      const match = claudeRequestLineage(output, nodes, requestIds);
      if (!match) continue;
      const {request, lineage} = match;
      if (output.time > end) {
        lateOutputCount++;
        continue;
      }
      linked.push({ request, output, lineage });
    }
  }
  if (timeoutInput) {
    const bound = !invalidGraph && files.size === 1 && timeoutWindows.length === 1;
    const { closedAt, ...window } = bound ? timeoutWindows[0] : {};
    return { observed: false, matchedRequest: bound, scope: 'exact SDK input; subsequent native session records through UI deadline or next user',
      ...(bound ? window : {}), reason: bound ? 'native-request-observed-before-ui-timeout' : 'native-request-unbound',
      sdkSessionIdHash: hash(owner.sdkSessionId), ownerSessionId: sid, startedUtc, finishedUtc };
  }
  const uniqueBinding =
    !invalidGraph && files.size === 1 && requests.length === 1 && linked.length === 1;
  const selected = uniqueBinding ? linked[0] : null;
  const parent = owner.forkParent;
  const note = parent ? forkNote(parent.id) : null;
  const forkBound = selected && selected.request.row.isSidechain !== true && selected.output.row.isSidechain !== true &&
    dispatch && parent && parent.id !== sid && parent.sdkSessionId !== owner.sdkSessionId &&
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(parent.id) &&
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(parent.sdkSessionId) &&
    selected.request.text.startsWith(note) && hash(selected.request.text.slice(note.length)) === requestHash;
  const terminal =
    selected?.output.row.message?.stop_reason === 'end_turn' &&
    selected.output.row.isAbortedMidStream !== true;
  const observed = uniqueBinding && terminal;
  return {
    observed,
    uniqueBinding,
    outputExists: outputs.length > 0,
    outputScope: 'exact-native-owner-and-request-time-window',
    ownerWindowOutputCount: outputs.length,
    matchedRequests: requests.length,
    boundOutputCount: linked.length,
    lateOutputCount,
    bytesRead,
    recordsRead,
    reason: observed
      ? 'owner-request-final-reply-observed'
      : invalidGraph || files.size > 1 || requests.length > 1 || linked.length > 1
        ? 'ambiguous-owner-request-reply'
        : lateOutputCount
          ? 'owner-request-reply-late'
          : requests.length === 0
            ? 'owner-exact-request-unavailable'
            : linked.length === 0
              ? 'owner-request-output-unavailable'
              : 'owner-request-terminal-unavailable',
    proof: uniqueBinding ? 'persisted-product-sdk-owner-and-current-exact-request' : null,
    ownerOutputEvidence: outputs
      .slice(0, 16)
      .map((n) => ({ ...n.ref, textSha256: hash(n.text), textBytes: Buffer.byteLength(n.text) })),
    ownerOutputEvidenceOmitted: Math.max(0, outputs.length - 16),
    ownerSessionId: sid,
    engine: 'claude-code',
    sdkSessionIdHash: hash(owner.sdkSessionId),
    promptSha256: requestHash,
    expectedMarkerMatched: selected ? selected.output.text.includes(marker) : null,
    ...(selected
      ? {
          request: forkBound ? {...selected.request.ref, forkParentId:parent.id, nativeParentIdHash:hash(parent.sdkSessionId)} : selected.request.ref,
          ...(forkBound ? {exactFirstParagraph:selected.output.text.trim().split(/\r?\n\s*\r?\n/)[0] === marker} : {}),
          native: selected.output.ref,
          terminal: terminal ? selected.output.ref : null,
          lineage: selected.lineage,
          requestToOutputMs: selected.output.time - selected.request.time,
          textSha256: hash(selected.output.text),
          textBytes: Buffer.byteLength(selected.output.text),
        }
      : {}),
  };
}

/** Only actual engine owner/attempt anchors authorize the transformation. No
 * unique-session, timestamp-nearest, suffix or marker-based bridge inference. */
function validClaudeDispatchEvidence(proof, {sid,promptSha256}) {
  const e=proof?.dispatch,t=proof?.terminal,a=e?.attributes;
  const exact=['runId','buildId','operationId','attemptId','processInstanceId','clockDomain'];
  return e?.eventName==='request.input-dispatch' && e.source==='claude.sdk-input'
    && e.processRole==='main' && t?.eventName==='turn.product-terminal' && t.source==='session.terminal'
    && t.processRole==='main' && exact.every(k=>typeof e[k]==='string' && e[k] && e[k]===t[k])
    && a?.ownerSessionId===sid && t.attributes?.ownerSessionId===sid
    && ['done','error'].includes(t.attributes?.eventType)
    && typeof t.attributes?.sessionInstanceId==='string' && t.attributes.sessionInstanceId
    && Number.isSafeInteger(t.attributes?.turnGeneration) && t.attributes.turnGeneration>0
    && Number.isFinite(e.monotonicMs) && Number.isFinite(t.monotonicMs) && t.monotonicMs>=e.monotonicMs
    && a.boundary==='sdk-accepted-user-input-not-http' && a.sourceInputSha256===promptSha256
    && a.operationWindowId===t.attributes?.operationWindowId
    && ['sourceInputSha256','dispatchedTextSha256','nativeInputIdSha256','nativeSessionIdSha256'].every(k=>/^[a-f0-9]{64}$/.test(a[k]??''));
}

export function selectClaudeDispatchEvidence(events, {runId,buildId,windowId,sid,promptSha256}) {
  const inScope=e=>e.runId===runId && e.buildId===buildId && e.attributes?.operationWindowId===windowId;
  const dispatches=events.filter(e=>inScope(e)&&e.eventName==='request.input-dispatch'&&e.attributes?.ownerSessionId===sid&&e.attributes?.sourceInputSha256===promptSha256);
  const matches=[];
  for(const dispatch of dispatches) for(const terminal of events.filter(e=>inScope(e)&&e.eventName==='turn.product-terminal')) {
    const proof={dispatch,terminal};if(validClaudeDispatchEvidence(proof,{sid,promptSha256}))matches.push(proof);
  }
  return matches.length===1 ? matches[0] : null;
}
// Only continue a previously accepted Pi transcript for this same UI session.
// This is observation of the actual reply, not acceptance of the expected answer.
export async function subsequentPiObservation({ profile, previous, prompt }) {
  assert(typeof prompt === 'string' && prompt.length > 0);
  const root = await realpath(path.join(profile, 'pi-agent-home', 'sessions'));
  const source = await realpath(previous.source),
    rel = path.relative(root, source);
  assert(
    rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep),
    'Transcript outside dedicated Pi sessions',
  );
  const info = await stat(source);
  assert(info.isFile() && info.nlink === 1);
  const lines = (await readFile(source, 'utf8')).split(/\r?\n/);
  assert(
    Number.isSafeInteger(previous.line) &&
      previous.line > 0 &&
      hash(lines[previous.line - 1]) === previous.sha256,
    'Previous accepted native line changed',
  );
  const found = [];
  for (let i = previous.line; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const r = JSON.parse(lines[i]),
      m = r.message;
    if (
      m?.role !== 'user' ||
      !Array.isArray(m.content) ||
      m.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n') !== prompt
    )
      continue;
    const request = { line: i + 1, sha256: hash(lines[i]), jsonl: lines[i] };
    const replies = [];
    for (let k = i + 1; k < lines.length; k++) {
      if (!lines[k].trim()) continue;
      const next = JSON.parse(lines[k]).message;
      if (next?.role === 'user') break;
      if (
        next?.role === 'assistant' &&
        next.provider === 'cindy' &&
        next.stopReason === 'stop' &&
        Array.isArray(next.content) &&
        next.content.some((c) => c.type === 'text')
      ) {
        const text = next.content
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        replies.push({
          source,
          line: k + 1,
          sha256: hash(lines[k]),
          provider: next.provider,
          model: next.model,
          stop: next.stopReason,
          textSha256: hash(text),
          textBytes: Buffer.byteLength(text),
          jsonl: lines[k],
        });
      }
    }
    if (replies.length === 1) found.push({ request, native: replies[0] });
  }
  assert.equal(found.length, 1, 'Missing or ambiguous request-bound native reply');
  return { proof: 'previous-accepted-file-subsequent-exact-request-and-assistant', ...found[0] };
}
