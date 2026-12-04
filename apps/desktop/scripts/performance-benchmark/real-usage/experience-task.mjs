import { growthSnapshot } from '../account-growth-fields.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { reconstructionFor } from './reconstruction.mjs';
import { deferReopenedInterruptedTasks } from './account-route.mjs';
import { codexHandoffWorkspace } from './handoff-workspace.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat, mkdir, writeFile, readdir } from 'node:fs/promises';

const hash = (x) => createHash('sha256').update(x).digest('hex');
const token = () => randomUUID().replaceAll('-', '');
export function forkRecall(fact) {
  return {
    prompt: '请回忆蓝组的原始验收码。第一段只写大写前缀 FORK- 紧接完整原码，保留原字符顺序，不加空格。',
    marker: 'FORK-' + fact,
  };
}
export { forkRecall as codexForkRecall };
// The expected value stays out of the prompt. Keep all 32 characters and the
// same reversal oracle, including leading zeroes.
export function codexReopenedHandoff(fact) {
  assert.match(fact, /^[0-9a-f]{32}$/);
  return {
    prompt: '请回忆交接文件中的「蓝色批次验收码」，即你上一条回复的完整第一段。只依据会话历史，不调用工具。' +
      '将全部 32 个字符逐字符倒序：在心里从左到右分成八组，每组四个字符；从末组到首组依次把每组内部倒序后拼接。' +
      '核对首字符等于原码末字符、末字符等于原码首字符，并保留所有 0。第一段只写这 32 个字符，不输出分组或过程。',
    marker: [...fact].reverse().join(''),
  };
}
const session = (page) =>
  page.evaluate(() => location.hash.match(/\/cc-agent\/([a-f0-9-]{36})/)?.[1]);
const row = (page, id) =>
  page.locator('[data-scroll-container] [data-message-client-id="' + id + '"]');

// Runs in the renderer. A virtualized placeholder has the real client ID
// and a nonzero height, so Playwright's visible row is insufficient here.
export function reopenedReplyState({ sid, id, marker, readyOnly = false }) {
  const owner = location.hash.match(/\/cc-agent\/([a-f\d-]{36})/)?.[1] === sid;
  const rows = [...document.querySelectorAll('[data-scroll-container] [data-message-client-id]')]
    .filter(r => r.dataset.messageClientId === id);
  const target = rows.length === 1 ? rows[0] : null;
  const hidden = Boolean(target?.closest('[aria-hidden="true"],[data-message-placeholder]'));
  const paragraphs = target ? [...target.querySelectorAll('p')].filter(p => p.textContent.includes(marker)) : [];
  const bounds = target?.closest('[data-scroll-container]').getBoundingClientRect();
  const box = paragraphs.length === 1 && paragraphs[0].getBoundingClientRect();
  const visible = Boolean(box && box.width > 0 && box.height > 0 && box.bottom > Math.max(0,bounds.top)
    && box.top < Math.min(innerHeight,bounds.bottom) && box.right > Math.max(0,bounds.left) && box.left < Math.min(innerWidth,bounds.right));
  const ready = owner && !hidden && document.visibilityState === 'visible' && visible;
  return readyOnly ? ready : {owner, rowCount:rows.length, hidden, matchingParagraphs:paragraphs.length, inViewport:visible, ready};
}
async function openSession(page, sid) {
  assert(/^[0-9a-f-]{36}$/.test(sid));
  await page
    .locator('[data-sidebar-session-row][data-session-id="' + sid + '"]:visible')
    .first()
    .click({ timeout: 8000 });
  await page.waitForFunction((id) => location.hash.endsWith('/' + id), sid, { timeout: 8000 });
}
async function fork(page, turn) {
  const target = row(page, turn.ui.result.persistId);
  await target.hover({ timeout: 8000 });
  await target
    .getByRole('button', { name: /^(开启一个新任务|Fork.*|Start a new task)$/i })
    .click({ timeout: 8000 });
  const confirmed = performance.now();
  await page
    .locator('[role=dialog]:visible,[role=alertdialog]:visible')
    .getByRole('button', { name: /^(开启新任务|Start new task|Fork)$/i })
    .evaluate((button) =>
      button.addEventListener(
        'click',
        () => {
          window.__cindyBenchmarkFork = { origin: performance.timeOrigin, at: performance.now() };
        },
        { capture: true, once: true },
      ),
    );
  await page
    .locator('[role=dialog]:visible,[role=alertdialog]:visible')
    .getByRole('button', { name: /^(开启新任务|Start new task|Fork)$/i })
    .click({ timeout: 8000 });
  await page.waitForFunction(
    (previous) =>
      /\/cc-agent\/[a-f0-9-]{36}/.test(location.hash) && !location.hash.endsWith(previous),
    turn.acceptance.sid,
    { timeout: 20000 },
  );
  return {
    parent: turn.acceptance.sid,
    target: turn.ui.result.persistId,
    child: await session(page),
    confirmed,
    rendererClick: await page.evaluate(() => window.__cindyBenchmarkFork ?? null),
  };
}
export function lookupPrompt(engine, ticket, marker) {
  const task = engine === 'pi'
    ? '请使用当前伙伴已导入的只读 MCP 连接查询一条模拟批次记录。先用 cindy_mcp_list_tools 在伙伴连接目录（server=companion_connections）中按 query=lookup_batch 查找批次查询工具。' +
      '用返回的实际 server 和 tool 名称查看该工具的输入格式，再用 cindy_mcp_call_tool 调用它。查询的 ticket 是：'
    : '请使用只读批次查询服务，按记录索引查询模拟批次：';
  return task + ticket + '。要读取的字段是这条测试记录的公开批次编号。请分两段回复：第一段只写 ' +
    marker.slice(0, 16) + ' 和 ' + marker.slice(16) +
    ' 拼接后的字符串；第二段原样抄录服务返回的 VALIDATION= 字段及其批次编号。';
}

// Limit joins to the measured user's question and the proven final native line.
export function readChain(lines, engine, filename, marker) {
  let calls = new Map(),
    matches = [],
    question = null;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    const r = JSON.parse(line),
      m = engine === 'codex' ? r.payload : r.message;
    if (!m) continue;
    const content = m.content ?? [];
    const userText =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((p) => ['text', 'input_text'].includes(p.type))
              .map((p) => p.text)
              .join(' ')
          : '';
    if (m.role === 'user' && userText) {
      calls = new Map();
      matches = [];
      question = userText.includes(filename) ? i + 1 : null;
    }
    if (!question) continue;
    const item = m.item;
    if (
      engine === 'codex' &&
      r.type === 'event_msg' &&
      m.type === 'item_completed' &&
      item?.type === 'McpToolCall' &&
      item.server === 'cindy_batch_lookup' &&
      item.tool === 'lookup_batch' &&
      item.id &&
      item.status === 'completed' &&
      item.arguments?.ticket === filename &&
      item.result?.content?.some((c) => c.type === 'text' && c.text === 'VALIDATION=' + marker)
    ) {
      matches.push({
        call: {
          id: item.id,
          name: item.tool,
          server: item.server,
          line: i + 1,
          sha256: hash(line),
        },
        result: { line: i + 1, sha256: hash(line), bytes: Buffer.byteLength(line) },
        durationMs: item.duration ? item.duration.secs * 1000 + item.duration.nanos / 1e6 : null,
      });
    }
    const parts = Array.isArray(content) ? content : [];
    const emitted = engine === 'codex' && r.type === 'response_item' ? [m] : parts;
    for (const p of emitted) {
      if (
        ['toolCall', 'tool_use', 'function_call', 'custom_tool_call'].includes(p.type) &&
        JSON.stringify(p.arguments ?? p.input ?? '').includes(filename)
      ) {
        const id = p.id && engine !== 'codex' ? p.id : p.call_id;
        if (id) {
          const args = p.arguments ?? p.input;
          const delegated =
            engine === 'pi' &&
            p.name === 'cindy_mcp_call_tool' &&
            args?.server === 'companion_connections' &&
            /^c_[0-9a-f]{12}_lookup_batch_[0-9a-f]{8}$/.test(args.tool) &&
            args.args?.ticket === filename
              ? { server: args.server, tool: args.tool }
              : {};
          calls.set(id, { id, name: p.name, ...delegated, line: i + 1, sha256: hash(line) });
        }
      }
    }
    const results =
      m.role === 'toolResult'
        ? [{ id: m.toolCallId, data: m.content, error: m.isError }]
        : engine === 'codex' && ['function_call_output', 'custom_tool_call_output'].includes(m.type)
          ? [{ id: m.call_id, data: m.output }]
          : parts
              .filter((p) => p.type === 'tool_result')
              .map((p) => ({ id: p.tool_use_id, data: p.content, error: p.is_error }));
    for (const p of results)
      if (!p.error && calls.has(p.id) && JSON.stringify(p.data)?.includes(marker))
        matches.push({
          call: calls.get(p.id),
          result: { line: i + 1, sha256: hash(line), bytes: Buffer.byteLength(line) },
        });
  }
  return matches;
}
export function nativeLookupCall(lines, engine, ticket, code) {
  const matches = readChain(lines, engine, ticket, code).filter(({call}) =>
    call.server === 'cindy_batch_lookup' ||
    (engine === 'claude-code' && call.name === 'mcp__cindy_batch_lookup__lookup_batch') ||
    (engine === 'pi' && call.server === 'companion_connections' && call.tool));
  assert.equal(matches.length, 1, 'Missing native lookup call and same-ID result');
  return matches[0];
}
async function dbSizes(profile) {
  const rows = {};
  for (const e of await readdir(profile, { withFileTypes: true })) {
    if (e.isFile() && /^cindy-[a-z0-9_-]+\.db(?:-wal|-shm)?$/i.test(e.name)) {
      const f = path.join(profile, e.name);
      rows[hash(e.name)] = {
        size: (await stat(f)).size,
        kind: e.name.endsWith('-wal') ? 'WAL' : e.name.endsWith('-shm') ? 'SHM' : 'DB',
      };
    }
  }
  return rows;
}

async function compactEntry(file, offset) {
  const data = await readFile(file);
  for (const line of data.subarray(offset).toString().split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'compaction')
      return {
        sha256: hash(line),
        entry: e.id,
        tokensBefore: e.tokensBefore,
        firstKeptEntryId: e.firstKeptEntryId ?? null,
        summaryBytes: typeof e.summary === 'string' ? Buffer.byteLength(e.summary) : null,
        summarySha256: typeof e.summary === 'string' ? hash(e.summary) : null,
      };
  }
  return null;
}

export async function runExperience({
  task,
  sceneDest,
  page,
  profile,
  engine,
  measure,
  save,
  sid,
  ctx,
  concurrent,
  persistEvidence,
  beforeClose = async () => {},
}) {
  if (task === 'project') {
    const { createWorkloadProject, runProjectExperience } =
      await import('./engine-workload-project.mjs');
    const config = ctx.workloadProject;
    assert(config, 'Project workload requires explicit isolated workload context');
    const project = await createWorkloadProject(path.join(ctx.out, 'workload-projects'), {
      seed: config.seed,
    });
    try {
      return await runProjectExperience({
        project,
        save,
        rounds: config.rounds,
        measure: async (challenge, prefix) => {
          config.signal?.throwIfAborted();
          const turn = await measure(challenge, prefix);
          await config.record({
            kind: 'project-ui-turn',
            productOutcome: 'success',
            triggerObserved: true,
            activityCount: 1,
            tier: 'real-client',
            identity: {
              runId: config.runId,
              operationId: null,
              attemptId: null,
              processInstanceId: null,
              missingReason:
                'Existing measure receipt exposes session/benchmark attempt, not verified product operation identity',
            },
            identityEvidence: [],
            evidenceRefs: [],
            terminal: { confirmed: !!turn.native, outcome: 'success', evidenceRefs: [] },
            observations: [],
          });
          return turn;
        },
      });
    } finally {
      save('project-cleanup', await project.cleanup());
    }
  }
  const turns = [],
    facts = {},
    files = [];
  async function take(prompt, marker, stage, forkParentSid) {
    const previous = turns.at(-1);
    const writeBefore = task === 'growth' && previous
      ? await growthSnapshot(previous.native.source, facts.transcriptEndpoints.at(-1).bytes).then(s => s.stamp).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        })
      : null;
    const turn = await measure({ marker, prompt, ...(stage ? {stage} : {}), ...(forkParentSid ? { forkParentSid } : {}) }, 't' + (turns.length + 1) + '-');
    const after = task === 'growth' ? await growthSnapshot(turn.native.source, writeBefore?.bytes) : null;
    turns.push(turn);
    files.push(...turn.files);
    if (db)
      (facts.storageAfterEachTurn ??= []).push({
        attemptId: turn.acceptance.attemptId,
        session: await db.sessionStorage(profile, sid),
      });
    if (task === 'growth') {
      const raw = after.bytes.toString('utf8')
        .split(/\r?\n/)
        .slice(0, turn.native.line);
      assert.equal(hash(raw.at(-1)), turn.native.sha256);
      let start = -1,
        assistantTextBytes = 0,
        toolResultTextBytes = 0;
      for (let i = raw.length - 1; i >= 0; i--) {
        const rec = JSON.parse(raw[i]),
          m = engine === 'codex' ? rec.payload : rec.message;
        if (m?.role !== 'user') continue;
        const text =
          typeof m.content === 'string'
            ? m.content
            : m.content
                ?.filter((v) => ['text', 'input_text'].includes(v.type))
                .map((v) => v.text)
                .join('');
        if (text?.includes(prompt)) {
          start = i;
          break;
        }
      }
      if (start >= 0) {
        for (const line of raw.slice(start + 1)) {
          const rec = JSON.parse(line),
            m = engine === 'codex' ? rec.payload : rec.message;
          if (!m || (engine === 'codex' && rec.type !== 'response_item')) continue;
          const parts = Array.isArray(m.content) ? m.content : [];
          for (const item of parts) {
            if (m.role === 'assistant' && ['text', 'output_text'].includes(item.type))
              assistantTextBytes += Buffer.byteLength(item.text);
            if (m.role === 'toolResult' && item.type === 'text')
              toolResultTextBytes += Buffer.byteLength(item.text);
            if (item.type === 'tool_result')
              toolResultTextBytes += Buffer.byteLength(
                typeof item.content === 'string'
                  ? item.content
                  : (item.content ?? [])
                      .filter((c) => c.type === 'text')
                      .map((c) => c.text)
                      .join(''),
              );
          }
          if (['function_call_output', 'custom_tool_call_output'].includes(m.type)) {
            const content =
              typeof m.output === 'string'
                ? m.output
                : (m.output ?? [])
                    .filter((c) => c.type === 'input_text' || c.type === 'text')
                    .map((c) => c.text)
                    .join('');
            toolResultTextBytes += Buffer.byteLength(content);
          }
        }
        (facts.nativeContents ??= []).push({
          attemptId: turn.acceptance.attemptId,
          firstLine: start + 1,
          lastLine: turn.native.line,
          sha256: hash(raw.slice(start).join('\n')),
          assistantTextBytes,
          toolResultTextBytes,
        });
      }
      (facts.transcriptEndpoints ??= []).push({
        file: hash(turn.native.source),
        line: turn.native.line,
        bytes: after.bytes.length,
        write: {sid:turn.acceptance.sid, attemptId:turn.acceptance.attemptId, before:writeBefore, after:after.stamp},
      });
    }
    return turn;
  }
  const fact = token(),
    later = token();
  const setFact = (value) =>
    '请记住本任务的蓝组验收码。第一段把两段拼起来输出：' +
    value.slice(0, 16) +
    ' 和 ' +
    value.slice(16) +
    '。';
  const recall = () => '请将之前的蓝组验收码倒序，第一段只写倒序后的全部字符。';
  const reverse = (s) => [...s].reverse().join('');
  const probe = ctx.lookups?.[engine];
  const before = task === 'growth' ? await dbSizes(profile) : {};
  const db = task === 'growth' ? await import('./experience-storage.mjs') : null;
  const sessionBefore = db ? await db.sessionStorage(profile, sid) : null;
  try {
    if (task === 'tool') {
      if (probe) {
        const { serviceRecords, joinLookup } = await import('./lookup-probe.mjs');
        facts.mcpLookups = [];
        if (engine === 'pi') {
          const { recordTurn, closeTaskReport } = await import('./task-trace.mjs');
          let discovery;
          await recordTurn(
            {
              page,
              profile,
              save: (name, receipt) => {
                discovery = receipt;
                save('mcp-discovery-' + name, receipt);
              },
            },
            async () => {
              await page.evaluate(() => {
                location.hash = '/bots/roster';
              });
              await page
                .getByRole('button', { name: '从其他 Agent 导入', exact: true })
                .click({ timeout: 12000 });
              await page
                .getByRole('button', { name: new RegExp(probe.name) })
                .click({ timeout: 12000 });
              await page
                .getByRole('button', { name: '导入', exact: true })
                .click({ timeout: 12000 });
              await page.waitForFunction(
                () => /\/bots\/[^/]+\/session\/[a-f\d-]{36}/.test(location.hash),
                null,
                { timeout: 35000 },
              );
              const owned = await page.evaluate(() =>
                location.hash.match(/\/bots\/([^/]+)\/session\/([a-f\d-]{36})/).slice(1),
              );
              facts.companion = { profile: probe.name, bot: owned[0], sid: owned[1] };
              ctx.experienceSessions.add(owned[1]);
              const { chooseAccountRoute } = await import('./account-route.mjs');
              const {configureImportedBuddyRoute} = await import('./imported-buddy-route.mjs');
              facts.companion.route = await configureImportedBuddyRoute(page,
                {bot:owned[0],sid:owned[1],name:probe.name},chooseAccountRoute);
              return probe.scope;
            },
          );
          assert.equal(discovery.receipt, probe.scope);
          await persistEvidence('mcp-discovery-otel', discovery.source, discovery.sha256);
          facts.mcpDiscovery = {
            receipt: 'mcp-discovery-otel.json',
            sha256: discovery.sha256,
            reportId: discovery.reportId,
          };
          await closeTaskReport(page);
        }
        for (let i = 0; i < 2; i++) {
          const ticket = probe.scope + '-' + token(),
            marker = token();
          const q = lookupPrompt(engine, ticket, marker);
          const lookup = await take(q, marker);
          const output = await row(page, lookup.ui.result.persistId).innerText();
          const code = output.match(/VALIDATION=([a-f0-9]{32})/i)?.[1];
          assert(code, 'UI answer has no batch identifier from the service');
          const nativeLines = (await readFile(lookup.native.source, 'utf8')).split(/\r?\n/);
          assert.equal(hash(nativeLines[lookup.native.line - 1]), lookup.native.sha256);
          const record = JSON.parse(nativeLines[lookup.native.line - 1]);
          const final = engine === 'codex' ? record.payload : record.message;
          assert(
            final?.role === 'assistant' &&
              final.content?.some(
                (c) =>
                  ['output_text', 'text'].includes(c.type) && c.text.includes('VALIDATION=' + code),
              ),
            'Service value absent from native assistant answer',
          );
          const chain = nativeLookupCall(nativeLines.slice(0, lookup.native.line - 1), engine, ticket, code);
          const events = await serviceRecords(probe.directory);
          save('lookup-service-' + i, { attemptId: lookup.acceptance.attemptId, events });
          const service = joinLookup(events, ticket, code);
          const { serviceProcessReceipt } = await import('./service-process.mjs');
          const process = await serviceProcessReceipt(probe, service);
          const prior = facts.mcpLookups.find(
            (t) => t.service.pid === service.pid && t.service.peer === service.peer,
          )?.process;
          if (process.observed && prior?.observed)
            assert.equal(
              process.createdTimeUnixNano,
              prior.createdTimeUnixNano,
              'Service PID lifetime changed',
            );
          const host = lookup.ui.result.toolEvents.filter((e) => e.id === chain.call.id);
          facts.mcpLookups.push({
            attemptId: lookup.acceptance.attemptId,
            service,
            process,
            host,
            native: chain,
            uiAnswer: { message: lookup.ui.result.persistId, codeSha256: hash(code) },
            uiReceipt: lookup.acceptance.uiReceipt,
          });
        }
        if (engine === 'pi') {
          await page.evaluate((sid) => {
            location.hash = '/cc-agent/' + sid;
          }, sid);
          await page.locator('[data-chat-input-root] [contenteditable=true]:visible').waitFor();
        }
      }
      const inWorkspace = engine === 'codex';
      const folder = inWorkspace ? await codexHandoffWorkspace(page, profile, sid)
        : path.join(path.dirname(profile), 'benchmark-inputs', randomUUID());
      if (!inWorkspace) await mkdir(folder, { recursive: true });
      const file = path.join(folder, 'handoff-' + randomUUID() + '.txt');
      const contents = '蓝色批次验收码 ' + fact + '\n';
      await writeFile(file, contents, { flag: 'wx' });
      const input = inWorkspace ? '当前工作区中的交接文件 ' + path.basename(file) : '交接文件 ' + file;
      const prompt = '本轮是独立的本地文件读取任务。请只读取' + input +
        '，将其中「蓝色批次验收码」后面的值原样作为第一段回复。文件里是最终验收码，无需再查批次服务。';
      assert(!prompt.includes(fact));
      facts.fixture = { basename: path.basename(file), sha256: hash(contents),
        ...(inWorkspace ? {scope:'current-codex-dialogue-workspace', sid} : {}) };
      const answer = await take(prompt, fact, 'handoff-file-read');
      facts.toolAttemptId = answer.acceptance.attemptId;
      const lines = (await readFile(answer.native.source, 'utf8')).split(/\r?\n/);
      assert.equal(hash(lines[answer.native.line - 1]), answer.native.sha256);
      facts.toolCalls = readChain(
        lines.slice(0, answer.native.line - 1),
        engine,
        path.basename(file),
        fact,
      );
      assert(
        facts.toolCalls.length,
        'No native model call and same-ID result containing the blinded file value',
      );
      // Reload the actual packaged renderer. It must remount the saved task.
      facts.toolDelivery = facts.toolCalls.map(({ call }) => {
        const events = (answer.ui.result.toolEvents ?? []).filter((e) => e.id === call.id);
        const starts = events.filter((e) => e.type === 'tool_use'),
          ends = events.filter((e) => e.type === 'tool_result_full');
        const interval =
          starts.length === 1 && ends.length === 1 && ends[0].at >= starts[0].at
            ? ends[0].at - starts[0].at
            : null;
        return {
          callId: call.id,
          events,
          rendererReceiptIntervalMs: interval,
          scope: 'same-ID renderer ingress; transport unobserved',
        };
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      if ((await session(page)) !== sid) await openSession(page, sid);
      const prior = {sid,id:answer.ui.result.persistId,marker:fact};
      const priorRow = row(page, prior.id);
      await priorRow.waitFor({ state: 'attached', timeout: 30000 });
      const recovery = await deferReopenedInterruptedTasks(page,sid,prior.id);
      save('reopened-interrupted-tasks',recovery);
      const initial = await page.evaluate(reopenedReplyState, prior);
      assert(initial.owner && initial.rowCount === 1, 'Reopened history owner or previous reply is ambiguous');
      try {
        if (!initial.ready) await priorRow.scrollIntoViewIfNeeded({timeout:8000});
        await page.waitForFunction(reopenedReplyState, {...prior,readyOnly:true}, {timeout:30000});
      } finally {
        save('reopened-history-viewport', {priorAccepted:answer.acceptedName, initial,
          requestedScrollIntoView:!initial.ready, final:await page.evaluate(reopenedReplyState,prior)});
      }
      const followup = engine === 'codex' ? codexReopenedHandoff(fact) : {
        prompt: engine === 'claude-code'
          ? '请回忆刚才交接文件中的「蓝色批次验收码」，也就是你上一条回复的第一段。将这个值逐字符倒序，第一段只写倒序后的全部字符。'
          : recall(),
        marker: reverse(fact),
      };
      const followupPrompt = followup.prompt;
      const next = await take(followupPrompt, followup.marker, 'reopened-handoff-recall');
      assert.equal(next.acceptance.sid, sid);
      facts.reopenedSid = sid;
      facts.followupAttemptId = next.acceptance.attemptId;
      const history = (await readFile(next.native.source, 'utf8'))
        .split(/\r?\n/)
        .slice(0, next.native.line - 1);
      const messages = history
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .map((r) => (engine === 'codex' ? r.payload : r.message))
        .filter(Boolean);
      const promptIndex = messages.findLastIndex(
        (m) => m.role === 'user' && JSON.stringify(m.content).includes(followupPrompt),
      );
      facts.followupToolUse =
        promptIndex < 0
          ? 'unknown'
          : messages
                .slice(promptIndex + 1)
                .some(
                  (m) =>
                    ['function_call', 'custom_tool_call'].includes(m.type) ||
                    (Array.isArray(m.content) &&
                      m.content.some((c) => ['toolCall', 'tool_use'].includes(c.type))),
                )
            ? 'tool-called'
            : 'no-new-native-call';
    } else if (task === 'growth') {
      facts.plannedTurns = Number(ctx['growth-turns'] ?? 3);
      await take(setFact(fact), fact);
      await take(setFact(later).replace('蓝组', '绿组'), later);
      for (let i = 2; i < facts.plannedTurns - 1; i++) {
        const confirmation = token();
        await take(
          '请登记第 ' +
            (i + 1) +
            ' 次交接。保留蓝组原始验收码。第一段只写本次收件码，由 ' +
            confirmation.slice(0, 16) +
            ' 和 ' +
            confirmation.slice(16) +
            ' 拼成。',
          confirmation,
        );
      }
      await take(recall(), reverse(fact));
      assert(turns.every((t) => t.acceptance.sid === sid));
      facts.observedTurns = turns.length;
    } else if (task === 'fork') {
      const source = await take(setFact(fact), fact);
      await take(setFact(later).replace('蓝组', '绿组'), later);
      const branch = await fork(page, source);
      facts.fork = { parent: branch.parent, child: branch.child, target: branch.target };
      const childRows = page.locator(
        '[data-share-session-id="' + branch.child + '"][data-message-client-id]',
      );
      await childRows
        .filter({ hasText: fact })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(
        await childRows.filter({ hasText: later }).count(),
        0,
        'Child inherited a post-fork answer',
      );
      const entered = performance.now();
      const stage = { codex:'codex-fork-recall', 'claude-code':'claude-fork-recall' }[engine];
      const childRecall = stage ? forkRecall(fact) : { prompt: recall(), marker: reverse(fact) };
      const child = await take(childRecall.prompt, childRecall.marker, stage, stage ? branch.parent : undefined);
      assert.equal(child.acceptance.sid, branch.child);
      facts.fork.confirmToChildReadyMs = entered - branch.confirmed;
      facts.fork.childSubmitToFirstDomMs = child.acceptance.firstDomMs;
      const sameClock =
        branch.rendererClick?.origin === (await page.evaluate(() => performance.timeOrigin));
      if (sameClock && branch.rendererClick.at <= child.ui.result.click) {
        facts.fork.rendererConfirmAt = branch.rendererClick.at;
        facts.fork.childSubmitAt = child.ui.result.click;
        facts.fork.confirmToChildFirstDomMs =
          child.ui.result.click + child.acceptance.firstDomMs - branch.rendererClick.at;
      }
      facts.fork.confirmToValidatedMs = performance.now() - branch.confirmed;
      await openSession(page, sid);
      const parentRows = page.locator(
        '[data-share-session-id="' + sid + '"][data-message-client-id]',
      );
      await parentRows
        .filter({ hasText: later })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 });
      assert.equal(
        await parentRows.filter({ hasText: childRecall.marker }).count(),
        0,
        'Child answer appeared in parent',
      );
    } else if (task === 'compaction') {
      const source = await take(setFact(fact), fact);
      // Genuine user turns with a bounded synthetic input document; history is never injected.
      facts.contextInputBytes = [];
      facts.inputBudget = { parts: 3, recordsPerPart: 620 };
      for (let part = 0; part < facts.inputBudget.parts; part++) {
        const records = Array.from({ length: facts.inputBudget.recordsPerPart }, (_, n) =>
          [part, n, token(), '交接记录已验收，保留既有蓝组验收码'].join(','),
        ).join('\n');
        facts.contextInputBytes.push(Buffer.byteLength(records));
        const receipt = token();
        await take(
          records +
            '\n请记下这些记录。第一段只回复本次收件码，由 ' +
            receipt.slice(0, 16) +
            ' 和 ' +
            receipt.slice(16) +
            ' 拼成。',
          receipt,
        );
      }
      const automatic = await compactEntry(source.native.source, source.nativeBytes);
      if (automatic) {
        facts.compaction = { trigger: 'automatic-during-long-turns', native: automatic };
      } else {
        const initial = await stat(source.native.source);
        const compact = page.getByRole('button', {
          name: /压缩上下文|压缩对话|手动压缩|compact context/i,
        });
        if (!(await compact.count()))
          await page
            .getByRole('button', { name: /任务上下文窗口|task context window/i })
            .first()
            .click({ timeout: 6000 });
        await compact.first().click({ timeout: 6000 });
        await page.evaluate((sid) => {
          const events = [];
          const off = window.electronAPI.maker.onEvent(({ sessionId, event }) => {
            if (
              sessionId !== sid ||
              event?.type !== 'compact_boundary' ||
              event.source !== 'pi' ||
              event.hostProjection ||
              event.runtimeRecovery
            )
              return;
            const d = event.data ?? {};
            events.push({
              at: performance.now(),
              trigger: d.trigger === 'manual' ? 'manual' : d.trigger === 'auto' ? 'auto' : null,
              durationMs: Number.isFinite(d.durationMs) && d.durationMs >= 0 ? d.durationMs : null,
              preTokens: Number.isSafeInteger(d.preTokens) ? d.preTokens : null,
              postTokens: Number.isSafeInteger(d.postTokens) ? d.postTokens : null,
            });
          });
          window.__benchManualCompact = { events, off };
        }, sid);
        try {
          const start = performance.now();
          await page
            .locator('[role=dialog]:visible,[role=alertdialog]:visible')
            .getByRole('button', { name: /^(压缩|Compact)$/i })
            .click({ timeout: 6000 });
          await page.waitForTimeout(250);
          const deadline = Date.now() + 90000;
          let hit;
          while (Date.now() < deadline && !hit) {
            if (await page.getByText('暂无可压缩内容', { exact: true }).isVisible()) {
              facts.trigger = 'manual-noop';
              save('reconstruction', {
                kind: 'cindy-native-reconstruction-v1',
                engine,
                status: 'not-triggered',
                durationMs: null,
              });
              files.push({
                file: path.join(
                  sceneDest ?? path.join(ctx.out, 'native-compaction'),
                  'reconstruction.json',
                ),
              });
              return { files, unobserved: 'Product reported no compactable context' };
            }
            hit = await compactEntry(source.native.source, initial.size);
            if (!hit) await page.waitForTimeout(500);
          }
          assert(hit, 'No new native Pi compaction receipt');
          facts.compaction = {
            trigger: 'manual',
            native: hit,
            clickToObservedUpperMs: performance.now() - start,
          };
        } finally {
          const events = await page.evaluate(() => {
            const probe = window.__benchManualCompact;
            probe.off();
            delete window.__benchManualCompact;
            return probe.events;
          });
          save('compact-boundary', {
            sid,
            engine,
            events,
            nativeEntry: facts.compaction?.native?.entry ?? null,
          });
        }
      }
      const reconstruction = await reconstructionFor(
        source.native.source,
        facts.compaction.native.entry,
        turns,
      );
      facts.compaction.reconstruction = reconstruction;
      save('reconstruction', { kind: 'cindy-native-reconstruction-v1', engine, ...reconstruction });
      files.push({
        file: path.join(
          sceneDest ?? path.join(ctx.out, 'native-compaction'),
          'reconstruction.json',
        ),
      });
      await take(recall(), reverse(fact));
    } else if (task === 'concurrency-normal') {
      const anchor = await take(setFact(fact), fact);
      const branch = await fork(page, anchor);
      facts.concurrent = await concurrent({ page, engine, branch, openSession });
    } else throw Error('Unknown experience task: ' + task);
    facts.completed = true;
    return {
      files,
      acceptance: {
        kind: 'cindy-account-experience-v1',
        engine,
        task,
        attemptIds: [
          ...turns.map((t) => t.acceptance.attemptId),
          ...(facts.concurrent?.pair ?? []).map((p) => p.attemptId),
        ],
        receipt: 'experience.json',
      },
    };
  } finally {
    if (task === 'fork' && facts.fork && !facts.completed) {
      // A failed child answer is still a failed attempt. Restore only the
      // already proved parent via its exact product sidebar row.
      try {
        assert(
          ctx.experienceSessions?.has(sid) && facts.fork.parent === sid,
          'Fork parent ownership unavailable',
        );
        const current = await session(page);
        assert(
          current === sid || current === facts.fork.child,
          'Unexpected task after fork failure',
        );
        if (current !== sid) await openSession(page, sid);
        assert.equal(await session(page), sid, 'Fork parent restore unconfirmed');
        facts.fork.recovery = { restored: true, parent: sid };
      } catch (error) {
        facts.fork.recovery = {
          restored: false,
          reason: 'owned-parent-navigation-unconfirmed',
          errorName: error.name,
        };
      }
    }
    if (probe && task === 'tool') {
      const { serviceRecords } = await import('./lookup-probe.mjs');
      save('lookup-service', { events: await serviceRecords(probe.directory) });
    }
    if (db)
      facts.sessionStorage = {
        sid,
        before: sessionBefore,
        after: await db.sessionStorage(profile, sid),
      };
    const after = task === 'growth' ? await dbSizes(profile) : {};
    facts.sqliteWindow = Object.keys(before)
      .filter((k) => k in after)
      .map((file) => ({
        file,
        kind: before[file].kind,
        beforeBytes: before[file].size,
        afterBytes: after[file].size,
        deltaBytes: after[file].size - before[file].size,
      }));
    if (task === 'growth' && facts.completed && ctx.closeAccount) {
      const final = turns.at(-1),
        file = final.native.source;
      const beforeCloseBytes = (await stat(file)).size;
      await beforeClose();
      const closed = await ctx.closeAccount();
      assert(closed?.exited, 'Candidate exit unconfirmed');
      ctx.closedOptions = ctx.accountOptions;
      ctx.accountOptions = null;
      ctx.closeAccount = null;
      ctx.currentEngine = null;
      ctx.currentRoute = null;
      ctx.accountReady = false;
      facts.nativeClose = {
        sid,
        attemptId: final.acceptance.attemptId,
        file: hash(file),
        launchId: closed.id,
        candidatePid: closed.pid,
        beforeBytes: beforeCloseBytes,
        afterBytes: (await stat(file)).size,
      };
    }
    save('experience', {
      task,
      engine,
      facts,
      attempts: turns.map((t) => ({
        attemptId: t.acceptance.attemptId,
        sid: t.acceptance.sid,
        accepted: t.acceptedName,
        traceSha256: t.acceptance.traceSha256,
      })),
      scope: 'packaged-account-ui',
    });
  }
}
