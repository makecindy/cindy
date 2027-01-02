import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { matchesImporter } from './build-protocol.mjs';

test('Harmony protocol overrides match Windows and POSIX importers at the same path boundary', () => {
  const suffix = '/agent-net/src/portableBytes.ts';
  assert.equal(matchesImporter('/repo/packages/agent-net/src/portableBytes.ts', suffix), true);
  assert.equal(matchesImporter(String.raw`D:\repo\packages\agent-net\src\portableBytes.ts`, suffix), true);
  assert.equal(matchesImporter(String.raw`\\server\repo\packages\agent-net/src\portableBytes.ts`, suffix), true);
  assert.equal(matchesImporter(String.raw`D:\repo\packages\other-agent-net\src\portableBytes.ts`, suffix), false);
  assert.equal(matchesImporter('/repo/packages/agent-net/src/portableBytes.tsx', suffix), false);
  assert.equal(matchesImporter('', suffix), false);
});

const bundled = await build({
  stdin: { contents: "export { groupDirectory, groupControls } from './groupSettings'; export { projectHistoryView } from '../../../../../../../packages/maker-shared/src/historyViewProjection'; export { setFeedbackResources } from './interfaceFeedback'; export { Workspace } from './workspace'; export { isCompanionActionReady, companionActionConfirmation, companionActionDecision, companionActionSnapshotMatches } from './companionDetails'; export { codexEffortDescription, filterUnifiedOptions, formatContextWindow, providerSectionTitle } from './unifiedModelPicker'; export { homeAvatarNotice, homeConnectionNotice, CONNECTION_NOTICE_DELAY_MS } from './homeConnection'; export { RoomMentionPicker } from './roomMentions'; export { roomMessageBlocks, roomMentionIdentity } from './roomMessageText'; export { serverMessage } from './companionTimeline'; export { hostGroupHistory, topicReplies } from './groupChats'; export {HtmlPreview} from './htmlPreview'; export {TaskTimeline} from './taskTimeline'; export {messageMedia, taskLink} from './media'; export {messageBlocks, messageSpans, messageFileTarget, taskPage, messageActionRows, redactErrorDetails, userMessageCollapseInfo} from './taskModel'; export { buildTaskError, queueProjection } from './taskInputActions'; export { defaultProjectMark, projectMark } from './taskTools'; export { managementText, taskErrorTitle } from './homeManagement'; export { buildCompactionStormTerminalError } from '../../../../../../../packages/maker-core/src/agents/codex/compaction-storm'; export { messageAttachments, galleryItems } from './messageAttachments'; export { Companions } from './companions'; export { receiveWant } from './sso'; export { homeDirectoryState, homeTaskKey, homeTaskSwipe, groupHomeRows, matchingCompanions, homeTask, inboxGroups, scheduleInboxRefresh, readHomeDisplay, matchesHomeDisplay, sortHomeRows, formatDeviceLabel, automationPreviewText, automationViewAllText, collapseAutomationChildren } from './homeList';",
    resolveDir: fileURLToPath(new URL('../entry/src/main/ets/services', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false,
  plugins: nativeTestPlugins(),
});

function nativeTestPlugins() {
  return [{
    name: 'native-test-ports',
    setup(b) {
      b.onResolve({ filter: /^(@ohos.security.cryptoFramework|@ohos.url|@ohos.systemDateTime|@ohos.util|\.\/cache|\.\/platform)$/ }, args => ({ path: args.path, namespace: 'port' }));
      b.onLoad({ filter: /.*/, namespace: 'port' }, args => ({
        contents: args.path === './cache' ? `const entries=new Map(); export async function openCache() { return {
          read:async k=>entries.get(JSON.stringify(k)), write:async(k,v)=>entries.set(JSON.stringify(k),v),
          forget:async(a,h)=>{for(const k of entries.keys()){const [owner,host]=JSON.parse(k);if(a===owner&&(!h||h===host)) entries.delete(k)}}}; }` :
          args.path === '@ohos.url' ? 'export default {URL, URLParams:URLSearchParams}' :
          args.path === '@ohos.security.cryptoFramework' ? `import {randomBytes, createHash} from 'node:crypto'; export default {createRandom:()=>({generateRandomSync:n=>({data:randomBytes(n)})}),createMd:()=>{const md=createHash('sha256');return {updateSync:b=>md.update(b.data),digestSync:()=>({data:md.digest()})}}}` :
          args.path === '@ohos.systemDateTime'
          ? 'export default { getUptime:()=>performance.now(), TimeType:{ACTIVE:1} }'
          : args.path === '@ohos.util'
          ? 'export default {generateRandomUUID:()=>crypto.randomUUID(),TextEncoder:class { encodeInto(s){return Buffer.from(s)} },Base64Helper:class {encodeToStringSync(b){return b.toString("base64")} decodeSync(s){return Buffer.from(s,"base64url")}}, TextDecoder:{create:()=>({decodeWithStream:b=>b.toString()})}}'
          : 'export const {accountUrl,directoryUrl,relayUrl,relayFetch,request,patchSelfName,downloadAvatarBytes,deviceIdentity,homeDisplayPreferences,readSession,saveSession,createSocket}=globalThis.harmonyPorts'
      }));
    }
  }];
}

test('companion profile actions reject blank required fields and provide confirmation fallbacks', async () => {
  globalThis.harmonyPorts = {};
  const { isCompanionActionReady, companionActionConfirmation, companionActionDecision, companionActionSnapshotMatches } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#companion-action-contract');
  const fields = [
    { id: 'name', kind: 'text', required: true },
    { id: 'enabled', kind: 'toggle', required: true },
    { id: 'mode', kind: 'select', required: true },
  ];
  assert.equal(isCompanionActionReady(fields, { name: '  ', enabled: true, mode: 'fast' }), false);
  assert.equal(isCompanionActionReady(fields, { name: 'Ada', enabled: false, mode: 'fast' }), true);
  assert.equal(isCompanionActionReady(fields, { name: 'Ada', enabled: true, mode: '' }), false);
  assert.equal(isCompanionActionReady(fields, { name: 'Ada', enabled: true, mode: 'fast' }), true);
  assert.deepEqual(companionActionConfirmation({ label: '删除伙伴', confirmation: { body: '确认删除吗？' } }), {
    title: '删除伙伴', body: '确认删除吗？', confirmLabel: '删除伙伴',
  });
  const confirmation = { title: '确认', body: '说明', confirmLabel: '继续' };
  assert.equal(companionActionDecision(confirmation, false, false), 'confirm');
  assert.equal(companionActionDecision(confirmation, true, false), 'ignore');
  assert.equal(companionActionDecision(confirmation, true, true), 'execute');
  assert.equal(companionActionDecision(confirmation, false, true), 'execute');
  assert.equal(companionActionDecision(null, false, false), 'execute');
  const snapshot = { panelId: 'delete', actionId: 'delete', host: 'mac', botId: 'bot', revision: 'r1', payload: { name: 'Ada' } };
  assert.equal(companionActionSnapshotMatches(snapshot, { ...snapshot }), true);
  for (const key of ['panelId', 'actionId', 'host', 'botId']) {
    assert.equal(companionActionSnapshotMatches(snapshot, { ...snapshot, [key]: 'changed' }), false, key);
  }
  assert.equal(companionActionSnapshotMatches(snapshot, { ...snapshot, revision: 'r2' }), false);
  assert.equal(companionActionSnapshotMatches(snapshot, { ...snapshot, payload: { name: 'Grace' } }), false);
  assert.equal(companionActionDecision(confirmation, true, false), 'ignore');
  assert.equal(companionActionDecision(confirmation, false, false), 'confirm');
});
test('Harmony hidden directory retains its rows until return and never retains a switched account', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeDirectoryState, homeTaskKey, Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#directory');
  let directory, latest, visible = true;
  const app = new Workspace(view => {
    latest = view;
    directory = homeDirectoryState(view, directory, visible);
  });
  const row = { host: 'mac', id: 'task', title: 'before' };
  app.show({ account: 'a', devices: [{ id: 'mac' }], homeIndex: [row], liveHosts: ['mac'] });
  const original = directory;
  const key = homeTaskKey(row);
  assert.equal(original.tasks.get(key), row);
  assert.notEqual(key, homeTaskKey({ ...row, host: 'pc' }));
  app.show({ cloudMessages: [{ id: 'm1' }], liveHosts: ['mac'] });
  assert.equal(directory, original);
  assert.equal('cloudMessages' in directory, false);
  visible = false;
  app.show({ cloudCompanion: { key: 'group', group: true }, homeIndex: [{ ...row, title: 'intermediate' }] });
  app.show({ homeIndex: [{ ...row, title: 'latest' }], companions: [{ key: 'group', preview: 'new' }], liveHosts: [] });
  assert.equal(directory, original);
  assert.equal(directory.homeIndex[0].title, 'before');
  assert.equal(latest.homeIndex[0].title, 'latest');
  directory = homeDirectoryState(latest, directory, true);
  assert.equal(directory.homeIndex[0].title, 'latest');
  assert.equal(directory.tasks.get(key).title, 'latest');
  assert.equal(original.tasks.get(key).title, 'before');
  const unlinked = homeDirectoryState({ ...latest, linked: false, relay: 'offline' }, directory);
  assert.equal(unlinked.tasks, directory.tasks);
  assert.equal(unlinked.relay, 'offline');
  assert.equal(directory.companions[0].preview, 'new');
  assert.deepEqual(directory.liveHosts, []);
  app.show({ account: 'b', homeIndex: [], companions: [], devices: [] });
  assert.equal(directory.account, 'b');
  assert.deepEqual(directory.homeIndex, []);
  assert.equal(directory.tasks.size, 0);
  assert.deepEqual(directory.companions, []);
});

test('Harmony task swipes depend on actions and host access, independent of message and task text', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTaskSwipe } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#swipe');
  const host = { device: 'mac', linked: true, relay: 'online', devices: [{ id: 'mac' }, { id: 'pc' }] };
  const task = { host: 'mac', id: 'task', status: 'active' };
  const swipe = (row = {}, state = {}) => homeTaskSwipe({ ...task, ...row }, { ...host, ...state }, false);
  assert.deepEqual(swipe(), { leading: 'pin', trailing: 'archive' });
  assert.deepEqual(swipe({ title: 'changed', running: true }, { cloudMessages: [{ id: 'm' }] }), swipe());
  assert.deepEqual(swipe({ pinnedAt: 'now' }), { leading: 'unpin', trailing: 'archive' });
  assert.deepEqual(swipe({ status: 'archived' }), { leading: '', trailing: 'restore' });
  assert.deepEqual(swipe({ status: 'archived', pinnedAt: 'now' }), { leading: 'unpin', trailing: 'restore' });
  assert.equal(homeTaskSwipe(task, host, true), undefined);
  assert.equal(swipe({ automationGroup: { key: 'automation' } }), undefined);
  assert.equal(swipe({}, { linked: false }), undefined);
  assert.deepEqual(swipe({ host: 'pc' }, { linked: false }), swipe());
  assert.equal(swipe({}, { relay: 'connecting' }), undefined);
  assert.equal(swipe({}, { devices: [] }), undefined);
  assert.equal(swipe({}, { devices: [{ id: 'mac', offline: true }] }), undefined);
});

test('Harmony home task sort preserves status order, timestamp fallbacks, and stable ties', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { sortHomeRows } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-sort');
  const at = (minute) => new Date(Date.UTC(2026, 11, 13, 0, minute)).toISOString();
  const list = [
    { id: 'old', updated: at(8), created: at(8) },
    { id: 'running', updated: at(10), created: at(1), running: true },
    { id: 'needs-action', updated: at(4), created: 'invalid', interrupted: true },
    { id: 'same-a', updated: at(9), created: at(5) },
    { id: 'same-b', updated: at(9), created: at(5) },
    { id: 'created-missing', updated: at(7), rightStatus: 'done' },
    { id: 'before-epoch', updated: '1969-12-31T23:59:59.000Z' },
  ];
  const ids = (rows) => rows.map(row => row.id);
  assert.deepEqual(ids(sortHomeRows(list, false, false)), ['running', 'same-a', 'same-b', 'old', 'created-missing', 'needs-action', 'before-epoch']);
  assert.deepEqual(ids(sortHomeRows(list, true, false)), ['old', 'created-missing', 'same-a', 'same-b', 'running', 'needs-action', 'before-epoch']);
  assert.deepEqual(ids(sortHomeRows(list, false, true)), ['needs-action', 'created-missing', 'running', 'same-a', 'same-b', 'old', 'before-epoch']);
  assert.deepEqual(ids(list), ['old', 'running', 'needs-action', 'same-a', 'same-b', 'created-missing', 'before-epoch']);
  for (const row of sortHomeRows(list, true, true)) assert.ok(list.includes(row));

  const parse = Date.parse;
  let parses = 0;
  try {
    Date.parse = (value) => {
      parses++;
      return parse(value);
    };
    sortHomeRows(list, true, true);
    assert.equal(parses, list.length);
  } finally {
    Date.parse = parse;
  }
});

test('task history presents automatic recovery as a single status without replaying the user message', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#resume-history');
  let view;
  const app = new Workspace(value => { view = value; });
  const task = 'voice-task';
  const user = id => ({ id, clientId: id, sessionId: task, role: 'user', content: { text: 'voice input' } });
  const retry = (id, outcome) => ({ ...user(id), agentMeta: { autoResume: true, autoResumeOutcome: outcome,
    autoResumeInfo: { error: 'internal provider error' } } });
  const publish = rows => app.show({ task, linked: true, messages: taskPage(rows.toReversed(), task) });
  const first = [user('first'), retry('a', 'failed'), retry('b', 'failed'), retry('c', 'failed')];
  publish(first);
  assert.equal(app.state.messages.length, 4);
  assert.deepEqual(view.messages.map(row => [row.id, row.role]), [['first', 'user'], ['c', 'auto-resume']]);
  assert.equal(view.messages[1].title, '重新连接未成功');
  assert.equal(view.messages[1].actions, undefined);
  assert.doesNotMatch(JSON.stringify(app.state.messages.slice(1)), /voice input|internal provider error/);
  publish([...first, user('repeat'), retry('d', 'failed'), retry('e', 'succeeded')]);
  assert.deepEqual(view.messages.map(row => row.id), ['first', 'c', 'repeat', 'e']);
  assert.equal(view.messages.at(-1).title, '已重新连接');
  assert.equal(view.messages.filter(row => row.role === 'user' && row.title === 'voice input').length, 2);
});

test('collapsed auto-resume statuses preserve assistant turn actions without becoming real user inputs', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { taskPage, messageActionRows } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#resume-boundary');
  const task = 'resume-actions';
  const row = (id, role, agentMeta) => ({ id, clientId: id, sessionId: task, role, content: { text: id }, agentMeta });
  const retry = row('retry', 'user', { autoResume: true, autoResumeOutcome: 'failed' });
  const resumed = row('resumed', 'user', { autoResume: true, autoResumeOutcome: 'succeeded' });
  const nested = row('nested', 'user', { autoResume: true, parentUuid: 'child' });
  const messages = (...retries) => taskPage([row('after', 'assistant'), ...retries.toReversed(), row('before', 'assistant')], task);
  const actions = rows => rows.filter(item => item.actions).map(item => item.id);
  const page = messages(retry, resumed);
  const finished = messageActionRows(page, false, true);
  assert.deepEqual(actions(finished), ['before', 'after']);
  assert.equal(finished[0].forkable, true);
  assert.equal(finished[1].id, 'resumed');
  assert.equal(finished[1].title, '已重新连接');
  assert.equal(finished[1].actions, undefined);
  assert.deepEqual(actions(messageActionRows(page, true, true)), ['before']);
  assert.deepEqual(actions(messageActionRows(messages(nested), false, true)), ['after']);
  const mixed = messages(retry, nested);
  assert.deepEqual(actions(messageActionRows(mixed, false, true)), ['before', 'after']);
  assert.equal(mixed[2].boundary, false);
  const firstInput = taskPage([row('first', 'user'), retry], task);
  assert.equal(messageActionRows(firstInput, false, true).at(-1).rewindable, false);
});

test('task question history shows each answer once and waits for the pending request list', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#question-history');
  let view;
  const app = new Workspace(value => { view = value; });
  const task = 'example-task';
  const questions = [{ id: 'first', question: 'Which checks passed?', multiSelect: true }, { id: 'second', question: 'Any notes?' }];
  const request = { kind: 'ask_user_question', requestId: 'ask-1', questions };
  const record = (id, content) => ({ id, sessionId: task, role: 'ask_user', content });
  const setHistory = (...rows) => app.show({ messages: taskPage(rows.reverse(), task) });
  const pending = record('card', { ...request, status: 'pending' });
  app.resetTask();
  app.show({ task, linked: true });
  setHistory(pending);
  assert.equal(view.messages.length, 0);
  app.invoke = async () => [{ request }];
  await app.refreshCards(app.version);
  assert.equal(view.cards.length, 1);
  assert.equal(view.messages.length, 0);
  app.invoke = async () => [];
  await app.refreshCards(app.version);
  assert.equal(view.messages[0].questionHistory.items[0].status, 'unanswered');
  setHistory(record('card', JSON.stringify({ ...request, status: 'answered', answers: { first: '["Layout","History"]' }, skippedKeys: ['second'] })),
    { id: 'delivery', sessionId: task, role: 'user', clientId: 'question-reply:answered:ask-1:hash', content: { text: 'Duplicate delivery' } });
  assert.deepEqual(view.messages.map(row => row.id), ['card']);
  assert.deepEqual(view.messages[0].questionHistory.items.map(item => [item.status, item.answers]), [['answered', ['Layout', 'History']], ['skipped', []]]);
  setHistory(record('old', { question: 'Legacy?', reply: 'Yes', status: 'answered' }),
    record('partial', { questions, status: 'answered', answers: { first: 'Layout' }, answeredBy: { kind: 'shared_member', displayName: 'Sample' } }),
    record('withdrawn', { questions, status: 'cancelled', withdrawalReason: 'Covered elsewhere' }));
  assert.deepEqual(view.messages[0].questionHistory.items[0].answers, ['Yes']);
  assert.equal(view.messages[1].questionHistory.kind, 'partial');
  assert.equal(view.messages[1].questionHistory.responder.displayName, 'Sample');
  assert.equal(view.messages[2].questionHistory.items[0].status, 'withdrawn');
  assert.equal(view.messages[2].questionHistory.reason, 'Covered elsewhere');

  request.questions = [{ id: 'note', question: 'Optional note?' },
    { id: 'region', question: 'Choose a region', answerConstraints: { required: true, choices: ['West'] }, options: [{ label: 'West' }] }];
  app.ready = true;
  let entries = [{ request }], decision;
  app.invoke = async (channel, args) => {
    if (channel === 'maker:get-pending-interactions') return entries;
    assert.equal(channel, 'maker:resolve-interaction');
    decision = args[1];
    entries = [];
    return { accepted: true };
  };
  await app.refreshCards(app.version);
  app.editAnswer(request.requestId, 'note', null, false);
  app.editAnswer(request.requestId, 'region', null, false);
  assert.equal(view.cards[0].questions[1].skipped, false);
  await assert.rejects(app.decide(request.requestId, 'answer'), /检查回答/);
  app.editAnswer(request.requestId, 'region', 'West', true);
  await app.decide(request.requestId, 'answer');
  assert.deepEqual({ ...decision.answers }, { note: '', region: 'West' });
  assert.deepEqual(decision.skippedKeys, ['note']);
  entries = [{ request: { ...request, delivery: 'async' } }];
  await app.refreshCards(app.version);
  await app.decide(request.requestId, 'close');
  assert.deepEqual(decision, { kind: 'ask_user_question', answers: {} });
});

test('jump from a historical question and supplement only unanswered items through the task outbox', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#late-question');
  let view;
  const app = new Workspace(state => { view = state; });
  const task = 'question-task', req = 'request:42';
  const row = (id, role, content) => ({ id, role, sessionId: task, clientId: 'client-' + id, content });
  const history = [
    row('original', 'assistant', '![original](original.png)'),
    row('boundary', 'user', 'Next turn'),
    row('other', 'assistant', '![other](other.png)'),
    row('question', 'ask_user', {
      requestId: req, status: 'answered', answers: { first: 'Done' }, skippedKeys: ['skip'],
      questions: [{ id: 'first', question: 'Started?' }, { id: 'skip', question: 'Notes?' }, { id: 'remaining',
        question: 'Which mode in original.png?', options: [{ label: 'Light' }], answerConstraints: { required: true, choices: ['Light'] } }]
    })
  ];
  app.resetTask();
  app.ready = true;
  app.session = { id: 'owner' };
  app.cache = { write: async () => {} };
  app.deliverySupported = true;
  app.show({ task, device: 'host', linked: true, draft: 'keep this draft' });
  const publish = () => app.show({ messages: taskPage([...history].reverse(), task) });
  const receipt = () => view.messages.find(r => r.id === 'question').questionHistory;
  publish();
  assert.deepEqual(receipt().source, { clientId: 'client-original', kind: 'image' });
  assert.equal(app.revealQuestionMessage(receipt().source.clientId), 'original');
  assert.equal(receipt().canFollowUp, true);
  const input = [{ key: 'first', value: 'changed' }, { key: 'skip', value: 'also changed' }, { key: 'remaining', value: 'Light' }];
  let fail = true, projections = 0;
  const attempts = [], steers = [];
  app.invoke = async (channel, args) => {
    assert.equal(args[0], task);
    if (channel === 'local-db:sessions:get') return { id: task, workingDir: '/fixture', agentKind: 'codex', planMode: true };
    if (channel === 'maker:input:steer') { steers.push(args[1].clientId); return false; }
    if (channel === 'maker:input:get-projection') {
      projections++;
      return { inputDeliveryVersion: 1, pendingQueue: [], deliveryReceipts: [{ clientId: attempts[0].clientId, state: 'unknown' }] };
    }
    assert.equal(channel, 'maker:input:enqueue');
    attempts.push(args[1]);
    if (fail) throw new Error('lost reply');
    history.push({ ...row('supplement', 'user', JSON.parse(args[1].persistedContent)), clientId: args[1].clientId });
    return { pendingQueue: [] };
  };
  await assert.rejects(app.sendQuestionFollowUp(task, 'question', [{ key: 'remaining', value: 'Other' }]));
  assert.equal(attempts.length, 0);
  app.show({ running: true });
  await assert.rejects(app.sendQuestionFollowUp(task, 'question', input), /lost reply/);
  fail = false;
  await app.sendQuestionFollowUp(task, 'question', input);
  assert.equal(projections, 1);
  const display = '> Which mode in original.png?\n\nLight';
  const expected = 'question-reply:followup:' + req + ':' + createHash('sha256').update(display).digest('hex');
  assert.deepEqual(attempts.map(item => item.clientId), [expected, expected]);
  assert.deepEqual(steers, [expected, expected]);
  assert.equal(attempts[1].chatMessage.content, display);
  assert.equal(JSON.parse(attempts[1].persistedContent).text, display);
  assert.ok(attempts[1].text.startsWith(display) && attempts[1].text.includes('<cindy_question_context>'));
  assert.equal(attempts[1].createOpts.planMode, false);
  assert.equal(view.draft, 'keep this draft');
  publish();
  assert.deepEqual(receipt().items.map(item => item.status), ['answered', 'skipped', 'unanswered']);
  assert.deepEqual(receipt().followUp, { status: 'sent', clientId: expected });
  assert.equal(app.revealQuestionMessage(receipt().followUp.clientId), 'supplement');
  await app.sendQuestionFollowUp(task, 'question', input);
  assert.equal(attempts.length, 2);
  await assert.rejects(app.sendQuestionFollowUp('other-task', 'question', input));

  const request = { requestId: 'context-only', kind: 'ask_user_question', delivery: 'async', questions: [{ question: 'Ready?' }] };
  history.push(row('turn', 'user', 'New question'), row('origin', 'assistant', 'Starting here'),
    row('anchor', 'ask_user', { ...request, status: 'pending' }));
  publish();
  app.push('maker:interaction-request', { request, persistId: 'anchor' });
  assert.equal(view.cards[0].persistId, 'anchor');
  assert.equal(view.cards[0].source, undefined);
  app.push('maker:event', { persistId: 'after', event: { type: 'text', data: { text: 'Continuing while the question is open', isFullText: true } } });
  assert.deepEqual(view.cards[0].source, { clientId: 'client-origin', kind: 'context' });
  assert.equal(app.revealQuestionMessage(view.cards[0].source.clientId), 'origin');
  history.splice(history.findIndex(r => r.id === 'origin'), 1);
  publish();
  assert.deepEqual(view.cards[0].source, { clientId: 'client-anchor', kind: 'context' });
  assert.equal(app.revealQuestionMessage(view.cards[0].source.clientId), 'anchor');
  assert.equal(view.messages.find(r => r.id === 'anchor').questionHistory.origin, true);

  history.push(row('image-turn', 'user', 'See the generated image'),
    { ...row('tool', 'tool_use', { toolName: 'image', input: {} }), toolUseId: 'call' },
    { ...row('result', 'tool_result', { xdt_media_produced: ['xdt-image://sample/tool.png'] }), toolUseId: 'call' },
    row('image-question', 'ask_user', { status: 'answered', question: 'Which one in tool.png?', reply: 'Left' }));
  app.show({ running: false });
  publish();
  const imageTarget = view.messages.find(r => r.id === 'image-question').questionHistory.source;
  assert.deepEqual(imageTarget, { clientId: 'client-tool', kind: 'image' });
  assert.ok(!view.messages.some(r => r.clientId === 'client-tool'));
  assert.ok(app.revealQuestionMessage(imageTarget.clientId));
  assert.equal(view.messages.find(r => r.clientId === 'client-tool').workStep, true);
});

test('expanded task work pairs receipts and keeps individual disclosures through live updates', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#expanded-work');
  let view;
  const ws = new Workspace(value => { view = value; });
  const records = [];
  const add = (id, role, content, toolUseId) => records.push({ id, clientId: 'c-' + id, role, content, toolUseId,
    sessionId: 'task', createdAt: new Date(1000 * (records.length + 1)).toISOString() });
  const publish = running => ws.show({ device: 'host', task: 'task', running,
    messages: taskPage([...records].reverse(), 'task') });
  add('ask', 'user', 'Check the sample');
  add('read', 'tool_use', { toolName: 'Read', input: { file_path: 'sample.txt' } }, 'read-id');
  add('note', 'thinking', { text: '**Reviewing** the sample.\nA second line.' });
  add('done', 'tool_result', 'The file mentions an error in a historical example.', 'read-id');
  add('cmd', 'tool_use', { toolName: 'Bash', input: { command: 'sample-check --brief' } }, 'cmd-id');
  publish(true);
  const work = () => view.messages.find(row => row.role === 'work');
  ws.toggleWork(work().id);
  const steps = () => view.messages.filter(row => row.workStep);
  assert.deepEqual(steps().map(row => row.id), ['read','note','cmd']);
  assert.deepEqual([steps()[0].status,steps()[2].status], ['done','running']);
  assert.match(steps()[0].title, /sample.txt/);
  assert.equal(view.messages.some(row => row.id === 'done'), false);
  ws.toggleWork('cmd');
  records.find(row => row.id === 'cmd').id = 'stored-cmd';
  add('error', 'tool_result', 'Error: sample is missing', 'cmd-id');
  publish(true);
  assert.equal(steps()[2].status, 'error');
  assert.equal(steps()[2].expanded, true);
  assert.match(steps()[2].workOutput, /sample is missing/);
  assert.match(steps()[2].detail, /sample-check/);
  assert.deepEqual(ws.searchTask('sample is missing'), ['stored-cmd']);
  ws.toggleWork(work().id);
  assert.equal(steps().length, 0);
  add('final', 'assistant', 'Finished.');
  publish(false);
  ws.toggleWork(work().id);
  assert.deepEqual(steps().map(row => row.id), ['read','note','stored-cmd']);
  assert.ok(view.messages.some(row => row.id === 'final' && row.actions));
});

test('roster changes during login do not stall the companion avatar queue', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#portrait-queue');
  const app = new Workspace(() => {}, true);
  const rows = Array.from({ length: 5 }, (_, i) => ({ key: String(i), cloudImage: 'https://fixture.invalid/photo-' + i }));
  app.session = { id: 'owner' };
  app.state.companions = rows;
  app.companions = new Companions(app);
  const reads = [];
  app.cache = { read: async key => { reads.push(key[2]); return 'cached-photo'; } };
  let oldRowsVisible = true;
  const photos = rows.map((row, i) => app.companionAvatar(row, () => (i !== 2 && i !== 3) || oldRowsVisible));
  oldRowsVisible = false;
  const settled = await Promise.race([Promise.all(photos), new Promise(resolve => setImmediate(() => resolve('queue stalled')))]);
  assert.deepEqual(settled, ['cached-photo', 'cached-photo', '', '', 'cached-photo']);
  assert.deepEqual(reads, [rows[0].cloudImage, rows[1].cloudImage, rows[4].cloudImage]);
});

async function until(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    // real-wait: the relay reconnect and subscription fixtures publish from the controller's real timers.
    await pause(25);
  }
  assert.fail('Expected application state was not reached');
}

async function loginStepFixture(tag, request) {
  globalThis.harmonyPorts = { accountUrl: 'https://login.example.invalid', request, saveSession: async () => {} };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#' + tag);
  const app = new Workspace(() => {});
  app.id = 'harmony-test';
  app.locale = 'zh-CN';
  return app;
}

test('canceling a pending SSO save clears the cold-start prompt and preserves an immediate retry', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  for (const retry of [false, true]) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const launches = [];
    let pending, startedSaving = false;
    globalThis.harmonyPorts = {
      deviceIdentity: async () => 'phone',
      accountUrl: 'https://login.example.invalid',
      readSession: async key => key === 'cn.sso.pending' ? pending : null,
      saveSession: async (flow, key) => {
        assert.equal(key, 'cn.sso.pending');
        if (flow && !startedSaving) {
          startedSaving = true;
          started.resolve();
          await release.promise;
        }
        pending = flow;
      },
    };
    const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#cancel-save-' + retry);
    const app = new Workspace(() => {});
    await app.init({ startAbility: async want => { launches.push(new URL(want.uri)); } });
    app.show({ social: ['wechat'] });
    const first = app.startSSO('wechat', true);
    await started.promise;
    const cancel = app.cancelSSO();
    assert.equal(app.state.ssoWaiting, false);
    const next = retry ? app.startSSO('wechat', true) : undefined;
    release.resolve();
    await Promise.all([first, cancel, next]);
    assert.equal(launches.length, retry ? 1 : 0);
    const restored = new Workspace(() => {});
    await restored.init({});
    assert.equal(restored.state.ssoWaiting, retry);
    if (retry) assert.ok(pending.state === launches[0].searchParams.get('client_state'));
  }
});

test('a failed pending SSO write reports the failure and allows the next sign-in', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  let writes = 0;
  globalThis.harmonyPorts = {
    accountUrl: 'https://login.example.invalid',
    saveSession: async () => {
      if (++writes === 1) throw new Error('storage unavailable');
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#retry-sso-write');
  const app = new Workspace(() => {});
  let launches = 0;
  app.id = 'phone';
  app.locale = 'zh-CN';
  app.context = { startAbility: async () => { launches++; } };
  app.show({ social: ['wechat'] });
  await assert.rejects(app.startSSO('wechat', true), /storage unavailable/);
  assert.equal(app.state.ssoWaiting, false);
  assert.equal(launches, 0);
  await app.startSSO('wechat', true);
  assert.equal(launches, 1);
  assert.equal(app.state.ssoWaiting, true);
});

test('canceling organization discovery and account selection ignores late replies', async () => {
  let complete;
  const app = await loginStepFixture('cancel-login', () => new Promise(resolve => { complete = resolve; }));
  let launches = 0;
  app.context = { startAbility: async () => { launches++; } };
  const pending = app.discover('demo');
  app.clearMethods();
  complete({ region: 'cn', connections: [{ connectionId: 'demo' }] });
  await pending;
  assert.equal(launches, 0);
  assert.equal(app.state.ssoWaiting, false);
  await app.completeLogin({ status: 'select_account', loginTicket: 'test-only', accounts: [{ id: 'a' }] });
  const choosing = app.choose('a');
  app.clearMethods();
  complete({ status: 'sso_verification_required', verificationTicket: 'test-only', targetMasked: 'a@example.invalid', channel: 'email' });
  await choosing;
  assert.equal(app.state.verification, '');
  assert.deepEqual(app.state.accounts, []);
  assert.equal(app.ticket, undefined);
  await app.completeLogin({ status: 'sso_verification_required', verificationTicket: 'test-only', targetMasked: 'a@example.invalid', channel: 'email' });
  assert.equal(app.state.verificationChannel, 'email');
  app.clearMethods();
  assert.equal(app.verificationTicket, undefined);
  assert.equal(app.state.verification, '');
});

test('phone verification requests a challenge before sending, then signup and binding require separate confirmation', async () => {
  const calls = [];
  const app = await loginStepFixture('signup-bind', async (url, body) => {
    calls.push([url, body]);
    if (url.endsWith('/providers')) return { phone: true, region: 'cn', captcha: { requiredFor: ['phone_request_code'] } };
    if (url.endsWith('/request-code')) return { status: 'sent' };
    if (url.endsWith('/phone/verify-code')) return { status: 'signup_required', signupTicket: 'signup-test' };
    if (url.endsWith('/signup')) return { status: 'binding_required', bindType: 'email', bindTicket: 'bind-test' };
    if (url.endsWith('/binding/verify')) return { status: 'select_account', loginTicket: 'choose-test', accounts: [{ id: 'b' }] };
    assert.fail(url);
  });
  assert.equal(await app.code('sample'), false);
  assert.equal(calls.length, 1);
  const previous = app.state.captcha;
  app.clearMethods();
  assert.equal(await app.code('sample'), false);
  const url = app.state.captcha;
  assert.notEqual(url, previous);
  assert.equal(await app.captchaResult('sample', previous, '{}'), false);
  assert.match(url, /^https:\/\/login\.example\.invalid\/captcha\/turnstile\?/);
  const message = JSON.stringify({ type: 'cindy-captcha', ok: true, token: 'test-proof' });
  await assert.rejects(app.captchaResult('sample', url, '{}'));
  assert.equal(app.state.captchaFailed, true);
  app.retryCaptcha(url);
  assert.equal(await app.captchaResult('sample', url, message), false);
  assert.equal(await app.captchaResult('sample', app.state.captcha, message), true);
  assert.equal(calls[2][1].captchaToken, 'test-proof');
  assert.equal(await app.captchaResult('sample', url, message), false);
  await app.login('sample', '123456');
  assert.deepEqual(calls.at(-1)[1].capabilities,['signup_confirmation_v1']);
  assert.equal(app.state.signup, true);
  assert.equal(calls.length, 4);
  await app.signup();
  assert.equal(app.state.binding, 'email');
  assert.equal(app.state.signup, false);
  await app.bindingCode('a@example.invalid');
  await app.bindAccount('123456');
  assert.deepEqual(calls.at(-1)[1], { bindTicket: 'bind-test', email: 'a@example.invalid', code: '123456', deviceId: 'harmony-test' });
  assert.equal(app.state.accounts[0].id, 'b');
  app.clearMethods();
  await assert.rejects(app.signup());
  await assert.rejects(app.bindAccount('123456'));
  let social;
  app.context={startAbility:async want=>{social=new URL(want.uri);}};
  app.show({social:['wechat']});
  await app.startSSO('wechat',true);
  assert.equal(social.pathname,'/api/auth/social/wechat/authorize');
  assert.equal(social.searchParams.get('capabilities'),'signup_confirmation_v1');
});

test('a rejected or silent captcha can be retried without accepting stale results or sending a code twice', async t => {
  const requests = [];
  const app = await loginStepFixture('retry-captcha', async url => {
    requests.push(url);
    if (url.endsWith('/providers')) return { region: 'cn', phone: true, captcha: { requiredFor: ['phone_request_code'] } };
    return { status: 'sent' };
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await app.code('sample');
  const first = app.state.captcha;
  const rejected = JSON.stringify({ type: 'cindy-captcha', ok: false, code: 'timeout' });
  const success = JSON.stringify({ type: 'cindy-captcha', ok: true, token: 'mock-proof' });
  assert.equal(await app.captchaResult('sample', first, rejected), false);
  assert.equal(app.state.captchaFailed, true);
  app.retryCaptcha(first);
  const second = app.state.captcha;
  assert.notEqual(first, second);
  assert.equal(app.state.captchaFailed, false);
  assert.equal(await app.captchaResult('sample', first, success), false);
  t.mock.timers.tick(120000);
  assert.equal(app.state.captchaFailed, true);
  assert.equal(await app.captchaResult('sample', second, success), false);
  assert.equal(requests.length, 1);
  app.retryCaptcha(second);
  const third = app.state.captcha;
  assert.equal(await app.captchaResult('sample', third, success), true);
  assert.equal(await app.captchaResult('sample', third, success), false);
  assert.equal(requests.length, 2);
  await app.code('sample');
  app.clearMethods();
  t.mock.timers.tick(120000);
  assert.equal(app.state.captcha, '');
  assert.equal(app.state.captchaFailed, false);
});

test('Harmony and the shared login parser agree on handoff data and optional device fields', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const auth = await build({
    stdin: {
      contents: `
        export { decodeQrLoginUrl as shared } from '../../../packages/auth-client/src/qrLoginPayload.ts';
        export { decodeQrLoginUrl as harmony } from '../entry/src/main/ets/services/sso.js';
      `,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    },
    platform: 'node', bundle: true, format: 'esm', write: false, plugins: nativeTestPlugins(),
  });
  const { shared, harmony } = await import('data:text/javascript;base64,' + Buffer.from(auth.outputFiles[0].text).toString('base64'));
  const valid = { v: 1, k: 'h', r: 'cn', i: 'a'.repeat(16), t: 'b'.repeat(32) };
  for (const patch of [{}, { r: 'global', n: '电脑', p: 'darwin' }, { i: 'short' }, { t: 'short' },
    { n: 'x'.repeat(65) }, { p: 'x'.repeat(17) }, { k: 'unknown' }, { v: 2 }, { r: 'other' }]) {
    const uri = 'https://cindy.cn/app/login?cindy_login=' + Buffer.from(JSON.stringify({ ...valid, ...patch })).toString('base64url');
    const reference = shared(uri);
    const actual = harmony(uri);
    assert.deepEqual(actual || null, reference && { id: reference.id, scanToken: reference.scanToken, region: reference.region });
  }
});

test('Harmony HTTP errors preserve Retry-After deadlines on throttled polls, accounting for server clock skew', async t => {
  const response = { responseCode: 429, header: { 'Retry-After': '7' }, result: '{}' };
  globalThis.harmonyPollHttp = { RequestMethod: { GET: 'GET' }, createHttp: () => ({ request: async () => response, destroy() {} }) };
  t.after(() => { delete globalThis.harmonyPollHttp; });
  const source = await build({
    entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/services/platform.js', import.meta.url))],
    platform: 'node', bundle: true, format: 'esm', write: false,
    plugins: [{ name: 'mock-native-http', setup(builder) {
      builder.onResolve({ filter: /^@(ohos|hms)\./ }, args => ({ path: args.path, namespace: 'port' }));
      builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({
        contents: args.path === '@ohos.net.http' ? 'export default globalThis.harmonyPollHttp' : 'export default {}',
      }));
    } }],
  });
  const { request } = await import('data:text/javascript;base64,' + Buffer.from(source.outputFiles[0].text).toString('base64'));
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  const poll = () => request('https://login.example.invalid/poll');
  await assert.rejects(poll(), { httpStatus: 429, retryAt: Date.now() + 7000 });
  response.responseCode = 503;
  response.header = { date: 'Tue, 05 Sep 2023 00:00:00 GMT', 'retry-after': 'Tue, 05 Sep 2023 00:00:11 GMT' };
  await assert.rejects(poll(), { httpStatus: 503, retryAt: Date.now() + 11000 });
  response.header = { 'retry-after': '1.5' };
  await assert.rejects(poll(), error => error.httpStatus === 503 && error.retryAt === undefined);
});

test('scan login keeps the same claim on connection errors, honors Retry-After and stops on cancellation or expiry', async t => {
  const wire = { v: 1, k: 'h', r: 'cn', i: 'x'.repeat(16), t: 'y'.repeat(32) };
  const url = 'https://cindy.cn/app/login?cindy_login=' + Buffer.from(JSON.stringify(wire)).toString('base64url');
  let claims = 0, polls = 0;
  const app = await loginStepFixture('qr-retry', async endpoint => {
    if (endpoint.endsWith('/claim')) {
      claims++;
      return { status: 'claimed', expiresAt: new Date(Date.now() + 60000).toISOString() };
    }
    polls++;
    if (polls === 1 || polls === 4) throw Error('connection interrupted');
    if (polls === 2) throw Object.assign(Error('busy'), { httpStatus: 429, retryAt: Date.now() + 7000 });
    if (polls === 3) return { status: 'approved', outcome: { status: 'signup_required', signupTicket: 'test' } };
    if (polls === 5) throw Object.assign(Error('retry too late'), { httpStatus: 503, retryAt: Date.now() + 65000 });
    throw Object.assign(Error('invalid'), { code: 'INVALID_QR_LOGIN' });
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1700000000000 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const login = app.scanLogin(url);
  await flush();
  assert.equal(polls, 1);
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(polls, 2);
  t.mock.timers.tick(6999);
  await flush();
  assert.equal(polls, 2);
  t.mock.timers.tick(1);
  await login;
  assert.equal(claims, 1);
  assert.equal(polls, 3);
  assert.equal(app.state.signup, true);
  const cancelled = app.scanLogin(url);
  await flush();
  app.clearMethods();
  await cancelled;
  t.mock.timers.tick(60000);
  assert.equal(polls, 4);
  await assert.rejects(app.scanLogin(url), { feedbackKey: 'login_verify' });
  assert.equal(polls, 5);
  await assert.rejects(app.scanLogin(url));
  assert.equal(polls, 6);
  assert.equal(app.state.qrWaiting, false);
  await assert.rejects(app.scanLogin(url + '&cindy_login=duplicate'));
  assert.equal(claims, 4);
});

test('scan login only claims CN handoffs and ignores approval after cancellation', async () => {
  const url = region => 'https://cindy.cn/app/login?cindy_login=' + Buffer.from(JSON.stringify({
    v: 1, r: region, k: 'h', i: 'a'.repeat(16), t: 'b'.repeat(32),
  })).toString('base64url');
  let complete;
  let claims = 0;
  const app = await loginStepFixture('qr-claim', async (endpoint, body) => {
    if (endpoint.endsWith('/claim')) {
      claims++;
      assert.equal(body.clientType, 'mobile');
      assert.ok(body.pollSecretHash);
      assert.ok(!body.pollSecret);
      return { status: 'claimed', expiresAt: new Date(Date.now() + 60000).toISOString() };
    }
    assert.ok(endpoint.endsWith('/poll'));
    return new Promise(resolve => { complete = resolve; });
  });
  await assert.rejects(app.scanLogin(url('global')));
  await assert.rejects(app.scanLogin('not a handoff'));
  assert.equal(claims, 0);
  const login = app.scanLogin(url('cn'));
  await until(() => !!complete);
  app.clearMethods();
  complete({ status: 'approved', outcome: { status: 'signup_required', signupTicket: 'invalid' } });
  await login;
  assert.equal(app.state.qrWaiting, false);
  assert.equal(app.state.signup, false);
});

test('restore login and delivery on relaunch, then open the bound host or cloud companion conversation', async t => {
  const jwt = 'test.' + Buffer.from(JSON.stringify({exp: Date.now()/1000 + 3600})).toString('base64url') + '.test';
  const login = { status: 'ok', accessToken: jwt, refreshToken: 'fixture', membership: { id: 'account', displayName: 'Fixture', email: 'fixture@example.invalid', avatarUrl: 'https://fixture.invalid/avatar' } };
  const host = { id: 'task', workingDir: '/fixture', title: 'Fixture task', agentKind: 'codex', model: 'fixture' };
  const rows = [{ id: 'first', sessionId: 'task', content: {text: 'existing'} }];
  const secrets = new Map();
  let homeSnapshotRace = false;
  const actor = '10000000-0000-4000-8000-000000000001', room = '08fd0aa5-94d7-4d86-ae90-7d77291d786c';
  const groupId = '30000000-0000-4000-8000-000000000003';
  const hiddenId = '40000000-0000-4000-8000-000000000004';
  const self = '50000000-0000-4000-8000-000000000005';
  const groupRoom = { id: groupId, name: 'Writer', kind: 'group', state: 'joined', created_at: '2026-01-01T00:00:00Z', head: '53' };
  const groupPost = { seq: '51', content: [{type:'text',text:'Latest group post'}], createdAt: '2026-02-01T00:00:00Z' };
  const topicReply = { seq: '53', threadRootId: 'topic', content: [{type:'text',text:'Reply inside a topic'}], createdAt: '2026-02-02T00:00:00Z' };
  let groupMessages = [topicReply, { seq: '52', deleted: true }, groupPost];
  let mainPageUnavailable = false;
  let mainPageReads = 0;
  let readerName = 'Reader';
  let joined = true, snapshotUnavailable = false;
  const unrelatedRooms = Array.from({length: 100}, (_, i) => ({ id: '60000000-0000-4000-8000-' + String(i).padStart(12, '0'), kind: 'direct', state: 'joined' }));
  const ref = { collectionId: 'teammates', kind: 'bot', id: 'writer' };
  let quotedInput, localGroupInput;
  let canonical = 'buddy-session', cloudReads = 0, delayedCloud;
  const blobAvatar = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';
  const publicPhoto = 'https://fixture.invalid/avatar.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=', 'base64');
  let avatarFetches = 0, publicFetches = 0, publicPhotoReady = false, photoTimeout = false;
  const buddyResource = () => ({ ref, display: { title: 'Writer', preview: 'Hosted recent message', timestamp: Date.parse('2026-01-20T00:00:00Z'), avatar: { kind: 'media', value: blobAvatar, fallbackText: 'W' } }, links: [{ rel: 'conversation',
    target: { kind: 'session', sessionId: canonical } }] });
  let phoneName = 'Cindy HarmonyOS';
  let socket, authorizeUrl, exchanges = 0, count = 0, subscriptions = 0, refreshes = 0;
  globalThis.harmonyPorts = {
    homeDisplayPreferences: () => ({ getSync: (_key, fallback) => fallback }),
    downloadAvatarBytes: async address => {
      if ([publicPhoto + '?group', publicPhoto + '?sixth'].includes(address)) return png;
      assert.equal(address, publicPhoto); publicFetches++;
      if (photoTimeout) throw Object.assign(new Error('connection timed out'), { code: 2300028 });
      return publicPhotoReady ? png : Buffer.from('<html>not an image</html>');
    },
    accountUrl: 'https://fixture.invalid', directoryUrl: '/devices', relayUrl: 'wss://fixture.invalid',
    deviceIdentity: async () => 'phone', saveSession: async (s,k='session') => { secrets.set(k,s); }, readSession: async (k='session') => secrets.get(k),
    async patchSelfName(id, value, token) {
      assert.equal(id, 'phone'); assert.equal(token, jwt);
      phoneName = value ?? 'Cindy HarmonyOS'; return {deviceId:id, name:phoneName};
    },
    async request(url, body, token) {
      if (url.endsWith('/v1/me')) return { actor: { id: self, kind: 'human' }, capabilities: { companionHome: true, conversationListStateVersion: 1 } };
      if (url.endsWith('/v1/conversation-list-state?limit=100')) return [{ conversationId: hiddenId, hidden: true, revision: 1 }];
      if (url.endsWith('/v1/conversations?limit=100')) return unrelatedRooms;
      if (url.endsWith('/v1/conversations?limit=100&after=' + unrelatedRooms.at(-1).id)) return [
        ...(joined ? [groupRoom] : []), { ...groupRoom, id: hiddenId }, { id: room, kind: 'direct', state: 'joined', head: '1' }];
      if (url.endsWith('/' + groupId + '/snapshot') && snapshotUnavailable) throw Object.assign(new Error('Offline'), { httpStatus: 503 });
      if (url.endsWith('/' + groupId + '/snapshot')) return { room: { ...groupRoom, topic: 'Topic', description: 'About the group' }, members: [
        { id: actor, kind: 'bot', name: 'Mimi', state: 'joined', groupAvatar: publicPhoto + '?group', avatar: '🐱' },
        { id: self, kind: 'human', name: 'Me', state: 'joined', role: 'owner', avatar: '🌱' },
        ...unrelatedRooms.slice(0, 4).map(({ id }, i) => ({ id, kind: 'human', name: i === 0 ? readerName : 'Reader', state: 'joined', avatar: i === 3 ? publicPhoto + '?sixth' : null })),
        { id: hiddenId, kind: 'human', name: 'Former member', state: 'left' }], messages: groupMessages };
      if (url.endsWith('/' + groupId + '/messages?limit=20')) {
        mainPageReads++;
        if (mainPageUnavailable) throw new Error('transient group history read failure');
        return [groupPost];
      }
      if (url.includes('/' + groupId + '/messages?')) {
        assert.equal(body, undefined);
        if (url.endsWith('&before=2')) return [{ id: 'm1', seq: '1', authorId: actor, author: { name: 'Mimi' }, content: [{ type: 'text', text: 'first' }] }];
        return Array.from({length: 100}, (_, i) => ({ id: 'm' + (101-i), seq: String(101-i), authorId: i === 0 ? self : actor,
          author: { name: i === 0 ? 'Me' : 'Global bot name' }, content: [{ type: 'text', text: 'turn ' + i }] }));
      }
      if (url.endsWith('/' + room + '/messages?limit=1')) return [{ seq:'1', content:[{type:'text', text:'Cloud transcript'}] }];
      if (url.endsWith('/v1/actors')) return [
        { id: actor, externalId: 'cloud', kind: 'bot', homeDeviceId: 'offline', name: 'Writer', avatar: publicPhoto },
        { id: room, externalId: 'writer', kind: 'bot', homeDeviceId: 'host', name: 'Writer' },
        { id: room, externalId: 'deleted', kind: 'bot', disabled: true, homeDeviceId: 'offline', name: 'Gone' },
      ];
      if (url.endsWith('/v1/conversations')) {
        if (body.participants[0] === room) {
          assert.equal(body.operationId, 'companion-room:' + room);
          return { id: roomUuid(713) };
        }
        assert.deepEqual(body.participants, [actor]);
        assert.equal(body.operationId, 'companion-room:' + actor);
        return { id: room };
      }
      if (url.endsWith('/v1/conversations/' + roomUuid(713) + '/messages?limit=100')) return [];
      if (url.endsWith('/v1/conversations/' + room + '/messages?limit=100')) {
        cloudReads++;
        if (delayedCloud) await delayedCloud;
        return [{ id: 'first-cloud', authorId: actor, seq: '1', content: [{ type: 'text', text: 'Cloud transcript' }] }];
      }
      if (url.endsWith('/sso/discovery')) return { region:'cn', orgName:'Fixture',
        connections:[{connectionId:'fixture',connectionName:'Test SAML'}] };
      if (url.endsWith('/token')) {
        exchanges++;
        assert.equal(body.code, 'one-use');
        assert.equal(createHash('sha256').update(body.codeVerifier).digest('base64url'), authorizeUrl.searchParams.get('code_challenge'));
        return login;
      }
      if (url.endsWith('/providers')) return { region: 'cn', phone: true };
      if (url.endsWith('/request-code')) { assert.equal(body.locale, 'zh-CN'); return { status: 'sent' }; }
      if (url.endsWith('/verify-code')) return login;
      if (url.endsWith('/refresh')) { assert.equal(body.refreshToken, 'fixture'); refreshes++; return login; }
      assert.equal(url, '/devices'); assert.equal(token, jwt);
      return { devices: [{deviceId:'phone',isSelf:true,name:phoneName}, {deviceId:'host',name:'Desktop',online:true,remoteControlEnabled:true}] };
    },
    createSocket(url, headers) {
      assert.equal(headers.authorization, 'Bearer ' + jwt);
      const events = new Map();
      function emit(kind, ...args) { for (const cb of events.get(kind) || []) cb(...args); }
      function received(frame) { emit('message', JSON.stringify({v:1, ...frame})); }
      socket = {
        on(kind, fn) { events.set(kind, [...events.get(kind) || [],fn]); },
        close() { emit('close', 1006); },
        push(channel,payload) { received({kind:'push',src:'host',payload:{channel,payload}}); },
        send(raw) {
          const frame = JSON.parse(raw);
          queueMicrotask(() => {
            const reply = (kind,payload) => received({kind,id:frame.id,src:'host',dst:'phone',payload});
            if (frame.kind === 'hello') return reply('hello-ack',{serverProtocolVersion:1,deviceId:'phone',userId:'account'});
            if (frame.kind === 'link-open') return reply('link-accept',{appVersion:'fixture',allowlistHash:'fixture'});
            if (frame.kind !== 'invoke') return;
            const {channel,args} = frame.payload;
            let result;
            switch (channel) {
              case 'device-link:media:fetch':
                if (args[0].url === blobAvatar) {
                  avatarFetches++;
                  assert.deepEqual(args, [{ url: blobAvatar, thumbnail: true, prepareOnly: false }]);
                } else {
                  assert.equal(frame.dst, 'host');
                  assert.equal(args[0].url, 'cindy-media://blobs/' + 'e'.repeat(64) + '.png');
                  assert.equal(args[0].prepareOnly, !args[0].thumbnail);
                }
                result = { size: png.length, mimeType: 'image/png', inlineBase64: png.toString('base64') }; break;
              case 'maker:remote-resources:manifest':
                result = {collections: [{ id: 'bot-groups', resourceKind: 'bot-group' }]}; break;
              case 'maker:remote-resources:list':
                if (args[0].collectionId === 'bot-groups') {
                  result = { items: [groupId, hiddenId, 'legacy'].map(id => ({ ref: { collectionId: 'bot-groups', kind: 'bot-group', id },
                    display: { title: 'Writer', subtitle: 'Local member', preview: 'Local recent message', timestamp: 4 }, links: [{ rel: 'member', target: {kind:'resource', ref}, label:'Writer' }] })) }; break;
                }
                assert.equal(args[0].collectionId, 'teammates');
                result = { items: [buddyResource()] }; break;
              case 'maker:remote-resources:invoke':
                assert.equal(args[0].actionId, 'send');
                assert.equal(args[0].resourceRef.id, 'legacy');
                localGroupInput = args[0].input;
                break;
              case 'maker:remote-resources:get':
                if (args[0].ref.kind === 'bot-group') {
                  assert.equal(args[0].ref.id, 'legacy');
                  result = { ref: args[0].ref, blocks: [{ primitive: 'bot-group-chat', data: { id: 'legacy', name: 'Writer',
                    topic: 'Local topic', members: [{ botId: 'writer', name: 'Writer' }, { botId: 'other', name: 'Other', avatar: '🌿' }], messages: [{ id: 'local', sequence: 1, kind: 'message', authorKind: 'bot', authorName: 'Bot',
                      content: 'local history', createdAt: 23 }, { id: 'local-photo-row', sequence: 2, kind: 'message',
                      authorKind: 'bot', authorName: 'Bot', content: '', createdAt: 24, attachments: [
                        {id:'photo',name:'image.png',category:'image',mimeType:'image/png',url:'cindy-media://blobs/' + 'e'.repeat(64) + '.png'}
                      ] }] } }] }; break;
                }
                assert.deepEqual(args[0].ref, ref);
                result = buddyResource(); break;
              case 'maker:schedule:list': result = []; break;
              case 'maker:schedule:list-sidebar-index-runs': result = {runs:[]}; break;
              case 'maker:list-active':
                result = {format:'active-sessions-v2',sessions:[]};
                if (homeSnapshotRace) {
                  homeSnapshotRace = false;
                  socket.push('local-db:sessions:activity', {sessionId:'task',phase:'needs-interaction',attention:true});
                }
                break;
              case 'maker:get-pending-interactions': result = []; break;
              case 'maker:goal:get-status': result = null; break;
              case 'maker:input:get-projection': result = {inputDeliveryVersion:1, deliveryReceipts:(args[1]?.deliveryClientIds || []).map(id => ({
                clientId: id, state: rows.some(r => r.id === id) ? 'accepted' : 'unknown'
              }))}; break;
              case 'local-db:sessions:list': result = [host]; break;
              case 'sidebar-settings:get-project-aliases': result = { platform: 'darwin', aliases: [] }; break;
              case 'local-db:sessions:get': result = args[0] === 'task' ? host : { ...host, id: args[0], source: 'bot', status: 'active' }; break;
              case 'maker:get-session-agent-switch-intent': result = null; break;
              case 'local-db:messages:list': result = rows.slice().reverse(); break;
              case 'device-link:unsubscribe': break;
              case 'device-link:subscribe': subscriptions++; break;
              case 'maker:input:enqueue':
                if (args[0] === 'buddy-session') { quotedInput = JSON.parse(args[1].persistedContent); break; }
                count++;
                assert.equal(args[0],host.id);
                rows.push({id:args[1].clientId,sessionId:'task',content:args[1].persistedContent});
                socket.close();
                return;
              default: assert.fail('Unexpected invoke ' + channel);
            }
            reply('invoke-result',{ok:true,result:result ?? null});
          });
        }
      };
      setTimeout(() => emit('open'),0);
      return socket;
    }
  };
  const { Workspace, receiveWant, matchingCompanions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  let state;
  let app = new Workspace(s => { state = s; });
  t.after(() => { app.client?.stop(); delete globalThis.harmonyPorts; });
  await app.init({});
  app.setLocale('zh-Hans');
  await app.code('fixture');
  await assert.rejects(app.login('fixture', '12345'), /六位/);
  await app.login('fixture','123456');
  await until(() => state?.relay === 'online' && state?.devices.length);
  assert.equal(state.selfName, 'Cindy HarmonyOS');
  await app.renameSelf('  Test Harmony  '); assert.equal(state.selfName, 'Test Harmony');
  await app.devices(); assert.equal(state.selfName, 'Test Harmony');
  await assert.rejects(app.renameSelf('  '));
  await app.renameSelf(null); assert.equal(state.selfName, 'Cindy HarmonyOS');
  await app.openDevice('host');
  await app.openTask('task');
  assert.equal(state.messages[0].title,'existing');
  rows.push(
    {id:'own-message',sessionId:'task',role:'user',content:'own'},
    {id:'guest-message',sessionId:'task',role:'user',content:'guest',agentMeta:{sharedTaskAuthor:{accountId:'guest',displayName:'Guest'}}},
  );
  await app.history(app.version);
  assert.equal(state.messages.find(m => m.id === 'own-message').ownBubble, true);
  assert.equal(state.messages.find(m => m.id === 'guest-message').ownBubble, false);
  rows.splice(-2);
  await app.history(app.version);
  socket.push('maker:event',{sessionId:'task',persistId:'older-block',event:{type:'text',data:{text:'Read',isFinal:false}}});
  rows.push({id:'stored-block', clientId:'older-block', sessionId:'task', role:'assistant', content:'Reading files'});
  await app.history(app.version);
  socket.push('maker:event',{sessionId:'task',persistId:'older-block',event:{type:'text',data:{text:'Read',isFinal:false,isFullText:true}}});
  assert.deepEqual(state.messages.filter(m => m.title.startsWith('Read')).map(m => m.title), ['Reading files']);
  assert.equal(state.live, '');
  rows.pop();
  await app.history(app.version);
  socket.push('maker:event',{sessionId:'task',event:{type:'text',data:{text:'partial'}}});
  assert.equal(state.live,'partial');
  await assert.rejects(app.send('one input'));
  rows.push({id:'reply',sessionId:'task',content:{text:'finished while offline'}});
  await until(() => state.messages.length === 3);
  assert.deepEqual(state.messages.map(m => m.title),['existing','one input','finished while offline']);
  assert.equal(subscriptions,2);
  assert.equal(count,1);
  app.client.stop();
  host.pinnedAt = '2026-01-02T00:00:00Z';
  homeSnapshotRace = true;
  app = new Workspace(s => { state = s; }, true);
  await app.init({});
  await until(() => state?.linked && state.tasks.length);
  assert.equal(state.tasks[0].pinnedAt, host.pinnedAt);
  assert.equal(state.tasks[0].project, '/fixture');
  assert.equal(state.tasks[0].rightStatus, 'awaiting');
  for (const [phase, attention, expected] of [
    ['running',false,'running'], ['error',true,'error'], ['completed',true,'done'], ['completed',false,'time'],
  ]) {
    socket.push('local-db:sessions:activity', {sessionId:'task',phase,attention});
    assert.equal(state.tasks[0].rightStatus, expected);
  }
  await app.openTask('task');
  assert.equal(refreshes,1);
  assert.equal(state.accountEmail, login.membership.email);
  assert.equal(state.accountAvatar, login.membership.avatarUrl);
  assert.equal(secrets.get('session').email, undefined);
  assert.equal(state.messages.at(-1).title,'finished while offline');
  assert.equal(count,1);

  await app.back();
  await app.refreshCompanions();
  assert.equal(state.companions.length, 4);
  const group = state.companions[0];
  assert.deepEqual(state.companions.map(row => row.id), [groupId, 'writer', 'legacy', 'cloud']);
  assert.deepEqual(matchingCompanions(state.companions, 'Local member', 'host').map(row => row.id), ['legacy']);
  assert.deepEqual(matchingCompanions(state.companions, 'ｍＩＭＩ', 'host').map(row => row.id), [groupId]);
  assert.equal(matchingCompanions(state.companions, 'writer', '').length, 4);
  assert.equal(state.companions.filter(row => row.id === groupId).length, 1);
  assert.ok(!state.companions.some(row => row.id === hiddenId));
  const localGroup = state.companions.find(row => row.id === 'legacy');
  assert.equal(group.preview, 'Latest group post');
  assert.equal(group.updated, Date.parse(groupPost.createdAt));
  assert.equal(mainPageReads, 0);
  groupMessages = [topicReply];
  groupRoom.head = '54';
  mainPageUnavailable = true;
  readerName = 'Renamed reader';
  await app.refreshCompanions();
  const partialGroup = state.companions.find(row => row.id === groupId);
  assert.equal(partialGroup.faces[2].title, readerName);
  assert.deepEqual(partialGroup.faces[0], group.faces[0]);
  assert.equal(partialGroup.preview, group.preview);
  assert.equal(mainPageReads, 1);
  mainPageUnavailable = false;
  readerName = 'Reader';
  for (const head of ['54', '55']) {
    groupRoom.head = head;
    await app.refreshCompanions();
    const refreshed = state.companions.find(row => row.id === groupId);
    assert.deepEqual([refreshed.preview, refreshed.updated], [group.preview, group.updated]);
    assert.equal(mainPageReads, 2);
  }
  groupRoom.head = '56';
  groupMessages = [{ ...groupPost, seq: '56', content: [{type:'text',text:'New main post'}] }];
  await app.refreshCompanions();
  assert.equal(state.companions.find(row => row.id === groupId).preview, 'New main post');
  assert.equal(mainPageReads, 2);
  assert.deepEqual(group.faces.slice(0, 2).map(face => face.cloudImage || face.avatar), [publicPhoto + '?group', '🌱']);
  assert.equal(await app.companionAvatar(group.faces[0], () => true), 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(localGroup.faces[0].avatarImage, blobAvatar);
  assert.equal(localGroup.preview, 'Local recent message');
  assert.equal(state.companions.find(row => row.actor === actor).preview, 'Cloud transcript');
  assert.equal(state.companions.find(row => row.id === 'writer').preview, 'Hosted recent message');
  await app.openCompanion(localGroup.key);
  assert.equal(state.cloudMessages[0].title, 'local history');
  assert.equal(state.cloudMessages[0].createdAt, new Date(23).toISOString());
  assert.equal(state.cloudMessages[1].title, '');
  assert.equal(await app.roomThumbnail('local-photo-row', 'photo', () => true), 'data:image/png;base64,' + png.toString('base64'));
  assert.equal((await app.roomFile('local-photo-row','photo')).url, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(state.cloudProfile.topic, 'Local topic');
  assert.deepEqual(state.cloudProfile.members.map(member => member.title), ['Writer', 'Other']);
  assert.equal(state.cloudProfile.members[0].avatarImage, blobAvatar);
  assert.equal(state.cloudProfile.members[1].avatar, '🌿');
  await app.sendRoom('local reply', ['writer'], [], '');
  assert.equal(localGroupInput.text, 'local reply');
  assert.deepEqual(localGroupInput.mentions.botIds, ['writer']);
  assert.ok(localGroupInput.clientId);
  await assert.rejects(app.sendRoom('', [], [{ id: 'unsupported', name: 'image' }], ''), /附件/);
  app.closeCloudCompanion();
  await app.openCompanion(group.key);
  assert.equal(group.faces.length, 5);
  assert.equal(state.cloudProfile.topic, 'Topic');
  assert.equal(state.cloudProfile.description, 'About the group');
  assert.deepEqual(state.cloudProfile.members.map(m => m.title), ['Mimi', 'Me', 'Reader', 'Reader', 'Reader', 'Reader']);
  assert.equal(new Set(state.cloudProfile.members.map(m => m.key)).size, 6);
  assert.equal(state.cloudProfile.members[1].role, 'owner');
  const sixth = state.cloudProfile.members[5];
  assert.equal(await app.companionAvatar(sixth, () => true), 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(state.cloudMessages.length, 100);
  assert.equal(state.cloudMessages.at(-1).role, 'user');
  assert.equal(state.cloudMessages[0].author, 'Mimi');
  await app.cloudHistory(true);
  assert.equal(state.cloudMessages[0].title, 'first');
  assert.equal(state.cloudOlder, false);
  groupRoom.revision = 2;
  snapshotUnavailable = true;
  await app.refreshCompanions();
  assert.equal(state.cloudCompanion.key, group.key);
  assert.equal(state.cloudProfile, undefined);
  assert.equal(await app.companionAvatar(sixth, () => true), '');
  snapshotUnavailable = false;
  await app.retryGroupProfile();
  assert.equal(state.cloudProfile.members.length, 6);
  joined = false;
  await app.refreshCompanions();
  assert.equal(state.cloudCompanion, undefined);
  assert.deepEqual(state.cloudMessages, []);
  assert.ok(!state.companions.some(row => row.id === groupId));
  assert.equal(state.cloudProfile, undefined);
  assert.equal(await app.companionAvatar(sixth, () => true), '');
  assert.equal(await app.companionAvatar(group.faces[0], () => true), '');
  const hosted = state.companions.find(row => row.host === 'host' && !row.group);
  const cloud = state.companions.find(row => row.actor === actor);
  assert.equal(hosted.title, cloud.title);
  const visible = () => true, image = 'data:image/png;base64,' + png.toString('base64');
  assert.equal(await app.companionAvatar(hosted, () => false), '');
  assert.deepEqual(await Promise.all([app.companionAvatar(hosted, visible), app.companionAvatar(hosted, visible)]), [image, image]);
  assert.equal(await app.companionAvatar(hosted, visible), image);
  assert.equal(avatarFetches, 1);
  assert.equal(await app.companionAvatar(cloud, visible), '');
  await t.test('recover visible portraits after login', async sub => {
    sub.mock.timers.enable({ apis: ['setTimeout'] });
    photoTimeout = true;
    let onScreen = true;
    const left = app.companionAvatar(cloud, () => onScreen);
    const stayed = app.companionAvatar(cloud, visible);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(publicFetches, 2);
    onScreen = false;
    photoTimeout = false;
    publicPhotoReady = true;
    sub.mock.timers.tick(5000);
    assert.deepEqual(await Promise.all([left, stayed]), ['', image]);
  });
  assert.equal(await app.companionAvatar(cloud, visible), image);
  assert.equal(publicFetches, 3);
  assert.ok(!state.tasks.some(row => row.id === canonical));
  const call = { version: 1, callId: 'call', startedAt: 1000, endedAt: 62000, turns: [], handoffs: [] };
  const callRow = { id: 'empty-call', sessionId: canonical, role: 'assistant', content: '', agentMeta: { voiceCall: call } };
  rows.push(callRow, { ...callRow, id: 'spoken-call', agentMeta: { voiceCall: { ...call,
    turns: [{ id: 'u', role: 'user', text: 'fixture question', complete: true, createdAt: 1001 },
      { id: 'a', role: 'assistant', text: 'fixture reply', complete: true, createdAt: 1002 }],
    handoffs: [{ id: 'task', inputId: 'u', state: 'accepted', text: 'fixture question' }] } } });
  rows.push({ id: 'blank-after-call', sessionId: canonical, role: 'assistant', content: '' });
  await app.loadCompanionCall(hosted.key);
  assert.equal(state.companions.find(row => row.key === hosted.key).recentCall, true);
  await app.openCompanion(hosted.key);
  assert.deepEqual(state.messages.map(row => row.id), ['spoken-call']);
  assert.deepEqual(state.messages[0].voiceCall.lines.map(line => [line.role, line.text, line.status]), [
    ['user', 'fixture question', 'accepted'], ['assistant', 'fixture reply', undefined],
  ]);
  assert.equal(state.task, canonical);
  assert.deepEqual(state.taskCompanion, { ...hosted, recentCall: true });
  rows.push({ id: 'quote-source', clientId: 'stable-client-id', sessionId: canonical, role: 'user',
    content: { text: 'existing question' }, createdAt: '2026-01-02T00:00:00Z' });
  await app.history(app.version);
  app.quoteCompanion('quote-source');
  assert.equal(state.companionQuote.clientId, 'stable-client-id');
  await app.send('reply');
  assert.deepEqual(quotedInput.replyQuote, { role: 'user', clientId: 'stable-client-id', excerpt: 'existing question' });
  assert.equal(state.companionQuote, undefined);
  canonical = 'moved';
  await assert.rejects(app.send('should not dispatch'), /伙伴会话已变更/);
  assert.equal(count, 1);
  await app.back();
  await app.openCompanion(cloud.key);
  assert.equal(state.taskCompanion, undefined);
  assert.deepEqual(state.cloudCompanion, cloud);
  assert.equal(state.cloudMessages[0].title, 'Cloud transcript');
  assert.equal(state.task, '');
  let resumeCloud;
  delayedCloud = new Promise(resolve => { resumeCloud = resolve; });
  const refreshCloud = app.cloudHistory(false);
  await until(() => cloudReads === 2);
  app.closeCloudCompanion();
  resumeCloud();
  await refreshCloud;
  assert.deepEqual(state.cloudMessages, []);
  assert.equal(state.cloudCompanion, undefined);
  const hostBots = app.home.peers.get(hosted.host).bots;
  const onlineRows = hostBots.rows;
  hostBots.rows = [];
  await app.openCompanion(hosted.key);
  assert.equal(state.cloudCompanion.key, hosted.key);
  app.closeCloudCompanion();
  hostBots.rows = onlineRows;
  app.companions.publish();
  assert.equal(state.task, '');
  hostBots.rows = [];
  await app.openCompanion(hosted.key);
  hostBots.rows = onlineRows;
  app.companions.publish();
  await until(() => state.task === canonical && state.taskCompanion?.key === hosted.key);
  assert.equal(state.cloudCompanion, undefined);
  await app.logout();
  assert.deepEqual(state.companions, []);
  assert.equal(secrets.get('session'),null);
  assert.equal(state.accountEmail, '');
  assert.equal(state.accountAvatar, '');

  app = new Workspace(s => { state = s; });
  await app.init({ startAbility: async want => { authorizeUrl = new URL(want.uri); } });
  app.setLocale('en-US');
  await app.discover('fixture');
  assert.equal(authorizeUrl.searchParams.get('ui_locale'), 'en');
  const stateKey = authorizeUrl.searchParams.get('client_state');
  assert.equal(authorizeUrl.searchParams.get('redirect_uri'), 'cindycn://auth');
  assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
  app = new Workspace(s => { state = s; });
  await app.init({});
  assert.equal(state.ssoWaiting, true);
  receiveWant('cindycn://auth?code=one-use&state=old');
  await app.callbackQueue;
  assert.equal(exchanges, 0);
  const callback = 'cindycn://auth?code=one-use&state=' + stateKey;
  receiveWant(callback);
  receiveWant(callback);
  await app.callbackQueue;
  assert.equal(state.account, 'Fixture');
  assert.equal(exchanges, 1);
  await app.logout();
});

test('open a long task, expand its Host range on demand and accept a recommendation into the draft', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#logical-task');
  const requests = [], start = Date.now() - 150_000;
  const message = (id, role, content, ms) => ({ id, clientId: 'c-' + id, sessionId: 'task', role, content, createdAt: new Date(ms).toISOString() });
  const one = message('call', 'tool_use', { toolName:'Read', input:{ file_path:'sample.txt' } }, start);
  const two = message('result', 'tool_result', 'ok', start + 100_000);
  const done = { ...message('answer', 'assistant', 'Done', start + 103_000), agentMeta: { turnCompleted:true } };
  const summary = { key:'work:call', firstMessageId:one.id, lastMessageId:two.id, revision:'r1',
    startedAtMs:start, endedAtMs:start + 103_000, isStreaming:false, messageCount:2, toolCount:1 };
  let view, delayedBody, holdBody = false, nextPrompt = 'Check the result';
  let tail = [done], detailRows = [one,two];
  const app = new Workspace(value => { view = value; });
  const cache = new Map();
  app.cache = { read:async k => cache.get(JSON.stringify(k)), write:async (k,v) => cache.set(JSON.stringify(k),v) };
  app.session = { id:'owner' };
  app.peerHistory = true;
  app.show({ account:'Owner', device:'host', linked:true, relay:'online', tasks:[{id:'task'}], promptEnabled:true });
  app.client = { async invoke(host, { channel, args }, _timeout, options) {
    options.beforeDispatch();
    requests.push({ channel, args });
    let result;
    switch (channel) {
      case 'local-db:sessions:get': result = { id:'task', agentKind:'codex', workspaceKind:'dialogue', lastTurnEndedAt:100,
        providerId:'openai', model:'fixture-model', permissionMode:'bypassPermissions', effort:'medium', fastMode:true }; break;
      case 'device-link:subscribe': case 'local-db:messages:view-intent': break;
      case 'local-db:messages:view':
        result = { version:1, items:[{type:'work', key:'w', summary}, {type:'messages', key:'a', messages:tail}],
          nextCursor:'opaque-earlier', hasMore:true }; break;
      case 'local-db:messages:work-details':
        if (holdBody) await new Promise(resolve => { delayedBody = resolve; });
        result = {version:1, messages:detailRows, nextCursor:null, hasMore:false}; break;
      case 'maker:provider:list': return {ok:false, error:{code:'CHANNEL_NOT_ALLOWED'}};
      case 'maker:get-capabilities': result = {availableModels:[{id:'fixture-model', displayName:'Fixture Model', supportsFastMode:true}]}; break;
      case 'maker:get-session-agent-switch-intent': result = null; break;
      case 'maker:get-pending-interactions': case 'maker:list-active': result = []; break;
      case 'maker:input:get-projection': result = {inputDeliveryVersion:1, pendingQueue:[]}; break;
      case 'maker:predict-prompt': result = {prompt:nextPrompt}; break;
      default: assert.fail('Unexpected channel ' + channel);
    }
    return {ok:true, result};
  } };
  t.after(() => { app.resetTask(); app.cancelDraftTimer(); });
  const reads = ch => requests.filter(r => r.channel === ch);
  await app.openTask('task');
  await Promise.all([app.loadComposerModel(), app.loadComposerModel()]);
  assert.equal(reads('maker:provider:list').length, 1);
  assert.equal(view.modelInfo.title, 'Fixture Model');
  assert.equal(view.modelInfo.brand.kind, 'openai');
  assert.deepEqual([view.effort, view.fastMode, view.permission], ['medium',true,'bypassPermissions']);
  app.push('local-db:sessions:patched', {patch:{effort:'high',fastMode:false}});
  assert.deepEqual([view.effort, view.fastMode, view.modelInfo.title], ['high',false,'Fixture Model']);
  const work = view.messages.find(row => row.role === 'work');
  assert.equal(view.hasOlder, true);
  assert.equal(work.title, '1m 43s');
  assert.equal(reads('local-db:messages:view').length, 1);
  assert.equal(reads('local-db:messages:work-details').length, 0);
  assert.equal(view.messages.some(m => m.id === 'call'), false);
  app.toggleWork(work.id);
  await new Promise(resolve => setImmediate(resolve));
  const historyStep = view.messages.find(m => m.id === one.id);
  assert.equal(historyStep.workOutput, 'ok');
  assert.equal(view.messages.some(m => m.id === two.id), false);
  assert.equal(reads('local-db:messages:work-details').length, 1);
  app.toggleWork(work.id);
  assert.equal(view.messages.some(m => m.id === one.id), false);
  t.mock.timers.tick(500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.prompt, nextPrompt);
  assert.equal(reads('maker:predict-prompt')[0].args[0].cacheOnly, true);
  assert.equal(app.acceptPrompt(), true);
  assert.equal(view.draft, nextPrompt);
  assert.equal(view.prompt, '');
  assert.equal(reads('maker:input:enqueue').length, 0);
  app.editDraft('');
  assert.equal(view.prompt, '');
  app.setForeground(false);
  assert.equal(typeof app.foreground, 'function');
  app.setForeground(true);
  app.push('maker:event', {event:{type:'status',data:{isRunning:true,tokenUsage:1350}}});
  assert.equal(view.metrics.tokens, 1350);
  app.push('maker:event', {event:{type:'status',data:{isRunning:false}}});
  nextPrompt = 'Another step';
  app.push('local-db:sessions:patched', {patch:{lastTurnEndedAt:200}});
  t.mock.timers.tick(500);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.prompt, nextPrompt);
  assert.deepEqual(reads('maker:predict-prompt').map(r=>r.args[0].cacheOnly), [true,false]);
  app.dismissPrompt();
  app.show({}); assert.equal(view.prompt, '');
  holdBody = true;
  summary.revision = 'r2';
  await app.history(app.version, false, true);
  app.toggleWork(work.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof delayedBody, 'function');
  app.toggleWork(work.id);
  delayedBody(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.messages.some(m => m.id === two.id), false);

  const commentary = message('comment', 'assistant', 'Checking both devices', Date.now());
  const textEvent = (id, text, flags = {}) => app.push('maker:event', { sessionId:'task', persistId:id,
    event:{type:'text', data:{text, isFinal:false, ...flags}} });
  const copies = () => view.messages.filter(row => row.role === 'assistant' && row.title.startsWith('Checking'));
  textEvent(commentary.clientId, 'Check');
  textEvent(commentary.clientId, 'Checking', { isFullText:true, isFinal:undefined });
  assert.deepEqual(copies().map(row => row.title), ['Checking']);
  tail = [done, {...commentary, id:'history-live:' + commentary.clientId, content:'Checking both'}];
  await app.history(app.version, false, true);
  assert.deepEqual(copies().map(row => row.title), ['Checking both']);
  textEvent(commentary.clientId, ' devices');
  assert.deepEqual(copies().map(row => row.title), ['Checking both devices']);
  tail = [done, {...commentary, id:'history-live:' + commentary.clientId, content:'Checking'}, commentary];
  await app.history(app.version, false, true);
  textEvent(commentary.clientId, 'Checking', {isFullText:true});
  textEvent(commentary.clientId, ' both');
  assert.equal(view.live, '');
  assert.deepEqual(copies().map(row => row.title), [commentary.content]);
  app.push('maker:session-sync', { sessionId:'task', persistId:'c-second', event:{type:'text',
    data:{text:'Checking', isFinal:false, isFullText:true}} });
  textEvent('c-second', 'Checking both devices', {isFinal:true, isFullText:true});
  tail = [...tail, {...commentary, id:'second', clientId:'c-second'}];
  await app.history(app.version, false, true);
  assert.deepEqual(copies().map(row => row.id), ['comment', 'second']);
  app.push('maker:event', {event:{type:'done'}});
  textEvent('c-second', 'Checking', {isFullText:true});
  assert.equal(view.running, false);
  textEvent(undefined, 'Checking');
  assert.equal(copies().length, 3);
  tail = [...tail, {...commentary, id:'third', clientId:'c-third', content:'Checking after reconnect'}];
  await app.history(app.version, false, true);
  assert.deepEqual(copies().map(row => row.id), ['comment','second','third']);
  holdBody = false;
  const inside = {...message('inside', 'assistant', 'Inside a work range', start + 10), agentMeta:{assistantPhase:'commentary'}};
  detailRows = [one,inside,two];
  textEvent(inside.clientId, 'Inside');
  summary.revision = 'r3';
  await app.history(app.version, false, true);
  app.toggleWork(work.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(view.messages.filter(row => row.title.startsWith('Inside')).map(row => row.id), ['inside']);
  app.toggleWork(work.id);
  textEvent(inside.clientId, 'Inside', {isFullText:true});
  assert.equal(view.messages.some(row => row.title.startsWith('Inside')), false);
});

async function foregroundRecoveryWorkspace(t, holdSecondHostRead = false) {
  globalThis.harmonyPorts = {};
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  let view;
  const app = new Workspace(value => { view = value; });
  const owner = 'resume-owner', host = 'resume-computer', first = 'resume-task-a', second = 'resume-task-b';
  const reads = new Map();
  const waitA = Promise.withResolvers(), waitB = Promise.withResolvers();
  t.after(() => { waitA.resolve(); waitB.resolve(); app.resetTask(); delete globalThis.harmonyPorts; });
  const running = new Set();
  const topics = new Set();
  app.cache = { read: async () => undefined, write: async () => {} };
  app.session = { id: owner };
  app.show({ account: owner, device: host, relay: 'online', linked: true, tasks: [{ id: first }, { id: second }] });
  app.client = { async invoke(id, { channel, args }, _timeout, options) {
    options.beforeDispatch();
    assert.equal(id, host);
    let result;
    switch (channel) {
      case 'local-db:sessions:get': {
        const task = args[0];
        const count = (reads.get(task) || 0) + 1;
        reads.set(task, count);
        if (count === 2 && task === first) await waitA.promise;
        if (count === 2 && task === second && holdSecondHostRead) await waitB.promise;
        result = { id: task, agentKind: 'codex', workspaceKind: 'dialogue', remoteHostId: 'fixture', status: 'active', model: 'model-' + task };
        break;
      }
      case 'maker:list-active':
        result = [...running].map(task => ({ sessionId: task, isTurnRunning: true }));
        break;
      case 'maker:get-pending-interactions': case 'local-db:messages:list': result = []; break;
      case 'maker:input:get-projection': result = { inputDeliveryVersion: 1, pendingQueue: [] }; break;
      case 'device-link:subscribe': for (const topic of args[0].topics) topics.add(topic); break;
      case 'device-link:unsubscribe': for (const topic of args[0].topics) topics.delete(topic); break;
      case 'maker:goal:get-status': break;
      default: assert.fail('Unexpected channel ' + channel);
    }
    return { ok: true, result };
  } };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function resume() {
    app.background();
    app.foreground();
    await tick();
  }
  await app.openTask(first);
  await resume();
  assert.equal(reads.get(first), 2);
  await app.back();
  await app.openTask(second);
  assert.equal(app.state.running, false);
  running.add(second);
  function pushText(text) {
    if (topics.has('session:' + second)) app.push('maker:event', { sessionId: second, persistId: 'live-reply',
      event: { type: 'text', data: { text, isFullText: true, isFinal: false } } });
    return view.messages.map(row => row.title);
  }
  return { app, second, reads, waitA, waitB, resume, tick, pushText };
}

test('Harmony releases the viewed task for notifications in background and restores it even during a pending refresh', async t => {
  const { app, second, tick, waitB } = await foregroundRecoveryWorkspace(t, true);
  const invoke = app.client.invoke.bind(app.client);
  const events = [];
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  app.client.invoke = async (host, payload, ...rest) => {
    if (['device-link:subscribe', 'device-link:unsubscribe'].includes(payload.channel)) {
      assert.deepEqual(payload.args[0].topics, ['session:' + second]);
      events.push(payload.channel);
      if (events.length === 1) await release.promise;
    }
    return invoke(host, payload, ...rest);
  };
  app.background();
  app.background();
  await tick();
  assert.deepEqual(events, ['device-link:unsubscribe']);
  app.foreground();
  release.resolve();
  await tick();
  assert.deepEqual(events, ['device-link:unsubscribe', 'device-link:subscribe']);
  app.background();
  await tick();
  app.foreground();
  await tick();
  waitB.resolve();
  await tick();
  assert.deepEqual(events, ['device-link:unsubscribe', 'device-link:subscribe', 'device-link:unsubscribe', 'device-link:subscribe']);
  assert.equal(app.state.task, second);
  assert.equal(app.state.error, '');
});

test('Harmony does not watch a task opened in background or resume a previous task after a late release', async t => {
  const { app, second, tick } = await foregroundRecoveryWorkspace(t);
  const invoke = app.client.invoke.bind(app.client);
  const events = [];
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  app.client.invoke = async (host, payload, ...rest) => {
    if (['device-link:subscribe', 'device-link:unsubscribe'].includes(payload.channel)) {
      events.push([payload.channel, ...payload.args[0].topics]);
      const reply = await invoke(host, payload, ...rest);
      if (events.length === 1) await release.promise;
      return reply;
    }
    return invoke(host, payload, ...rest);
  };
  app.background();
  await tick();
  await app.back();
  await app.openTask('resume-task-a');
  assert.equal(events[0][1], 'session:' + second);
  assert.ok(events.every(([name]) => name === 'device-link:unsubscribe'));
  app.foreground();
  release.resolve();
  await tick();
  assert.deepEqual(events.filter(([name]) => name === 'device-link:subscribe'), [['device-link:subscribe', 'session:resume-task-a']]);
  assert.equal(app.state.task, 'resume-task-a');
  assert.equal(app.state.error, '');
});

async function taskWatchFailure(t, failures, holdRefresh = false) {
  const fixture = await foregroundRecoveryWorkspace(t, holdRefresh);
  const { app, tick } = fixture;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const invoke = app.client.invoke.bind(app.client);
  const events = [];
  app.client.invoke = async (host, payload, ...rest) => {
    const { channel, args } = payload;
    if (channel === 'device-link:subscribe' || channel === 'device-link:unsubscribe') {
      events.push([channel, ...args[0].topics]);
      const code = failures(channel, args[0].topics[0]);
      if (code) return { ok: false, error: { code, message: code } };
    }
    return invoke(host, payload, ...rest);
  };
  const advance = async ms => { t.mock.timers.tick(ms); await tick(); };
  return { ...fixture, events, advance };
}

test('Harmony retries a failed foreground subscription before refreshing and keeps the same task live', async t => {
  let failed = false;
  const { app, second, reads, events, tick, advance, pushText } = await taskWatchFailure(t, channel => {
    if (!failed && channel === 'device-link:subscribe') {
      failed = true;
      return 'INVOKE_TIMEOUT';
    }
  });
  app.background();
  await tick();
  app.foreground();
  app.foreground();
  await tick();
  const subscribe = ['device-link:subscribe', 'session:' + second];
  const release = ['device-link:unsubscribe', 'session:' + second];
  assert.deepEqual(events, [release, subscribe]);
  assert.equal(reads.get(second), 1);
  assert.deepEqual(pushText('Not subscribed yet'), []);
  await advance(250);
  assert.deepEqual(events, [release, subscribe, subscribe]);
  assert.equal(reads.get(second), 2);
  assert.equal(app.state.running, true);
  assert.equal(app.state.error, '');
  assert.deepEqual(pushText('Live after recovery'), ['Live after recovery']);
  app.background();
  await tick();
  assert.deepEqual(events, [release, subscribe, subscribe, release]);
});

test('Harmony retries a transient background release once without pulling task history', async t => {
  let releases = 0;
  const { app, second, reads, tick, advance, pushText } = await taskWatchFailure(t, channel => {
    if (channel === 'device-link:unsubscribe' && ++releases === 1) return 'DEVICE_LINK_BUSY';
  });
  app.background();
  app.background();
  await tick();
  assert.equal(releases, 1);
  await advance(250);
  assert.equal(releases, 2);
  assert.deepEqual(pushText('Do not deliver in background'), []);
  assert.equal(reads.get(second), 1);
});

test('Harmony retries the current watch while a previous foreground refresh is pending', async t => {
  let attempts = 0;
  const { app, second, reads, resume, advance, waitB, tick } = await taskWatchFailure(t, channel => {
    if (channel === 'device-link:subscribe' && ++attempts === 2) return 'DEVICE_LINK_BUSY';
  }, true);
  await resume();
  await resume();
  await advance(250);
  assert.equal(attempts, 3);
  assert.equal(reads.get(second), 2);
  waitB.resolve();
  await tick();
  assert.equal(app.state.error, '');
});

test('Harmony drops a pending watch retry on background or navigation', async t => {
  const { app, second, events, resume, advance, tick } = await taskWatchFailure(t, (channel, topic) =>
    channel === 'device-link:subscribe' && topic === 'session:resume-task-b' ? 'INVOKE_TIMEOUT' : undefined);
  await resume();
  app.background();
  await tick();
  assert.equal(events.at(-1)[0], 'device-link:unsubscribe');
  await advance(1000);
  assert.equal(events.length, 3);
  app.foreground();
  await tick();
  await app.back();
  await app.openTask('resume-task-a');
  await advance(1000);
  assert.deepEqual(events.filter(([channel]) => channel === 'device-link:subscribe').map(([, topic]) => topic),
    ['session:' + second, 'session:' + second, 'session:resume-task-a']);
  assert.equal(app.state.error, '');
});

test('Harmony limits transient watch retries and never retries a rejected channel', async t => {
  for (const [code, expected] of [['DEVICE_LINK_BUSY', 2], ['CHANNEL_NOT_ALLOWED', 1]]) {
    await t.test(code, async sub => {
      const { app, events, resume, advance } = await taskWatchFailure(sub, channel =>
        channel === 'device-link:subscribe' ? code : undefined);
      await resume();
      await advance(250);
      await advance(10000);
      assert.equal(events.filter(([channel]) => channel === 'device-link:subscribe').length, expected);
      assert.ok(app.state.error.includes(code));
      assert.equal(app.state.running, true);
    });
  }
});

test('Harmony foreground recovery refreshes the new task even while a previous task is waiting on its computer', async t => {
  const { app, second, reads, waitA, resume, tick } = await foregroundRecoveryWorkspace(t);
  await resume();
  const refreshedBeforeOldReply = [reads.get(second), app.state.running];
  waitA.resolve();
  await tick();
  assert.deepEqual(refreshedBeforeOldReply, [2, true]);
  assert.equal(app.state.task, second);
  assert.equal(app.state.model, 'model-' + second);
  assert.equal(app.state.error, '');
  assert.equal(app.state.running, true);
});

test('Harmony foreground recovery does not allow an old completion to clear the current task’s pending refresh', async t => {
  const { app, second, reads, waitA, waitB, resume, tick } = await foregroundRecoveryWorkspace(t, true);
  await resume();
  const firstRefreshCount = reads.get(second);
  waitA.resolve();
  await tick();
  await resume();
  const secondRefreshCount = reads.get(second);
  waitB.resolve();
  await tick();
  assert.deepEqual([firstRefreshCount, secondRefreshCount], [2, 2]);
  assert.equal(app.state.task, second);
  assert.equal(app.state.model, 'model-' + second);
  assert.equal(app.state.error, '');
  assert.equal(app.state.running, true);
});

test('Harmony foreground recovery still sends only one in-flight refresh per task generation', async t => {
  const { app, second, reads, waitA, waitB, resume, tick } = await foregroundRecoveryWorkspace(t, true);
  waitA.resolve();
  await tick();
  await resume();
  await resume();
  assert.equal(reads.get(second), 2);
  waitB.resolve();
  await tick();
  assert.equal(app.state.model, 'model-' + second);
  assert.equal(app.state.running, true);
});

test('a task desktop drops queued input after release and retires its original lease on navigation', async () => {
  globalThis.harmonyPorts = {};
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#desktop-input');
  const app = new Workspace(() => {});
  app.session = {id:'owner'};
  app.show({device:'host', task:'task', linked:true, taskTools:true});
  const delivered = [], ops = [];
  let dispatch, granted = false;
  app.client = { async invoke(host, {args:[op]}, _timeout, {beforeDispatch}) {
    assert.equal(host, 'host');
    if (op.op === 'input' && !dispatch) await new Promise(resolve => { dispatch = resolve; });
    beforeDispatch();
    ops.push(op.op);
    let result;
    switch (op.op) {
      case 'capabilities': result = {version:1,enabled:true,canControl:true,autoControl:false,clipboardText:true,displays:[{id:'display',name:'Main'},{id:'display2',name:'External'}]}; break;
      case 'start':
        assert.equal(op.control, undefined);
        result = {lease:'lease', display:{id:op.displayId || 'display',width:800,height:600}, controlling:false};
        break;
      case 'offer': assert.equal(op.sdp,'fixture-offer'); result={sdp:'fixture-answer'}; break;
      case 'clipboard': result=op.action==='copy'?{text:'fixture clipboard'}:{}; break;
      case 'control': granted = op.enabled; result = {controlling:granted}; break;
      case 'heartbeat': result = {controlling:granted}; break;
      case 'input': delivered.push(op); break;
      case 'stop': assert.equal(op.lease,'lease'); break;
      default: assert.fail('Unexpected viewer op ' + op.op);
    }
    return {ok:true,result};
  } };
  try {
    const viewer = app.taskDesktop();
    const tap = [{kind:'button',button:0,down:true,x:.5,y:.5},{kind:'button',button:0,down:false,x:.5,y:.5}];
    const connection = await viewer.connect();
    assert.deepEqual(connection.displays.map(d=>d.id),['display','display2']);
    assert.equal(connection.displayId,'display');
    assert.equal(connection.controlling,false);
    await assert.rejects(viewer.input(tap), /VIEW_ONLY/);
    assert.equal(await viewer.control(true), true);
    assert.equal(await viewer.offer('fixture-offer'),'fixture-answer');
    assert.equal(await viewer.clipboard('copy'),'fixture clipboard');
    await viewer.clipboard('paste','a fixture');
    const first = viewer.input(tap);
    const second = viewer.input(tap);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await viewer.control(false), false);
    dispatch();
    await Promise.all([assert.rejects(first,/VIEW_ONLY/), assert.rejects(second,/VIEW_ONLY/)]);
    assert.equal(delivered.length, 0);
    await assert.rejects(viewer.clipboard('paste','stale'), /VIEW_ONLY/);
    await viewer.control(true);
    await viewer.input(tap);
    assert.equal(delivered.length, 1);
    granted = false;
    assert.equal(await viewer.heartbeat(), false);
    await assert.rejects(viewer.input(tap), /VIEW_ONLY/);
    app.version++;
    app.show({task:'other'});
    await viewer.stop();
    assert.equal(ops.at(-1), 'stop');
    const nextViewer = app.taskDesktop();
    const switched = await nextViewer.connect('display2');
    assert.equal(switched.displayId,'display2');
    assert.equal(switched.controlling,false);
    await assert.rejects(nextViewer.clipboard('copy'), /VIEW_ONLY/);
    await nextViewer.stop();

    app.show({relay:'online',device:'other-computer',task:'',linked:false,taskTools:false,devices:[{id:'host',title:'Computer'}]});
    let shown=true, ready=false, opens=0;
    app.client.isLinkReady=id=>id==='host'&&ready;
    app.client.openLink=async id=>{assert.equal(id,'host');opens++;ready=true;};
    assert.throws(()=>app.deviceDesktop('unavailable',()=>true));
    const managed=app.deviceDesktop('host',()=>shown);
    assert.equal((await managed.connect()).controlling,false);
    assert.equal(opens,1);
    await managed.control(true);
    app.directoryRead=new Set(['host']);
    await assert.rejects(managed.input(tap),/VIEW_ONLY/);
    assert.throws(()=>app.deviceDesktop('host',()=>true));
    app.directoryRead.clear();shown=false;
    await assert.rejects(managed.frame(),/VIDEO_STOPPED/);
    await managed.stop();assert.equal(ops.at(-1),'stop');

    let finishOpen;
    ready=false;
    app.client.openLink=()=>new Promise(resolve=>{finishOpen=resolve;});
    const pending=app.deviceDesktop('host',()=>true).connect();
    const requestsBeforeSwitch=ops.length;
    app.authEpoch++;finishOpen();
    await assert.rejects(pending,/VIDEO_STOPPED/);
    assert.equal(ops.length,requestsBeforeSwitch);
  } finally { delete globalThis.harmonyPorts; }
});

test('a task desktop switches remote input source via capability op or platform shortcut fallback', async () => {
  globalThis.harmonyPorts = {};
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#desktop-ime');
  const app = new Workspace(() => {});
  app.session = { id: 'owner' };
  app.show({ device: 'host', task: 'task', linked: true, taskTools: true });
  const delivered = [];
  let switchCalls = 0;
  let caps = {
    version: 1,
    enabled: true,
    canControl: true,
    autoControl: false,
    platform: 'darwin',
    switchInputSource: true,
    extendedKeys: true,
    displays: [{ id: 'display', name: 'Main' }],
  };
  let switchResult = { switched: true };
  app.client = {
    async invoke(_host, { args: [op] }, _timeout, { beforeDispatch }) {
      beforeDispatch();
      switch (op.op) {
        case 'capabilities':
          return { ok: true, result: caps };
        case 'start':
          return { ok: true, result: { lease: 'lease-ime', display: { id: 'display', width: 800, height: 600 }, controlling: false } };
        case 'control':
          return { ok: true, result: { controlling: op.enabled } };
        case 'switchInputSource':
          switchCalls++;
          return { ok: true, result: switchResult };
        case 'input':
          delivered.push(op.events);
          return { ok: true, result: {} };
        case 'stop':
          return { ok: true, result: {} };
        default:
          assert.fail('Unexpected viewer op ' + op.op);
      }
    },
  };
  try {
    const viewer = app.taskDesktop();
    const connection = await viewer.connect();
    assert.equal(connection.platform, 'darwin');
    assert.equal(connection.switchInputSourceSupported, true);
    assert.equal(connection.extendedKeys, true);
    await assert.rejects(viewer.switchInputSource(), /VIEW_ONLY/);
    await viewer.control(true);
    assert.equal(await viewer.switchInputSource(), true);
    assert.equal(switchCalls, 1);
    assert.equal(delivered.length, 0);

    switchResult = { switched: false };
    assert.equal(await viewer.switchInputSource(), true);
    assert.deepEqual(delivered.at(-1), [
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'Space', down: true },
      { kind: 'key', code: 'Space', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ]);
    await viewer.stop();

    caps = {
      version: 1,
      enabled: true,
      canControl: true,
      autoControl: false,
      platform: 'win32',
      displays: [{ id: 'display', name: 'Main' }],
    };
    const legacy = app.taskDesktop();
    const legacyConn = await legacy.connect();
    assert.equal(legacyConn.platform, 'win32');
    assert.equal(legacyConn.switchInputSourceSupported, false);
    assert.equal(legacyConn.extendedKeys, false);
    await legacy.control(true);
    assert.equal(await legacy.switchInputSource(), true);
    assert.deepEqual(delivered.at(-1), [
      { kind: 'key', code: 'MetaLeft', down: true },
      { kind: 'key', code: 'Space', down: true },
      { kind: 'key', code: 'Space', down: false },
      { kind: 'key', code: 'MetaLeft', down: false },
    ]);
    await legacy.stop();
  } finally {
    delete globalThis.harmonyPorts;
  }
});

test('the task file browser reuses its name index, supersedes queued scans and disposes a retired preview', async () => {
  globalThis.harmonyPorts = {};
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#task-files');
  const app = new Workspace(() => {});
  app.session = {id:'owner'};
  app.show({device:'host', task:'task', linked:true, taskTools:true, taskDirectory:'/project'});
  let indexes = 0, finishSearch, finishPreview, disposed = 0;
  const scans = [];
  app.client = { async invoke(_host, {channel,args:[op]}, _timeout, {beforeDispatch}) {
    beforeDispatch();
    let result;
    if (channel === 'file-browser:remote-op') {
      assert.equal(op.workdir, '/project');
      switch (op.op) {
        case 'listAllFiles': indexes++; result = {files:['docs/guide.md', 'public/logo.png']}; break;
        case 'searchCollect':
          scans.push(op.query);
          if (scans.length === 1) await new Promise(resolve => { finishSearch = resolve; });
          result = {matches:[{relPath:'docs/guide.md',lineNumber:8,lineText:'matched'}]}; break;
        case 'caps': result = {fileRead:true}; break;
        case 'fileUrl': result = {ok:true,url:'xdt-file://open?fixture'}; break;
        default: assert.fail(op.op);
      }
    } else {
      assert.deepEqual(op,{url:'xdt-file://open?fixture'});
      result = {inlineBase64:'YWJj',size:3};
    }
    return {ok:true,result};
  } };
  app.native = {stageFilePreview:async () => {
    await new Promise(resolve => { finishPreview = resolve; });
    return {url:'file://fixture', dispose:async () => { disposed++; }};
  }};
  try {
    app.editDraft('existing');
    app.addFilePathToDraft('project notes/design.md');
    const draft=app.state.draft;
    assert.match(draft, /existing\s+@"project notes\/design.md"/);
    for (const invalid of ['../private','/outside','C:\\private','project notes/design.md']) app.addFilePathToDraft(invalid);
    assert.equal(app.state.draft,draft);
    clearTimeout(app.draftTimer);
    const finder = app.taskFileSearch();
    const [guide, logo] = await Promise.all([finder.search('guide',false),finder.search('logo',false)]);
    assert.deepEqual([guide[0].relPath,logo[0].relPath], ['docs/guide.md','public/logo.png']);
    assert.equal(indexes,1);
    const previous = finder.search('first',true), old = finder.search('intermediate',true), newest = finder.search('final',true);
    finishSearch();
    assert.deepEqual(await old, []);
    assert.equal((await newest)[0].line, 8);
    await previous;
    assert.deepEqual(scans, ['first','final']);
    const preview = app.taskMedia('public/logo.png','image',() => true);
    await new Promise(resolve => setImmediate(resolve));
    app.version++;
    app.show({task:'next'});
    finishPreview();
    await assert.rejects(preview);
    assert.equal(disposed,1);
  } finally { delete globalThis.harmonyPorts; }
});

test('restore companion display choices independently per account on the task home', async t => {
  const saved = new Map();
  let owner = 'first';
  globalThis.harmonyPorts = {
    deviceIdentity: async () => 'phone',
    readSession: async key => key ? null : { id: owner, name: 'Identical name' },
    homeDisplayPreferences: () => ({
      getSync: (key, fallback) => saved.get(key) ?? fallback,
      putSync: (key, value) => saved.set(key, value),
      flush: async () => {},
    }),
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#companion-display');
  let app;
  const restart = async () => {
    app?.client.stop();
    app = new Workspace(() => {}, true);
    await app.init({});
    return [app.state.companionsCollapsed, app.state.showCollapsedCompanionAvatars];
  };
  t.after(() => { app?.client.stop(); delete globalThis.harmonyPorts; });
  assert.deepEqual(await restart(), [false, true]);
  app.setCompanionDisplay('companionsCollapsed', true);
  assert.deepEqual(await restart(), [true, true]);
  app.setCompanionDisplay('showCollapsedCompanionAvatars', false);
  assert.deepEqual(await restart(), [true, false]);
  const options = { ...app.state.homeDisplay, days: 7, engines: ['codex'], fields: ['time', 'tokens'] };
  app.changeHomeDisplay(options);
  owner = 'second';
  assert.deepEqual(await restart(), [false, true]);
  assert.equal(app.state.homeDisplay.days, 0);
  owner = 'first';
  assert.deepEqual(await restart(), [true, false]);
  assert.deepEqual(app.state.homeDisplay, options);
});

test('group home tasks by computer and apply row actions only to their owning peer', async () => {
  const directory = ['a', 'b'].map(deviceId => ({ deviceId, name: deviceId, remoteControlEnabled: true, online: true }));
  directory.push({ deviceId: 'disabled', name: '', remoteControlEnabled: false, online: true });
  globalThis.harmonyPorts = { request: async () => ({ devices: directory }) };
  const { Workspace, groupHomeRows } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-groups');
  const app = new Workspace(() => {}, true);
  const peers = new Map(['a', 'b'].map(host => [host, [
    { id: 'same', title: host, workingDir: '/work', status: 'active' },
    { id: 'solo', title: 'Shared chat', workspaceKind: 'dialogue', status: 'active' },
  ]]));
  const saved = new Map();
  const writes = [];
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  let releaseCache, blockList, activityError;
  const staleCache = new Promise(resolve => { releaseCache = resolve; });
  const lists = [];
  app.cache = { read: async key => key[1] === 'b' && key[3] === 'tasks' ? staleCache : saved.get(JSON.stringify(key)),
    forget: async (owner, host) => saved.delete(JSON.stringify([owner,host,'','tasks-v2'])), write: async (key, value) => saved.set(JSON.stringify(key), value) };
  app.client = { openLink: async () => {}, closeLink() {}, async invoke(host, { channel, args }, _, options) {
    options.beforeDispatch();
    const rows = peers.get(host);
    let result;
    if (channel === 'local-db:sessions:list') {
      lists.push(host);
      if (host === 'b' && blockList) await blockList;
      result = rows.filter(r => args[1] === 'all' || r.status === args[1]).slice(0, args[0]);
    }
    if (channel === 'maker:list-active' && host === 'b') {
      if (activityError) throw activityError;
      result = [{sessionId:'same',isTurnRunning:true}];
    }
    if (channel === 'local-db:sessions:get') result = rows.find(row => row.id === args[0]);
    if (channel === 'maker:schedule:list-sidebar-index-runs') result = {runs:[{
      scheduleId:'paused', scheduleName:'Paused', scheduleStatus:'paused', runId:'r', sessionId:'solo', status:'completed', firedAt:10,
    }]};
    if (channel === 'maker:schedule:list') result = [{ id: 'schedule', name: 'Daily', status: 'active', targetSessionId: 'same' }];
    if (channel === 'local-db:sessions:patch-meta') {
      writes.push(host);
      result = Object.assign(rows.find(row => row.id === args[0]), args[1]);
    }
    return { ok: true, result };
  } };
  app.show({ relay: 'online' });
  await app.reconnect();
  assert.equal(app.state.device, '');
  assert.deepEqual(lists.sort(), ['a','b']);
  assert.equal(app.state.homeIndex.filter(row => row.id === 'same').length, 2);
  assert.deepEqual(app.state.homeIndex.filter(row => row.id === 'solo' && row.title === 'Shared chat').map(row => row.host).sort(), ['a','b']);
  const rowB = () => app.state.homeIndex.find(row => row.host === 'b' && row.id === 'same');
  assert.equal(rowB().rightStatus, 'running');
  app.home.push('b', 'usage:session-tokens-changed', { sessionId: 'same', totalTokens: 1200 });
  app.home.push('b', 'usage:session-spend-changed', { sessionId: 'same', totalMoney: { amount: 3, currency: 'USD', approximate: false, kind: 'actual-cost' } });
  assert.match(rowB().tokenLabel, /1.2/i);
  assert.match(rowB().costLabel, /3/);
  assert.equal(app.state.homeIndex.find(row => row.host === 'a' && row.id === 'same').tokenLabel, '');
  await until(() => rowB()?.scheduled);
  assert.equal(rowB().scheduled, true);
  assert.equal(app.state.homeIndex.find(row => row.host === 'b' && row.id === 'solo').scheduleStopped, true);
  releaseCache([{ id: 'stale', title: 'old cache' }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rowB().title, 'b');
  await app.openDevice('b');
  assert.equal(lists.length, 2);
  const sections = (collapsed = []) => groupHomeRows(app.state.homeIndex, true, false, false, ['a', 'b'], collapsed);
  assert.deepEqual(sections().filter(group => group.kind === 'device').map(group => group.head.host), ['a', 'b']);
  assert.deepEqual(sections([sections()[0].key]).filter(group => group.kind === 'project').map(group => group.head.host), ['b']);
  assert.ok(groupHomeRows(app.state.homeIndex.filter(row => row.host === 'b'), true, false, false, ['a','b']).every(group => group.kind !== 'device'));
  assert.ok(groupHomeRows(app.state.homeIndex, true, true, false, ['a','b']).every(group => group.kind === 'task'));
  await app.changeHomeTask('a', 'same', 'pin');
  assert.equal(sections()[0].kind, 'pinned');
  assert.equal(sections()[0].head.host, 'a');
  const archive = confirm => app.changeHomeTask('a', 'same', 'archive', '', async names => {
    assert.deepEqual(names, ['Daily']); return confirm;
  });
  await archive(false);
  assert.deepEqual(writes, ['a']);
  await archive(true);
  await app.changeHomeTask('a', 'same', 'restore');
  await app.changeHomeTask('a', 'same', 'rename', 'Changed');
  const result = saved.get(JSON.stringify(['owner', 'a', '', 'tasks-v2'])).find(row => row.id === 'same');
  assert.deepEqual([result.title, result.status, result.pinnedAt], ['Changed', 'active', '']);
  assert.deepEqual(peers.get('b')[0], { id: 'same', title: 'b', workingDir: '/work', status: 'active' });
  assert.deepEqual(writes, ['a', 'a', 'a', 'a']);
  const archived = Array.from({ length: 40 }, (_, i) => ({ id: 'old-' + i, title: 'Archived ' + i, status: 'archived' }));
  peers.get('b').unshift(...archived);
  activityError = Object.assign(new Error('activity timeout'), { code: 'INVOKE_TIMEOUT' });
  peers.get('b')[40].title = 'Latest task';
  await app.reconnect();
  assert.equal(rowB()?.title, 'Latest task');
  await app.setHomeStatus('archived');
  assert.equal(app.state.homeIndex.filter(r => r.host === 'b' && r.status === 'archived').length, 40);
  await app.setHomeStatus('all');
  assert.equal(app.state.homeIndex.filter(r => r.host === 'b').length, 42);
  await app.setHomeStatus('active');
  const backlog = Array.from({ length: 205 }, (_, i) => ({ id: 'backlog-' + i, title: 'Older task ' + i, status: 'active' }));
  peers.get('b').push(...backlog);
  await app.refreshHome();
  const oldTask = peers.get('b').pop();
  assert.ok(!app.state.homeIndex.some(row => row.id === oldTask.id));
  oldTask.updatedAt = '2026-01-01T00:00:00.000Z';
  peers.get('b').unshift(oldTask);
  const readsBeforePromotion = lists.length;
  app.home.push('b', 'local-db:sessions:patched', { sessionId: oldTask.id, patch: { updatedAt: oldTask.updatedAt, status: 'active' } });
  app.home.push('b', 'local-db:sessions:activity', { sessionId: oldTask.id, phase: 'running' });
  await until(() => app.state.homeIndex.some(row => row.id === oldTask.id));
  assert.deepEqual(lists.slice(readsBeforePromotion), ['b']);
  app.background();
  oldTask.title = 'Changed while away';
  app.foreground();
  await until(() => app.state.homeIndex.some(row => row.id === oldTask.id && row.title === oldTask.title));
  app.setHomeScope('a');
  assert.deepEqual(app.state.liveHosts, ['a']);
  let releaseList;
  blockList = new Promise(resolve => { releaseList = resolve; });
  const reads = lists.length;
  app.setHomeScope('');
  await until(() => lists.length > reads);
  await app.forgetHost('b');
  releaseList();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(app.state.homeIndex.every(row => row.host !== 'b'));
  assert.ok(!saved.has(JSON.stringify(['owner','b','','tasks-v2'])));
  delete globalThis.harmonyPorts;
});

async function homeGuideFixture(t) {
  const roster = [];
  const calls = [];
  const cache = new Map();
  const ports = { request: async () => ({ devices: roster }) };
  globalThis.harmonyPorts = { request: (...args) => ports.request(...args), saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, homeDirectoryState, managementText } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#remote-guide-' + encodeURIComponent(t.name));
  const app = new Workspace(() => {}, true);
  app.id = 'phone';
  app.session = { id: 'owner' };
  app.locale = 'zh-CN';
  app.token = async () => 'fixture';
  app.cache = {
    read: async key => cache.get(JSON.stringify(key)),
    write: async (key, value) => cache.set(JSON.stringify(key), value),
    forget: async (owner, host) => cache.delete(JSON.stringify([owner, host, '', 'tasks-v2'])),
  };
  app.homePresence = new Map();
  app.suppressedPeers = new Set();
  app.peerRecovery = { cancel() {}, clear() {}, getSnapshot: () => ({ phase: 'idle' }) };
  app.client = {
    openLink: async id => { calls.push(['open', id]); return {}; },
    isLinkReady: () => true,
    closeLink: id => calls.push(['close', id]),
    invoke: async (id, { channel, args }, _, options) => {
      options.beforeDispatch();
      calls.push([channel, id, ...args]);
      return { ok: true, result: [] };
    },
    stop() {},
  };
  app.show({ account: 'owner', relay: 'online', directoryStatus: 'loading' });
  const home = (overrides = {}) => homeDirectoryState({ ...app.state, ...overrides });
  return { app, home, roster, calls, ports, cache, managementText };
}

test('home guide uses the filtered computer roster and the Android steps, including a live language change', async t => {
  const { app, home, roster, calls, managementText } = await homeGuideFixture(t);
  assert.equal(home().directoryStatus, 'loading');
  assert.equal(home().homeGuide, undefined);
  roster.push({ deviceId: 'phone', platform: 'harmonyos' }, { deviceId: 'tablet', platform: 'ios' },
    { deviceId: 'browser', platform: 'web', app: 'other' }, { deviceId: 'self', isSelf: true });
  await app.devices();
  assert.equal(home().homeGuide.reason, 'firstRun');
  assert.equal(home().homeGuide.title, '连接你电脑上的 Cindy');
  assert.equal(home().homeGuide.section, '开始使用');
  assert.deepEqual(home().homeGuide.devices, []);
  assert.equal(managementText('zh-CN', 'remoteGuide.connectStep1', { appName: 'Cindy' }), '在电脑上安装并打开 Cindy');
  assert.equal(managementText('zh-CN', 'remoteGuide.connectStep2'), '用与手机相同的账号登录');
  assert.match(managementText('zh-CN', 'remoteGuide.connectStep3'), /设置 → 远程连接/);
  assert.equal(managementText('zh-CN', 'remoteGuide.cloudTeaserTitle', { appName: 'Cindy' }), '云端 Cindy 筹备中');
  app.setLocale('en-US');
  assert.match(home().homeGuide.title, /Connect/);
  for (const locale of ['zh-CN', 'zh-TW', 'en-US', 'lzh', 'de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT']) {
    for (const key of ['brandEyebrow', 'recheck', 'retryAccess', 'cloudTeaserCopy', 'connectStep1', 'connectStep2', 'connectStep3']) {
      const value = managementText(locale, 'remoteGuide.' + key, { appName: 'Cindy' });
      assert.ok(value && !value.includes('{{'), locale + ' ' + key);
    }
  }
  assert.deepEqual(calls, []);
});

test('home guide preserves offline tasks, buddies and shares, rechecks disabled hosts and restores the list', async t => {
  const { app, home, roster, calls, cache } = await homeGuideFixture(t);
  const host = { deviceId: 'a', name: 'Desk', online: false, remoteControlEnabled: true };
  roster.push(host, { ...host, deviceId: 'b' });
  await app.devices();
  assert.equal(home().homeGuide.reason, 'offline');
  assert.deepEqual(home().homeGuide.devices.map(row => row.name), ['Desk (1)', 'Desk (2)']);
  assert.equal(home().homeGuide.devices[0].statusDetail, '从未上线');
  assert.equal(home({ companions: [{ key: 'buddy' }] }).homeGuide, undefined);
  assert.equal(home({ shareLabel: 'Share' }).homeGuide, undefined);
  assert.equal(home({ networkUnavailable: true }).homeGuide, undefined);
  cache.set(JSON.stringify(['owner', '', '', 'devices']), [{ id: 'a', title: 'Desk' }]);
  cache.set(JSON.stringify(['owner', 'a', '', 'tasks-v2']), [{ id: 'pinned', host: 'a', title: 'Draft', pinnedAt: '2026-01-01' }]);
  await app.devices();
  assert.equal(home().homeIndex[0].id, 'pinned');
  assert.equal(home().homeGuide, undefined);
  host.online = true;
  host.remoteControlEnabled = false;
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.match(home().homeGuide.copy, /Desk \(1\)/);
  assert.deepEqual(app.state.devices, []);
  assert.deepEqual(calls, []);
  host.remoteControlEnabled = true;
  await app.checkHomeAccess();
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['a']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'open'), [['open', 'a']]);
  app.peerClosed('a', 'toggle-off');
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.equal(app.available('a'), false);
});

test('home guide keeps an early remote control denial until a fresh recheck allows the cached computer', async t => {
  const { app, home, roster, ports, calls, cache } = await homeGuideFixture(t);
  const key = JSON.stringify(['owner', '', '', 'devices']);
  const cached = [{ id: 'pc', title: 'Cached' }];
  cache.set(key, cached);
  app.show({ devices: cached });
  const host = { deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: true };
  const response = Promise.withResolvers();
  const read = ports.request;
  ports.request = () => response.promise;
  const pending = app.devices(false);
  await app.forgetHost('pc', 'REMOTE_DISABLED');
  response.resolve({ devices: [host] });
  await pending;
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.deepEqual(home().homeGuide.devices.map(row => row.name), ['Desk']);
  assert.equal(app.available('pc'), false);
  assert.deepEqual(cache.get(key), []);
  ports.request = read;
  roster.push({ ...host, remoteControlEnabled: false });
  await app.checkHomeAccess();
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.deepEqual(calls, []);
  roster[0].remoteControlEnabled = true;
  await app.checkHomeAccess();
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['pc']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'open'), [['open', 'pc']]);
});

test('home guide retains only a confirmed disabled computer and ignores a deleted one', async t => {
  const { app, home, roster, calls } = await homeGuideFixture(t);
  const host = { deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: false };
  await app.forgetHost('pc', 'REMOTE_DISABLED');
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'firstRun');
  await app.forgetHost('removed', 'REMOTE_DISABLED');
  await app.forgetHost('removed');
  roster.push(host, { ...host, deviceId: 'removed', name: 'Removed' });
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.deepEqual(home().homeGuide.devices.map(row => row.deviceId), ['pc']);
  assert.deepEqual(app.state.devices, []);
  roster.length = 0;
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'firstRun');
  assert.deepEqual(calls, []);
});

test('home guide discovers a disabled computer while another computer is still usable', async t => {
  const { app, home, roster, ports, calls } = await homeGuideFixture(t);
  const active = { deviceId: 'a', name: 'Desk', online: true, remoteControlEnabled: true };
  const disabled = { deviceId: 'b', name: 'Laptop', online: true, remoteControlEnabled: false };
  roster.push(active);
  await app.devices();
  assert.equal(home().homeGuide, undefined);
  const reads = t.mock.method(ports, 'request');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  roster.push(disabled);
  app.homePresenceChanged(disabled);
  app.homePresenceChanged(disabled);
  t.mock.timers.tick(200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['a']);
  app.homePresenceChanged({ ...active, online: false });
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.deepEqual(home().homeGuide.devices.map(row => row.deviceId), ['b']);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(calls.filter(([kind]) => kind === 'open'), [['open', 'a']]);
});

test('home guide reuses an in-flight directory that confirms a newly disabled computer', async t => {
  const { app, home, roster, ports, calls } = await homeGuideFixture(t);
  const host = { deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: true };
  roster.push(host);
  const reads = t.mock.method(ports, 'request');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = app.devices(false);
  app.homePresenceChanged({ ...host, remoteControlEnabled: false });
  t.mock.timers.tick(200);
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.deepEqual(app.state.devices, []);
  assert.deepEqual(calls, []);
});

test('home guide refreshes a denied computer on reconnect without restoring remote access', async t => {
  const { app, home, roster, calls } = await homeGuideFixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const host = { deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: true };
  roster.push(host);
  await app.devices(false);
  await app.forgetHost('pc', 'REMOTE_DISABLED');
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  host.online = false;
  host.lastSeenAt = new Date(Date.now() - 5 * 60_000).toISOString();
  await app.recover();
  assert.equal(home().homeGuide.reason, 'offline');
  assert.equal(home().homeGuide.devices[0].statusDetail, '5 分钟前在线');
  host.online = true;
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.equal(app.available('pc'), false);
  assert.deepEqual(calls, []);
  await app.checkHomeAccess();
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['pc']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'open'), [['open', 'pc']]);
});

test('home guide waits for a confirmed directory before turning an online signal into a usable computer', async t => {
  const { app, home, roster, ports, calls } = await homeGuideFixture(t);
  const discovered = [];
  app.discoverHomePeer = id => discovered.push(id);
  await app.devices();
  const host = { deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: false };
  app.homePresenceChanged(host);
  app.homePresenceChanged(host);
  assert.deepEqual(discovered, ['pc']);
  assert.equal(home().homeGuide.reason, 'firstRun');
  roster.push(host);
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  const response = Promise.withResolvers();
  const read = ports.request;
  ports.request = () => response.promise;
  const pending = app.devices(false);
  app.homePresenceChanged({ ...host, remoteControlEnabled: true });
  response.resolve({ devices: roster });
  await pending;
  assert.equal(home().homeGuide.reason, 'remoteDisabled');
  assert.equal(app.available('pc'), false);
  assert.deepEqual(calls, []);
  app.homePresenceChanged({ ...host, online: false });
  assert.equal(home().homeGuide.reason, 'offline');
  ports.request = read;
  host.remoteControlEnabled = true;
  app.homePresenceChanged(host);
  assert.equal(app.available('pc'), false);
  await app.devices();
  assert.deepEqual(app.state.liveHosts, ['pc']);
  assert.equal(home().homeGuide, undefined);
});

test('home retries only revoked computers once, keeps a denied probe out of the list, and ignores stale approval', async t => {
  const { app, home, roster, calls } = await homeGuideFixture(t);
  roster.push({ deviceId: 'a', name: 'A', online: true, remoteControlEnabled: true },
    { deviceId: 'b', name: 'B', online: true, remoteControlEnabled: false });
  await app.devices(false);
  app.peerClosed('a', 'revoked');
  await app.devices(false);
  assert.equal(home().homeGuide.reason, 'accessRevoked');
  assert.deepEqual(home().homeGuide.devices.map(d => d.deviceId), ['a']);
  const probe = Promise.withResolvers(), started = Promise.withResolvers();
  const invoke = app.client.invoke;
  app.client.invoke = async (id, { channel, args }, timeout, options) => {
    if (channel === 'local-db:sessions:list' && args[0] === 1) {
      started.resolve();
      return probe.promise;
    }
    return invoke(id, { channel, args }, timeout, options);
  };
  const checks = Promise.all([app.checkHomeAccess(), app.checkHomeAccess()]);
  await started.promise;
  assert.deepEqual(calls, [['open', 'a']]);
  assert.equal(app.available('a'), false);
  app.peerClosed('a', 'revoked');
  probe.resolve({ ok: true, result: [] });
  await checks;
  assert.equal(home().homeGuide.reason, 'accessRevoked');
  app.client.invoke = async () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'denied' } });
  await app.checkHomeAccess();
  assert.equal(home().homeGuide.reason, 'accessRevoked');
  assert.equal(app.available('a'), false);
  app.client.invoke = invoke;
  const before = calls.length;
  await app.checkHomeAccess();
  assert.deepEqual(calls.slice(before).filter(([kind]) => kind === 'open'), [['open', 'a']]);
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['a']);
  assert.ok(!calls.some(([, host]) => host === 'b'));
  assert.ok(calls.some(([kind, host, count]) => kind === 'local-db:sessions:list' && host === 'a' && count === 1));
});

test('home guide recovers revoked access on reconnect and retries a transient read on the same link', async t => {
  const { app, home, roster, calls } = await homeGuideFixture(t);
  roster.push({ deviceId: 'pc', name: 'Desk', online: true, remoteControlEnabled: true });
  await app.devices(false);
  app.peerClosed('pc', 'revoked');
  const invoke = app.client.invoke;
  let attempts = 0;
  app.client.invoke = async (id, payload, timeout, options) => {
    if (payload.channel === 'local-db:sessions:list' && payload.args[0] === 1 && !attempts++) {
      return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'fixture' } };
    }
    return invoke(id, payload, timeout, options);
  };
  await app.recover();
  await app.accessCheck?.promise;
  assert.equal(attempts, 2);
  assert.deepEqual(calls.filter(([kind]) => kind === 'open'), [['open', 'pc']]);
  assert.equal(home().homeGuide, undefined);
  assert.deepEqual(app.state.liveHosts, ['pc']);
});

test('a failed first directory read stays distinct from onboarding, and switching account cancels a pending access check', async t => {
  const { app, home, roster, ports } = await homeGuideFixture(t);
  const read = ports.request;
  ports.request = async () => { throw new Error('fixture unavailable'); };
  await assert.rejects(app.devices(), /fixture unavailable/);
  assert.equal(home().directoryStatus, 'failed');
  assert.equal(home().homeGuide, undefined);
  ports.request = read;
  roster.push({ deviceId: 'pc', name: 'Previous', online: true, remoteControlEnabled: true });
  await app.checkHomeAccess();
  assert.equal(home().directoryStatus, 'ready');
  app.peerClosed('pc', 'revoked');
  const opened = Promise.withResolvers();
  app.client.openLink = () => opened.promise;
  const check = app.checkHomeAccess();
  await app.clearAccount(false, true);
  assert.equal(home().homeGuide, undefined);
  app.session = { id: 'new' };
  app.client = {};
  app.show({ account: 'new', relay: 'online' });
  roster.length = 0;
  await app.devices();
  opened.resolve({});
  await check;
  assert.equal(home().homeGuide.reason, 'firstRun');
  assert.deepEqual(app.state.devices, []);
});

test('home resumes just the affected computer and never opens a peer from presence alone', async t => {
  const titles = { a: 'First', b: 'Second', c: 'Third' };
  const directory = [{ deviceId: 'a', name: 'A', online: true, platform: 'darwin', remoteControlEnabled: true }];
  const subscriptions = [];
  const opens = [];
  const listReads = [];
  let socket, pendingDirectory;
  function receive(kind, payload, src, id) {
    socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
  }
  function presence(deviceId) {
    receive('presence-changed', { deviceId, platform: 'darwin', online: true, remoteControlEnabled: true });
  }
  globalThis.harmonyPorts = {
    directoryUrl: '/devices', relayUrl: 'ws://fixture.invalid',
    request: async url => {
      if (url !== '/devices') return [];
      const snapshot = directory.map(row => ({ ...row }));
      if (pendingDirectory) await new Promise(resolve => { pendingDirectory.release = resolve; });
      return { devices: snapshot };
    },
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner' });
          if (frame.kind === 'link-open') {
            opens.push(frame.dst);
            return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' });
          }
          if (frame.kind !== 'invoke') return;
          const { channel } = frame.payload;
          if (channel === 'device-link:subscribe') subscriptions.push(frame.dst);
          if (channel === 'local-db:sessions:list') {
            const firstRead = !listReads.includes(frame.dst);
            listReads.push(frame.dst);
            if (frame.dst === 'c' && firstRead) return reply('invoke-result', { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'test timeout' } });
          }
          const result = channel === 'local-db:sessions:list'
            ? [
              { id: 'remote-worker', title: 'Worker entity', status: 'active', orcaRole: null,
                orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead', workerLabel: 'developer' } },
              { id: 'released-worker', title: 'Worker released', status: 'active', orcaRole: null,
                orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead', workerLabel: 'developer', releasedAt: 1 } },
              { id: 'archived-worker', title: 'Worker archived', status: 'archived', orcaRole: null,
                orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead', workerLabel: 'developer' } },
              { id: 'task', title: titles[frame.dst], status: 'active' },
            ] : [];
          reply('invoke-result', { ok: true, result });
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#peer-recovery');
  const app = new Workspace(() => {}, true);
  const saved = new Map();
  app.cache = { read: async key => saved.get(JSON.stringify(key)), write: async (key, value) => saved.set(JSON.stringify(key), value), forget: async () => {} };
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });
  const title = host => app.state.homeIndex?.find(row => row.host === host)?.title;
  await until(() => title('a') === titles.a && app.state.linked);
  assert.ok(app.home.peers.get('a').rows.has('remote-worker'));
  assert.ok(!app.state.homeIndex.some(row => row.id.endsWith('-worker')));
  assert.deepEqual(app.historicalWorkerRows('all', '', 'a'), []);
  assert.deepEqual(app.historicalWorkerRows('active', 'worker', 'a'), []);
  assert.deepEqual(app.historicalWorkerRows('all', 'worker', 'a').map(row => row.id).sort(),
    ['archived-worker', 'released-worker']);

  directory.push({ ...directory[0], deviceId: 'b', name: 'B' });
  presence('unlisted');
  presence('b');
  presence('b');
  await until(() => title('b') === titles.b);
  assert.deepEqual(opens, ['a', 'b']);
  titles.b = 'Updated on B';
  receive('link-close', { reason: 'transport-timeout' }, 'b');
  await until(() => title('b') === titles.b);
  titles.a = 'Updated on A';
  receive('link-close', { reason: 'transport-timeout' }, 'a');
  await until(() => title('a') === titles.a && app.state.linked);
  assert.deepEqual(subscriptions, ['a', 'b', 'b', 'a']);
  receive('link-close', { reason: 'revoked' }, 'b');
  await until(() => !app.state.devices.some(row => row.id === 'b'));
  presence('b');
  receive('push', { channel: 'local-db:sessions:patched', payload: { sessionId: 'task', patch: { title: 'A is still live' } } }, 'a');
  await until(() => title('a') === 'A is still live');
  directory.push({ ...directory[0], deviceId: 'c', name: 'C', online: false });
  pendingDirectory = {};
  const reading = app.devices(false);
  await until(() => pendingDirectory.release);
  presence('c');
  pendingDirectory.release();
  pendingDirectory = undefined;
  await reading;
  await until(() => title('c') === titles.c);
  assert.equal(title('b'), undefined);
  assert.deepEqual(opens, ['a', 'b', 'b', 'a', 'c']);
  assert.deepEqual(subscriptions, opens);
  assert.deepEqual(listReads, ['a', 'b', 'b', 'a', 'c', 'c']);
  receive('push', { channel: 'local-db:sessions:patched', payload: { sessionId: 'task', patch: { title: 'Before sleep' } } }, 'a');
  receive('presence-changed', { deviceId: 'a', platform: 'darwin', online: false, remoteControlEnabled: true });
  await until(() => app.state.devices.find(row => row.id === 'a')?.offline &&
    saved.get(JSON.stringify(['owner', 'a', '', 'tasks-v2']))?.[0]?.title === 'Before sleep');
  assert.equal(title('a'), 'Before sleep');
});

test('keeps pending Harmony remote Workers reachable while their Lead is unavailable', async t => {
  const directory = [
    { deviceId: 'a', name: 'A', platform: 'darwin', online: true, remoteControlEnabled: true },
    { deviceId: 'b', name: 'B', platform: 'darwin', online: false, remoteControlEnabled: true },
  ];
  let socket;
  function receive(kind, payload, src, id) {
    socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
  }
  const presence = (deviceId, online) => receive('presence-changed', { deviceId, platform: 'darwin', online, remoteControlEnabled: true });
  globalThis.harmonyPorts = {
    directoryUrl: '/devices',
    relayUrl: 'ws://fixture.invalid',
    request: async url => (url === '/devices' ? { devices: directory.map(row => ({ ...row })) } : []),
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner' });
          if (frame.kind === 'link-open') return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' });
          if (frame.kind !== 'invoke') return;
          const { channel } = frame.payload;
          let result = [];
          if (channel === 'local-db:sessions:list') {
            result = frame.dst === 'a'
              ? [
                { id: 'remote-worker', title: 'Worker on A', status: 'active', agentKind: 'claude-code', orcaRole: null,
                  orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead-b', workerLabel: 'developer' } },
                { id: 'task-a', title: 'Task A', status: 'active' },
              ]
              : [
                { id: 'lead-b', title: 'Lead on B', status: 'active', agentKind: 'codex', orcaRole: 'lead' },
              ];
          }
          reply('invoke-result', { ok: true, result });
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#orphan-harmony-worker');
  const app = new Workspace(() => {}, true);
  const saved = new Map();
  app.cache = { read: async key => saved.get(JSON.stringify(key)), write: async (key, value) => saved.set(JSON.stringify(key), value), forget: async () => {} };
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });
  const hasWorker = () => (app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'remote-worker');
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'));
  assert.equal(hasWorker(), false);

  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'needs-interaction', attention: true } }, 'a');
  await until(hasWorker);
  const workerRow = app.state.homeIndex.find(row => row.host === 'a' && row.id === 'remote-worker');
  assert.equal(workerRow.pendingInteractionCount, 1);

  directory[1].online = true;
  presence('b', true);
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'b' && row.id === 'lead-b') && !hasWorker());

  app.setHomeScope('a');
  await until(hasWorker);

  app.setHomeScope('');
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'b' && row.id === 'lead-b') && !hasWorker());

  app.homePreferences = { getSync: (_, fallback) => fallback, putSync() {}, flush: async () => {} };
  app.changeHomeDisplay({ ...app.state.homeDisplay, engines: ['cc'] });
  await until(hasWorker);
  app.changeHomeDisplay({ ...app.state.homeDisplay, engines: [] });
  await until(() => !hasWorker());

  directory[1].online = false;
  presence('b', false);
  await until(() => app.state.devices.find(row => row.id === 'b')?.offline && hasWorker());

  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'running', attention: false } }, 'a');
  await until(() => !hasWorker());

  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'error', attention: true } }, 'a');
  await until(hasWorker);
  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'error', attention: false } }, 'a');
  await until(() => !hasWorker());

  directory[1].online = true;
  presence('b', true);
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'b' && row.id === 'lead-b'));

  for (const interactionKind of ['permission', 'plan_review', 'input_handoff']) {
    receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'needs-interaction', attention: true, interactionKind } }, 'a');
    await until(hasWorker);
  }
  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'needs-interaction', attention: true, interactionKind: 'ask_user_question' } }, 'a');
  await until(() => !hasWorker());

  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'error', attention: true } }, 'a');
  await until(hasWorker);
  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: 'remote-worker', phase: 'error', attention: false } }, 'a');
  await until(() => !hasWorker());

  const cachedA = saved.get(JSON.stringify(['owner', 'a', '', 'tasks-v2'])) || [];
  assert.equal(cachedA.some(row => row.id === 'remote-worker'), false);
});

test('search scopes content to paired hosts, drops late results and focuses older messages without crossing tasks', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#search-in-history');
  const app = new Workspace(() => {});
  app.session = { id:'owner' };
  Object.assign(app.state, { device:'a', task:'sample', relay:'online', devices:[{id:'a'},{id:'b'},{id:'c',offline:true}] });
  const calls = [];
  const result = {results:[{session:{id:'sample',title:'Trip',status:'active'},contentHits:[{messageClientId:'m1',preview:'raincoat'}]}]};
  app.settings.invokePeerWithOptions = async (host,channel,[request],options) => {
    options.preSend();
    calls.push([host,channel,request.filters.sessionIds]);
    if (host === 'b') throw new Error('unsupported');
    return result;
  };
  const hits = await app.searchHistory('rain','','active');
  assert.equal(hits.length,1);
  assert.deepEqual(calls.map(row=>row[0]), ['a','b']);
  assert.equal(hits[0].clientId,'m1');
  await app.searchHistory('rain','a','all','sample');
  assert.deepEqual(calls[2],['a','local-db:conversations:search',['sample']]);
  assert.deepEqual(await app.searchHistory('rain','b','all','sample'),[]);
  let release;
  app.settings.invokePeerWithOptions = () => new Promise(resolve => { release=resolve; });
  const late = app.searchHistory('rain','a','active');
  app.session = {id:'another'};
  release(result);
  assert.deepEqual(await late,[]);
  app.state.hasOlder = true;
  app.state.messages = [{id:'m2'}];
  app.older = async()=>{ app.state.messages.unshift({id:'m1'}); app.state.hasOlder=false; };
  app.revealQuestionMessage = id => app.state.messages.find(x=>x.id===id)?.id;
  app.show = patch => Object.assign(app.state,patch);
  await app.focusHistory('m1');
  assert.equal(app.state.focusClientId,'m1');
  app.state.hasOlder=true;
  app.older=async()=>{app.state.task='elsewhere';};
  await app.focusHistory('m0');
  assert.equal(app.state.focusRevision,1);
});

async function workerNavigationFixture(t) {
  const directory = [
    { deviceId: 'a', name: 'A', platform: 'darwin', online: true, remoteControlEnabled: true },
    { deviceId: 'b', name: 'B', platform: 'darwin', online: true, remoteControlEnabled: true },
  ];
  const sessionsA = [
    { id: 'task-a', title: 'Task A', status: 'active', updatedAt: '2026-12-21T10:04:00.000Z' },
    { id: 'archived-worker', title: 'Archived Worker', status: 'archived', updatedAt: '2026-12-21T10:03:00.000Z', workingDir: '/work/proj', workspaceKind: 'project', orcaRole: 'worker', orcaLeadSessionId: 'task-a' },
    { id: 'released-worker', title: 'Released Worker', status: 'active', updatedAt: '2026-12-21T10:02:30.000Z', orcaRole: null,
      orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead-b', workerLabel: 'worker', releasedAt: 100 } },
    { id: 'local-worker', title: 'Local Active Worker', status: 'active', updatedAt: '2026-12-21T10:02:00.000Z', orcaRole: 'worker', orcaLeadSessionId: 'task-a' },
    { id: 'deleted-worker', title: 'Deleted Worker', status: 'deleted', updatedAt: '2026-12-21T10:01:30.000Z', orcaRole: 'worker', orcaLeadSessionId: 'task-a' },
  ];
  const sessionsB = [
    { id: 'lead-b', title: 'Lead B', status: 'active', updatedAt: '2026-12-21T10:05:00.000Z', orcaRole: 'lead' },
  ];
  const activeSnapshotA = [];
  const pendingBySession = new Map();
  let socket;
  function receive(kind, payload, src, id) {
    socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
  }
  globalThis.harmonyPorts = {
    directoryUrl: '/devices',
    relayUrl: 'ws://fixture.invalid',
    request: async url => {
      if (url === '/devices') return { devices: directory.map(row => ({ ...row })) };
      if (url.endsWith('/api/device-link/shared-tasks')) return { sharedTasks: [] };
      return [];
    },
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner', capabilities: ['shared-task-v2'] });
          if (frame.kind === 'link-open') return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' });
          if (frame.kind !== 'invoke') return;
          const { channel, args } = frame.payload;
          const list = frame.dst === 'a' ? sessionsA : sessionsB;
          let result = [];
          if (channel === 'local-db:sessions:list') result = list;
          else if (channel === 'local-db:sessions:get') result = list.find(row => row.id === args[0]) || null;
          else if (channel === 'local-db:sessions:patch-meta') {
            const target = list.find(row => row.id === args[0]);
            if (target) Object.assign(target, args[1]);
            result = target || null;
          }
          else if (channel === 'local-db:messages:list-paginated') result = { messages: [], hasMore: false };
          else if (channel === 'maker:get-pending-interactions') result = pendingBySession.get(args[0]) || [];
          else if (channel === 'maker:resolve-interaction') {
            for (const [sid, rows] of pendingBySession) {
              pendingBySession.set(sid, rows.filter(entry => entry.request.requestId !== args[0]));
            }
            result = { accepted: true };
          }
          else if (channel === 'maker:list-active') result = frame.dst === 'a' ? activeSnapshotA : [];
          else if (channel === 'maker:subscribe') result = { ok: true };
          reply('invoke-result', { ok: true, result });
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#harmony-worker-open-' + encodeURIComponent(t.name));
  const app = new Workspace(() => {}, true);
  const saved = new Map();
  app.cache = { read: async key => saved.get(JSON.stringify(key)), write: async (key, value) => saved.set(JSON.stringify(key), value), forget: async () => {} };
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });

  await until(() => (app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'));
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'b' && row.id === 'lead-b'));
  app.setHomeStatus('all');
  await until(() => app.historicalWorkerRows('all', 'worker', 'a').length === 2);

  await app.openDevice('b');
  await app.openDevice('a');
  assert.equal(app.state.tasks.some(row => row.id === 'archived-worker' || row.id === 'released-worker'), false);
  return { app, saved, sessionsA, activeSnapshotA, pendingBySession, receive };
}

test('opens historical Harmony Worker search results without injecting them into the task list', async t => {
  const { app } = await workerNavigationFixture(t);
  await app.openTask('archived-worker');
  assert.equal(app.state.task, 'archived-worker');
  assert.equal(app.state.taskItem?.title, 'Archived Worker');
  assert.equal(app.state.taskItem?.project, '/work/proj');
  assert.equal(app.state.tasks.some(row => row.id === 'archived-worker'), false);
  await app.rename('Renamed Archived Worker');
  assert.equal(app.state.taskItem?.title, 'Renamed Archived Worker');
  assert.equal(app.state.tasks.some(row => row.id === 'archived-worker'), false);
  await app.back();

  await app.openTask('released-worker');
  assert.equal(app.state.task, 'released-worker');
  assert.equal(app.state.taskItem?.title, 'Released Worker');
  assert.equal(app.state.tasks.some(row => row.id === 'released-worker'), false);
  await app.back();

  await assert.rejects(app.openTask('unknown-id'), /请选择当前电脑上的任务/);
  await assert.rejects(app.openTask('deleted-worker'), /请选择当前电脑上的任务/);
});

test('mobile message links check shared identities before same-id home tasks and respect explicit devices', async t => {
  const { app } = await workerNavigationFixture(t);
  const shared = { sharedTaskId:'shared-task', sessionId:'task-a', ownerAccountId:'other', hostDeviceId:'foreign' };
  const guest = app.guestTasks;
  const { taskLink } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#hostless-guest');
  const uri = 'cindy://session/task-a?message=example-message';
  const message = () => ({...taskLink(uri),fromLink:true});
  const local = app.state.homeIndex.find(row => row.id === shared.sessionId && row.host === 'a');
  assert.ok(local);
  guest.api.list = async () => [shared];
  await app.routeNotification(message());
  assert.deepEqual(app.guestTarget, {id:'shared-task',task:'task-a',host:'foreign',message:'example-message'});
  assert.notEqual(app.state.task, 'task-a');
  app.guestTarget = undefined;
  const index = app.state.homeIndex;
  app.show({homeIndex:[...index, {...local, host:'b'}]});
  await app.routeNotification(message());
  assert.equal(app.guestTarget.id, 'shared-task');
  app.guestTarget = undefined;
  app.show({homeIndex:index});
  guest.api.list = async () => [shared, {...shared,sharedTaskId:'other-share'}];
  await assert.rejects(app.routeNotification(message()), {feedbackKey:'guest_closed'});
  guest.api.list = async () => { throw new Error('share list unavailable'); };
  await assert.rejects(app.routeNotification(message()), /share list unavailable/);
  assert.notEqual(app.state.task, 'task-a');
  assert.equal(app.guestTarget, undefined);
  const requested = Promise.withResolvers(), delayed = Promise.withResolvers();
  guest.api.list = () => { requested.resolve(); return delayed.promise; };
  const previous = app.routeNotification(message());
  await requested.promise;
  app.navigationEpoch++;
  delayed.resolve([shared]);
  await previous;
  assert.equal(app.guestTarget, undefined);
  guest.api.list = async () => [shared];
  await app.routeNotification({...message(),host:'a'});
  assert.equal(app.state.task,'task-a');
  assert.equal(app.guestTarget, undefined);
  await app.back();
  guest.api.list = async () => [{...shared,ownerAccountId:'owner'}];
  await app.routeNotification(message());
  assert.equal(app.state.task,'task-a');
  assert.equal(app.guestTarget, undefined);
  await app.back();
});

test('a validated link to a different shared task reaches the open guest page before closing the old task', async t => {
  const { app } = await workerNavigationFixture(t);
  const group = {sharedTaskId:'share-b', sessionId:'task-b', ownerAccountId:'other', hostDeviceId:'foreign'};
  const active = {id:'share-a', task:'task-a', host:'first'};
  const peer = JSON.stringify([group.sharedTaskId,'host',null,group.hostDeviceId]).padEnd(129,'~');
  app.guestTasks.api.list = async () => [group];
  app.guestTasks.active = active;
  t.after(() => { app.guestTasks.active = undefined; });
  const revision = app.state.invitationRevision || 0;
  const link = {fromLink:true, host:peer, task:'task-b', message:'target'};
  await assert.rejects(app.routeNotification({...link,task:'wrong-task'}), {feedbackKey:'guest_closed'});
  assert.equal(app.guestTarget, undefined);
  assert.equal(app.guestTasks.active, active);
  await app.routeNotification(link);
  assert.deepEqual(app.guestTarget, {id:'share-b',task:'task-b',host:'foreign',message:'target'});
  assert.equal(app.state.invitationRevision, revision+1);
  assert.equal(app.guestTasks.active, active);
});

test('Harmony Worker links resolve archived tasks across devices and focus the requested message', async t => {
  const { app } = await workerNavigationFixture(t);
  await assert.rejects(app.routeNotification({ fromLink: true, task: 'unknown-id' }), { feedbackKey: 'guest_closed' });
  await app.routeNotification({ fromLink: true, task: 'archived-worker' });
  assert.equal(app.state.task, 'archived-worker');
  assert.equal(app.state.device, 'a');
  await app.back();
  app.external({ taskLink: { host: 'a', task: 'local-worker', message: 'example-message' } });
  await app.openNotification();
  assert.equal(app.state.focusClientId, 'example-message');
  await app.back();
});

test('Harmony Worker notifications keep hidden tasks out of the task list and surface pending permissions', async t => {
  const { app, saved, sessionsA, activeSnapshotA, pendingBySession, receive } = await workerNavigationFixture(t);
  await app.routeNotification({ owner: 'owner', host: 'a', task: 'local-worker' });
  assert.equal(app.state.task, 'local-worker');
  assert.equal(app.state.taskItem?.title, 'Local Active Worker');
  assert.equal(app.state.tasks.some(row => row.id === 'local-worker'), false);
  assert.equal((app.state.homeIndex || []).some(row => row.id === 'local-worker'), false);
  await app.back();

  const peerA = app.home.peers.get('a');
  const workerId = 'remote-perm-worker';
  sessionsA.push({
    id: workerId, title: 'Remote Perm Worker', status: 'active', updatedAt: '2026-12-21T10:06:00.000Z', orcaRole: null,
    orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead-b', workerLabel: 'reviewer' },
  });
  pendingBySession.set(workerId, [{ request: { kind: 'permission', requestId: 'perm-1', toolName: 'Read', input: { file_path: 'fixture.txt' } } }]);
  await app.home.load('a', true);
  receive('push', { channel: 'local-db:sessions:activity', payload: { sessionId: workerId, phase: 'needs-interaction', attention: true, interactionKind: 'permission' } }, 'a');
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'a' && row.id === workerId));

  activeSnapshotA.push({ sessionId: workerId, isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true });
  app.home.readActivity(peerA, (ch, args) => peerA.call(ch, args), () => {});
  await until(() => peerA.activityFlight === null);
  assert.equal(peerA.signals.get(workerId)?.interactionKind, 'permission');
  assert.equal((app.state.homeIndex || []).some(row => row.host === 'a' && row.id === workerId), true);

  await app.openTask(workerId);
  assert.equal(app.state.task, workerId);
  assert.equal(app.state.taskItem?.title, 'Remote Perm Worker');
  await app.rename('Renamed Visible Perm Worker');
  assert.equal(app.state.taskItem?.title, 'Renamed Visible Perm Worker');
  const cachedAfterRename = saved.get(JSON.stringify(['owner', 'a', '', 'tasks-v2'])) || [];
  assert.equal(cachedAfterRename.some(row => row.id === workerId), false);
  await app.back();
});

test('Harmony advertises Worker activity support so direct-intervention remote Workers stay visible while their Lead is reachable', async t => {
  const directory = [
    { deviceId: 'a', name: 'A', platform: 'darwin', online: true, remoteControlEnabled: true },
    { deviceId: 'b', name: 'B', platform: 'darwin', online: true, remoteControlEnabled: true },
  ];
  const sessionsA = [
    { id: 'task-a', title: 'Task A', status: 'active', updatedAt: '2026-12-21T10:04:00.000Z' },
    { id: 'remote-worker', title: 'Remote Worker', status: 'active', updatedAt: '2026-12-21T10:06:00.000Z', orcaRole: null,
      orcaRemoteLead: { leadDeviceId: 'b', leadSessionId: 'lead-b', workerLabel: 'reviewer' } },
  ];
  const sessionsB = [
    { id: 'lead-b', title: 'Lead B', status: 'active', updatedAt: '2026-12-21T10:05:00.000Z', orcaRole: 'lead' },
  ];
  const pending = [{ request: { kind: 'permission', requestId: 'perm-1', toolName: 'Read', input: { file_path: 'fixture.txt' } } }];
  const activeSnapshotA = [{ sessionId: 'remote-worker', isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true, activityCurrentActionSummary: '等待权限确认' }];
  let capabilities = new Set();
  let socket;
  function receive(kind, payload, src, id) {
    socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
  }
  const pushWorkerActivity = (payload) => {
    if (capabilities.has('orca-worker-activity-v1')) receive('push', { channel: 'local-db:sessions:activity', payload }, 'a');
  };
  globalThis.harmonyPorts = {
    directoryUrl: '/devices',
    relayUrl: 'ws://fixture.invalid',
    request: async url => (url === '/devices' ? { devices: directory.map(row => ({ ...row })) } : []),
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner' });
          if (frame.kind === 'link-open') { capabilities = new Set(frame.payload.capabilities || []); return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' }); }
          if (frame.kind !== 'invoke') return;
          const { channel, args } = frame.payload;
          const list = frame.dst === 'a' ? sessionsA : sessionsB;
          let result = [];
          if (channel === 'device-link:subscribe') {
            capabilities = new Set(args[0]?.capabilities || []);
            reply('invoke-result', { ok: true, result: { ok: true } });
            if (frame.dst === 'a' && args[0]?.topics?.includes('sessions')) {
              queueMicrotask(() => pushWorkerActivity({ sessionId: 'remote-worker', phase: 'needs-interaction', attention: false, interactionKind: 'permission', compactDetail: '' }));
            }
            return;
          }
          if (channel === 'local-db:sessions:list') result = list;
          else if (channel === 'local-db:sessions:get') result = list.find(row => row.id === args[0]) || null;
          else if (channel === 'local-db:messages:list-paginated') result = { messages: [], hasMore: false };
          else if (channel === 'maker:get-pending-interactions') result = args[0] === 'remote-worker' ? pending : [];
          else if (channel === 'maker:list-active') result = { format: 'active-sessions-v2', sessions: frame.dst === 'a' ? activeSnapshotA : [] };
          else if (channel === 'maker:subscribe') result = { ok: true };
          reply('invoke-result', { ok: true, result });
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#harmony-worker-capability');
  const app = new Workspace(() => {}, true);
  app.cache = { read: async () => undefined, write: async () => {}, forget: async () => {} };
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });
  const hasWorker = () => (app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'remote-worker');
  await until(() => (app.state.homeIndex || []).some(row => row.host === 'b' && row.id === 'lead-b'));
  await until(hasWorker);
  await app.openDevice('a');
  await app.openTask('remote-worker');
  assert.equal(app.state.task, 'remote-worker');
});

test('recover creation, reconcile pages and decisions, isolate offline drafts and revoke access', async () => {
  globalThis.harmonyPorts = { deviceIdentity: async () => 'phone', readSession: async () => null, saveSession: async () => {},
    request: async () => { throw Object.assign(new Error('directory denied'), {httpStatus:403}); } };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#m2');
  let view;
  const app = new Workspace(state => { view = state; }, true);
  await app.init({});
  app.session = { id: 'account-one', name: '测试' };
  app.show({ account: '测试', relay: 'online', devices: [{ id: 'pc', title: '电脑' }] });
  const sessions = new Map();
  let history = [], cards = [], created = 0, enqueue = 0, stopped = 0, resumed = 0, resolved = 0;
  let loseCreation = true, loseSend = false, refuse = false, lostDecision = false;
  let holdHistory, releaseHistory, legacyHost = false;
  let catalog = [];
  const requests = [];
  const receipt = new Map();
  const ask = {request: {kind:'ask_user_question',requestId:'q',questions:[
    {id:'q1',question:'选哪些？',multiSelect:true,options:[{label:'甲'},{label:'乙'}]},
    {id:'q2',question:'说明',answerConstraints:{required:true,minLength:2}}
  ]}};
  const permission = {request:{kind:'permission',requestId:'p',toolName:'Read',input:{file_path:'fixture.txt'}}};
  app.client = { openLink: async () => {}, closeLink() {}, stop() {},
    async invoke(host, {channel,args}, _, options) {
      options.beforeDispatch();
      requests.push({channel,args,host});
      const id = args[0];
      let result;
      switch (channel) {
        case 'local-db:sessions:list': result = [...sessions.values()].slice(0,id); break;
        case 'local-db:sessions:get-many': result = id.map(k => sessions.get(k)).filter(Boolean); break;
        case 'maker:fork':
          result = { ...sessions.get(id), id: 'fixture-fork', parentSessionId: id, forkedAtMessageId: args[1] };
          sessions.set(result.id, result);
          break;
        case 'maker:get-new-maker-defaults': result = {selectedAgentKind:'pi',model:id === 'pi' ? 'host-model':'other', permissionMode:'ask'}; break;
        case 'maker:list-available-agents': result = ['pi','codex']; break;
        case 'maker:provider:list':
          if (legacyHost) return {ok:false,error:{code:'CHANNEL_NOT_ALLOWED'}};
          result = {providers:catalog}; break;
        case 'maker:get-capabilities': result = {availableModels:[{id:'other', label:'Other'}],permissionModes:[{id:'ask',label:'Ask'},{id:'plan',label:'Plan'}]}; break;
        case 'maker:set-model': sessions.get(id).model = args[1]; break;
        case 'maker:create-session':
          created++;
          if (created === 1) { assert.equal(id.agentKind,'pi'); assert.equal(id.model,'host-model'); }
          sessions.set(id.id, {...id,workingDir:'/fixture'});
          if (loseCreation) { loseCreation = false; throw new Error('reply lost'); }
          result = {sessionId:id.id}; break;
        case 'local-db:sessions:patch-meta': Object.assign(sessions.get(id),args[1]); break;
        case 'sidebar-settings:get-project-aliases': result = { platform: 'darwin', aliases: [] }; break;
        case 'local-db:sessions:get': result = sessions.get(id); break;
        case 'device-link:subscribe': case 'device-link:unsubscribe': break;
        case 'local-db:messages:list': {
          const before = args[1]?.before;
          const index = before ? history.findIndex(row => row.id === before) : history.length;
          result = history.slice(Math.max(0,index-40),index).reverse().map(row=>({...row}));
          if (holdHistory) { holdHistory(); holdHistory = null; await new Promise(ok => {releaseHistory = ok;}); }
          break;
        }
        case 'maker:get-pending-interactions': result = cards; break;
        case 'maker:get-session-agent-switch-intent': result = null; break;
        case 'maker:list-active': result = {sessions:[{sessionId:[...sessions.keys()][0],isTurnRunning:true}]}; break;
        case 'maker:input:get-projection': result = {inputDeliveryVersion:1,pendingQueue:[],
          deliveryReceipts:(args[1]?.deliveryClientIds || []).map(clientId => ({clientId,state:receipt.get(clientId) || 'unknown'}))}; break;
        case 'maker:input:enqueue':
          enqueue++; receipt.set(args[1].clientId,'accepted');
          if (loseSend) { loseSend=false; throw new Error('reply lost'); } break;
        case 'maker:input:stop': stopped++; assert.deepEqual(args[1],{keepQueue:true,pauseQueue:true}); break;
        case 'maker:input:resume': resumed++; break;
        case 'maker:resolve-interaction':
          resolved++; cards = cards.filter(entry => entry.request.requestId !== id);
          if (lostDecision) { lostDecision = false; throw new Error('reply lost'); }
          result = {accepted: !refuse}; break;
        default: assert.fail('Unexpected channel ' + channel);
      }
      return { ok: true, result };
    } };
  await app.openDevice('pc');
  await assert.rejects(app.create('同一任务', '/fixture', '第一条消息'), /reply lost/);
  await Promise.all([app.create('同一任务', '/fixture', '第一条消息'),app.create('同一任务', '/fixture', '第一条消息')]);
  const task = app.state.task;
  assert.ok(task); assert.equal(created,1); assert.equal(sessions.get(task).title,'同一任务');
  assert.equal(enqueue,1);
  assert.equal(sessions.get(task).workspaceKind,'project');
  assert.equal(requests.filter(r => r.channel === 'maker:input:enqueue')[0].args[1].text,'第一条消息');
  assert.equal(app.state.running,true);
  await app.control(false); await app.control(true); assert.equal(stopped,1); assert.equal(resumed,1);
  app.show({running:false});
  assert.deepEqual((await app.preferences('model')).map(row => row.id), ['other']);
  await assert.rejects(app.applyPreference('model','unlisted'), /重新选择/);
  await app.applyPreference('model','other');
  assert.equal(app.state.model,'other');
  const message = (id, role, content, agentMeta) => ({ id, clientId: 'c-' + id, sessionId: task,
    createdAt: '2026-02-03T04:05:06.000Z', role, content, agentMeta });
  history = [message('initial','user','question'), message('middle','assistant','working'),
    message('settled','assistant','first answer',{ turnCompleted:true, userTurnCostUsd:5.62, userTurnCostIsEstimate:true }),
    message('continue','assistant','another answer',{ turnUsageDetails:{ totalTokens:1200 } }),
    message('next','user','second request'), message('unsealed','assistant','legacy final'),
    message('worker','assistant','nested',{parentUuid:'parent'}),
    message('last','user','latest request'), message('stream','assistant','in progress',{ streaming:true }),
    ...Array.from({length:33}, (_,i) => message('tool-'+i, 'tool_result','ok'))];
  app.show({running:true});
  await app.history(app.version, false, true);
  assert.equal(view.hasOlder,true);
  await app.older();
  assert.deepEqual(view.messages.filter(m => m.actions).map(m => m.id), ['initial','settled','continue','next','unsealed','last']);
  assert.equal(view.messages.find(m=>m.id==='settled').createdAt, '2026-02-03T04:05:06.000Z');
  assert.deepEqual(view.messages.find(m=>m.id==='settled').usage,[{value:'$5.62',estimated:true}]);
  assert.deepEqual(view.messages.find(m=>m.id==='continue').usage,[{value:'1.2k tokens',estimated:false}]);
  assert.equal(view.messages[0].forkable,false);
  assert.match(app.messageLink(task,'settled'), /message=c-settled/);
  await assert.rejects(app.forkMessage(task,'worker'));
  await assert.rejects(app.forkMessage(task,'initial'));
  const previousHistory = history;
  const timed = (id, role, content, seconds, meta) => ({ ...message(id,role,content,meta), createdAt: new Date(seconds * 1000).toISOString() });
  history = [timed('asked','user','question',100),timed('read','tool_use',{name:'Read',input:{file_path:'demo.txt'}},104),
    timed('received','tool_result','example',155),timed('delivered','assistant','answer',203,{turnCompleted:true}),
    timed('another','user','next',220),
    ...Array.from({length: 6}, (_, i) => timed('scan-' + i, 'tool_use', {name:'Read', input:{file_path:'scan-' + i + '.txt'}}, 221 + i)),
    timed('latest','tool_use',{name:'Read',input:{file_path:'next.txt'}},229)];
  await app.history(app.version, false, true);
  const completed = view.messages.find(row => row.role === 'work' && !row.running);
  assert.equal(completed.title, '1m 43s');
  assert.equal(view.messages.some(row => row.id === 'read'), false);
  assert.ok(view.messages.find(row => row.id === 'delivered').actions);
  const liveLines = view.messages.find(row => row.running && row.role === 'work').workLines;
  assert.equal(liveLines.length, 5);
  assert.ok(liveLines[0].title.includes('scan-2.txt'));
  assert.ok(liveLines.at(-1).title.includes('next.txt'));
  app.toggleWork(completed.id);
  assert.ok(view.messages.some(row => row.id === 'read'));
  await app.history(app.version);
  assert.ok(view.messages.find(row => row.id === completed.id).expanded);
  app.toggleWork(completed.id);
  assert.equal(view.messages.some(row => row.id === 'read'), false);
  history = previousHistory;
  await app.history(app.version, false, true);
  if (view.hasOlder) await app.older();
  app.editDraft('original draft');
  await Promise.all([app.forkMessage(task,'next'), app.forkMessage(task,'next')]);
  assert.equal(view.task,'fixture-fork');
  assert.equal(view.draft,'second request');
  assert.deepEqual(requests.filter(r=>r.channel==='maker:fork').map(r=>r.args),[[task,'c-next']]);
  await app.back();
  await app.openTask(task);
  assert.equal(view.draft,'original draft');
  app.editDraft('');
  app.show({running:false});
  const emptyRecord = { version: 1, callId: 'empty', startedAt: 1000, turns: [], handoffs: [] };
  history = [{ id: 'older-text', sessionId: task, role: 'user', content: 'before calls' },
    ...Array.from({ length: 40 }, (_, i) => ({ id: 'call-' + i, sessionId: task, role: 'assistant',
      content: '', agentMeta: { voiceCall: { ...emptyRecord, callId: 'call-' + i } } }))];
  await app.history(app.version);
  assert.deepEqual(view.messages, []);
  assert.equal(view.hasOlder, true);
  await app.older();
  assert.deepEqual(view.messages.map(row => row.title), ['before calls']);
  history.at(-1).agentMeta.voiceCall.turns = [{ id: 'u', role: 'user', text: 'late transcript', complete: true, createdAt: 1001 }];
  await app.history(app.version);
  assert.deepEqual(view.messages.map(row => row.id), ['older-text', 'call-39']);
  assert.equal(view.messages[1].voiceCall.lines[0].text, 'late transcript');
  history = Array.from({length:85},(_,i)=>({id:'m'+i,sessionId:task,createdAt:20,role:'user',content:'行 '+i}));
  history[80] = {...history[80],role:'future',content:{}};
  history[45] = { ...history[45], role: 'assistant', content: '' };
  history[46] = { ...history[46], role: 'thinking', content: { kind: 'thinking', text: '  ', durationMs: 90, isRedacted: false } };
  history[47] = { ...history[47], role: 'assistant', content: { text: '', files: [{ name: 'result.txt' }] } };
  history[48] = { ...history[48], role: 'assistant', content: [{ type: 'future-card' }] };
  await app.history(app.version);
  assert.equal(app.state.messages[0].id,'m45');
  assert.deepEqual(view.messages.slice(0, 2).map(row => row.id), ['m47', 'm48']);
  assert.equal(view.messages[0].media[0].name, 'result.txt');
  assert.equal(view.messages[1].title, '暂不支持显示此消息');
  await app.older(); await app.older();
  assert.equal(app.state.hasOlder,false);
  assert.deepEqual(app.state.messages.map(m=>m.id),history.map(m=>m.id));
  assert.equal(app.state.messages[80].title,'暂不支持显示此消息');
  history[45].content = 'late reply';
  await app.history(app.version);
  assert.equal(view.messages.find(row => row.id === 'm45')?.title, 'late reply');
  assert.equal(new Set(app.state.messages.map(m=>m.id)).size,85);
  const oldReadEntered = new Promise(ok => { holdHistory = ok; });
  const oldRead = app.history(app.version);
  await oldReadEntered;
  history.at(-1).content = '新的权威结果';
  await app.history(app.version);
  releaseHistory(); await oldRead;
  assert.equal(app.state.messages.at(-1).title,'新的权威结果');
  history = history.filter(row=>row.id!=='m18');
  history.push({id:'later',sessionId:task,role:'assistant',content:'恢复后到达'});
  await app.history(app.version,false,true);
  assert.deepEqual(app.state.messages.map(m=>m.id),history.map(m=>m.id));
  app.editDraft('上次发送');
  loseSend = true;
  await assert.rejects(app.send('上次发送'),/reply lost/);
  app.editDraft('继续写的新草稿');
  await app.reconcile(app.version);
  assert.equal(app.state.draft,'继续写的新草稿'); assert.equal(enqueue,2);

  cards = [ask]; await app.refreshCards(app.version);
  app.editAnswer('q','q1','乙',true); app.editAnswer('q','q1','甲',true);
  await assert.rejects(app.decide('q','answer'),/检查回答/);
  assert.equal(app.state.cards[0].complete,false);
  app.editAnswer('q','q2','中文',false);
  assert.equal(app.state.cards[0].complete,true);
  await app.decide('q','answer');
  assert.deepEqual({...requests.filter(r=>r.channel==='maker:resolve-interaction').at(-1).args[1].answers}, {q1:'["甲","乙"]',q2:'中文'});
  for (const choice of ['allow','deny']) {
    cards = [permission]; await app.refreshCards(app.version); await app.decide('p',choice);
    assert.equal(requests.filter(r=>r.channel==='maker:resolve-interaction').at(-1).args[1].behavior,choice);
  }
  cards = [permission]; await app.refreshCards(app.version); cards = [];
  await assert.rejects(app.decide('p','allow'),/已结束/); assert.equal(resolved,3);
  refuse = true; cards = [permission]; await app.refreshCards(app.version);
  await assert.rejects(app.decide('p','allow'),/已过期/); assert.deepEqual(app.state.cards,[]);
  lostDecision = true; cards = [permission]; await app.refreshCards(app.version);
  await assert.rejects(app.decide('p','allow'),/已结束/); assert.deepEqual(app.state.cards,[]);

  refuse = false; lostDecision = false;
  const risk = {request:{requestId:'risk',kind:'permission',toolName:'Bash',input:{command:'git push --dry-run'}}};
  cards = [risk]; await app.refreshCards(app.version);
  const original = app.state.cards[0].approvalKey;
  assert.ok(original);
  const beforeConfirm = resolved;
  await assert.rejects(app.decide('risk','allow'), /重新确认/);
  risk.request.input.command = 'git push --dry-run origin';
  await assert.rejects(app.decide('risk','allow',original), /重新确认/);
  assert.equal(resolved,beforeConfirm);
  await app.decide('risk','allow',app.state.cards[0].approvalKey);
  assert.equal(resolved,beforeConfirm + 1);

  await app.back();
  loseCreation = true;
  await assert.rejects(app.create('使用所选引擎', '', '', 'codex'), /reply lost/);
  await app.create('使用所选引擎', '', '', 'codex');
  assert.equal(created, 2);
  assert.equal(sessions.get(app.state.task).agentKind, 'codex');
  assert.equal(sessions.get(app.state.task).model, 'other');
  await app.back();
  app.beginNew();
  await app.configureNew();
  assert.equal(app.state.legacyPicker, false);
  assert.deepEqual(await app.preferences('model'), []);

  const provider = (id, name, models) => ({
    id, name, agents:['pi'], connected:true, routing:{pi:{}}, models:{pi:models}
  });
  catalog = [
    { ...provider('team', 'Team', [{id:'shared',name:'Example',icon:'openai'}, {id:'plain',name:'Plain'}]), logoKind:'xd' },
    provider('custom', '自建', [{id:'shared',name:'Example',icon:'future-brand'}])
  ];
  const branded = await app.preferences('model');
  const teamModel = branded.find(row => row.provider === 'team' && row.model === 'shared');
  assert.equal(teamModel.brand.kind, 'openai');
  const team = branded.filter(row => row.provider === 'team');
  assert.deepEqual(team.filter(row => row.sectionBrand).map(row => row.sectionBrand.kind), ['xd']);
  assert.equal(team.find(row => row.model === 'plain').brand.kind, 'xd');
  const custom = branded.find(row => row.provider === 'custom');
  assert.equal(custom.brand.monogram, '自');
  assert.equal(custom.brand.kind, '');
  await app.applyPreference('model', custom.id);
  assert.equal(app.state.provider, 'custom');
  assert.equal(app.state.model, 'shared');
  catalog = [];
  legacyHost = true;
  await app.configureNew();
  assert.equal(app.state.legacyPicker, true);
  await app.preferences('model'); await app.applyPreference('model','other');
  await app.preferences('permission'); await app.applyPreference('permission','plan');
  const firstFile = {id:'first-file',name:'notes.txt',path:'test-key',category:'text',mimeType:'text/plain'};
  app.native = {pickFile:async () => ['file://docs/notes.txt'],uploadFile:async () => firstFile};
  let finishFirst;
  app.native.uploadFile = () => new Promise(resolve => { finishFirst = resolve; });
  app.editDraft('新任务草稿');
  const cancelledFirst = app.addFile('file');
  await until(() => app.state.uploadPending);
  const beforeCancel = created;
  const cancelledCreate = app.create('', '/fixture', app.state.draft);
  app.cancelTransfer();
  await cancelledCreate;
  finishFirst(firstFile);
  assert.equal(await cancelledFirst, false);
  assert.equal(created, beforeCancel);
  assert.equal(app.state.draft, '新任务草稿');
  app.editDraft('');
  const pickingFirst = app.addFile('file');
  await until(() => app.state.uploadPending);
  const enqueuesBefore = enqueue;
  const createdBefore = created;
  loseCreation = true;
  const firstTaps = [app.create('', '/fixture'), app.create('', '/fixture')].map(promise => assert.rejects(promise, /reply lost/));
  assert.equal(created, createdBefore);
  app.removeUpload(app.state.pendingUploads[0].id);
  assert.equal(app.state.pendingUploads.length, 1);
  let answer;
  const leave = app.leaveNew(() => new Promise(resolve => { answer = resolve; }));
  assert.equal(await app.leaveNew(() => assert.fail('second dialog')), false);
  finishFirst(firstFile);
  await pickingFirst;
  assert.equal(created, createdBefore);
  assert.equal(app.state.waitingToCreate, true);
  answer(false);
  assert.equal(await leave, false);
  await Promise.all(firstTaps);
  assert.equal(created, createdBefore + 1);
  app.native.uploadFile = async () => firstFile;
  await app.create('', '/fixture');
  assert.equal(enqueue, enqueuesBefore + 1);
  assert.deepEqual(requests.filter(r => r.channel === 'maker:input:enqueue').at(-1).args[1].files, [firstFile]);
  assert.equal(sessions.get(app.state.task).permissionMode, 'plan');
  assert.equal(sessions.get(app.state.task).model, 'other');
  await app.rename('验收新标题');
  assert.equal(app.state.tasks.find(row => row.id === app.state.task).title, '验收新标题');
  await app.back();
  app.beginNew();
  const originalUpload = app.native.uploadFile;
  for (const finishedBeforeDiscard of [false, true]) {
    let finish, discard;
    const prior = created;
    app.native.uploadFile = () => new Promise(resolve => { finish = resolve; });
    const picking = app.addFile('image');
    await until(() => !!finish);
    const sending = app.create('', '', '取消');
    const leaving = app.leaveNew(() => new Promise(resolve => { discard = resolve; }));
    if (finishedBeforeDiscard) { finish(firstFile); await picking; }
    discard(true);
    assert.equal(await leaving, true);
    await sending;
    if (!finishedBeforeDiscard) { finish(firstFile); await picking; }
    assert.deepEqual(app.state.attachments, []);
    assert.equal(created, prior);
    assert.equal(app.state.waitingToCreate, false);
    app.beginNew();
  }
  app.native.uploadFile = originalUpload;
  await app.addFile('file');
  app.editDraft('保留草稿');
  const snapshot = app.snapshotNew();
  app.cancelNew();
  assert.deepEqual(app.state.attachments, []);
  app.beginNew(snapshot);
  assert.equal(app.state.draft, '保留草稿');
  await app.create('', '', app.state.draft, '', true);
  assert.deepEqual(app.state.attachments, [firstFile]);
  assert.equal(app.state.draft, '保留草稿');
  assert.equal(enqueue, enqueuesBefore + 1);
  app.native = undefined;
  legacyHost = false;
  await app.back(); await app.back(); app.show({relay:'offline'});
  await app.openDevice('pc'); await app.openTask(task);
  assert.equal(app.state.messages.length,85); assert.equal(app.state.draft,'继续写的新草稿');
  await assert.rejects(app.send(app.state.draft), /请先连接/);
  const oldKey = app.key('draft');
  await app.back(); await app.back();
  app.session = {id:'another-account'}; await app.openDevice('pc');
  assert.deepEqual(app.state.tasks,[]);
  await app.back(); app.session = {id:'account-one'};
  await app.openDevice('pc'); await app.openTask(task);
  app.show({linked:true,relay:'online'});
  const entered = new Promise(ok=>{holdHistory=ok;});
  const late = app.history(app.version);
  await entered;
  await app.forgetHost('pc'); releaseHistory();
  await assert.rejects(late,/变更|切换/); assert.deepEqual(app.state.messages,[]);
  assert.equal(await app.cache.read(oldKey), undefined);
  assert.deepEqual(app.state.devices,[]);
  await app.cache.write(oldKey,'失权前的草稿');
  app.access='fixture'; app.expires=Date.now()+60000;
  await assert.rejects(app.devices(),/directory denied/);
  assert.equal(await app.cache.read(oldKey),undefined);
  await app.cache.write(oldKey,'退出前的草稿');
  await app.logout();
  assert.equal(await app.cache.read(oldKey),undefined);
  delete globalThis.harmonyPorts;
});

test('edit only the latest user turn and recover its replacement across a lost rewind reply', async t => {
  globalThis.harmonyPorts = { deviceIdentity: async () => 'phone', readSession: async () => null };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#edit');
  let view;
  const app = new Workspace(state => { view = state; });
  await app.init({});
  app.session = { id: 'account' };
  const task = { id: 'edit-task', workingDir: '/fixture', agentKind: 'codex' };
  const msg = (id, role, content) => ({ id, clientId: 'client-' + id, sessionId: task.id, role, content });
  const attachment = { name: 'notes.txt', path: '/fixture/notes.txt', size: 12 };
  const first = msg('first', 'user', 'one');
  const last = msg('last', 'user', { text: '/go now', slashCommandRanges: [{start: 0, end: 3}], files: [attachment] });
  let history = [first, msg('reply', 'assistant', 'old reply'), last, msg('final', 'assistant', 'final')];
  let running = false, loseRewind = false, queue = [];
  const calls = [], received = [];
  app.client = { async invoke(_, { channel, args }, timeout, options) {
    options.beforeDispatch();
    calls.push(channel);
    let result;
    switch (channel) {
      case 'local-db:sessions:get': result = task; break;
      case 'device-link:subscribe': case 'device-link:unsubscribe': break;
      case 'local-db:messages:list': result = history.slice().reverse(); break;
      case 'maker:get-pending-interactions': result = []; break;
      case 'maker:list-active': result = []; break;
      case 'maker:input:get-projection': result = { inputDeliveryVersion: 1, pendingQueue: queue }; break;
      case 'maker:rewind:preview': result = { canRewind: true, filesChanged: ['notes.txt'] }; break;
      case 'maker:rewind:commit': {
        assert.ok(timeout > 0);
        assert.equal(args[0], task.id);
        assert.equal(args[2].requireLatestUser, true);
        if (running) return { ok: false, error: { code: 'IPC_ERROR', message: '[SESSION_RUNNING]' } };
        const latest = history.filter(m => m.role === 'user').at(-1);
        if (args[1] !== latest.clientId) return {ok:false, error:{code:'IPC_ERROR',message:'[REWIND_TARGET_NOT_LATEST]'}};
        history = history.slice(0, history.indexOf(latest));
        if (loseRewind) throw new Error('rewind reply lost');
        assert.equal(args[2].allowFileRestore, false);
        result = task;
        break;
      }
      case 'maker:input:stop': running = false; break;
      case 'maker:get-session-agent-switch-intent': result = null; break;
      case 'maker:input:enqueue':
        received.push(args[1]);
        history.push({ ...msg('replacement', 'user', JSON.parse(args[1].persistedContent)), clientId: args[1].clientId });
        break;
      default: throw new Error('Unexpected call: ' + channel);
    }
    return { ok: true, result };
  }};
  t.after(() => { clearTimeout(app.timer); app.cancelDraftTimer(); delete globalThis.harmonyPorts; });
  app.show({ linked: true, device: 'pc', tasks: [task] });
  await app.openTask(task.id);
  const entries = () => view.messages.filter(row => row.editPlacement).map(row => [row.id, row.editPlacement]);
  assert.deepEqual(entries(), [['last','inline']]);
  await assert.rejects(app.beginMessageEdit(task.id, first.id));
  const stash = { id: 'own-file', ...attachment };
  app.editDraft('original draft');
  await app.setAttachments([stash]);
  await app.beginMessageEdit(task.id, last.id);
  await until(() => view.editFileCount === 1);
  assert.equal(view.draft, '/go now');
  assert.equal(view.attachments[0].path, attachment.path);
  await app.removeFile(view.attachments[0].id);
  app.editDraft('discard me');
  app.cancelMessageEdit();
  assert.deepEqual([view.draft, view.attachments], ['original draft', [stash]]);
  assert.equal(calls.includes('maker:rewind:commit'), false);

  running = true;
  app.push('maker:event', { event: {type:'status',data:{isRunning:true}} });
  assert.deepEqual(entries(), [['last','menu']]);
  await app.beginMessageEdit(task.id, last.id);
  assert.equal(calls.includes('maker:input:stop'), false);
  app.editDraft('try /go now');
  await Promise.all([app.send(view.draft), app.send(view.draft)]);
  assert.equal(calls.filter(c => c === 'maker:input:stop').length, 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].text, 'try /go now');
  assert.deepEqual(received[0].chatMessage.slashCommandRanges, [{ start: 4, end: 7 }]);
  assert.equal(received[0].files[0].path, attachment.path);
  assert.deepEqual(history.map(m => m.id), ['first','reply','replacement']);
  assert.deepEqual([view.draft, view.attachments], ['original draft', [stash]]);
  app.show({running:false});
  await app.history(app.version);
  await app.beginMessageEdit(task.id, 'replacement');
  queue = [{clientId:'another'}];
  app.push('maker:input:projection', {pendingQueue: queue});
  assert.equal(view.editingMessage, '');
  assert.equal(view.draft, 'original draft');
  queue = [];
  app.push('maker:input:projection', {pendingQueue: queue});
  await app.beginMessageEdit(task.id, 'replacement');
  app.editDraft('survives disconnect');
  loseRewind = true;
  await assert.rejects(app.send(view.draft), /reply lost/);
  assert.equal(view.editRecoverable, true);
  await app.back();
  await app.openTask(task.id);
  assert.equal(view.editRecoverable, true);
  await app.recoverMessageEdit();
  assert.equal(view.draft, 'survives disconnect\n\noriginal draft');
  assert.equal(received.length, 1);
  assert.deepEqual(entries(), [['first','inline']]);
  await app.beginMessageEdit(task.id, 'first');
  history.push(msg('newer','user','newer input'));
  await app.history(app.version);
  assert.equal(view.editingMessage, '');
  assert.deepEqual(entries(), [['newer','inline']]);
  history.push(msg('structured','user',{text:'linked',sessionReferences:[{sessionId:'elsewhere'}]}));
  await app.history(app.version);
  assert.deepEqual(entries(), []);

  history.push(msg('race','user','editable'));
  await app.history(app.version);
  await app.beginMessageEdit(task.id,'race');
  app.editDraft('must not overwrite another controller');
  history.push(msg('other-controller','user','intervening'));
  await assert.rejects(app.send(view.draft), /REWIND_TARGET_NOT_LATEST/);
  assert.equal(history.at(-1).id, 'other-controller');
  assert.equal(received.length, 1);
  await app.history(app.version);
  assert.equal(view.editingMessage, '');
  assert.deepEqual(entries(), [['other-controller','inline']]);
});

test('route a notification, accept a share and recover one attachment-only message', async () => {
  const previews = [];
  globalThis.harmonyPorts = { request: async (url, body, token) => {
    assert.ok(url.endsWith('/api/device-link/media/presign-get'));
    assert.equal(token, 'preview-access');
    previews.push(body.key);
    return { getUrl: 'https://fixture.invalid/picture', expiresAt: new Date(Date.now()+60000).toISOString() };
  } };
  const module = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#media');
  const { Workspace } = module;
  const app = new Workspace(() => {});
  const entries = new Map();
  app.cache = { read: async k => entries.get(JSON.stringify(k)),
    write: async (k,v) => { entries.set(JSON.stringify(k),v); } };
  const imageUrl = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
  const mediaCalls = [];
  app.session = {id:'owner'}; app.context = {};
  app.devices = async () => { app.show({devices:[{id:'mac',title:'Mac'}]}); };
  const sent = [];
  let accepted, fail = true, drop = false, complete, delayed, release;
  app.client = { openLink: async () => {}, closeLink() {},
    async invoke(host, {channel, args}, _, opts) {
      opts.beforeDispatch(); assert.equal(host, 'mac');
      let result;
      switch (channel) {
        case 'local-db:sessions:list': result = [{id:'a',title:'A'}]; break;
        case 'local-db:sessions:get': result = {id:args[0], workingDir:'/test', title:args[0], hiddenAt:args[0]==='hidden'?1:null}; break;
        case 'local-db:messages:list':
          result = args[0] === 'a' ? [{id:'image-message',sessionId:'a',role:'user',
            content:{text:'',images:[{url:imageUrl,originalName:'screenshot.png',mimeType:'image/png'}]}},
            {id:'old-files',sessionId:'a',role:'user',content:{text:'',files:[
              {name:'note.txt',path:'/cache/cc-agent/images/a/note.txt',type:'text/plain',size:4},
              {name:'wrong.txt',path:'/cache/cc-agent/images/other/wrong.txt'},
              {name:'escape.txt',path:'../escape.txt'}, {name:'relative.txt',path:'docs/relative.txt'}
            ]}}] : [];
          break;
        case 'device-link:media:fetch':
          if (args[0].url === 'xdt-image://a/note.txt') {
            assert.equal(args[0].prepareOnly, true);
            result = {mimeType:'text/plain',size:4,inlineBase64:'bm90ZQ=='};
            break;
          }
          assert.equal(args[0].url, imageUrl);
          mediaCalls.push([args[0].thumbnail, args[0].prepareOnly]);
          if (args[0].thumbnail) result = {mimeType:'image/webp',size:3,inlineBase64:'YWJj'};
          else if (args[0].prepareOnly) result = {mimeType:'image/png',size:81920,transferRequired:true};
          else result = {mimeType:'image/png',size:81920,ossKey:'fixture-original'};
          break;
        case 'maker:input:enqueue':
          sent.push(args[1]);
          if (drop) { drop = false; accepted = null; throw new Error('lost before receipt'); }
          accepted=args[1].clientId;
          if (fail) { fail = false; throw new Error('lost ACK'); } break;
        case 'maker:input:get-projection':
          result={inputDeliveryVersion:1,deliveryReceipts:accepted?[{clientId:accepted,state:'accepted'}]:(args[1]?.deliveryClientIds || []).map(clientId=>({clientId,state:'unknown'}))};break;
        default: result=[]; break;
      }
      return {ok:true,result};
    } };
  let failFile = false;
  app.native = {
    uploadFile: async (_,uri,token,transfer) => {
      if (failFile) { failFile = false; throw new Error('upload interrupted'); }
      if (delayed) { delayed(); await new Promise(r=>{release=r;}); }
      return {id:uri,name:'sample.png',path:'ref',size:12,sha256:'a'.repeat(64),mimeType:'image/png',category:'image'};
    },
    pickFile: async ()=>['image'],
    dictation(ctx, update, cb) { complete=cb; update('录音中');return {cancel:()=>cb('',''),finish:()=>cb('验收','')}; }
  };
  app.show({relay:'online'}); await app.devices(); await app.openDevice('mac'); await app.openTask('a');
  app.token = async () => 'preview-access';
  const ref = 'cindy-oss-attach://m/' + Buffer.from(JSON.stringify({ossKey:'fixture-key'})).toString('base64url');
  const photo = {path:ref,mimeType:'image/png',size:200};
  assert.equal(await app.thumbnail(photo, () => false), '');
  assert.equal(await app.thumbnail({...photo,size:4*1024*1024}, () => true), '');
  await assert.rejects(app.previewUrl('/not-a-media-ref'), /电脑上打开/);
  assert.equal(previews.length, 0);
  const [first, second] = await Promise.all([app.thumbnail(photo, () => true), app.thumbnail(photo, () => true)]);
  assert.equal(first, 'https://fixture.invalid/picture'); assert.equal(second, first);
  assert.deepEqual(previews, ['fixture-key']);
  const historyRow = app.state.messages.find(row => row.id === 'image-message');
  const historyPhoto = historyRow.media[0];
  const doc = {image:false,name:'notes.txt',path:'doc'};
  const svg = {image:false,name:'plot.SVG',path:'cindy-media://blobs/' + 'b'.repeat(64) + '.svg'};
  const mixed = {id:'mixed',media:[doc, svg, historyPhoto, historyPhoto]};
  assert.deepEqual(module.messageAttachments(mixed).map(f => [f.slot,f.image]), [[1,true],[2,true],[3,true],[0,false]]);
  const room = {id:'group',media:[doc,{category:'image',url:imageUrl,name:'group.png'},
    {state:'loading',name:'loading.png'},{category:'image',name:'no-address.png'}]};
  assert.deepEqual(module.messageAttachments(room,true).map(f => [f.slot,f.image]), [[0,false],[1,true],[2,false],[3,false]]);
  assert.deepEqual(module.galleryItems([room],true).map(f => f.slot), [1]);
  assert.deepEqual(module.galleryItems([mixed,historyRow]).map(f => [f.messageId,f.slot]),
    [['mixed',1],['mixed',2],['mixed',3],['image-message',0]]);
  const old = app.state.messages.find(row => row.id === 'old-files');
  assert.equal(old.messageText, '');
  const [note, other, outside, relative] = module.messageAttachments(old);
  assert.equal(old.media[0].path, '/cache/cc-agent/images/a/note.txt');
  assert.equal(note.path, 'xdt-image://a/note.txt');
  assert.equal((await app.previewMedia(note.path)).uri, 'data:application/octet-stream;base64,bm90ZQ==');
  await assert.rejects(app.previewUrl(other.path), /电脑上打开/);
  await assert.rejects(app.previewUrl(outside.path), /电脑上打开/);
  assert.equal(new URL(relative.path).searchParams.get('path'), '/test/docs/relative.txt');
  assert.equal(new URL(relative.path).searchParams.get('baseDir'), '/test');
  assert.equal(historyPhoto.size, 0);
  assert.equal(await app.thumbnail(historyPhoto, () => false), '');
  app.show({linked:false});
  assert.equal(await app.thumbnail(historyPhoto, () => true), '');
  assert.deepEqual(mediaCalls, []);
  app.show({linked:true});
  assert.deepEqual(await Promise.all([app.thumbnail(historyPhoto, () => true), app.thumbnail(historyPhoto, () => true)]),
    ['data:image/webp;base64,YWJj', 'data:image/webp;base64,YWJj']);
  assert.equal(app.localPreview(imageUrl), '');
  assert.equal(await app.previewUrl(imageUrl), 'https://fixture.invalid/picture');
  assert.deepEqual(mediaCalls, [[true, false], [false, true], [false, false]]);
  assert.deepEqual(previews, ['fixture-key', 'fixture-original']);
  app.external({target:{owner:'other',host:'mac',task:'b'}});
  assert.equal(app.state.task,'a');
  app.notification={owner:'owner',host:'mac',task:'hidden'};
  await assert.rejects(app.openNotification(),/不可访问/); assert.equal(app.state.task,'a');
  failFile = true;
  await assert.rejects(app.addFile('image'), /interrupted/);
  assert.equal(app.state.failedFile, 'image');
  assert.equal(await app.retryFile(), true);
  assert.equal(app.state.failedFile, '');
  await app.removeFile('image');
  const entered = new Promise(r=>{delayed=r;});
  const late = app.addFile('image'); await entered;
  app.notification={owner:'owner',host:'mac',task:'outside-first-page'};
  await app.openNotification(); release(); await late; delayed=null;
  assert.equal(app.state.task,'outside-first-page'); assert.deepEqual(app.state.attachments,[]);
  assert.equal(app.localPreview(ref), '');
  app.external({share:{text:'放弃的分享',uris:[]}});app.dismissShare();
  assert.equal(app.state.draft,'');
  app.external({share:{text:'',uris:['image']}}); await app.acceptShare();
  await app.addFile('image'); assert.equal(app.state.attachments.length,1); assert.equal(sent.length,0);
  app.startVoice();app.cancelVoice();assert.equal(app.state.draft,'');
  app.startVoice();app.finishVoice();assert.equal(app.state.draft,'验收');app.editDraft('');
  let partial;
  app.native.dictation = (_, update, cb) => {
    partial = text => update('录音中', text);
    complete = cb;
    update('录音中');
    return {finish(){}, cancel(){}};
  };
  app.editDraft('左旧右');
  app.startVoice(1, 2);
  complete('', '没有识别到语音');
  assert.equal(app.state.error, '没有识别到语音');
  app.startVoice(1, 2);
  assert.equal(app.state.error, '');
  complete('新', '');
  assert.equal(app.state.draft, '左新右');
  assert.equal(app.state.error, '');
  app.startVoice();
  complete('', '没有识别到语音');
  app.report(new Error('电脑已断开连接'));
  app.startVoice();
  complete('好', '');
  assert.equal(app.state.error, '电脑已断开连接');
  app.editDraft('左旧右');
  app.startVoice(1, 2);
  partial('第一'); partial('第二');
  assert.equal(app.state.voicePreview, '左第二右');
  assert.equal(app.state.draft, '左旧右');
  app.cancelVoice(); complete('迟到','');
  assert.equal(app.state.draft, '左旧右');
  app.startVoice(1, 2);
  const previousPicker = app.native.pickFile;
  const draftsAtPick = [];
  app.native.pickFile = async () => { draftsAtPick.push(app.state.draft); };
  const choosing = app.addFile('file');
  assert.deepEqual(draftsAtPick, []);
  complete('新','');
  assert.equal(await choosing, false);
  assert.deepEqual(draftsAtPick, ['左新右']);
  assert.equal(app.state.voiceCaret, 2);
  app.native.pickFile = previousPicker;
  app.editDraft('');
  app.native.dictation = (_, update, cb) => {
    complete = cb;
    update('录音中');
    return {finish(){}, cancel(){}};
  };
  app.startVoice();
  const cancelled = app.finishVoiceForSend();
  app.cancelVoice(); complete('迟到的结果','');
  assert.equal(await cancelled,false); assert.equal(app.state.draft,'');
  app.startVoice();
  const finish = app.finishVoiceForSend();
  assert.equal(await app.finishVoiceForSend(),false);
  complete('确认发送','');
  assert.equal(await finish,true); assert.equal(app.state.draft,'确认发送');
  app.editDraft('');
  await assert.rejects(app.send(''),/lost ACK/);
  assert.equal(sent.length,1); assert.equal(sent[0].files.length,1); assert.equal(sent[0].chatMessage.images[0].originalName,'sample.png');
  await app.back(); await app.openTask('outside-first-page');
  assert.equal(sent.length,1); assert.deepEqual(app.state.attachments,[]);
  await app.addFile('image'); drop=true;
  await assert.rejects(app.send(''),/lost before receipt/);
  await app.removeFile('image'); app.editDraft('下一条草稿');
  await app.checkDelivery(); assert.equal(app.state.retryable,true);
  await app.retryOriginal();
  assert.equal(sent.length,3);
  assert.equal(sent[2].clientId,sent[1].clientId);
  assert.deepEqual(sent[2].files,sent[1].files);
  assert.equal(app.state.draft,'下一条草稿');
  app.editDraft('');
  let uploaded, rejected;
  app.native.uploadFile = () => new Promise((resolve, reject) => { uploaded = resolve; rejected = reject; });
  const file = {id:'wait', name:'wait.txt', path:'wait', mimeType:'text/plain'};
  app.native.pickFile = async () => ['file://fixture/wait.txt'];
  async function startUpload() {
    const promise = app.state.failedFile ? app.retryFile() : app.addFile('file');
    await until(() => app.state.uploadPending);
    return { promise };
  }
  const beforeUpload = sent.length;
  const attachmentOnly = await startUpload();
  const taps = [app.send(''), app.send('')];
  app.editDraft('下一条输入');
  assert.equal(sent.length, beforeUpload);
  uploaded(file);
  await Promise.all([attachmentOnly.promise, ...taps]);
  assert.equal(sent.length, beforeUpload + 1);
  assert.deepEqual(sent.at(-1).files, [file]);
  assert.equal(app.state.draft, '下一条输入');
  app.editDraft('保留文字');
  const failed = await startUpload();
  const queued = app.send(app.state.draft);
  rejected(new Error('fixture upload failed'));
  await assert.rejects(failed.promise, /fixture upload failed/);
  await queued;
  assert.equal(app.state.failedFile, 'wait.txt');
  assert.equal(app.state.draft, '保留文字');
  const cancelledUpload = await startUpload();
  const pendingSend = app.send(app.state.draft);
  app.cancelTransfer();
  await pendingSend;
  uploaded(file);
  assert.equal(await cancelledUpload.promise, false);
  const switched = await startUpload();
  const oldSend = app.send(app.state.draft);
  await app.back();
  await app.openTask('a');
  uploaded(file);
  await Promise.all([oldSend, switched.promise]);
  assert.equal(sent.length, beforeUpload + 1);
  assert.deepEqual(app.state.attachments, []);
  const selected = [['a.png','b.png'], ['c.png','overflow.png']];
  const limits = [], calls = [];
  const existing = Array.from({length:17}, (_, i) => ({id:'existing'+i,name:'existing'+i,path:'existing'+i}));
  await app.setAttachments(existing);
  app.native.pickFile = async (_, image, slots) => { assert.ok(image); limits.push(slots); return selected.shift(); };
  const flights = new Map();
  app.native.uploadFile = (_, uri, token, active) => new Promise((resolve, reject) => {
    calls.push(uri);
    assert.ok(!flights.has(uri) && flights.size < 2);
    flights.set(uri, {
      finish() { flights.delete(uri); resolve({id:uri,name:uri,path:uri,mimeType:'image/png'}); },
      fail() { flights.delete(uri); reject(new Error('middle upload failed')); }
    });
    active.abort = () => { flights.delete(uri); reject(new Error('cancelled')); };
  });
  const firstGallery = app.addFile('image');
  await until(() => flights.size === 2);
  const nextGallery = app.addFile('image');
  await until(() => app.state.pendingUploads.length === 3);
  assert.deepEqual(limits, [3,1]);
  assert.deepEqual(calls, ['a.png','b.png']);
  assert.deepEqual(app.state.pendingUploads.map(p => [p.previewUri, p.uploading]),
    [['a.png',true], ['b.png',true], ['c.png',false]]);
  const beforeBatch = sent.length;
  const sendGallery = app.send('');
  flights.get('b.png').fail();
  await sendGallery;
  await until(() => flights.has('c.png'));
  assert.equal(app.state.failedFile, 'b.png');
  await app.send('');
  assert.equal(sent.length, beforeBatch);
  const retry = app.retryFile(app.state.pendingUploads.find(p => p.title === 'b.png').id);
  assert.equal(flights.size, 2);
  flights.get('c.png').finish();
  await until(() => calls.length === 4);
  assert.deepEqual(calls, ['a.png','b.png','c.png','b.png']);
  flights.get('b.png').finish();
  await until(() => app.state.attachments.length === 19);
  assert.deepEqual(app.state.attachments.slice(-2).map(f => f.id), ['b.png','c.png']);
  flights.get('a.png').finish();
  await Promise.all([firstGallery,nextGallery,retry]);
  assert.equal(sent.length, beforeBatch);
  assert.deepEqual(app.state.attachments.slice(-3).map(f => f.id), ['a.png','b.png','c.png']);
  await assert.rejects(app.addFile('image'), /20/);
  await app.send('');
  assert.equal(sent.length, beforeBatch + 1);
  assert.deepEqual(sent.at(-1).files.map(f => f.id), [...existing.map(f=>f.id),'a.png','b.png','c.png']);
  app.native.pickFile = async () => ['a.png','removed.mp4'];
  const cancellation = app.addFile('image');
  await until(() => flights.size === 2);
  const partialSend = app.send('');
  assert.equal(app.state.pendingUploads[1].previewUri, '');
  app.removeUpload(app.state.pendingUploads[1].id);
  assert.deepEqual([...flights.keys()], ['a.png']);
  flights.get('a.png').finish();
  await Promise.all([partialSend,cancellation]);
  assert.equal(sent.length, beforeBatch + 1);
  assert.deepEqual(app.state.attachments.map(f=>f.id), ['a.png']);
  app.startVoice();await app.back();complete('迟到的语音','');assert.equal(app.state.draft,'');
});

async function roomFixture(tag, request, ports) {
  globalThis.harmonyPorts = { request, ...ports };
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#' + tag);
  const app = new Workspace(() => {}, true);
  const values = new Map();
  app.cache = { read: async key => values.get(JSON.stringify(key)), write: async (key, value) => values.set(JSON.stringify(key), value) };
  app.session = { id: 'room-user' };
  app.id = 'phone';
  app.locale = 'zh-CN';
  app.token = async () => 'test-only';
  app.companions = new Companions(app);
  return app;
}
test('new drafts survive returning, follow the selected host and ignore stale hydration', async () => {
  const path = 'cindy-oss-attach://m/' + Buffer.from(JSON.stringify({ossKey:'files/one.txt'})).toString('base64url');
  const app = await roomFixture('draft-host',async (url,body)=>{
    assert.ok(url.endsWith('/api/device-link/media/presign-get'));
    assert.equal(body.key,'files/one.txt');
    return {getUrl:'https://example.invalid/one.txt'};
  });
  app.show({ device: 'one', linked: true });
  app.beginNew();
  app.editDraft('first');
  await app.setAttachments([{ id: 'file-one', name: 'one.txt', path }]);
  const first = app.snapshotNew();
  assert.equal(await app.leaveNew(() => assert.fail()), true);
  app.show({ device: 'two' });
  app.beginNew(first);
  await app.restoreNewDraft();
  assert.equal(app.state.draft, '');
  assert.deepEqual(app.state.attachments, []);
  app.editDraft('second');
  await app.leaveNew(() => assert.fail());
  app.show({ device: 'one' });
  app.beginNew();
  await app.restoreNewDraft();
  assert.equal(app.state.draft, 'first');
  assert.equal(app.state.attachments[0].id, 'file-one');
  assert.equal((await app.previewMedia(path)).uri,'https://example.invalid/one.txt');
  await assert.rejects(app.previewMedia(path+'other'));
  const pendingPreview=app.previewMedia(path);
  app.cancelNew();
  await assert.rejects(pendingPreview);
  app.beginNew();
  const restoring = app.restoreNewDraft();
  app.editDraft('newer');
  await restoring;
  assert.equal(app.state.draft, 'newer');
  app.session = { id: 'other' };
  app.beginNew(first);
  await app.restoreNewDraft();
  assert.equal(app.state.draft, '');
  app.editDraft('unsaved');
  app.cache.write = async () => { throw Error('write failed'); };
  await assert.rejects(app.leaveNew(() => assert.fail()), /write failed/);
  assert.equal(app.state.draft, 'unsaved');
});

test('a rejected retry restores an editable group draft with its mention ranges', async () => {
  const app = await roomFixture('rejected-retry');
  const roster = app.companions;
  const room = roster.open = { group: true, host: '', id: 'g', key: 'g', messages: new Map() };
  const tracked = [{ id: 'a', start: 0, end: 2 }];
  room.draft = { text: '@A hello', tracked, files: [], quoteId: '' };
  roster.groupProfile = () => ({ writable: true, members: [{ id: 'a' }] });
  const ids = [];
  roster.api = async (_, data) => {
    ids.push(data.operationId);
    if (ids.length === 1) throw Error('timeout');
    throw Object.assign(Error('rejected'), { httpStatus: 422 });
  };
  const send = () => roster.actions.send(room, '@A hello', ['a'], [], '');
  await assert.rejects(send(), /timeout/);
  assert.ok(app.state.cloudPending.signature);
  await assert.rejects(send(), /rejected/);
  assert.equal(ids[0], ids[1]);
  assert.equal(app.state.cloudPending.signature, undefined);
  assert.equal(app.state.cloudPending.text, '@A hello');
  assert.deepEqual(app.state.cloudPending.tracked, tracked);
  assert.equal(room.draft, app.state.cloudPending);
});

test('outbox write and cleanup failures distinguish unsent drafts, accepted inputs and follow-ups', async () => {
  for (const failure of ['save', 'clear']) {
    const app = await roomFixture('outbox-' + failure);
    app.show({ device: 'one', linked: true, task: 'task', draft: 'first', agent: 'codex' });
    app.ready = true;
    app.deliverySupported = failure === 'clear';
    const sent = [];
    let fault = true;
    app.cache.write = async (key, value) => {
      if (fault && key[3] === 'outbox' && Boolean(value) === (failure === 'save')) throw Error('local write failed');
    };
    app.invoke = async (channel, args) => {
      if (channel === 'local-db:sessions:get') return { id: 'task', workingDir: '/sample', agentKind: 'codex' };
      if (channel === 'maker:input:get-projection') return { pendingQueue: [], deliveryReceipts: sent.map(item => ({ clientId: item.clientId, state: 'accepted' })) };
      if (channel === 'maker:input:enqueue') { sent.push(args[1]); return {}; }
      assert.fail(channel);
    };
    await assert.rejects(app.send('first'), /local write failed/);
    fault = false;
    if (failure === 'save') {
      assert.equal(sent.length, 0);
      assert.ok(!app.pending);
      await app.send('first');
    } else {
      app.editDraft('next');
      await app.send('next');
    }
    assert.deepEqual(sent.map(s => s.text), failure === 'save' ? ['first'] : ['first', 'next']);
    assert.equal(app.state.draft, '');
    assert.ok(!app.pending);
  }
});

const roomUuid = n => 'aa000000-0000-4000-8000-' + String(n).padStart(12, '0');
function roomMessage(n, authorId, minutes, content) {
  return { id: roomUuid(n), seq: String(n), createdAt: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
    authorId, author: { kind: 'bot', name: 'Writer' }, content: content || [{ type: 'text', text: 'turn ' + n }] };
}

async function groupSettingsFixture(t, tag, configure = () => {}) {
  t.after(() => { delete globalThis.harmonyPorts; });
  const id = roomUuid(201), self = roomUuid(202), admin = roomUuid(203), bot = roomUuid(204), guest = roomUuid(205);
  const room = { id, kind: 'group', state: 'joined', name: 'Studio', topic: 'Brief', description: 'Notes',
    created_at: '2026-12-01T00:00:00Z', head: '12', revision: 3, response_mode: 'all', speaking_mode: 'auto',
    default_notification_scope: 'mentions', org_id: 'studio', member_invite_permission: 'org_members', bot_invite_permission: 'all_members' };
  const caps = { groupAvatar: 1, groupMemberAvatar: 1, groupLifecycleVersion: 1, groupDissolveHide: 1,
    groupOwnerTransferLeave: 1, groupNotificationSettings: 1, groupJoinControl: 1, groupTopicMode: 1,
    groupSlowmode: 1, groupBotReplyInThread: 1, groupMemberMentionAll: 1, conversationListStateVersion: 1 };
  const human = (id, name, role) => ({ id, name, role, ownerActorId: id, kind: 'human', state: 'joined' });
  const members = [human(guest, '李明', 'member'), { ...human(bot, '小雨', 'member'), kind: 'bot', ownerActorId: self,
    guestAccess: 'chat', accessRevision: 7 }, human(self, '白露', 'owner'), human(admin, '王晓', 'admin')];
  const read = { thread_key: 'main', read_seq: '2' };
  const stage = { room, caps, members, read, self, admin, bot, guest, calls: [], messages: [roomMessage(12, admin, 12)] };
  configure(stage);
  const snapshot = () => structuredClone({ room, members, messages: stage.messages, reads: [read], mentionReadIds: stage.mentionReadIds,
    assistantComputers: [{ id: 'work', name: 'Studio Mac' }] });
  const app = await roomFixture('group-settings-' + tag, async (url, body, _token, method, actor) => {
    const path = url.split('/v1')[1];
    if (path === '/me') return { actor: { id: self, kind: 'human' }, capabilities: caps };
    if (path === '/conversation-list-state?limit=100') return [];
    if (path === '/conversations?limit=100') return [{ ...room }];
    const route = path.slice(('/conversations/' + id).length);
    if (route === '/snapshot') return stage.readSnapshot ? stage.readSnapshot() : snapshot();
    if (route === '/messages?limit=100' || route === '/executions') return [];
    if (route === '/join-requests?status=pending&limit=50') return { requests: stage.requests };
    if (!body) throw new Error('Unexpected read ' + path);
    stage.calls.push({ route, method, actor, body });
    if (stage.write) return stage.write(stage.calls.at(-1));
    if (route === '/read') {
      read.muted = body.notificationMode === 'none';
      read.notification_scope = read.muted ? null : body.notificationMode;
      return { readSeq: read.read_seq };
    }
    if (!route && method === 'PATCH') {
      for (const [key, value] of Object.entries(body)) {
        if (!['expectedRevision', 'operationId'].includes(key)) room[key.replace(/[A-Z]/g, c => '_' + c.toLowerCase())] = value;
      }
      room.revision++;
    }
    if (route === '/list-state') return { conversationId: id, hidden: true, revision: 1 };
    if (route === '/dissolve') return { revision: room.revision + 1, dissolvedAt: '2026-12-01T12:00:00Z', dissolvedBy: self,
      listState: { conversationId: id, hidden: true, revision: 1 } };
    return { ok: true };
  });
  const roster = app.companions;
  await roster.refresh();
  const key = JSON.stringify(['group', '', id]);
  await app.openCompanion(key);
  const settings = app.groupSettings(key);
  assert.ok(settings);
  const { groupControls, groupDirectory } = await import('data:text/javascript;base64,' +
    Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#group-settings-' + tag);
  return Object.assign(stage, { app, roster, settings, id, key, snapshot, groupControls, groupDirectory });
}

test('group settings: notification preference is personal, explicitly overrides inheritance and retains unread cursors', async t => {
  const f = await groupSettingsFixture(t, 'notifications', ({ members }) => { members[2].role = 'member'; });
  const { app, settings, calls, groupControls } = f;
  const profile = () => app.state.cloudProfile;
  const outer = () => app.state.cloudCompanion;
  const control = () => groupControls(profile(), 'zh-CN', true).find(row => row.id === 'notificationMode');
  assert.equal(profile().notificationModeInherited, true);
  assert.equal(control().display, '仅 @我');
  assert.deepEqual(control().options.map(o => o.id), ['all', 'mentions', 'none']);
  assert.equal(outer().mutedMode, 'mentions');
  assert.equal(outer().unread, 0);
  assert.equal(outer().badge, 'idle');
  assert.equal(app.groupChoices().includes('manage'), false);
  await settings.save('control', 'notificationMode', 'mentions');
  assert.equal(profile().notificationModeInherited, false);
  await settings.save('control', 'notificationMode', 'none');
  assert.equal(outer().mutedMode, 'none');
  assert.equal(outer().mentioned, false);
  await settings.save('control', 'notificationMode', 'all');
  assert.equal(outer().unread, 1);
  assert.equal(outer().badge, 'idle');
  assert.equal(outer().mutedMode, undefined);
  await app.groupSettings(f.key).refresh();
  assert.equal(control().value, 'all');
  assert.deepEqual(calls.map(c => c.body.notificationMode), ['mentions', 'none', 'all']);
  for (const call of calls) {
    assert.deepEqual([call.route, call.method, call.actor, call.body.readSeq], ['/read', 'POST', undefined, '0']);
    assert.deepEqual(Object.keys(call.body).sort(), ['notificationMode', 'operationId', 'readSeq']);
  }
  assert.equal(f.read.read_seq, '2');
  await assert.rejects(settings.save('control', 'notificationMode', 'invalid'));
  await assert.rejects(settings.save('control', 'allowMemberMentionAll', 'true'));
  assert.equal(calls.length, 3);
});

test('group settings: only unread personal mentions light the badge, mute silences it, old servers cannot write', async t => {
  const f = await groupSettingsFixture(t, 'quiet', s => {
    s.messages[0].mentions = [s.self];
    s.caps.groupNotificationSettings = 0;
  });
  const { app, settings, groupControls, calls, room, roster } = f;
  assert.equal(app.state.cloudCompanion.badge, 'unread');
  assert.equal(app.state.cloudCompanion.mentioned, true);
  assert.equal(groupControls(app.state.cloudProfile, 'en', true).some(r => r.id === 'notificationMode'), false);
  await assert.rejects(settings.save('control', 'notificationMode', 'all'));
  assert.equal(calls.length, 0);
  for (const kind of ['already-read', 'bots', 'none']) {
    room.head = String(Number(room.head) + 1);
    f.mentionReadIds = kind === 'already-read' ? [f.messages[0].id] : [];
    f.messages[0].mentionAudience = kind === 'bots' ? 'bots' : undefined;
    f.read.muted = kind === 'none';
    await roster.refresh();
    assert.equal(app.state.cloudCompanion.mutedMode, f.read.muted ? 'none' : 'mentions');
    assert.equal(app.state.cloudCompanion.mentioned, false);
    assert.equal(app.state.cloudCompanion.badge, 'idle');
    assert.equal(app.state.cloudCompanion.unread, 0);
  }
});

test('group settings: retry preserves operation identity and a failed readback never resends a completed write', async t => {
  const f = await groupSettingsFixture(t, 'retry');
  const { app, calls, settings } = f;
  f.write = () => { throw new Error('offline'); };
  await assert.rejects(settings.save('control', 'notificationMode', 'none'), /offline/);
  assert.equal(app.state.cloudProfile.notificationMode, 'mentions');
  f.write = undefined;
  f.readSnapshot = () => { throw new Error('offline'); };
  await settings.save('control', 'notificationMode', 'none');
  assert.equal(calls[0].body.operationId, calls[1].body.operationId);
  assert.equal(app.state.cloudProfile.settingsStale, true);
  assert.equal(app.state.cloudProfile.notificationMode, 'none');
  await assert.rejects(settings.save('control', 'notificationMode', 'all'));
  f.readSnapshot = undefined;
  await settings.refresh();
  assert.equal(app.state.cloudProfile.settingsStale, undefined);
  assert.equal(calls.length, 2);
});

test('group settings: revision conflict reloads current metadata and an explicit retry submits changed fields only', async t => {
  const f = await groupSettingsFixture(t, 'conflict');
  const { app, calls, room, settings } = f;
  const edit = { baseName: room.name, name: 'New', topic: room.topic, baseTopic: room.topic, description: room.description,
    baseDescription: room.description, revision: room.revision };
  f.write = () => {
    room.description = 'Updated by admin';
    room.revision++;
    throw Object.assign(new Error('conflict'), { httpStatus: 409 });
  };
  await assert.rejects(settings.save('edit', '', '', edit));
  assert.equal(app.state.cloudProfile.description, 'Updated by admin');
  f.write = undefined;
  await settings.save('edit', '', '', { ...edit, revision: app.state.cloudProfile.revision });
  assert.deepEqual(calls[1].body, { operationId: calls[1].body.operationId, name: 'New', expectedRevision: 4 });
  assert.notEqual(calls[0].body.operationId, calls[1].body.operationId);
  assert.equal(app.state.cloudCompanion.title, 'New');
  assert.equal(app.state.cloudProfile.description, 'Updated by admin');
  await settings.save('control', 'chatMode', 'true');
  assert.equal(calls.at(-1).body.responseMode, 'mentioned');
  assert.equal(calls.at(-1).body.chatMode, 'topic');
  await assert.rejects(settings.save('control', 'botReplyInThread', 'true'));
});

test('group settings: member order and pinyin, independent invites and tool permissions are bound to the right actor', async t => {
  const f = await groupSettingsFixture(t, 'roles', ({ members }) => { members[2].role = 'member'; members[2].external = true; });
  const { app, settings, groupDirectory, admin, bot, self, calls, guest } = f;
  const search = groupDirectory(app.state.cloudProfile, 'zh-CN');
  assert.deepEqual(search('').map(m => m.id), [admin, bot, guest, self]);
  assert.deepEqual(search('liming').map(m => m.id), [guest]);
  assert.equal(app.groupChoices().includes('invite'), false);
  assert.ok(app.groupChoices().includes('inviteBot'));
  assert.deepEqual(app.groupChoices(bot), ['access', 'remove']);
  assert.deepEqual(app.groupChoices(admin), []);
  await assert.rejects(settings.save('access', admin, 'tools'));
  await assert.rejects(settings.save('promote', guest));
  await assert.rejects(settings.invite());
  await settings.save('access', bot, 'tools');
  assert.deepEqual(calls[0].body, { actorId: bot, access: 'tools', expectedRevision: 7, operationId: calls[0].body.operationId });
  assert.equal(calls[0].actor, undefined);
  await settings.save('remove', bot);
  assert.equal(calls[1].actor, bot);
  assert.equal(calls[1].body.action, 'leave');
});

test('group settings: avatar and personal nickname use distinct endpoints, cancelled and late pickers cannot publish', async t => {
  const f = await groupSettingsFixture(t, 'portrait');
  const { app, roster, settings, key, self, calls } = f;
  const url = 'https://img.example.invalid/picture.png';
  let uploads = 0;
  app.native = { pickFile: async () => [], uploadPublicAvatar: async () => { uploads++; return url; } };
  assert.equal(await settings.pickAvatar(true), false);
  app.native.pickFile = async () => ['file://preview.png'];
  await settings.pickAvatar(true);
  assert.deepEqual([calls[0].method, calls[0].route, calls[0].actor, calls[0].body.avatar], ['PATCH', '', self, url]);
  assert.equal(app.state.cloudCompanion.cloudImage, url);
  await settings.pickAvatar(false);
  await settings.save('nickname', '', ' Luna ');
  assert.deepEqual(calls.slice(1).map(r => [r.route, r.actor, r.body.actorId]), [['/nickname', undefined, self], ['/nickname', undefined, self]]);
  assert.equal(calls[2].body.nickname, 'Luna');
  app.native.pickFile = async () => { roster.close(); await app.openCompanion(key); return ['file://late.png']; };
  await assert.rejects(settings.pickAvatar(true));
  assert.equal(uploads, 2);
  assert.equal(calls.length, 3);
});

test('group settings: switching rooms invalidates reads and saves even if the same room is reopened', async t => {
  const f = await groupSettingsFixture(t, 'late');
  const { app, key, settings, roster } = f;
  let resolve;
  f.readSnapshot = () => new Promise(done => { resolve = done; });
  const read = settings.refresh();
  await until(() => !!resolve);
  roster.close();
  await app.openCompanion(key);
  const old = f.snapshot();
  old.room.name = 'Late';
  resolve(old);
  await assert.rejects(read);
  await assert.rejects(settings.save('nickname', '', 'wrong'));
  assert.equal(app.state.cloudProfile.title, 'Studio');
  assert.equal(f.calls.length, 0);
});

test('group settings: transfer and leave validates the recipient, supports both server versions and closes the room', async t => {
  for (const atomic of [true, false]) {
    const f = await groupSettingsFixture(t, 'transfer-' + atomic, s => { s.caps.groupOwnerTransferLeave = Number(atomic); });
    const { app, settings, calls, admin, bot, self } = f;
    assert.ok(app.groupChoices().includes('transferLeave'));
    await assert.rejects(settings.save('transferLeave', bot));
    await settings.save('transferLeave', admin);
    assert.deepEqual(calls.map(c => c.route), atomic ? ['/members'] : ['/transfer', '/members']);
    assert.equal(calls.at(-1).body.transferOwnerTo, atomic ? admin : undefined);
    assert.equal(calls.at(-1).body.actorId, self);
    assert.equal(calls.at(-1).body.action, 'leave');
    assert.equal(app.state.cloudCompanion, undefined);
  }
});

test('group settings: an interrupted legacy transfer retries only the leave with the original operation ID', async t => {
  const f = await groupSettingsFixture(t, 'transfer-retry', s => { s.caps.groupOwnerTransferLeave = 0; });
  f.write = call => {
    if (call.route === '/members' && f.calls.length === 2) throw new Error('interrupted');
    return { ok: true };
  };
  await f.settings.save('transferLeave', f.admin);
  assert.deepEqual(f.calls.map(c => c.route), ['/transfer', '/members', '/members']);
  assert.equal(f.calls[1].body.operationId, f.calls[2].body.operationId);
  assert.equal(f.app.state.cloudCompanion, undefined);
});

test('group settings: dissolve, hide, leave and changed ownership are checked independently', async t => {
  const f = await groupSettingsFixture(t, 'new-owner');
  f.members[2].role = 'member';
  await assert.rejects(f.settings.save('dissolve'));
  assert.equal(f.calls.length, 0);
  await f.settings.save('leave');
  assert.equal(f.calls[0].body.action, 'leave');
  const alone = await groupSettingsFixture(t, 'alone', s => { s.members.splice(3, 1); s.members.shift(); });
  assert.ok(alone.app.groupChoices().includes('leaveAndDissolve'));
  await alone.settings.save('leaveAndDissolve');
  assert.equal(alone.calls[0].body.hideFromList, true);
  assert.equal(alone.roster.groups.personal.hidden(alone.id), true);
  const hidden = await groupSettingsFixture(t, 'hidden');
  await hidden.settings.save('hide');
  assert.deepEqual(hidden.calls.map(c => c.route), ['/list-state']);
  assert.equal(hidden.roster.groups.personal.hidden(hidden.id), true);
});

test('group settings: organization locks, requests, assistant computer and scoped invite links', async t => {
  const f = await groupSettingsFixture(t, 'org', s => {
    s.room.public_address = 'design-lab';
    s.room.join_verification = 'external_approval';
    s.room.org_policy_locks = { minExternalVerification: 'external_approval' };
  });
  const { app, settings, room, id, admin, self, calls } = f;
  const invitation = await settings.invite();
  assert.equal(invitation.publicAddress, true);
  assert.ok(invitation.link.endsWith('/g/design-lab'));
  await assert.rejects(async () => settings.revoke(invitation.link));
  await assert.rejects(settings.save('control', 'joinVerification', 'open'));
  await assert.rejects(settings.save('control', 'assistantDevice', 'other'));
  assert.equal(calls.length, 0);
  await settings.save('control', 'assistantDevice', 'work');
  assert.equal(calls[0].actor, undefined);
  assert.equal(calls[0].route, '/assistant-device');
  await settings.save('control', 'joinScope', 'org_only');
  assert.deepEqual(calls[1].body, { operationId: calls[1].body.operationId, expectedRevision: 3, joinScope: 'org_only',
    joinVerification: 'open', disablePublicAddress: true });
  room.org_policy_locks.joinScope = 'org_only';
  await settings.refresh();
  await assert.rejects(settings.save('control', 'joinScope', 'any'));
  const request = { id: roomUuid(390), groupId: id, actorId: admin, displayName: '王晓', status: 'pending' };
  f.requests = [request, { ...request, id: roomUuid(391), groupId: roomUuid(399) }, { ...request, id: roomUuid(392), status: 'approved' }];
  assert.deepEqual((await settings.requests()).map(row => row.id), [request.id]);
  await assert.rejects(settings.save('decide', roomUuid(391), 'reject'));
  await assert.rejects(app.groupSettings(f.key).save('decide', request.id, 'approve'));
  f.write = () => { throw Object.assign(new Error('conflict'), { httpStatus: 409, code: 'JOIN_REQUEST_ALREADY_DECIDED' }); };
  await assert.rejects(settings.save('decide', request.id, 'approve'));
  assert.equal(settings.pending(request.id), false);
  assert.equal(calls.at(-1).actor, self);
  assert.equal(calls.at(-1).route, '/join-requests/' + request.id + '/decide');
  await assert.rejects(settings.save('decide', request.id, 'approve'));
  assert.equal(calls.length, 3);
});

test('group settings: computer groups update local membership, protect the last member and never call the server', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const app = await roomFixture('group-settings-host', () => { throw new Error('unexpected cloud call'); });
  const host = 'studio', id = 'local-group', key = JSON.stringify(['group', host, id]), roster = app.companions;
  const calls = [];
  const row = { key, id, host, group: true, localGroup: true, title: 'Room', memberLinks: [] };
  const bots = ['one', 'two'].map(id => ({ id, host, key: JSON.stringify([host, id]), title: id === 'one' ? 'One' : 'Two' }));
  const profile = { local: true, writable: true, title: row.title, members: [{ botId: 'one', name: 'One' }] };
  app.available = device => device === host;
  app.show({ devices: [{ id: host }] });
  app.home.peers.set(host, { id: host, groups: { rows: [row], refresh: async () => roster.publish() }, bots: { rows: bots },
    groupAction: async (group, action, input) => {
      calls.push({ group, action, input });
      if (input.botIds) profile.members = input.botIds.map(botId => ({ botId, name: botId }));
    },
    groupHistory: async () => ({ messages: [], profile }),
  });
  roster.publish();
  await app.openCompanion(key);
  const settings = app.groupSettings(key);
  assert.deepEqual(settings.invitees(), [{ id: 'two', title: 'Two' }]);
  await assert.rejects(settings.save('remove', 'one'));
  await assert.rejects(settings.save('control', 'notificationMode', 'all'));
  await settings.save('invite', 'two');
  await settings.save('remove', 'one');
  await settings.save('control', 'replyMode', 'mentioned');
  assert.deepEqual(calls.map(c => [c.action, c.input]), [
    ['set-members', { botIds: ['one', 'two'] }], ['set-members', { botIds: ['two'] }], ['update', { replyMode: 'mentioned' }],
  ]);
  app.available = () => false;
  await assert.rejects(settings.save('delete'));
  app.available = () => true;
  await settings.save('delete');
  assert.equal(calls.at(-1).action, 'delete');
  assert.equal(app.state.cloudCompanion, undefined);
});

test('sent group mentions keep their identity and styles across Chat Server and computer history', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { roomMessageBlocks, roomMentionIdentity, serverMessage, hostGroupHistory } = await import('data:text/javascript;base64,' +
    Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#sent-group-mentions');
  const members = [
    { id: 'first', title: '小林', kind: 'human', nickname: '小林', displayName: '林一', role: 'owner' },
    { id: 'second', title: '小林', kind: 'human', nickname: '小林', displayName: '林二', role: 'member', department: '设计' },
    { id: 'helper', title: 'Anna', kind: 'bot', owned: true, ownerName: 'Lin' },
  ];
  const cloud = (text, metadata = {}, authorId = 'author') => serverMessage({ ...roomMessage(12, authorId, 0,
    [{ type: 'text', text }]), ...metadata }, { group: true }, 'self');
  const spans = row => roomMessageBlocks(row, members, true)?.flatMap(block => block.spans || []);
  const selected = spans(cloud('请 **@小林**，再问 **@An**na。', { mentions: ['second', 'helper'] }));
  assert.deepEqual(selected.filter(s => s.mention).map(s => [s.text, !!s.bold, s.memberId]),
    [['@小林', true, 'second'], ['@An', true, 'helper'], ['na', false, 'helper']]);
  assert.deepEqual(roomMentionIdentity(members[1], 'zh-CN'), { member: members[1], name: '小林', external: '',
    displayName: '林二', orgDetail: '设计', caption: '成员' });
  const own = spans(cloud('**原文** @小林。', { mentions: ['second'] }, 'self'));
  assert.equal(own.map(s => s.text).join(''), '**原文** @小林。');
  assert.equal(own.find(s => s.mention).memberId, 'second');
  const broadcast = spans(cloud('@Everyone / @小林', { mentionAudience: 'humans', mentions: ['second'] }));
  assert.deepEqual(broadcast.filter(s => s.mention).map(s => [s.text, s.memberId]), [['@Everyone', undefined], ['@小林', 'second']]);
  const legacy = spans(cloud('@Anna / @小林'));
  assert.deepEqual(legacy.filter(s => s.mention).map(s => s.memberId), ['helper', undefined]);
  const excluded = spans(cloud('mail@Anna.com ' + '`@Anna`' + ' [@Anna](https://example.org) @404', { mentions: ['helper'] }));
  assert.ok(excluded.every(s => !s.mention));
  assert.equal(excluded.find(s => s.url).url, 'https://example.org');
  const cells = roomMessageBlocks(cloud('| A | B |\n|---|---|\n| @小林 | `@小林` |', { mentions: ['second'] }), members, true)[0].cellSpans;
  assert.equal(cells[1][0][0].memberId, 'second');
  assert.equal(cells[1][1][0].memberId, undefined);
  const hosted = await hostGroupHistory(async (_channel, [request]) => ({ ref: request.ref, blocks: [{
    primitive: 'bot-group-chat', data: { id: 'legacy', name: 'Local group', members: [{ botId: 'helper', name: 'Anna' }],
      messages: [{ id: 'local', sequence: 1, kind: 'message', authorKind: 'bot', content: '@Anna', createdAt: 23,
        mentions: { all: false, botIds: ['helper'] } }] },
  }] }), 'legacy', 'en');
  assert.equal(roomMessageBlocks(hosted.messages[0], members, false)[0].spans[0].memberId, 'helper');
  assert.equal(roomMessageBlocks(serverMessage(roomMessage(13, 'helper', 0), { actor: 'helper' }, 'self'), members, true), undefined);
});

test('room mention picker groups eligible members, filters at the caret and keeps the selected identity', async () => {
  const app = await roomFixture('mention-picker', () => { throw new Error('Picker must be local'); });
  const { RoomMentionPicker } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#mention-picker');
  const member = (id, title, kind, extra = {}) => ({ id, title, kind, avatar: title[0], ...extra });
  const profile = { allowAll: true, allowBots: true, assistantEnabled: true, members: [
    member('admin', '小林', 'human', { role: 'admin' }), member('visitor', '阿明', 'human'),
    member('other', 'Cindy', 'bot'), member('mine', '小林', 'bot', { owned: true }),
    member('owner', '张文', 'human', { role: 'owner' }), member('group', 'Cindy', 'bot', { assistant: true }),
    member('missing', 'Unavailable', 'bot', { status: 'missing' }),
  ] };
  app.state.cloudProfile = profile;
  const picker = new RoomMentionPicker(profile, 'zh-CN');
  const options = picker.options('');
  assert.deepEqual(options.map(row => [row.id, row.hint, row.divider]), [
    ['group', '群伙伴', false], ['mine', '伙伴', false], ['@bots', '仅伙伴', false], ['other', '伙伴', false],
    ['@all', '仅真人', true], ['owner', '群主', false], ['admin', '管理员', false], ['visitor', '', false],
  ]);
  assert.equal(picker.options(''), options);
  assert.deepEqual(picker.options('zw').map(row => row.id), ['owner']);
  assert.deepEqual(picker.options('xiaolin').map(row => row.id), ['mine', 'admin']);
  assert.deepEqual(picker.options('zzqacindy847191'), []);
  assert.equal(picker.query('mail@example.org', 6), null);
  assert.equal(picker.query('QA @小林 tail', 7), null);
  const draft = 'QA ＠xl tail';
  const caret = draft.indexOf(' tail');
  assert.deepEqual(picker.query(draft, caret), { start: 3, query: 'xl' });
  const row = picker.options('xl').find(row => row.id === 'admin');
  assert.equal(row.member.id, 'admin');
  const next = picker.pick(draft, caret, row, []);
  assert.deepEqual([next.text, next.caret], ['QA @小林 tail', 7]);
  assert.deepEqual(app.roomMentionIds(next.text, next.tracked), ['admin']);
  assert.throws(() => app.roomMentionIds(next.text, []), /小林/);
  const first = picker.pick('@ tail', 1, row, []);
  const second = picker.pick(first.text + ' @', first.text.length + 2, picker.options('xl')[0], first.tracked);
  assert.deepEqual(app.roomMentionIds(second.text, second.tracked), ['admin', 'mine']);
  assert.deepEqual(app.roomEditedMentions(second.text, second.text.slice(4), second.tracked, 0, 4).map(token => token.botId), ['mine']);
  const restricted = new RoomMentionPicker({ ...profile, assistantEnabled: false, allowAll: false, allowBots: false }, 'en');
  assert.deepEqual(restricted.options('Cindy').map(row => row.id), ['other']);
  assert.ok(restricted.options('').every(row => row.member));
  assert.deepEqual(app.roomMentionIds('@所有伙伴 @所有人', []), ['@all', '@bots']);
  assert.deepEqual(app.roomMentionIds('@所有人 ', picker.pick('@', 1, options.find(row => row.id === '@all'), []).tracked), ['@all']);
  assert.deepEqual(new RoomMentionPicker({ ...profile, members: [] }, 'en').options(''), []);
});

test('cold home shows authorized companions before group details and honors revocation while opening one', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const self = roomUuid(10);
  const group = { id: roomUuid(11), kind: 'group', state: 'joined', name: 'First', head: '1', revision: 1, created_at: '2026-01-01' };
  const revoked = { ...group, id: roomUuid(12), name: 'Revoked', created_at: '2026-02-01' };
  const hidden = { ...group, id: roomUuid(13), name: 'Hidden' };
  const buddy = { id: roomUuid(14), kind: 'bot', externalId: 'buddy', homeDeviceId: 'host', name: 'Buddy' };
  const directory = Promise.withResolvers(), directoryStarted = Promise.withResolvers();
  const details = Promise.withResolvers(), snapshotStarted = Promise.withResolvers();
  const app = await roomFixture('cold-directory', async url => {
    const path = url.split('/v1')[1];
    if (path === '/me') return { actor: { id: self, kind: 'human' }, capabilities: { companionHome: true, conversationListStateVersion: 1 } };
    if (path === '/actors') return [buddy];
    if (path.startsWith('/conversation-list-state?')) return [{ conversationId: hidden.id, hidden: true, revision: 1 }];
    if (path === '/conversations?limit=100') { directoryStarted.resolve(); return directory.promise; }
    const room = [group, revoked].find(row => path === '/conversations/' + row.id + '/snapshot');
    if (room) {
      snapshotStarted.resolve();
      await details.promise;
      return { room, members: [{ id: self, kind: 'human', name: 'Owner', state: 'joined', role: 'owner' }], messages: [roomMessage(1, self, 0)] };
    }
    if (path === '/conversations/' + revoked.id + '/messages?limit=100') throw Object.assign(new Error('Revoked'), { httpStatus: 403 });
    if (path === '/conversations/' + group.id + '/messages?limit=100') return [];
    assert.fail('Unexpected path ' + path);
  });
  const cacheKey = [app.session.id, '', '', 'group-activity'];
  await app.cache.write(cacheKey, [
    { id: hidden.id, head: '1', revision: 1, updated: Date.parse('2026-06-01') },
    { id: revoked.id, head: '1', revision: 0, updated: Date.parse('2026-05-01') },
    { id: group.id, head: '1', revision: 1, updated: Date.parse('2026-04-01') },
  ]);
  const refresh = app.refreshCompanions();
  await directoryStarted.promise;
  await new Promise(setImmediate);
  assert.deepEqual(app.state.companions.map(row => row.id), ['buddy']);
  directory.resolve([group, revoked, hidden, { ...group, id: roomUuid(15), state: 'left' }]);
  await snapshotStarted.promise;
  assert.deepEqual(app.state.companions.map(row => row.id), [group.id, revoked.id, 'buddy']);
  const key = id => app.state.companions.find(row => row.id === id).key;
  await app.openCompanion(key(revoked.id));
  assert.ok(!app.state.companions.some(row => row.id === revoked.id));
  await app.openCompanion(key(group.id));
  assert.equal(app.state.cloudProfile, undefined);
  await assert.rejects(app.sendRoom('too early', [], [], ''));
  details.resolve();
  await refresh;
  assert.deepEqual(app.state.cloudCompanion.faces.map(face => face.id), [self]);
  assert.equal(app.state.cloudProfile.writable, true);
  assert.equal(app.state.companions.find(row => row.id === group.id).preview, 'turn 1');
  assert.ok(!app.state.companions.some(row => row.id === revoked.id));
  assert.deepEqual(await app.cache.read(cacheKey), [{ id: group.id, head: '1', revision: 1, updated: Date.parse('2026-01-01') }]);
});

test('cold group appears while actors and local order are pending, and late results respect account switching', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const group = { id: roomUuid(16), kind: 'group', state: 'joined', name: 'Group', head: '1' };
  const actors = Promise.withResolvers(), order = Promise.withResolvers(), snapshot = Promise.withResolvers(), started = Promise.withResolvers();
  const app = await roomFixture('cold-account-switch', async url => {
    const path = url.split('/v1')[1];
    if (path === '/me') return { actor: { id: roomUuid(17), kind: 'human' }, capabilities: { companionHome: true } };
    if (path === '/actors') return actors.promise;
    if (path === '/conversations?limit=100') return [group];
    if (path === '/conversations/' + group.id + '/snapshot') { started.resolve(); return snapshot.promise; }
    assert.fail('Unexpected path ' + path);
  });
  app.cache.read = () => order.promise;
  app.storeSession = async () => {};
  const writes = [];
  app.cache.write = async key => { writes.push(key); };
  const refresh = app.refreshCompanions();
  await started.promise;
  assert.deepEqual(app.state.companions.map(row => row.id), [group.id]);
  await app.clearAccount(false, true);
  actors.resolve([{ id: roomUuid(18), kind: 'bot', externalId: 'buddy', homeDeviceId: 'host', name: 'Buddy' }]);
  snapshot.resolve({ room: group, members: [], messages: [] });
  order.resolve([]);
  await refresh;
  assert.deepEqual(app.state.companions, []);
  assert.deepEqual(writes, []);
});

test('topic group main list shows the latest two snapshot replies per topic without extra reads or deleted text', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const self = roomUuid(30), bot = roomUuid(31);
  const topic = { id: roomUuid(32), kind: 'group', state: 'joined', name: 'Topics', head: '7', revision: 1, created_at: '2026-01-01' };
  const plain = { ...topic, id: roomUuid(33), name: 'Plain', head: '3' };
  const members = [{ id: bot, kind: 'bot', state: 'joined', name: 'Editor' }, { id: self, kind: 'human', state: 'joined', name: 'Me', role: 'owner' }];
  const rootA = { ...roomMessage(1, bot, 0), replyCount: 4 }, rootC = { ...roomMessage(5, bot, 5), replyCount: 2 }, rootD = roomMessage(9, bot, 9);
  const reply = (n, author, text, extra) => ({ ...roomMessage(n, author, n, [{ type: 'text', text }]), threadRootId: rootA.id, ...extra });
  let topicMessages = [rootA, reply(4, self, 'r4\nnext line'), reply(2, bot, 'r2'), reply(3, bot, 'r3'), reply(6, bot, 'secret', { deleted: true }), reply(7, bot, 'joined', { origin: 'system' }), rootC];
  let mode = 'topic';
  const reads = new Map();
  let threadPage = [reply(8, bot, 'r8', { deleted: true }), reply(4, self, 'edited'), reply(3, bot, 'r3')];
  const app = await roomFixture('topic-replies', async url => {
    const path = url.split('/v1')[1];
    reads.set(path, (reads.get(path) || 0) + 1);
    if (path === '/me') return { actor: { id: self, kind: 'human' }, capabilities: { companionHome: true } };
    if (path === '/actors') return [];
    if (path === '/conversations?limit=100') return [topic, plain];
    if (path === '/conversations/' + topic.id + '/snapshot') return { room: { ...topic, chat_mode: mode }, members, messages: topicMessages };
    if (path === '/conversations/' + plain.id + '/snapshot') return { room: plain, members, messages: [{ ...roomMessage(2, bot, 1), replyCount: 1 }, reply(3, bot, 'plain reply')] };
    if (path === '/conversations/' + topic.id + '/messages?limit=100') return [rootD, rootC, rootA];
    if (path === '/conversations/' + topic.id + '/messages?limit=100&threadRootId=' + rootA.id) return threadPage;
    if (path === '/conversations/' + plain.id + '/messages?limit=100') return [{ ...roomMessage(2, bot, 1), replyCount: 1 }];
    if (path.endsWith('/executions')) return [];
    assert.fail('Unexpected path ' + path);
  });
  await app.refreshCompanions();
  const c = app.companions, key = id => JSON.stringify(['group', '', id]);
  const me = c.groups.rows.get(topic.id).memberNames.get(self);
  assert.ok(app.state.companions.every(row => !('topicReplies' in row)));
  await app.openCompanion(key(plain.id));
  assert.ok(app.state.cloudMessages.every(row => !row.topicReplies));
  await app.openCompanion(key(topic.id));
  const shown = () => app.state.cloudMessages.map(row => [row.id, row.replyCount, row.topicReplies?.map(r => r.author + ':' + r.text)]);
  assert.deepEqual(shown(), [[rootA.id, 4, ['Editor:r3', me + ':r4 next line']], [rootC.id, 2, []], [rootD.id, 0, undefined]]);
  assert.deepEqual(app.state.cloudMessages[0].topicReplies.map(r => r.authorId), [bot, self]);
  assert.ok(app.state.cloudMessages[0].topicReplies.every(r => /\d{2}:\d{2}/.test(r.time)));
  assert.ok(!JSON.stringify(app.state).includes('secret'));
  const messageReads = reads.get('/conversations/' + topic.id + '/messages?limit=100');
  topic.head = '8';
  topicMessages = [...topicMessages, reply(8, bot, 'r8', { createdAt: undefined })];
  await app.refreshCompanions();
  assert.deepEqual(shown()[0][2], [me + ':r4 next line', 'Editor:r8']);
  assert.deepEqual(app.state.cloudMessages[0].topicReplies.map(r => 'time' in r), [true, false]);
  assert.equal(reads.get('/conversations/' + topic.id + '/messages?limit=100'), messageReads);
  const snapshots = reads.get('/conversations/' + topic.id + '/snapshot'), before = app.state.cloudMessages;
  await app.refreshCompanions();
  assert.equal(reads.get('/conversations/' + topic.id + '/snapshot'), snapshots);
  assert.equal(app.state.cloudMessages, before);
  await app.openRoomThread(rootA.id);
  assert.ok(app.closeRoomThread());
  await until(() => !app.state.cloudLoading);
  assert.deepEqual(shown()[0][2], ['Editor:r3', me + ':edited']);
  threadPage = [];
  await app.openRoomThread(rootA.id);
  assert.ok(app.closeRoomThread());
  await until(() => !app.state.cloudLoading);
  assert.deepEqual(shown()[0][2], []);
  assert.equal(reads.get('/conversations/' + topic.id + '/snapshot'), snapshots);
  topic.head = '9'; mode = 'standard';
  await app.refreshCompanions();
  assert.deepEqual(shown(), [[rootA.id, 4, undefined], [rootC.id, 2, undefined], [rootD.id, 0, undefined]]);
});

test('topic reply previews drop only the topics changed elsewhere and recover from existing reads', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const self = roomUuid(60), bot = roomUuid(61);
  const members = [{ id: bot, kind: 'bot', state: 'joined', name: 'Editor' }, { id: self, kind: 'human', state: 'joined', name: 'Me', role: 'owner' }];
  const reply = (n, root) => ({ ...roomMessage(n, bot, n, [{ type: 'text', text: 'r' + n }]), threadRootId: roomUuid(root) });
  const neighbor = [2, ['r6', 'r7']];
  for (const [tag, dropped, added, revision, expected] of [
    ['deleted', 5, 0, 1, [2, ['r3', 'r4']]],
    ['added', 0, 8, 1, [4, ['r5', 'r8']]],
    ['swapped', 5, 8, 2, [3, ['r4', 'r8']]],
    ['unchanged', 0, 0, 1, [3, ['r4', 'r5']]],
    ['unversioned', 0, 0, undefined, [3, ['r4', 'r5']]],
  ]) for (const recovery of ['snapshot', 'thread']) {
    const room = { id: roomUuid(62), kind: 'group', state: 'joined', name: 'Topics', head: '7', revision: 1, created_at: '2026-01-01' };
    const base = '/conversations/' + room.id, reads = [];
    let replies = [reply(3, 1), reply(4, 1), reply(5, 1), reply(6, 2), reply(7, 2)], rootRevision = 1;
    const roots = () => [2, 1].map(n => ({ ...roomMessage(n, bot, n), revision: n === 1 ? rootRevision : 1,
      replyCount: replies.filter(r => r.threadRootId === roomUuid(n)).length }));
    const app = await roomFixture('topic-resume-' + tag + '-' + recovery, async url => {
      const path = url.split('/v1')[1];
      reads.push(path);
      if (path === '/me') return { actor: { id: self, kind: 'human' }, capabilities: { companionHome: true } };
      if (path === '/actors') return [];
      if (path === '/conversations?limit=100') return [room];
      if (path === base + '/snapshot') return { room: { ...room, chat_mode: 'topic' }, members, messages: [...roots(), ...replies] };
      if (path === base + '/messages?limit=100') return roots();
      if (path === base + '/messages?limit=100&threadRootId=' + roomUuid(1)) return replies.filter(r => r.threadRootId === roomUuid(1)).reverse();
      if (path.endsWith('/executions')) return [];
      assert.fail('Unexpected path ' + path);
    });
    const settled = async () => { await new Promise(setImmediate); await until(() => !app.state.cloudLoading); };
    const shown = () => app.state.cloudMessages.map(row => [row.replyCount, row.topicReplies.map(r => r.text)]);
    await app.refreshCompanions();
    await app.openCompanion(JSON.stringify(['group', '', room.id]));
    assert.deepEqual(shown(), [[3, ['r4', 'r5']], neighbor], tag);
    replies = replies.filter(r => r.id !== roomUuid(dropped));
    if (added) replies.push(reply(added, 1));
    rootRevision = revision;
    reads.length = 0;
    app.background();
    app.foreground();
    await settled();
    const changed = dropped || added;
    assert.deepEqual(shown(), [changed ? [expected[0], []] : expected, neighbor], tag);
    assert.deepEqual(reads.toSorted(), [base + '/executions', base + '/messages?limit=100'], tag);
    if (recovery === 'snapshot') {
      if (changed) room.head = '8';
      await app.refreshCompanions();
    } else {
      await app.openRoomThread(roomUuid(1));
      assert.ok(app.closeRoomThread());
      await settled();
    }
    assert.deepEqual(shown(), [expected, neighbor], tag + ' ' + recovery);
    await app.cloudHistory(false);
    assert.deepEqual(shown(), [expected, neighbor], tag + ' ' + recovery);
  }
});

test('topic reply previews skip quote cards and keep the new reply body', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { topicReplies } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#topic-quote');
  const root = roomUuid(40), author = roomUuid(42), old = 'old words '.repeat(25);
  const quote = { type: 'card', namespace: 'cindy.quote', schemaRevision: 1, fallback: '> Editor: ' + old,
    data: { messageId: roomUuid(41), authorName: 'Editor', authorKind: 'bot', excerpt: old, attachmentCount: 0, attachmentName: null } };
  const replies = [
    { ...roomMessage(2, author, 1, [quote, { type: 'text', text: 'new reply\nsecond line' }]), threadRootId: root },
    { ...roomMessage(3, author, 2, [quote]), threadRootId: root },
  ];
  assert.ok(quote.fallback.length > 160);
  assert.deepEqual(topicReplies(replies, new Map([[author, 'Me']])).get(root).map(r => r.author + ':' + r.text), ['Me:new reply second line']);
});

test('topic reply avatars read only the cached portrait and leave other avatar loads untouched', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=', 'base64');
  const image = 'data:image/png;base64,' + png.toString('base64');
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let requests = 0, downloads = 0;
  const app = await roomFixture('topic-avatar-cache', async () => { requests++; throw new Error('No network expected'); },
    { downloadAvatarBytes: async () => { downloads++; started.resolve(); await gate.promise; return png; } });
  const cached = { key: 'cached', host: '', id: roomUuid(50), title: 'Cached', avatar: 'C', cloudImage: 'https://unit.invalid/cached.png' };
  const missing = { ...cached, key: 'missing', id: roomUuid(51), cloudImage: 'https://unit.invalid/missing.png' };
  app.show({ cloudProfile: { title: 'Topics', members: [cached, missing] } });
  await app.cache.write([app.session.id, '', cached.cloudImage, 'companion-avatar'], image);
  assert.equal(await app.companionAvatar(cached, () => true, true), image);
  assert.equal(await app.companionAvatar(missing, () => true, true), '');
  assert.equal(await app.companionAvatar({ ...cached, key: 'unlisted' }, () => true, true), '');
  assert.equal(await app.companionAvatar(cached, () => false, true), '');
  assert.deepEqual([requests, downloads], [0, 0]);
  const normal = app.companionAvatar(missing, () => true);
  await started.promise;
  assert.equal(await app.companionAvatar(missing, () => true, true), '');
  gate.resolve();
  assert.equal(await normal, image);
  assert.equal(await app.companionAvatar(missing, () => true, true), image);
  app.session = { id: 'other-user' };
  assert.equal(await app.companionAvatar(cached, () => true, true), '');
  assert.deepEqual([requests, downloads], [0, 1]);
});

test('direct preview paging yields between home refreshes and restarts when the head changes', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const self = roomUuid(21), id = roomUuid(22), actor = roomUuid(23);
  for (const withHead of [true, false]) {
    let newest = 52;
    let requests = [];
    const app = await roomFixture('bounded-direct-' + withHead, async url => {
      const path = url.split('/v1')[1];
      if (path === '/me') return { actor: { id: self, kind: 'human' }, capabilities: { companionHome: true } };
      if (path === '/actors') return [{ id: actor, kind: 'bot', externalId: 'buddy', homeDeviceId: 'host', name: 'Buddy' }];
      if (path === '/conversations?limit=100') return [{ id, kind: 'direct', state: 'joined', head: withHead ? String(newest) : undefined }];
      const page = new URL(url);
      assert.equal(page.pathname, '/v1/conversations/' + id + '/messages');
      const before = Number(page.searchParams.get('before') || newest + 1), limit = Number(page.searchParams.get('limit'));
      requests.push(before);
      return Array.from({ length: Math.min(before - 1, limit) }, (_, i) => {
        const seq = before - i - 1;
        return { ...roomMessage(seq, actor, 0), origin: seq === 1 || seq === 54 ? 'user' : 'system' };
      });
    });
    app.companions.openedDirectRooms.set(actor, id);
    await app.refreshCompanions();
    assert.deepEqual(requests, [53, 52]);
    assert.equal(app.state.companions[0].preview, '');
    requests = [];
    await app.refreshCompanions();
    assert.deepEqual(requests, withHead ? [2] : [53, 2]);
    assert.equal(app.state.companions[0].preview, 'turn 1');
    newest = 53;
    await app.refreshCompanions();
    newest = 54;
    requests = [];
    await app.refreshCompanions();
    assert.deepEqual(requests, [55]);
    assert.equal(app.state.companions[0].preview, 'turn 54');
  }
});

test('group composer preserves a quoted send across a lost reply, opens its topic, and respects revocation', async () => {
  const id = roomUuid(900), bot = roomUuid(800), self = roomUuid(801), media = roomUuid(802);
  const member = { id: bot, kind: 'bot', state: 'joined', name: 'Editor' };
  const meta = { v: 1, role: 'delegation-request', delegationId: 'task', fromBotId: 'a', fromBotName: 'A',
    toBotId: null, toBotName: 'Cindy', parentSessionId: 'group', childSessionId: 'task', objective: 'Review' };
  const main = [roomMessage(1, bot, 0), roomMessage(2, bot, 4), roomMessage(3, bot, 5, [
    { type: 'text', text: '**Ready**' }, { type: 'card', namespace: 'cindy.task', schemaRevision: 1, fallback: 'fallback',
      data: { state: 'completed', title: 'Review', meta } }, { type: 'media', mediaId: media, caption: 'a.png' }])];
  main[0].replyCount = 1;
  const thread = [{ ...roomMessage(4, self, 6), threadRootId: main[0].id, author: { kind: 'human', name: 'Me' } }];
  const sent = [];
  let fail = true, quotedReads = 0, mediaReads = 0, revoked = false;
  const base = '/conversations/' + id;
  const app = await roomFixture('group-room', async (url, body) => {
    const path = url.split('/v1')[1];
    if (revoked) throw Object.assign(new Error('Membership revoked'), { httpStatus: 403 });
    if (path === base + '/messages?limit=100') return [...main].reverse();
    if (path === base + '/messages?limit=100&threadRootId=' + main[0].id) return [...thread].reverse();
    if (path === base + '/messages/' + main[2].id) { quotedReads++; return main[2]; }
    if (path?.endsWith('/reactions')) {
      const msg=main.find(m=>path.includes(m.id));
      assert.ok(msg && body.operationId);
      msg.reactions=body.present ? [{emoji:body.emoji,count:1,me:true}] : [];
      return {ok:true};
    }
    if (path === base + '/members') return [member];
    if (path === base + '/executions') return [{ status: 'queued' }];
    if (path === base + '/media/' + media) { mediaReads++; return { name: 'a.png', type: 'image/png', size: 8, url: 'https://unit.invalid/' + (mediaReads < 3 ? 'a' : 'renewed') }; }
    if (path === base + '/messages') {
      sent.push(structuredClone(body));
      if (fail) throw new Error('Lost response');
      return { id: roomUuid(100) };
    }
    assert.fail('Unexpected group route ' + path);
  });
  const c = app.companions, key = JSON.stringify(['group', '', id]);
  c.groups.self = self;
  c.groups.rows.set(id, { id, key, host: '', title: 'Fixture', group: true, profile: { title: 'Fixture', writable: true,
    attachments: true, members: [{ ...member, title: 'Editor' }] }, memberNames: new Map([[bot, 'Editor']]) });
  await app.openCompanion(key);
  const rows = app.state.cloudMessages;
  assert.deepEqual(app.roomTopics().map(t=>t.id),[main[0].id]);
  await c.actions.react(c.open,main[0].id,'👍',true);
  assert.equal(app.state.cloudMessages[0].reactions[0].emoji,'👍');
  await c.actions.react(c.open,main[0].id,'👍',false);
  assert.equal(app.state.cloudMessages[0].reactions?.length || 0,0);
  assert.deepEqual(rows.map(r => [!!r.stamp, r.continued]), [[true,false],[false,true],[true,false]]);
  assert.equal(app.state.cloudProfile.running, true);
  assert.equal(rows[2].taskCard?.title, 'Review');
  assert.equal(rows[2].title, '**Ready**');
  assert.equal(rows[2].author, 'Editor');
  assert.equal(await app.roomThumbnail(rows[2].id, media, () => false), '');
  assert.equal(await app.roomThumbnail(rows[2].id, media, () => true), 'https://unit.invalid/a');
  assert.equal(app.state.cloudMessages[2].media[0].mimeType, 'image/png');
  assert.equal(await app.roomThumbnail(rows[2].id, media, () => true), 'https://unit.invalid/a');
  assert.equal(mediaReads, 1);
  assert.equal((await app.roomFile(rows[2].id, media)).mimeType, 'image/png');
  assert.equal(mediaReads, 2);
  assert.equal(await app.roomThumbnail(rows[2].id, media, () => true, true), 'https://unit.invalid/renewed');
  assert.equal(mediaReads, 3);
  await assert.rejects(app.roomFile(rows[0].id, media));
  const peers = app.state.cloudProfile.members;
  peers.push({ id: roomUuid(806), title: 'Ed' }, { id: roomUuid(807), title: 'Editor' });
  assert.throws(() => app.roomMentionIds('@Editor', []), /Editor/);
  const picked = [{ botId: bot, label: 'Editor', start: 0 }];
  assert.deepEqual(app.roomMentionIds('@Editor', picked), [bot]);
  assert.deepEqual(app.roomMentionIds('@Edith', []), []);
  let labelsRead = 0;
  peers.push({ id: roomUuid(808), get title() { labelsRead++; return 'Unrelated'; } });
  assert.deepEqual(app.roomEditedMentions('a', 'ab', []), []);
  assert.deepEqual(app.roomEditedMentions('@Editor ', 'after @Editor ', picked).map(m => m.start), [6]);
  assert.deepEqual(app.roomEditedMentions('@Editor ', 'plain', picked), []);
  assert.equal(labelsRead, 0);
  let pickerArgs;
  app.native={pickFile:async(...args)=>{pickerArgs=args;return ['one','one','two'];},uploadFile:async(_ctx,uri)=>{
    if(uri==='two')throw Error('second upload failed');
    return {id:media,name:'first.png'};
  }};
  const accepted=[];
  await assert.rejects(app.pickRoomFiles('image',[],item=>accepted.push(item)),/second upload failed/);
  assert.deepEqual(accepted.map(f=>f.name),['first.png']);assert.equal(pickerArgs[2],20);
  app.native.pickFile=async(...args)=>{pickerArgs=args;return [];};
  await app.pickRoomFiles('camera',accepted,()=>assert.fail('camera cancelled'));
  assert.deepEqual(pickerArgs.slice(1),[false,19,true]);
  await assert.rejects(app.sendRoom('@All',['@all'],[],''));assert.equal(sent.length,0);
  const attachment = { id: media, name: 'a.png' };
  const post = () => app.sendRoom('reply', [], [attachment], rows[2].id);
  await Promise.all([assert.rejects(post(), /Lost response/), assert.rejects(post(), /Lost response/)]);
  assert.equal(sent.length, 1);
  app.closeCloudCompanion();
  await app.openCompanion(key);
  assert.equal(app.state.cloudPending.text, 'reply');
  main[2].content[0].text = 'updated while offline';
  await assert.rejects(app.sendRoom('different text', [], [], ''), /重试/);
  fail = false;
  await post();
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(quotedReads, 1);
  assert.equal(sent[1].content[0].data.messageId, main[2].id);
  assert.deepEqual(sent[1].mentions, [bot]);
  assert.equal(sent[1].content.at(-1).mediaId, media);
  assert.equal(app.state.cloudPending, undefined);
  const profile=c.groups.rows.get(id).profile;
  Object.assign(profile,{allowAll:true,allowBots:true,audiences:true,personalMentions:true});
  await app.sendRoom('@All @Bots',['@all','@bots',bot],[],'');
  assert.equal(sent.at(-1).mentionAudience,'everyone');assert.deepEqual(sent.at(-1).namedMentions,[bot]);
  main[2].deleted = true;
  await assert.rejects(post(), /不可引用/);
  const draft = { text: 'unfinished main', files: [], mentionIds: [], quoteId: '' };
  app.saveRoomDraft(key, '', draft);
  await app.openRoomThread(rows[0].id);
  assert.equal(app.state.cloudRoot.id, rows[0].id);
  assert.deepEqual(app.state.cloudMessages.map(r => [r.id,r.role]), [[thread[0].id,'user']]);
  await app.sendRoom('topic reply', [bot, roomUuid(404)], [], '');
  assert.equal(sent.at(-1).threadRootId, main[0].id);
  assert.deepEqual(sent.at(-1).mentions, [bot]);
  assert.ok(app.closeRoomThread());
  await until(() => app.state.cloudPending?.text === draft.text && !app.state.cloudLoading);
  const revised = { ...draft, text: 'caption', files: [attachment] };
  app.saveRoomDraft(key, '', revised);
  await app.cloudHistory(false);
  assert.deepEqual(app.state.cloudPending, revised);
  revoked = true;
  await app.cloudHistory(false);
  assert.equal(app.state.cloudCompanion, undefined);
  await assert.rejects(app.sendRoom('not allowed', [], [], ''));
  assert.equal(sent.length, 4);
});

test('offline companion retains older history, previews cloud media and hands off only to the confirmed online computer', async t => {
  const actor = roomUuid(700), id = roomUuid(701), media = roomUuid(702);
  const history = Array.from({ length: 101 }, (_, i) => roomMessage(i+1, actor, i));
  history[99].createdAt = history[100].createdAt;
  history[98].createdAt = new Date(Date.UTC(2027, 0, 1)).toISOString();
  history[0].content = [{ type: 'text', text: 'public ![x](file:///private/a)' }, { type: 'media', mediaId: media, caption: 'p.png' }];
  const patches = [];
  let conflict = 'third', oldReads = 0;
  const app = await roomFixture('direct-room', async (url, body, _token, method) => {
    const path = url.split('/v1')[1];
    if (path === '/conversations') return { id };
    if (path.endsWith('/messages?limit=100')) return history.slice(-100).reverse();
    if (path.includes('&before=')) {
      oldReads++;
      return history.filter(row => BigInt(row.seq) < BigInt(path.split('&before=')[1])).slice(-100).reverse();
    }
    if (path.endsWith('/media/' + media)) return { name: 'p.png', type: 'image/png', size: 5, url: 'https://unit.invalid/p' };
    if (path === '/actors/' + actor) {
      assert.equal(method,'PATCH'); patches.push(body);
      if (conflict) throw Object.assign(new Error('moved'), { httpStatus: 409, code: 'HOME_DEVICE_CONFLICT', homeDeviceId: conflict });
      return { homeDeviceId: 'target' };
    }
    assert.fail('Unexpected direct route ' + path);
  });
  const c = app.companions;
  t.after(() => c.close());
  c.actors = [{ id: actor, externalId: 'buddy', homeDeviceId: 'old', name: 'Writer' }];
  await app.openCompanion(c.rows()[0].key);
  await app.cloudHistory(true);
  assert.equal(oldReads, 1);
  assert.equal(app.state.cloudMessages[0].title, 'public');
  const latest = app.state.cloudMessages.slice(-3);
  assert.deepEqual(latest.map(r => r.seq), ['100','101','99']);
  assert.equal(latest.some(r => r.stamp), false);
  await app.cloudHistory(false);
  assert.equal(app.state.cloudMessages.length, 101);
  assert.equal(app.state.cloudOlder, false);
  assert.equal((await app.roomFile(history[0].id, media)).name, 'p.png');
  history.push(...Array.from({ length: 110 }, (_, i) => roomMessage(102+i, actor, 102+i)));
  await app.cloudHistory(false);
  assert.ok(app.state.cloudMessages.some(row => row.id === history[0].id));
  assert.equal(app.state.cloudOlder, true);
  await app.cloudHistory(true);
  assert.equal(app.state.cloudMessages.length, history.length);
  assert.equal(app.state.cloudOlder, false);
  await assert.rejects(app.sendRoom('blocked', [], [], ''));
  app.devices = async () => true;
  app.state.relay = 'online';
  app.state.devices = [{ id: 'target', platform: 'darwin' }, { id: 'phone', platform: 'ios' },
    { id: 'h', platform: 'harmonyos' }, { id: 'old' }, { id: 'asleep', offline: true }];
  assert.deepEqual((await app.roomTargets()).map(d=>d.id), ['target']);
  await assert.rejects(app.moveRoom('asleep',false));
  c.refresh = async () => {};
  await assert.rejects(app.moveRoom('target',false), /主力电脑已更改/);
  assert.equal(app.state.homeMove, '');
  let readTarget = 0, opened = '';
  const hosted = { id: 'buddy', host: 'target', key: JSON.stringify(['target','buddy']), title: 'Writer' };
  app.home.peers.set('target', { id: 'target', loaded: true, bots: { rows: [], refresh: async () => { readTarget++; } } });
  const now = Date.now;
  let firstClock = true;
  Date.now = () => { if (firstClock) { firstClock = false; return now() - 100000; } return now(); };
  try {
    conflict = 'target';
    await app.moveRoom('target',false);
    await until(() => app.state.homeMove === 'timeout');
  } finally { Date.now = now; }
  const patchCount = patches.length;
  const bots = app.home.peers.get('target').bots;
  bots.refresh = async () => { readTarget++; bots.rows = [hosted]; };
  c.refresh = async () => { c.actors[0].homeDeviceId = 'target'; };
  app.openCompanion = async key => { opened = key; c.close(); };
  await app.moveRoom('target',true);
  await until(() => opened !== '');
  assert.equal(readTarget, 2);
  assert.equal(opened, hosted.key);
  assert.equal(patches.length, patchCount);
  assert.ok(patches.every(p => p.homeDeviceId === 'target' && p.expectedHomeDeviceId === 'old'));
});

test('expand a completed round, search hidden details and open an anchored project link', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace,messageSpans,messageFileTarget} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#nested');
  let view;
  const ws=new Workspace(v=>{view=v;});
  const at=n=>new Date(1700000000000+n*1000).toISOString();
  const range=(id,n,body)=>({id,role:'thinking',title:id,createdAt:at(n),thinkingMs:2018000,rangeKey:id,rangeReady:true,
    rangeRows:[{id:id+'-log',role:'tool_result',title:body,createdAt:at(n)}]});
  ws.show({device:'host',task:'task',messages:[
    {id:'ask',role:'user',title:'Calculate',createdAt:at(0)},
    range('first',1,'result-a'),
    {id:'comment',role:'assistant',title:'I am checking',createdAt:at(2019),commentary:true},
    range('second',2020,'result-b'),
    {id:'answer',clientId:'answer',role:'assistant',title:'All done',turnCompleted:true,createdAt:at(4038)}
  ]});
  const outer=view.messages.find(r=>r.role==='work');
  assert.ok(outer);
  assert.deepEqual(ws.searchTask('result-b'),[outer.id]);
  ws.toggleWork(outer.id);
  assert.deepEqual(view.messages.filter(r=>r.depth===1).map(r=>r.id),['step:first','comment','step:second']);
  assert.equal(view.messages.find(r=>r.id==='step:first').title,'33m 38s');
  assert.deepEqual(view.messages.find(r=>r.id===outer.id).rangeKeys,[]);
  ws.toggleWork('step:second');
  assert.deepEqual(view.messages.filter(r=>r.depth===2).map(r=>r.title),['result-b']);
  ws.toggleWork('step:second');
  assert.deepEqual(ws.searchTask('result-b'),['step:second']);
  assert.equal(messageFileTarget('/work/a b/main.ts:17','/work').line,17);
  assert.equal(messageFileTarget('/private/main.ts:17','/work'),undefined);
  assert.deepEqual(messageSpans('Check src/app.ts:5 and `src/view.ts:7`.',true).filter(x=>x.url).map(x=>x.url),['src/app.ts:5','src/view.ts:7']);
});

test('answer images keep outside files explicit and scope automatic thumbnails to the task', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#answer-images');
  const ws = new Workspace(() => {});
  ws.session = { id: 'owner' };
  ws.cache = { read: async () => null };
  ws.show({ device: 'host', task: 'task', linked: true });
  ws.historyOrigin = { workdir: '/projects/chat' };
  const card = ws.answerCards().card('reply');
  const sources = ['/projects/chat-other/phone.png', '/projects/chat-other/history.png', 'images/narrow.png'];
  const content = sources.map((src, i) => JSON.stringify({
    ...(i === 0 ? { version: 1 } : {}), seq: i + 1, op: 'create', id: 'i' + i, kind: 'image',
    props: { src, alt: 'Screenshot ' + i, caption: 'Caption ' + i },
  })).join('\n');
  const calls = [];
  ws.invoke = async (channel, [request]) => {
    assert.equal(channel, 'device-link:media:fetch');
    calls.push({ thumbnail: request.thumbnail, url: new URL(request.url) });
    return { inlineBase64: 'YQ==', mimeType: 'image/png', size: 1 };
  };
  const [first, second, inside] = card.update(content, true, {}).roots.map(node => node.imageFile);
  assert.deepEqual([first.previewPath, second.previewPath], [undefined, undefined]);
  assert.deepEqual([first, second].map(file => new URL(file.path).searchParams.get('path')), sources.slice(0,2));
  assert.equal(calls.length, 0);
  assert.equal(await ws.thumbnail(inside, () => true), 'data:image/png;base64,YQ==');
  assert.deepEqual(calls.map(({ thumbnail, url }) => [thumbnail, url.searchParams.get('baseDir'), url.searchParams.get('path')]),
    [[true, '/projects/chat', '/projects/chat/images/narrow.png']]);
  assert.equal((await ws.previewMedia(second.path)).uri, 'data:image/png;base64,YQ==');
  assert.equal(calls[1].thumbnail, false);
  assert.equal(calls[1].url.searchParams.get('path'), sources[1]);

  ws.historyOrigin = { workdir: '/projects/chat', ssh: 'trusted' };
  const forged = 'xdt-file://open?path=%2Fprojects%2Fchat%2Fi.png&sessionId=other&remoteHostId=other&workdir=%2F&baseDir=%2F';
  const scoped = new URL(card.update(content.replace('images/narrow.png', forged), true, {}).roots[2].imageFile.previewPath);
  assert.deepEqual(['sessionId','remoteHostId','workdir','baseDir'].map(k => scoped.searchParams.getAll(k)),
    [['task'], ['trusted'], ['/projects/chat'], ['/projects/chat']]);
});

test('render bounded answer controls and send only the exact tapped text independently',async t=>{
  globalThis.harmonyPorts={};
  t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace,messageBlocks}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#answer');
  const ws=new Workspace(()=>{}), sent=[], cache=new Map();
  ws.session={id:'owner'};ws.cache={read:async k=>cache.get(JSON.stringify(k)),write:async(k,v)=>{cache.set(JSON.stringify(k),v);}};
  ws.show({device:'host',task:'task',linked:true,taskTools:true,draft:'$hello 4'});
  ws.ready=true;
  ws.invoke=async(ch,args)=>{
    if(ch==='local-db:sessions:get')return {id:'task',workingDir:'/work',agentKind:'codex'};
    if(ch==='maker:input:enqueue'){sent.push(args[1]);return;}
    assert.fail('unexpected request: '+ch);
  };
  const ops=[
    {version:1,seq:1,op:'create',id:'n',kind:'range',props:{min:1,max:10,default:2}},
    {seq:2,op:'create',id:'total',kind:'stat',props:{value:{op:'mul',args:[{ref:'n'},2]}}},
    {seq:3,op:'create',id:'go',kind:'button',props:{send:{op:'concat',args:['$hello ',{ref:'n'}]}}}
  ].map(x=>JSON.stringify(x)).join('\n');
  const fence=String.fromCharCode(96).repeat(3);
  const text='Before\n'+fence+'cindy-ui\n'+ops+'\n'+fence+'\nAfter';
  const [before,block,after]=messageBlocks(text,true);
  assert.deepEqual([before.text,block.kind,block.complete,after.text],['Before','rich',true,'After']);
  assert.equal(messageBlocks(text).some(b=>b.kind==='rich'),false);
  const cards=ws.answerCards(), card=cards.card('reply:0');
  await card.load();
  assert.equal(card.update(block.text,block.complete,{}).roots[1].text,'4');
  card.set('n',4);let view=card.update(block.text,false,{});
  assert.equal(view.roots[1].text,'8');
  assert.equal(view.items.get('total'),view.roots[1]);
  await card.send('go');assert.equal(sent.length,0);
  view=card.update(block.text,true,{});
  assert.equal(view.roots[2].sendText,'$hello 4');
  await card.send('go');await card.send('go');
  assert.deepEqual(sent.map(m=>m.text),['$hello 4']);
  assert.equal(ws.state.draft,'$hello 4');
  assert.equal(cards.card('reply:0').update(block.text,true,{}).roots[2].status,'sent');
  const card2=cards.card('rich-taps'),calls=[];
  ws.invoke=async(ch,args)=>{assert.equal(ch,'maker:answer-plugin-call:v1');calls.push(args);return {ok:true,value:{count:1}};};
  const operations=[
    {id:'budget',kind:'table',props:{bind:'rows',default:[{item:'Paper'}],columns:[{key:'item',label:'Item',input:'text'}]}},
    {id:'each',kind:'repeat',props:{items:['Alpha','Beta'],as:'name'}},
    {id:'label',parent:'each',kind:'stat',props:{value:{ref:'name'}}},
    {id:'open',kind:'button',props:{open:'https://example.org'}},
    {id:'invalid',kind:'button',props:{open:'javascript:alert(1)'}},
    {id:'picture',kind:'annotate',props:{src:'https://example.org/img.png',tools:['point']}},
    {id:'plugin',kind:'button',props:{call:{plugin:'example',tool:'read_status',args:{},once:true}}}
  ].map((v,i)=>JSON.stringify({...v,op:'create',...(i===0?{version:1}:{}),seq:i+1})).join('\n');
  const render=()=>card2.update(operations,true,{}).items;
  assert.deepEqual(render().get('each').children.map(c=>c.text),['Alpha','Beta']);
  assert.ok(render().get('open').url);assert.equal(render().get('invalid').enabled,false);
  assert.equal(render().get('budget').table[0][0].value,'Paper');
  card2.editCell('budget',0,'item','Ink');assert.equal(render().get('budget').table[0][0].value,'Ink');
  card2.resizeTable('budget');assert.equal(render().get('budget').table.length,2);
  card2.editCell('budget',1,'item','Envelope');render();
  card2.resizeTable('budget',0);assert.equal(render().get('budget').table[0][0].value,'Envelope');
  card2.mark('picture','point',[[.2,.4]],'',false);
  assert.equal(render().get('picture').marks.length,1);
  assert.equal(calls.length,0);await card2.send('plugin');await card2.send('plugin');assert.equal(calls.length,1);
  const costs=cards.card('costs').update([
    {id:'costs',kind:'table',props:{columns:[{key:'金额(元)'},{key:'No.'}],rows:[{'金额(元)':12,'No.':1}]}},
    {id:'continue',kind:'button',props:{send:'Continue'}}
  ].map((v,i)=>JSON.stringify({...v,op:'create',...(i===0?{version:1}:{}),seq:i+1})).join('\n'),true,{});
  assert.deepEqual(costs.items.get('costs').table[0].map(cell=>[cell.label,cell.value]),[['金额(元)','12']]);
  assert.equal(costs.issue,true);assert.equal(costs.items.get('continue').enabled,true);
});

test('gate task sharing and rewind mutations behind the selected session and confirmed preview',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#task-actions');
  const ws=new Workspace(()=>{}),calls=[];
  ws.session={id:'account'};ws.taskRow={id:'task',status:'active',workingDir:'/work'};
  ws.show({device:'host',task:'task',taskTools:true,linked:true,canEditHistory:true});
  ws.show({messages:[
    {id:'first',clientId:'first-client',role:'user',title:'First'},
    {id:'one',clientId:'client',role:'user',title:'Before'}
  ]});
  ws.history=async()=>{};
  ws.invoke=async(ch,args)=>{
    calls.push([ch,args]);
    if(ch==='maker:rewind:preview')return {canRewind:true,conversationOnly:true,filesChanged:['late.txt']};
    if(ch==='maker:rewind:commit')return {};
    if(args[0]?.action==='state')return {available:true,detail:null};
    assert.fail(ch);
  };
  const actions=ws.taskActions();
  assert.equal((await actions.sharing('state')).active,false);
  assert.deepEqual(calls.map(c=>c[1][0].action),['state']);
  await assert.rejects(actions.rewindTo('one'));
  await assert.rejects(actions.previewRewind('first'));
  assert.equal(calls.filter(([ch])=>ch==='maker:rewind:preview').length,0);
  assert.deepEqual(await actions.previewRewind('one'),{ files:[], conversationOnly:true, insertions:0, deletions:0 });
  ws.state.draft='existing';await actions.rewindTo('one');
  assert.deepEqual(calls.at(-1),['maker:rewind:commit',['task','client',{allowFileRestore:false}]]);
  assert.equal(ws.state.draft,'existing');
  await actions.previewRewind('one');ws.version++;
  await assert.rejects(actions.rewindTo('one'));
  assert.equal(calls.filter(([ch])=>ch==='maker:rewind:commit').length,1);
});

test('share usage reads between a task menu and its detail page without reusing another task', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#menu-usage');
  const ws = new Workspace(() => {});
  ws.session = { id: 'account' };
  ws.show({ device: 'host', task: 'first', taskTools: true, linked: true });
  const estimates = [];
  ws.invoke = async (channel, [id]) => {
    if (channel === 'local-db:sessions:get') return { id, remoteHostId: 'assigned' };
    if (channel === 'maker:get-context-usage') return { totalTokens: 12, maxTokens: 24 };
    if (channel === 'local-db:messages:estimatedSessionValue') {
      estimates.push(id);
      const line = { model:'alpha', category:'conversation', money:{amount:1,currency:'USD',kind:'value-estimate'}, providerName:'Route A' };
      return { totalValueUsd:id === 'first' ? 2 : 4, costBreakdown:[line,line,{...line,providerName:'Route B'},
        {...line,category:'additional',money:{amount:3,currency:'CNY',kind:'actual-cost'}}] };
    }
    assert.fail(channel);
  };
  const [menu, detail] = await Promise.all([ws.taskActions().usage(), ws.taskActions().usage()]);
  assert.equal(menu.cost, detail.cost);
  assert.match(menu.context, /50%/);
  assert.equal((await ws.taskActions().usage()).cost, detail.cost);
  assert.deepEqual(estimates, ['first']);
  assert.deepEqual(detail.breakdown.map(r=>[r.channel,r.category,r.estimated]),[
    ['Route A','conversation',true],['Route B','conversation',true],['Route A','additional',false]]);
  assert.notEqual(detail.breakdown[0].cost, detail.breakdown[1].cost);
  await Promise.all([ws.taskActions().usage(true),ws.taskActions().usage(true)]);
  assert.deepEqual(estimates, ['first','first']);
  ws.show({ task: 'second' });
  assert.notEqual((await ws.taskActions().usage()).cost, menu.cost);
  assert.deepEqual(estimates, ['first','first','second']);

  const plugin = { id: 'plugin-task', agentKind: 'acp', providerId: 'acp-plugin:demo:engine', model: 'opaque-slot' };
  ws.show({ task: plugin.id, agent: plugin.agentKind, provider: plugin.providerId, model: plugin.model });
  ws.invoke = async (channel, args) => {
    if (channel === 'local-db:sessions:get') return plugin;
    if (channel === 'maker:get-context-usage' || channel === 'local-db:messages:estimatedSessionValue') return null;
    assert.equal(channel, 'maker:get-plugin-engine-usage');
    assert.deepEqual(args, ['demo:engine', { sessionId: plugin.id }]);
    return { windows: [
      { label: 'Claude Models · 5h', remainingPercent: 5 },
      { label: 'Gemini Models · weekly', remainingPercent: 95 },
      { label: 'Gemini Models · 5h', remainingPercent: 80 },
    ] };
  };
  assert.deepEqual((await ws.taskActions().usage()).limits.map(row => row.value), ['5%']);
  ws.modelOptionsAgent = plugin.agentKind;
  ws.modelOptions = [{ model: plugin.model, provider: plugin.providerId, title: 'Gemini 4 Neon' }];
  ws.show({ model: plugin.model });
  assert.deepEqual((await ws.taskActions().usage()).limits.map(row => row.value), ['80%', '95%']);
});

test('keep the four-step task plan visible during updates and on history replay', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, TaskTimeline, projectHistoryView } = await import('data:text/javascript;base64,' +
    Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#inline-plan');
  const labels = ['核对清单', '补齐卡片', '验证显示', '回看历史'];
  const input = (done) => ({ plan: labels.map((step, i) => ({ step,
    status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending' })) });
  const row = (id, role, content, second, toolUseId = null) => ({ id, clientId: id, sessionId: 'task', role,
    content, toolUseId, createdAt: new Date(1700000000000 + second * 1000).toISOString() });
  const plan = (done) => row('stored-plan', 'tool_use', { toolName: 'update_plan', input: input(done) }, 3, 'plan:turn');
  let history = [row('user', 'user', '查看进度', 1), row('thinking', 'thinking', 'Reading', 2), plan(0)];
  let lastView;
  const open = (projected) => {
    const ws = new Workspace(view => { lastView = view; });
    ws.show({ task: 'task', device: 'host' });
    ws.session = { id: 'reader' };
    ws.cache = { write: async () => {} };
    ws.invoke = async channel => {
      if (channel === 'local-db:messages:list') return [...history].reverse();
      if (channel === 'local-db:messages:view') return { version: 1, items: projectHistoryView(history, ws.state.running, true), nextCursor: null, hasMore: false };
      if (channel === 'local-db:messages:view-intent') return;
      assert.fail('Unexpected read: ' + channel);
    };
    if (projected) ws.timeline = new TaskTimeline(ws, ws.version, 'task');
    return ws;
  };
  const cards = () => lastView.messages.filter(r => r.role === 'todo');
  const push = (ws, done) => ws.push('maker:event', { sessionId: 'task', persistId: 'stored-plan', event: {
    type: 'tool_use', source: 'codex', data: { toolName: 'update_plan', toolUseId: 'plan:turn', input: input(done) } } });
  const ws = open(true);
  ws.show({ running: true });
  await ws.history(ws.version);
  assert.equal(cards().length, 1);
  const cardId = cards()[0].id;
  assert.equal(cards()[0].title, '0/4 · 核对清单');
  assert.ok(cards()[0].expanded && cards()[0].running);
  ws.toggleWork(cardId);
  push(ws, 1);
  await ws.history(ws.version);
  assert.equal(cards().length, 1);
  assert.equal(cards()[0].id, cardId);
  assert.equal(cards()[0].expanded, false);
  assert.equal(cards()[0].title, '1/4 · 补齐卡片');
  ws.toggleWork(cardId);
  assert.deepEqual(cards()[0].todos.map(step => [step.content, step.status]),
    input(1).plan.map(step => [step.step, step.status]));
  history = [history[0], history[1], plan(1), row('receipt', 'tool_result', 'Plan updated', 4, 'plan:turn'),
    row('answer', 'assistant', '暂停于第二步', 5), row('next', 'user', '下一轮', 6),
    row('nested', 'tool_use', { toolName: 'TodoWrite', input: { todos: [{ content: 'child only', status: 'pending' }] } }, 7, 'child-plan')];
  history[6].agentMeta = { parentUuid: 'toolu_child' };
  for (const projected of [false, true]) {
    const reopened = open(projected);
    reopened.show({ running: true });
    await reopened.history(reopened.version);
    assert.equal(cards().length, 1);
    const card = cards()[0];
    assert.deepEqual([card.id, card.title, card.expanded, !!card.running], [cardId, '1/4 · 补齐卡片', true, false]);
    assert.deepEqual(card.todos.map(step => step.status), ['completed', 'in_progress', 'pending', 'pending']);
    assert.ok(lastView.messages.findIndex(r => r.id === cardId) < lastView.messages.findIndex(r => r.id === 'answer'));
    assert.ok(!lastView.messages.some(r => r.title === 'Plan updated'));
  }
  history = [history[0]];
  const live = open(false);
  t.after(() => clearTimeout(live.timer));
  await live.history(live.version);
  push(live, 1);
  assert.equal(cards()[0].title, '1/4 · 补齐卡片');
  history.push(plan(0));
  await live.history(live.version);
  assert.deepEqual(cards().map(card => card.id), [cardId]);
  live.push('maker:event', { event: { type: 'status', data: { isRunning: false } } });
  live.push('maker:event', { event: { type: 'done', source: 'codex',
    data: { raw: { id: 'turn', status: 'completed' }, plan: input(4).plan } } });
  assert.equal(cards()[0].title, '4/4 · 回看历史');
  assert.ok(cards()[0].todos.every(step => step.status === 'completed'));

  const write = (id, done, second) => row(id, 'tool_use', { toolName: 'TodoWrite',
    input: { todos: input(done).plan.map(({step, status}) => ({content: step, status})) } }, second, id);
  history = [history[0], write('first-write', 0, 2), write('next-write', 1, 3),
    row('next-turn', 'user', '按新计划执行', 4), write('new-write', 0, 5)];
  const claude = open(true);
  await claude.history(claude.version);
  assert.deepEqual(cards().map(card => card.title), ['1/4 · 补齐卡片', '0/4 · 核对清单']);
});

test('ACP Agent history stays in ordinary work even with Claude-shaped result text', async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace, taskPage} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#acp-agent');
  let view;
  const ws = new Workspace(v => { view = v; });
  const messages = taskPage([
    {id:'r', role:'tool_result', toolUseId:'call', content:'<tool_use_error>example</tool_use_error>'},
    {id:'a', role:'tool_use', toolUseId:'call', content:JSON.stringify({toolName:'Agent', acpKind:'think'})},
    {id:'ask', role:'user', content:'Inspect report'},
  ].map(row => ({...row, sessionId:'task', clientId:row.id})), 'task');
  assert.equal(messages.find(row => row.id === 'a').agentCall, undefined);
  ws.show({device:'host', task:'task', messages});
  assert.ok(!view.messages.some(row => row.role === 'subagent'));
  assert.ok(view.messages.some(row => row.searchChildren?.some(child => child.id === 'r' && child.title.includes('example'))));
});

test('an explicit success keeps error-like output from showing its step as failed', async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace,taskPage} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#explicit-success');
  const tagged = '<tool_use_error>example</tool_use_error>';
  const call = (id, toolName, input, key = id) => ({ id, role:'tool_use', toolUseId:key, content:JSON.stringify({ toolUseId:key, toolName, input }) });
  const command = (id, key) => call(id, 'exec', { command:'check '+id }, key);
  const read = (id, key) => call(id, 'Read', { file_path:'/'+id }, key);
  const result = (id, key, content, isError) => ({ id, role:'tool_result', toolUseId:key, content,
    ...(isError === undefined ? {} : { agentMeta:{ toolResultIsError:isError } }) });
  const statuses = (rows, running = false) => {
    let view;
    const ws = new Workspace(value => { view = value; });
    const all = [{ id:'ask', role:'user', content:'Start' }, ...rows, ...(running ? [] : [{ id:'final', role:'assistant', content:'All done' }])];
    ws.show({ device:'host', task:'task', running, messages:taskPage(all.map((row, index) => ({ ...row, clientId:'c-'+row.id, sessionId:'task',
      createdAt:new Date(1700000000000 + index * 1000).toISOString() })).reverse(), 'task') });
    for (const opened of [1, 2]) {
      for (const row of view.messages.filter(item => item.role === 'work' && !item.expanded)) ws.toggleWork(row.id);
    }
    return Object.fromEntries(view.messages.filter(row => row.workStep || row.role === 'subagent').map(row => [row.id, row.status]));
  };
  const unmarked = rows => rows.map(({ agentMeta, ...row }) => row);

  for (const running of [false, true]) {
    for (const step of [command, read]) {
      for (const text of ['error', '错误：', '无法访问', 'Error: sample\nmore output']) {
        assert.deepEqual(statuses([step('a'), result('r', 'a', text, false)], running), { a:'done' });
        for (const mark of [true, undefined]) {
          assert.deepEqual(statuses([step('a'), result('r', 'a', text, mark)], running), { a:'error' });
        }
      }
      for (const mark of [true, false, undefined]) {
        assert.deepEqual(statuses([step('a'), result('r', 'a', tagged, mark)], running), { a:'error' });
        assert.deepEqual(statuses([step('a'), result('r', 'a', 'ok', mark)], running), { a:'done' });
      }
      assert.deepEqual(statuses([step('a'), result('r', 'a', JSON.stringify({ isError:true, content:'error' }), false)], running), { a:'error' });
      const parallel = [step('a'), step('b'), result('ra', 'a', 'error', false)];
      assert.equal(statuses(parallel, running).a, 'done');
      assert.equal(statuses([...parallel, result('rb', 'b', 'error', true)], running).b, 'error');
      assert.equal(statuses([...parallel, result('rb', 'b', 'error', true)], running).a, 'done');
    }
    const borrowed = mark => statuses([read('a'), read('b'), result('ra', 'a', 'error', mark)], running);
    assert.deepEqual(borrowed(false), { a:'done', b:'done' });
    assert.deepEqual(borrowed(true), { a:'error', b:'error' });
    assert.deepEqual(borrowed(undefined), { a:'error', b:'error' });
    assert.deepEqual(statuses([read('a'), read('b'), result('r1', 'a', 'error', false), result('r2', 'a', 'error', true)], running),
      { a:'error', b:'done' });
    const hidden = content => statuses([call('a', 'send_to_lead', { message:'example' }), result('r1', 'a', content, false),
      result('r2', 'a', JSON.stringify({ text:'{"ok":true}' }), false)], running);
    assert.deepEqual(hidden(JSON.stringify({ isError:true, content:'error' })), { a:'error' });
    assert.deepEqual(hidden('error'), { a:'done' });
    const withoutId = mark => statuses([command('a', undefined), result('r', undefined, 'error', mark)].map(({ toolUseId, ...row }) =>
      row.role === 'tool_use' ? { ...row, content:JSON.stringify({ toolName:'exec', input:{ command:'check' } }) } : row), running);
    assert.deepEqual(withoutId(false), { a:'done' });
    assert.deepEqual(withoutId(true), { a:'error' });

    const marks = [true, false, undefined], texts = ['ok', 'error', tagged];
    for (const mark1 of marks) for (const mark2 of marks) for (const text1 of texts) for (const text2 of texts) {
      for (const order of [['a', 'r1', 'b', 'r2'], ['a', 'b', 'r1', 'r2']]) {
        const byId = { a:command('a', 'same'), b:command('b', 'same'), r1:result('r1', 'same', text1, mark1), r2:result('r2', 'same', text2, mark2) };
        const rows = order.map(id => byId[id]);
        const before = statuses(unmarked(rows), running), after = statuses(rows, running);
        const relabeled = mark1 === false && mark2 === false && text2 === 'error';
        assert.deepEqual(after, relabeled ? { a:'done', b:'done' } : before);
      }
    }
  }

  const agent = (id, key) => call(id, 'Agent', { description:'Check '+id }, key);
  for (const mark of [true, false, undefined]) {
    assert.deepEqual(statuses([agent('a'), result('r', 'a', 'error', mark)]), { 'agent:a':'completed' });
    assert.deepEqual(statuses([agent('a'), result('r', 'a', tagged, mark)]), { 'agent:a':'failed' });
    assert.deepEqual(statuses([result('r', 'missing', 'error', mark)]), { r:'done' });
  }
});

test('expanded history shows reported success and failure after refresh and reopen', async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace,TaskTimeline} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#explicit-success-range');
  const failure = text => '<tool_use_error>'+text+'</tool_use_error>';
  const cases = ['error', '错误：', '无法打开'].flatMap(text => [
    [text, false, 'done'], [failure(text), true, 'error'], [text, undefined, 'error'], [failure(text), undefined, 'error'],
  ]);
  const at = second => new Date(1767225600000 + second * 1000).toISOString();
  const details = cases.flatMap(([text, mark], index) => {
    const saved = { sessionId:'task', toolUseId:'call-'+index };
    return [{ ...saved, id:'use-'+index, clientId:'c-use-'+index, role:'tool_use', createdAt:at(index * 2),
      content:{ toolUseId:saved.toolUseId, toolName:'exec', input:{ command:'check '+index } } },
    { ...saved, id:'result-'+index, clientId:'c-result-'+index, role:'tool_result', createdAt:at(index * 2 + 1), content:text,
      ...(mark === undefined ? {} : { agentMeta:{ toolResultIsError:mark } }) }];
  });
  const expected = Object.fromEntries(cases.map(([, , status], index) => ['use-'+index, status]));
  const open = async () => {
    let view, revision = 'one';
    const ws = new Workspace(value => { view = value; });
    ws.openWork.clear(); ws.session = { id:'account' }; ws.cache = { write:async () => {} };
    ws.invoke = async channel => ({
      'local-db:messages:view':{ version:1, nextCursor:null, hasMore:false, items:[{ type:'work', key:'range', summary:{ key:'range',
        anchorClientId:details[0].clientId, firstMessageId:details[0].id, lastMessageId:details.at(-1).id, startedAtMs:1767225600000,
        endedAtMs:1767225660000, isStreaming:false, messageCount:details.length, toolCount:cases.length, revision } }] },
      'local-db:messages:work-details':{ version:1, messages:structuredClone(details), nextCursor:null, hasMore:false },
    })[channel];
    ws.show({ device:'host', task:'task' });
    ws.timeline = new TaskTimeline(ws, ws.version, 'task');
    await ws.history(ws.version);
    const toggle = async () => {
      ws.toggleWork(view.messages.find(row => row.role === 'work').id);
      await new Promise(resolve => setImmediate(resolve));
    };
    const steps = () => Object.fromEntries(view.messages.filter(row => row.workStep).map(row => [row.id, row.status]));
    await toggle();
    assert.deepEqual(steps(), expected);
    revision = 'two';
    await ws.timeline.read(false, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(steps(), expected);
    await toggle();
    assert.deepEqual(steps(), {});
    await toggle();
    assert.deepEqual(steps(), expected);
  };
  await open();
  await open();
});

test('open nested Agent history without exposing sibling logs or repeating the paired result', async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace,taskPage,TaskTimeline} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#agent-scope');
  let view;
  const ws = new Workspace(v => { view = v; });
  const rows = (items) => taskPage(items.map(([id,role,content,toolUseId,parentUuid],i) => ({
    id, clientId:id, sessionId:'task', role, content, toolUseId, agentMeta:{parentUuid}, createdAt:new Date(100000+i*1000).toISOString()
  })).reverse(),'task');
  const root = rows([['ask','user','Start'],['a','tool_use',{toolName:'Agent',input:{description:'Check docs'}},'tool-a'],
    ['sibling','tool_use',{toolName:'Agent',input:{description:'Check UI'}},'tool-b'],['r','tool_result','Verified','tool-a'],
    ['final','assistant','All done']]);
  const logs = rows([['step','thinking','Look up references',null,'tool-a'],['child','tool_use',{toolName:'Agent',input:{description:'Inspect index'}},'tool-c','tool-a'],
    ['inner','assistant','Found it',null,'tool-c'],['orphan','assistant','Independent trace',null,'outside']]);
  const marker = {id:'deferred',role:'thinking',title:'range',rangeKey:'range-a',agentRange:true,parentTool:'tool-a',rangeRows:logs.slice(0,3),rangeReady:true};
  ws.show({device:'host',task:'task',messages:[...root.slice(0,2),marker,...root.slice(2),logs[3]]});
  assert.ok(view.messages.some(r => r.role==='subagent' && r.title==='Check docs'));
  assert.ok(view.messages.some(r => r.id==='orphan'));
  assert.ok(!view.messages.some(r => r.id==='inner' || r.id==='r'));
  ws.toggleWork('agent:a');
  assert.deepEqual(view.messages.find(r=>r.id==='agent:a').rangeKeys,['range-a']);
  assert.ok(view.messages.some(r => r.id==='step'));
  assert.equal(view.messages.filter(r => r.title==='Verified').length,1);
  assert.ok(!view.messages.some(r=>r.id==='inner'));
  ws.toggleWork('agent:child');
  assert.equal(view.messages.filter(r=>r.id==='inner').length,1);
  assert.equal(view.messages.find(r=>r.id==='agent:sibling').expanded,false);
  ws.toggleWork('agent:a');
  assert.ok(!view.messages.some(r=>r.id==='inner' || r.id==='step' || r.id==='r'));

  const legacy=rows([['old','tool_use',{toolName:'Agent',input:{description:'Old task'}}],['old-result','tool_result',{content:'Old result'}]]);
  ws.show({messages:legacy});ws.toggleWork('agent:old');
  assert.equal(view.messages.filter(r=>r.role==='agent-result' && r.title==='Old result').length,1);

  const hostRow = (id,role,content,key,parent) => ({id,clientId:id,sessionId:'task',role,content,toolUseId:key,
    agentMeta:{parentUuid:parent},createdAt:'2026-01-01T00:00:00Z'});
  const header=hostRow('parent','tool_use',{toolName:'Agent',input:{description:'Lazy children'}},'host-agent');
  const log=hostRow('child-output','assistant','Only in child range',undefined,'host-agent');
  const summary={key:'subagent-work-parent',parentToolUseId:'host-agent',anchorClientId:'parent',model:'child-model',
    firstMessageId:log.id,lastMessageId:log.id,startedAtMs:1000,endedAtMs:2000,isStreaming:false,messageCount:1,toolCount:0,revision:'one'};
  const requested=[];
  ws.openWork.clear();ws.session={id:'account'};ws.cache={write:async()=>{}};
  ws.invoke=async(channel,args)=>{
    if (channel==='local-db:messages:view') return {version:1,items:[{type:'messages',key:'parent',messages:[header],deferred:summary}],nextCursor:null,hasMore:false};
    if (channel==='local-db:messages:view-intent') return;
    assert.equal(channel,'local-db:messages:work-details');
    requested.push(args[1].parentToolUseId);
    return {version:1,messages:[log],nextCursor:null,hasMore:false};
  };
  ws.timeline=new TaskTimeline(ws,ws.version,'task');
  await ws.history(ws.version);
  assert.deepEqual(requested,[]);
  assert.equal(view.messages.find(r=>r.id==='agent:parent').detail,'child-model');
  ws.toggleWork('agent:parent');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(requested,['host-agent']);
  assert.equal(view.messages.filter(r=>r.id===log.id).length,1);
  ws.toggleWork('agent:parent');
  assert.ok(!view.messages.some(r=>r.id===log.id));
});

test('finished work details stay ready when the Host tracks content revisions separately', async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace,TaskTimeline} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#content-revision');
  let view;
  const ws = new Workspace(v => { view = v; });
  const at = n => new Date(1700000000000+n*1000).toISOString();
  const detail = { id:'step', clientId:'step', sessionId:'task', role:'thinking', content:{ text:'Read files', durationMs:100 }, createdAt:at(2) };
  const summary = { key:'work-step', anchorClientId:'step', firstMessageId:'step', lastMessageId:'step',
    startedAtMs:Date.parse(at(2)), endedAtMs:Date.parse(at(2)), isStreaming:false, messageCount:1, toolCount:0,
    revision:'step:1:hash:reader-epoch', contentRevision:'stable-content-revision' };
  let detailReads = 0;
  ws.openWork.clear(); ws.session={id:'account'}; ws.cache={write:async()=>{}};
  ws.invoke = async (channel, args) => {
    if (channel === 'local-db:messages:view') return { version:1, items:[{ type:'work', key:'work-step', summary }], nextCursor:null, hasMore:false };
    if (channel === 'local-db:messages:view-intent') return;
    assert.equal(channel, 'local-db:messages:work-details');
    detailReads += 1;
    return { version:1, messages:[detail], nextCursor:null, hasMore:false };
  };
  ws.show({ device:'host', task:'task' });
  ws.timeline = new TaskTimeline(ws, ws.version, 'task');
  await ws.history(ws.version);
  const workRow = () => view.messages.find(row => row.role === 'work' && row.rangeKeys?.includes('work-step'));
  ws.toggleWork(workRow().id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(detailReads, 1);
  assert.equal(workRow().pendingDetails, false);
  assert.equal(workRow().detailError, false);
});

test('scope goal limits, worker choices, title suggestions and PR changes to the open task',async t => {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const {Workspace} = await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#task-menu-controls');
  const ws = new Workspace(()=>{}), calls=[];
  ws.session={id:'account'};ws.taskRow={id:'t',workingDir:'/project',workspaceKind:'project',status:'active'};
  ws.show({device:'h',task:'t',linked:true,taskTools:true,agent:'codex',model:'lead-model'});
  let goal=null, pendingTitle, rolesSupported=true;
  const ref={id:'p',sessionId:'t',owner:'sample',repo:'project',prNumber:2};
  ws.invoke=async(channel,args)=>{
    calls.push([channel,args]);
    if (channel==='maker:goal:get-status') return goal;
    if (channel==='maker:goal:set') {goal={objective:args[0].objective,status:'active',turnsUsed:4,tokensUsed:26,...args[0].limits};return;}
    if (channel==='maker:regenerate-title') return new Promise(resolve=>{pendingTitle=resolve;});
    if (channel==='git-context:pr-refs:manage') return [ref,{...ref,id:'foreign',sessionId:'other'}];
    if (channel==='maker:get-capabilities') return {supportsOrcaWorkerPermissionMode:true};
    if (channel==='maker:plugins:get-state') return {effectiveEnabled:true};
    if (channel==='maker:orca:execution-devices') return {devices:[]};
    if (channel==='maker:list-available-agents') return ['pi','codex'];
    if (channel==='maker:worker-roles:get') {
      if (!rolesSupported) throw Object.assign(new Error(),{code:'CHANNEL_NOT_ALLOWED'});
      return {roles:[{role:'tester',task:'Review A'}]};
    }
    if (channel==='maker:session:enable-orca') return {};
    if (channel==='local-db:sessions:get') return ws.taskRow;
    assert.fail(channel);
  };
  ws.readOptions=async()=>[{id:'choice',title:'Worker model',provider:'p1',model:'m1'}];
  const actions=ws.taskActions();
  await actions.goal('set','First');
  assert.ok(!('limits' in calls.find(([ch])=>ch==='maker:goal:set')[1][0]));
  goal=null;
  const limits={maxTurns:20,budgetTokens:null,noProgressLimit:2};
  const active=await actions.goal('set','Second',limits);
  assert.deepEqual([active.turns,active.maxTurns,active.tokens],[4,20,26]);
  assert.deepEqual(calls.filter(([ch])=>ch==='maker:goal:set').at(-1)[1],[{sessionId:'t',objective:'Second',limits}]);
  rolesSupported=false;
  assert.equal((await actions.collaboration()).custom,false);
  await assert.rejects(actions.changeCollaboration('codex','auto',false,{role:'custom',prompt:'',model:''}));
  rolesSupported=true;
  await actions.workerModels('pi');
  const form={role:'QA',prompt:' Verify this case ',model:'choice'};
  await assert.rejects(actions.changeCollaboration('codex','auto',false,form));
  await actions.changeCollaboration('pi','auto',false,form);
  const options=calls.find(([ch])=>ch==='maker:session:enable-orca')[1][1];
  assert.deepEqual([options.role,options.delegateTask,options.model,options.providerId,options.fast,ws.state.model],['QA','Verify this case','m1','p1',false,'lead-model']);
  const links=await actions.prLinks();
  assert.deepEqual(links.rows.map(r=>r.id),['p']);
  await assert.rejects(actions.prLinks('remove','foreign'));
  await assert.rejects(actions.prLinks('add','https://example.com/'));
  for (const [action,value] of [['add','https://github.com/sample/project/pull/2'],['remove','p'],['restore','p']]) await actions.prLinks(action,value);
  assert.deepEqual(calls.filter(([ch])=>ch==='git-context:pr-refs:manage').map(([,args])=>args[0].action),['list','add','remove','restore']);
  ws.taskRow={...ws.taskRow,source:'review'};
  assert.equal((await ws.taskActions().prLinks()).writable,false);
  await assert.rejects(ws.taskActions().prLinks('add','https://github.com/sample/project/pull/3'));
  const proposal=actions.suggestTitle();
  pendingTitle({title:' Suggested '}); assert.equal(await proposal,'Suggested');
  assert.ok(!calls.some(([ch])=>ch==='local-db:sessions:patch-meta'));
  const late=actions.suggestTitle();ws.version++;pendingTitle({title:'Late'});await assert.rejects(late);
});

test('replace an annotated image in a full draft and retain its original across retry',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace,messageMedia}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#ink-draft');
  const ws=new Workspace(()=>{});ws.session={id:'owner'};ws.ready=true;
  let persisted;ws.cache={write:async(_key,v)=>{persisted=structuredClone(v);}};
  const original={id:'original',path:'object:original',name:'source.png',mimeType:'image/png',category:'image'};
  ws.show({device:'host',task:'task',linked:true,draft:'unsent',attachments:Array.from({length:20},(_,i)=>i===7?original:{...original,id:'file-'+i})});
  const meta={name:'source.png',path:original.path,mimeType:'image/png',strokes:[{points:[{x:0.1,y:0.2}]}]};
  const prepared={uri:'file:///private/render.png',name:'source-annotated.png',annotation:meta,annotated:true,dispose:async()=>{}};
  ws.native={uploadFile:async()=>{throw Error('offline');}};
  await assert.rejects(ws.addPicture(prepared,original.id),/offline/);
  assert.deepEqual(ws.state.attachments[7],original);
  assert.equal(ws.state.pendingUploads.length,0);
  ws.native.uploadFile=async()=>({...original,id:'updated',path:'object:updated'});
  assert.equal(await ws.addPicture(prepared,original.id),true);
  assert.equal(ws.state.attachments.length,20);
  assert.deepEqual(persisted[7].annotation,meta);
  assert.equal(persisted[7].id,'updated');
  const sent = messageMedia([persisted[7]]).images[0];
  assert.equal(sent.url,'object:updated'); assert.equal(sent.annotated,true);
  assert.ok(!JSON.stringify(sent).includes('object:original')); assert.ok(!('annotation' in sent));
  assert.equal(ws.state.draft,'unsent');
  await assert.rejects(ws.addPicture(prepared,'missing'));
});

async function queueMoveWorkspace(t,ids,move) {
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#queue-move');
  const ws=new Workspace(()=>{});ws.session={id:'account'};ws.taskRow={id:'t',workingDir:'/project'};
  ws.show({account:'account',device:'h',task:'t',taskTools:true,linked:true,agent:'codex'});
  const projection=()=>({pendingQueue:ids.map(clientId=>({clientId,text:clientId}))});
  ws.push('maker:input:projection',projection());
  ws.client={invoke:async (_host,{channel,args})=>{
    if (channel==='maker:input:move') return move(args);
    assert.equal(channel,'maker:input:get-projection');
    return {ok:true,result:projection()};
  }};
  return ws;
}

test('queue move down uses the insertion slot after the neighbour even on index-only hosts',async t=>{
  const ids=['a','b','c'];
  const ws=await queueMoveWorkspace(t,ids,([,id,index,anchor])=>{
    const from=ids.indexOf(id);
    ids.splice(from,1);
    ids.splice(index>from?index-1:index,0,id);
    assert.deepEqual(ids,['b','a','c']);
    assert.deepEqual(anchor,{afterClientId:'b'});
    return {ok:true};
  });
  await ws.taskActions().moveQueue('a','down');
  assert.deepEqual(ws.state.queue.map(r=>r.id),['b','a','c']);
});

test('queue move up names the neighbour even when an earlier message leaves',async t=>{
  const ids=['a','b','c'];
  const ws=await queueMoveWorkspace(t,ids,args=>{
    assert.deepEqual(args,['t','c',1,{beforeClientId:'b'}]);
    ids.splice(ids.indexOf(args[1]),1);
    ids.splice(ids.indexOf(args[3].beforeClientId),0,args[1]);
    return {ok:true};
  });
  ids.shift();
  await ws.taskActions().moveQueue('c','up');
  assert.deepEqual(ws.state.queue.map(r=>r.id),['c','b']);
});

test('queue move refreshes a stale neighbour and still surfaces unrelated preconditions',async t=>{
  const ids=['a','b','c'];
  let reason='QUEUE_MOVE_ANCHOR_STALE';
  const ws=await queueMoveWorkspace(t,ids,()=>({ok:false,error:{code:'IPC_ERROR',message:'[PRECONDITION_FAILED] '+reason}}));
  ids.splice(1,1);
  await ws.taskActions().moveQueue('a','down');
  assert.deepEqual(ws.state.queue.map(r=>r.id),['a','c']);
  reason='REMOTE_OPTIMISTIC_INPUT_CLEARED';
  await assert.rejects(ws.taskActions().moveQueue('a','down'),{code:'PRECONDITION_FAILED'});
});

async function respondingWorkspace(t) {
  globalThis.harmonyPorts = {}; t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#queue-move');
  const ws = new Workspace(() => {});
  const host = { queue: [], paused: false, cards: [], accepted: new Set(), running: false, calls: [], held: new Map() };
  const count = channel => host.calls.filter(call => call.channel === channel).length;
  const hold = channel => {
    const gate = {};
    gate.entered = new Promise(resolve => { gate.enter = resolve; });
    gate.reply = new Promise((resolve, reject) => { gate.release = resolve; gate.fail = code => reject(Object.assign(new Error(code), { code })); });
    host.held.set(channel, gate);
    return gate;
  };
  const replies = {
    'local-db:sessions:get': ([id]) => ({ id, status: 'active', agentKind: 'codex', workingDir: '/project' }),
    'local-db:messages:list': () => [],
    'maker:list-active': ([, ...rest]) => ({ sessions: host.running && !rest.length ? [{ sessionId: 't', isTurnRunning: true }] : [] }),
    'maker:get-pending-interactions': () => host.cards,
    'maker:resolve-interaction': ([id]) => {
      const accepted = host.cards.some(card => card.request.requestId === id);
      host.cards = host.cards.filter(card => card.request.requestId !== id);
      return { accepted };
    },
    'maker:input:get-projection': ([, options]) => ({ inputDeliveryVersion: 1, pendingQueue: host.queue, queuePaused: host.paused,
      deliveryReceipts: (options?.deliveryClientIds || []).map(clientId => ({ clientId, state: host.accepted.has(clientId) ? 'accepted' : 'unknown' })) }),
    'maker:input:enqueue': ([, item]) => { host.accepted.add(item.clientId); host.last = item; return {}; },
    'maker:input:stop': () => { host.paused = !!host.last; host.queue = host.last ? [host.last] : []; return {}; },
    'maker:input:resume': () => { host.paused = false; host.queue = []; return {}; },
    'maker:input:remove': ([, id]) => { host.queue = host.queue.filter(item => item.clientId !== id); return {}; },
  };
  ws.session = { id: 'account' };
  const saved = new Map();
  ws.cache = { read: async key => saved.get(JSON.stringify(key)) ?? null, write: async (key, value) => { saved.set(JSON.stringify(key), value); } };
  ws.client = { invoke: async (_peer, { channel, args }) => {
    host.calls.push({ channel, args });
    const gate = host.held.get(channel);
    if (gate) { host.held.delete(channel); gate.enter(); await gate.reply; }
    return { ok: true, result: replies[channel]?.(args) ?? {} };
  } };
  ws.resetTask();
  ws.taskRow = { id: 't', workingDir: '/project' };
  ws.ready = true;
  ws.show({ account: 'account', device: 'h', devices: [{ id: 'h' }], task: 't', taskTools: true, linked: true, agent: 'codex' });
  t.after(() => { ws.version++; ws.resetTask(); clearTimeout(ws.timer); });
  return { ws, host, hold, count };
}
const runningEvent = (ws, isRunning) => ws.push('maker:event', { sessionId: 't', event: { type: 'status', data: { isRunning } } });

for (const stage of ['local-db:sessions:get', 'maker:input:enqueue']) {
  test('Stop is offered while a message is still at ' + stage + ' and only halts that message once it arrives', async t => {
    const { ws, host, hold, count } = await respondingWorkspace(t);
    const gate = hold(stage);
    const sending = ws.send('first');
    assert.equal(ws.state.stoppable, true);
    await gate.entered;
    const stopped = ws.control(false);
    assert.deepEqual([ws.state.stopping, ws.state.stoppable, count('maker:input:stop')], [true, false, 0]);
    gate.release();
    await Promise.all([sending, stopped]);
    assert.deepEqual(host.calls.filter(call => call.channel === 'maker:input:stop').map(call => call.args),
      [['t', { keepQueue: true, pauseQueue: true }]]);
    assert.ok(host.calls.findIndex(call => call.channel === 'maker:input:stop') > host.calls.findIndex(call => call.channel === 'maker:input:enqueue'));
    assert.deepEqual([ws.state.stopping, ws.state.stoppable, ws.state.paused], [false, false, true]);
    assert.equal(ws.state.queue[0].title, 'first');
    await ws.control(true);
    await ws.send('second');
    assert.equal(count('maker:input:stop'), 1);
    assert.equal(ws.state.stoppable, true);
    runningEvent(ws, true);
    runningEvent(ws, false);
    assert.equal(ws.state.stoppable, false);
  });
}

test('a message sent after Stop was pressed is not halted by it', async t => {
  const { ws, hold, count } = await respondingWorkspace(t);
  runningEvent(ws, true);
  const stop = hold('maker:input:stop');
  const stopped = ws.control(false);
  await stop.entered;
  const enqueue = hold('maker:input:enqueue');
  const sending = ws.send('newer');
  assert.deepEqual([ws.state.stopping, ws.state.stoppable], [false, true]);
  await enqueue.entered;
  stop.release();
  await stopped;
  enqueue.release();
  await sending;
  assert.equal(count('maker:input:stop'), 1);
});

test('a Stop pressed while Resume is still travelling is sent again once the computer accepts the resume', async t => {
  const { ws, host, hold, count } = await respondingWorkspace(t);
  host.paused = true;
  const resume = hold('maker:input:resume');
  const resuming = ws.control(true);
  await resume.entered;
  const stopped = ws.control(false);
  await Promise.resolve();
  assert.equal(count('maker:input:stop'), 1);
  resume.release();
  await Promise.all([resuming, stopped]);
  assert.equal(count('maker:input:stop'), 2);
  assert.ok(host.calls.findLastIndex(call => call.channel === 'maker:input:stop') > host.calls.findIndex(call => call.channel === 'maker:input:resume'));
});

test('a late answer to an older Resume does not clear a newer pending Resume', async t => {
  const { ws } = await respondingWorkspace(t);
  const older = ws.taskStop.resume();
  const newer = ws.taskStop.resume();
  ws.taskStop.resumed(older, false);
  assert.equal(ws.taskStop.resuming, newer.message);
  ws.taskStop.resumed(newer, true);
  assert.equal(ws.taskStop.resuming, undefined);
});

test('an older paused queue projection does not undo a Resume that is still travelling', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  const resume = hold('maker:input:resume');
  const resuming = ws.control(true);
  await resume.entered;
  ws.push('maker:input:projection', { sessionId: 't', pendingQueue: [{ clientId: 'q1', text: 'waiting' }], queuePaused: true });
  assert.deepEqual([ws.state.paused, ws.state.stoppable], [false, true]);
  resume.release();
  await resuming;
});

test('a Resume the computer accepted is not reported as failed when the follow-up read fails', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  const read = hold('maker:input:get-projection');
  const resuming = ws.control(true);
  await read.entered;
  read.fail('INVOKE_TIMEOUT');
  await resuming;
});

test('a follow-up that is not sent leaves the waiting Stop visible', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  const gate = hold('maker:input:enqueue');
  const sending = ws.send('first');
  await gate.entered;
  const stopped = ws.control(false);
  assert.equal(ws.state.stopping, true);
  const second = ws.taskStop.begin();
  assert.equal(ws.state.stopping, false);
  ws.taskStop.finish(second);
  assert.equal(ws.state.stopping, true);
  gate.release();
  await Promise.all([sending, stopped]);
});

test('Stop stays offered while a Resume is still travelling after the earlier turn ends', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  runningEvent(ws, true);
  const resume = hold('maker:input:resume');
  const resuming = ws.control(true);
  await resume.entered;
  runningEvent(ws, false);
  assert.equal(ws.state.stoppable, true);
  resume.release();
  await resuming;
});

test('a Resume that is not accepted does not send Stop again', async t => {
  const { ws, hold, count } = await respondingWorkspace(t);
  const resume = hold('maker:input:resume');
  const resuming = ws.control(true);
  await resume.entered;
  const stopped = ws.control(false);
  await Promise.resolve();
  resume.fail('INVOKE_TIMEOUT');
  await assert.rejects(resuming);
  await stopped;
  assert.equal(count('maker:input:stop'), 1);
});

test('Retry hides the error and offers Stop at once, and an undelivered Retry brings the error back', async t => {
  const { ws, hold, count } = await respondingWorkspace(t);
  const failure = { pendingQueue: [], queuePaused: false, error: 'Upstream timeout', errorReason: 'stream_interrupted', errorRetryText: 'again' };
  ws.push('maker:input:projection', { sessionId: 't', ...failure });
  const shown = () => [ws.state.taskError?.rawError, ws.state.stoppable];
  assert.deepEqual(shown(), ['Upstream timeout', false]);
  const lost = hold('maker:input:retry-last-error');
  const failed = ws.retryTaskError();
  assert.deepEqual(shown(), [undefined, true]);
  await lost.entered;
  ws.push('maker:input:projection', { sessionId: 't', ...failure });
  assert.deepEqual(shown(), [undefined, true]);
  lost.fail('INVOKE_TIMEOUT');
  await assert.rejects(failed);
  assert.deepEqual(shown(), ['Upstream timeout', false]);
  await ws.retryTaskError();
  assert.deepEqual(shown(), [undefined, true]);
  assert.equal(count('maker:input:retry-last-error'), 2);
});

test('plan mode, permission and goal change before the computer answers and return when it refuses', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  const shown = () => [ws.state.planEnabled, ws.state.choosingPermission, ws.state.goalStatus];
  ws.show({ goalTitle: 'Ship it', goalStatus: 'active', permission: 'ask' });
  ws.preferenceList = { v: ws.version, kind: 'permission', options: [{ id: 'auto', title: 'auto' }], draft: ws.newDraft, task: 't', agent: 'codex' };
  const attempts = [
    ['maker:get-capabilities', () => ws.taskActions().plan(true), [true, undefined, 'active']],
    ['maker:set-permission-mode', () => ws.applyPreference('permission', 'auto'), [false, 'auto', 'active']],
    ['maker:goal:pause', () => ws.taskActions().goal('pause', ''), [false, undefined, 'paused']],
  ];
  for (const [channel, change, expected] of attempts) {
    const gate = hold(channel);
    const changing = change();
    await gate.entered;
    assert.deepEqual(shown(), expected);
    gate.fail('INVOKE_TIMEOUT');
    await assert.rejects(changing);
    assert.deepEqual(shown(), [false, undefined, 'active']);
  }
});

test('an undelivered Stop brings the button back with a reason and a delivered one ends with the turn', async t => {
  const { ws, hold } = await respondingWorkspace(t);
  runningEvent(ws, true);
  const lost = hold('maker:input:stop');
  const failed = ws.control(false);
  assert.deepEqual([ws.state.stopping, ws.state.stoppable], [true, false]);
  lost.fail('INVOKE_TIMEOUT');
  await assert.rejects(failed, /停止没有送到/);
  assert.deepEqual([ws.state.stopping, ws.state.stoppable], [false, true]);
  await ws.control(false);
  assert.equal(ws.state.stopping, true);
  runningEvent(ws, false);
  assert.deepEqual([ws.state.stopping, ws.state.stoppable], [false, false]);
});

test('Stop pressed before a dropped connection still reaches the message it was meant for', async t => {
  const { ws, host, hold, count } = await respondingWorkspace(t);
  const gate = hold('maker:input:enqueue');
  const sending = ws.send('first');
  await gate.entered;
  const stopped = ws.control(false);
  ws.peerClosed('h', 'transport-timeout');
  assert.deepEqual([ws.state.stopping, ws.state.stoppable], [false, false]);
  gate.release();
  await assert.rejects(sending);
  assert.equal(count('maker:input:stop'), 0);
  ws.show({ linked: true });
  await ws.attachTask(ws.version);
  await stopped;
  assert.equal(count('maker:input:stop'), 1);
  assert.equal(host.paused, true);
});

test('resume, queue removal and approvals answer at once, then follow the computer', async t => {
  const { ws, host, hold, count } = await respondingWorkspace(t);
  const project = () => ws.push('maker:input:projection', { pendingQueue: host.queue, queuePaused: host.paused });
  host.queue = ['a', 'b'].map(clientId => ({ clientId, text: clientId })); host.paused = true;
  project();
  const resume = hold('maker:input:resume');
  const resumed = ws.control(true);
  assert.deepEqual([ws.state.paused, ws.state.stoppable], [false, true]);
  resume.fail('INVOKE_TIMEOUT');
  await assert.rejects(resumed, /INVOKE_TIMEOUT/);
  assert.deepEqual([ws.state.paused, ws.state.stoppable], [true, false]);

  const ids = () => ws.state.queue.map(row => row.id);
  let removal = hold('maker:input:remove');
  let removed = ws.taskActions().moveQueue('a', 'remove');
  assert.deepEqual(ids(), ['b']);
  removal.fail('INVOKE_TIMEOUT');
  await assert.rejects(removed, /INVOKE_TIMEOUT/);
  assert.deepEqual(ids(), ['a', 'b']);
  removal = hold('maker:input:remove');
  removed = ws.taskActions().moveQueue('a', 'remove');
  host.queue = [host.queue[0]];
  project();
  assert.deepEqual(ids(), ['a']);
  removal.release();
  await removed;
  assert.deepEqual(ids(), []);

  const risky = { request: { requestId: 'risk', kind: 'permission', toolName: 'Bash', input: { command: 'git push --dry-run' } } };
  host.cards = [risky];
  await ws.refreshCards(ws.version);
  const key = ws.state.cards[0].approvalKey;
  await assert.rejects(ws.decide('risk', 'allow'), /重新确认/);
  assert.deepEqual([count('maker:resolve-interaction'), ws.state.cards.length], [0, 1]);
  let answer = hold('maker:resolve-interaction');
  let decided = ws.decide('risk', 'allow', key);
  assert.deepEqual(ws.state.cards, []);
  await answer.entered;
  answer.fail('INVOKE_TIMEOUT');
  await assert.rejects(decided, /INVOKE_TIMEOUT/);
  assert.equal(ws.state.cards[0].approvalKey, key);
  answer = hold('maker:resolve-interaction');
  decided = ws.decide('risk', 'allow', key);
  await answer.entered;
  host.cards = [];
  answer.release();
  await assert.rejects(decided, /已过期/);
  assert.deepEqual(ws.state.cards, []);
});

test('late replies for the previous task change nothing in the next one', async t => {
  const { ws, host, hold, count } = await respondingWorkspace(t);
  host.queue = [{ clientId: 'a', text: 'a' }];
  host.cards = [{ request: { requestId: 'p', kind: 'permission', toolName: 'Read', input: {} } }];
  ws.push('maker:input:projection', { pendingQueue: host.queue });
  await ws.refreshCards(ws.version);
  const gates = ['maker:input:enqueue', 'maker:input:remove', 'maker:resolve-interaction'].map(hold);
  const late = [ws.send('first'), ws.taskActions().moveQueue('a', 'remove'), ws.decide('p', 'allow')];
  const outcomes = Promise.allSettled(late);
  await Promise.all(gates.map(gate => gate.entered));
  const stopped = ws.control(false);
  ws.state.tasks = [{ id: 'next' }];
  host.queue = [{ clientId: 'z', text: 'z' }]; host.cards = [];
  await ws.openTask('next');
  const shown = () => [ws.state.task, ws.state.stopping, ws.state.stoppable, ws.state.paused, ws.state.cards.length, ws.state.queue.map(row => row.id)];
  assert.deepEqual(shown(), ['next', false, false, false, 0, ['z']]);
  gates[0].release(); gates[1].fail('INVOKE_TIMEOUT'); gates[2].fail('INVOKE_TIMEOUT');
  assert.deepEqual((await outcomes).map(result => result.status), ['rejected', 'rejected', 'rejected']);
  await stopped;
  assert.deepEqual(shown(), ['next', false, false, false, 0, ['z']]);
  assert.equal(count('maker:input:stop'), 0);
});

test('a shared task guest can stop while sending and never sees a refused approval as accepted', async t => {
  const { ws: app, host, hold, count } = await respondingWorkspace(t);
  const guest = app.guestTasks;
  guest.active = { id: 'st', peer: 'shared-task:st:h', guest: true, client: app.client, task: 't', owner: 'account', epoch: app.authEpoch,
    agentKind: 'codex', questions: new Map() };
  const enqueue = hold('maker:input:enqueue');
  const sending = guest.send('first');
  await enqueue.entered;
  const stopped = guest.stop();
  assert.equal(app.state.guestStopping, true);
  enqueue.release();
  await Promise.all([sending, stopped]);
  assert.deepEqual(host.calls.map(call => call.channel).filter(channel => channel.startsWith('maker:input:')),
    ['maker:input:enqueue', 'maker:input:stop', 'maker:input:stop']);
  guest.changed(guest.active.peer, 'maker:done', { sessionId: 't' });
  assert.equal(app.state.guestStopping, false);
  clearTimeout(guest.refreshTimer);
  const lost = hold('maker:input:stop');
  const failed = guest.stop();
  lost.fail('INVOKE_TIMEOUT');
  await assert.rejects(failed, /停止没有送到/);
  assert.equal(app.state.guestStopping, false);

  host.cards = [{ request: { requestId: 'p', kind: 'permission', toolName: 'Read', input: {} } }];
  await guest.pendingApprovals();
  let answer = hold('maker:resolve-interaction');
  let decided = guest.resolveApproval('p', true);
  assert.deepEqual([guest.approvals(), await guest.pendingApprovals()], [[], []]);
  answer.fail('INVOKE_TIMEOUT');
  await assert.rejects(decided, /INVOKE_TIMEOUT/);
  assert.deepEqual(guest.approvals().map(card => card.id), ['p']);
  answer = hold('maker:resolve-interaction');
  decided = guest.resolveApproval('p', true);
  host.cards = [];
  answer.release();
  await assert.rejects(decided, /已过期/);
  assert.equal(count('maker:resolve-interaction'), 2);
});

test('quota wait keeps host resume time, only cancels on request and cannot overwrite a later error',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#quota-wait');
  const ws=new Workspace(()=>{});ws.session={id:'account'};ws.ready=true;
  ws.show({account:'account',device:'desk',task:'t',linked:true});
  const resumeAt=Date.now()+300000;
  const wait=()=>ws.push('maker:input:projection',{error:'limit',usageLimitWait:{resumeAt}});
  wait();
  assert.equal(ws.state.taskError.resumeAt,resumeAt);
  ws.invoke=async(ch,args)=>{assert.equal(ch,'maker:input:cancel-usage-limit-wait');assert.deepEqual(args,['t']);return {error:'limit'};};
  await ws.cancelUsageLimitWait();
  assert.equal(ws.state.taskError.resumeAt,undefined);
  assert.equal(ws.state.taskError.rawError,'limit');
  await assert.rejects(ws.cancelUsageLimitWait());
  wait();
  let reply;
  ws.invoke=()=>new Promise(resolve=>{reply=resolve;});
  const pending=ws.cancelUsageLimitWait();
  ws.push('maker:input:projection',{error:'new error',usageLimitWait:{resumeAt:Infinity}});
  reply({error:'old error'});
  await pending;
  assert.equal(ws.state.taskError.rawError,'new error');
  assert.equal(ws.state.taskError.resumeAt,undefined);
});

test('preserve queued attachments and the composer draft while respecting host locks and late projections',async t => {
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#queue-controls');
  const ws=new Workspace(()=>{});ws.session={id:'account'};ws.taskRow={id:'t',workingDir:'/project'};
  ws.show({account:'account',device:'h',task:'t',taskTools:true,linked:true,draft:'keep',agent:'codex'});
  const file={id:'image',name:'x.png',category:'image',path:'/host/local/x.png',url:'cindy-media://blobs/x.png'},item={clientId:'q',text:'before',files:[file],
    persistedContent:JSON.stringify({text:'before',images:[file]}),chatMessage:{content:'before',images:[file]}};
  let queue=[item], locked=[], update, resolveRead;
  const projection=()=>({pendingQueue:queue,queueEditLocks:locked});
  ws.push('maker:input:projection',projection());
  ws.invoke=async(ch,args)=>{
    if (ch==='maker:input:set-edit-lock') {locked=[args[1]];ws.push('maker:input:projection',projection());return projection();}
    if (ch==='maker:input:update-content') {update=args[2];queue=[update];return projection();}
    if (ch==='maker:input:get-projection') return projection();
    assert.fail(ch);
  };
  ws.requestHost=async(_c,_h,ch,args)=>{assert.equal(ch,'maker:input:set-edit-lock');assert.equal(args[2],false);locked=[];ws.push('maker:input:projection',projection());};
  const actions=ws.taskActions();
  assert.equal(await actions.editQueue('q'),'before');
  await assert.rejects(ws.taskActions().moveQueue('q','remove'));
  await actions.saveQueue('q','after');
  assert.equal(ws.state.queue[0].title,'after');assert.equal(ws.state.draft,'keep');
  assert.deepEqual(update.files,[file]);assert.deepEqual(JSON.parse(update.persistedContent).images,[file]);assert.deepEqual(locked,[]);
  const added={id:'uploaded',category:'file',name:'report.pdf',path:'sample.pdf',size:42};
  ws.native={pickFile:async()=>['file'],uploadFile:async()=>added};
  await actions.editQueue('q');
  assert.equal(actions.queueFiles()[0].title,'x.png');
  actions.changeQueueFile(0);
  await assert.rejects(actions.saveQueue('q',''));
  await actions.addQueueFiles('file');
  await actions.endQueueEdit();
  assert.deepEqual(queue[0].files,[file]);
  assert.deepEqual(locked,[]);
  await actions.editQueue('q');
  await actions.addQueueFiles('file');
  await actions.saveQueue('q','after');
  assert.equal(update.chatMessage.images[0].url,file.url);
  assert.equal(JSON.parse(update.persistedContent).images[0].url,file.url);
  assert.equal(update.files[0].path,file.path);
  await actions.editQueue('q');
  actions.changeQueueFile(0);
  await actions.saveQueue('q','');
  assert.deepEqual(update.files,[added]);
  assert.deepEqual(update.chatMessage.images,[]);
  assert.equal(JSON.parse(update.persistedContent).files[0].path,'sample.pdf');
  assert.equal(update.chatMessage.files[0].name,'report.pdf');
  assert.equal(ws.state.draft,'keep');
  await actions.editQueue('q');
  actions.changeQueueFile(0);
  const invoke=ws.invoke;
  ws.invoke=async (channel,args)=>{
    if (channel==='maker:input:update-content') throw Object.assign(new Error('unsupported'),{code:'CHANNEL_NOT_ALLOWED'});
    return invoke(channel,args);
  };
  await assert.rejects(actions.saveQueue('q','text only'), /unsupported/);
  assert.deepEqual(queue[0].files,[added]);
  await actions.endQueueEdit();
  await actions.editQueue('q');
  let finish;
  ws.native.pickFile=()=>new Promise(resolve=>{finish=resolve;});
  const picking=actions.addQueueFiles('file');
  await actions.endQueueEdit();
  finish(['file']);
  await assert.rejects(picking);
  assert.deepEqual(locked,[]);
  ws.invoke=()=>new Promise(resolve=>{resolveRead=resolve;});
  const refreshing=actions.refreshQueue();
  ws.push('maker:input:projection',{pendingQueue:[{...item,text:'[UI_ACTION_TRIGGER] hidden'}]});
  resolveRead(projection());await refreshing;
  assert.equal(ws.state.queue[0].synthetic,true);assert.equal(ws.state.queue[0].title,'');
  await assert.rejects(actions.editQueue('q'));
});

test('freeze the shared task identity and the Codex offer before confirming changes',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#confirmed-scope');
  const ws=new Workspace(()=>{});ws.session={id:'user'};ws.taskRow={id:'t',agentKind:'codex',model:'gpt-5.2'};
  ws.show({account:'user',device:'h',task:'t',taskTools:true,linked:true,agent:'codex',model:'gpt-5.2',provider:'openai'});
  let shared='first',members=[{memberId:'reader',displayName:'Visitor'}],resetRequests=0;
  const writes=[];
  ws.invoke=async(ch,args)=>{
    if(ch==='maker:shared-task'){
      const op=args[0];
      if(op.action==='state')return {available:true,detail:shared?{sharedTaskId:shared,hostDeviceId:'h',sessionId:'t',status:'active',memberLabels:members}:null};
      writes.push(op);if(op.action==='remove')members=[];else shared='';return {};
    }
    if(ch==='maker:usage:codex-rate-limits')return {account:{},rateLimits:{},rateLimitResetCredits:{availableCount:1,credits:[]},resetOffer:{idempotencyKey:'offer'}};
    if(ch==='maker:usage:codex-rate-limit-reset'){assert.deepEqual(args,['offer']);if(++resetRequests===1)throw Error('timeout');return {outcome:'alreadyRedeemed'};}
    assert.fail(ch);
  };
  const actions=ws.taskActions(),initial=await actions.sharing('state');assert.equal(initial.members[0].title,'Visitor');
  shared='replacement';await assert.rejects(actions.sharing('remove','reader',initial.id));
  const fresh=await actions.sharing('state');await actions.sharing('remove','reader',fresh.id);
  await actions.sharing('close','',fresh.id);assert.deepEqual(writes.map(v=>[v.action,v.sharedTaskId]),[['remove','replacement'],['close','replacement']]);
  const offer=await actions.resetOffer();ws.show({provider:'other'});await assert.rejects(actions.resetQuota(offer.key));assert.equal(resetRequests,0);
  ws.show({provider:'openai'});await assert.rejects(actions.resetQuota(offer.key),/timeout/);
  assert.equal(await actions.resetQuota(offer.key),'alreadyRedeemed');await assert.rejects(actions.resetQuota(offer.key));assert.equal(resetRequests,2);
});

test('scope slash, resource and plugin completion to the active task without per-character scans',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#inline-palette');
  const ws=new Workspace(()=>{});ws.session={id:'user'};ws.taskRow={id:'t',workingDir:'/project'};
  ws.show({device:'h',task:'t',taskTools:true,linked:true,agent:'codex',taskDirectory:'/project'});
  let scans=0;
  ws.invoke=async(ch)=>{
    if(ch==='maker:scan-at-resources'){scans++;return {items:[{type:'file',relPath:'docs/a b.md',name:'a b.md'}]};}
    if(ch==='maker:list-agent-commands')return {success:true,commands:[]};
    if(ch==='maker:list-agent-skills')return {success:true,skills:[{kind:'agent-skill',name:'goal',runtimeCommandName:'custom:goal'}]};
    if(ch==='maker:list-desktop-commands')return {success:true,commands:[{kind:'desktop',name:'goal'}]};
    if(ch==='ghosts:composer-list')return [{manifest:{id:'art',name:'Art',command:'art'},enabled:true}];
    assert.fail(ch);
  };
  const actions=ws.taskActions();
  const files=await actions.palette('See @');assert.match(files[0].id,/^See @.*a b\.md/);
  await actions.palette('See @a');assert.equal(scans,1);
  assert.equal((await actions.palette('/go'))[0].id,'/custom:goal ');assert.equal(await actions.desktopCommand('/goal something'),'');
  assert.equal(actions.pluginTrigger('try'),'try $');
  assert.match((await actions.palette('try $ar'))[0].id,/^\$art try\s*$/);
  ws.version++;await assert.rejects(actions.palette('/'));
});

async function chatNotificationFixture(t, openDirect = false) {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#push-route');
  const app = new Workspace(() => {}, true);
  const [self, bot, group, thread, message, other] = [1,2,3,4,5,6].map(i => '00000000-0000-4000-a000-00000000000' + i);
  const hash = createHash('sha256').update('companion-direct:' + self + ':' + bot).digest('hex');
  const direct = [hash.slice(0,8), hash.slice(8,12), '4'+hash.slice(13,16), 'a'+hash.slice(17,20), hash.slice(20,32)].join('-');
  const target = { chatActorId: self, conversation: openDirect ? direct : group, message, thread: '' };
  app.external({ target });
  assert.equal(app.notification, target);
  app.session = { id: 'membership' };
  app.cache = { read: async () => undefined, write: async () => {} };
  const hub = app.companions = new Companions(app);
  const receipts = [], writes = [];
  const row = { id: message, seq: '15', authorId: bot, author: { kind: 'bot', name: 'Cindy' }, content: [{ type: 'text', text: 'test' }] };
  const room = { kind: 'group', id: group, state: 'joined', name: 'Group', head: '15' };
  hub.api = async (path, body) => {
    if (body) writes.push(path);
    if (path === '/me') return { actor:{id:self, kind:'human'}, capabilities:{companionHome:true} };
    if (path === '/actors') return [{ id:bot, kind:'bot', name:'Cindy', externalId:'buddy', homeDeviceId:'host' }];
    if (path === '/conversations?limit=100') return [room, {id:direct, kind:'direct', state:'joined', head:'15'}];
    if (path.endsWith('/snapshot')) return { room, members:[], messages:[row] };
    if (path.endsWith('/read')) { receipts.push([path, body.readSeq]); return { readSeq:body.readSeq }; }
    if (path.endsWith('/messages/' + thread)) return { ...row, id:thread, conversationId:group };
    if (path.endsWith('&threadRootId=' + thread)) return [{ ...row, threadRootId:thread }];
    if (path.includes('/messages?')) return [row];
    return [];
  };
  t.after(() => hub.close());
  return { app, hub, self, bot, group, thread, message, other, direct, target, room, receipts, writes };
}

test('Harmony chat clicks wait for the signed-in actor, select joined rooms and acknowledge only visible messages', async t => {
  const { app, hub, self, bot, group, thread, message, other, direct, target, room, receipts, writes } = await chatNotificationFixture(t);
  await app.openNotification();
  assert.equal(app.state.cloudCompanion.id, group);
  assert.equal(app.state.notificationRevision, 1);
  assert.equal(app.takeRoomFocus('stale', ''), '');
  assert.equal(app.takeRoomFocus(hub.open.key, ''), message);
  assert.equal(app.takeRoomFocus(hub.open.key, ''), '');
  app.external({ target:{ ...target, thread } });
  await app.openNotification();
  assert.equal(app.state.cloudThread, thread);
  assert.equal(app.takeRoomFocus(hub.open.key, thread), message);
  app.external({ target:{ ...target, conversation:direct } });
  await app.openNotification();
  assert.equal(hub.open.id, direct);
  assert.equal(app.state.cloudCompanion.actor, bot);
  assert.deepEqual(writes, []);
  app.seenCompanionMessage(message, 'wrong', '');
  assert.equal(hub.open.readTimer, undefined);
  app.seenCompanionMessage(message, hub.open.key, '');
  await until(() => hub.open.acknowledged === '15');
  app.seenCompanionMessage(message, hub.open.key, '');
  assert.equal(hub.open.readTimer, undefined);
  assert.deepEqual(receipts, [['/conversations/' + direct + '/read','15']]);
  await app.routeChatNotification({ ...target, chatActorId:other });
  assert.match(app.state.error, /账号/);
  assert.equal(hub.open.id, direct);
  await assert.rejects(app.routeChatNotification({ ...target, conversation:other }), { feedbackKey:'room_unavailable' });
  room.state = 'left';
  await assert.rejects(app.routeChatNotification(target), { feedbackKey:'room_unavailable' });
  assert.equal(app.state.notificationRevision, 3);
  app.closeCloudCompanion();
  hub.refresh = async () => { app.companions = null; return self; };
  await app.routeChatNotification({ ...target, conversation:direct });
  assert.equal(app.state.cloudCompanion, undefined);
});

async function linkedNotificationFixture(t) {
  const fixture = await chatNotificationFixture(t);
  const { app } = fixture;
  app.notification = null;
  app.directoryReady = true;
  app.devices = async () => true;
  const host = 'host', id = 'bot/1', sessionId = 'buddy-session';
  const manual = { id: 'manual', source: 'local', status: 'active', title: 'Manual', agentKind: 'codex' };
  const session = { ...manual, id: sessionId, source: 'bot', title: 'Buddy' };
  const buddy = { id, key: JSON.stringify([host, id]), host, title: 'Cindy', sessionId };
  const bots = { rows: [buddy], refresh: async () => {} };
  const binding = { kind: 'session', sessionId };
  const calls = [];
  Object.assign(app.state, { relay: 'online', devices: [{ id: host }], device: host, linked: true, tasks: [manual] });
  app.home.peers.set(host, { id: host, opened: true, rows: new Map(), signals: new Map(), schedules: new Map(), truncated: new Set(), bots });
  app.client = { invoke: async (device, { channel, args }) => {
    calls.push({ device, channel, args });
    if (channel === 'local-db:sessions:get') return { ok: true, result: [manual, session].find(row => row.id === args[0]) };
    if (channel === 'maker:remote-resources:get') return { ok: true, result: { ref: args[0].ref, links: [{ rel: 'conversation', target: binding }] } };
    return { ok: true, result: channel === 'maker:input:list-queue' ? { items: [] } : [] };
  } };
  t.after(() => app.cancelDraftTimer());
  return { ...fixture, buddy, bots, session, binding, calls, buddyTarget: { owner: app.session.id, task: sessionId, host, botId: id } };
}

test('Harmony buddy notifications restore host identity on cold entry and in an already open session', async t => {
  const { app, buddy, bots, calls, buddyTarget } = await linkedNotificationFixture(t);
  bots.rows = [];
  bots.refresh = async () => { bots.rows = [buddy]; };
  app.external({ target: buddyTarget });
  await app.openNotification();
  assert.equal(app.state.task, buddy.sessionId);
  assert.equal(app.state.taskCompanion?.key, buddy.key);
  assert.equal(app.companion.title, buddy.title);
  const lookup = calls.find(call => call.channel === 'maker:remote-resources:get');
  assert.equal(lookup.device, buddy.host);
  assert.deepEqual(lookup.args[0].ref, { collectionId: 'teammates', kind: 'bot', id: buddy.id });
  await app.back();
  await app.routeNotification({ owner: buddyTarget.owner, host: buddy.host, task: buddy.sessionId });
  assert.equal(app.state.taskCompanion, undefined);
  await app.routeNotification(buddyTarget);
  assert.equal(app.state.taskCompanion?.key, buddy.key);
  assert.equal(app.companion.id, buddy.id);
});

test('Harmony buddy notifications reject rebound, unavailable or non-bot sessions before leaving the current task', async t => {
  const { app, buddy, binding, session, buddyTarget, calls } = await linkedNotificationFixture(t);
  await app.openTask('manual');
  binding.sessionId = 'different';
  await assert.rejects(app.routeNotification(buddyTarget), { feedbackKey: 'room_unavailable' });
  binding.sessionId = buddy.sessionId;
  await assert.rejects(app.routeNotification({ ...buddyTarget, botId: 'unknown' }), { feedbackKey: 'room_unavailable' });
  session.source = 'local';
  await assert.rejects(app.routeNotification(buddyTarget), { feedbackKey: 'room_unavailable' });
  assert.equal(app.state.task, 'manual');
  assert.ok(!app.state.notificationRevision);
  assert.ok(!calls.some(call => call.channel === 'device-link:unsubscribe'));
});

for (const stage of ['roster', 'thread', 'failed thread', 'draft']) {
  test('Harmony delayed chat notification keeps a later task and draft during ' + stage + ' loading', async t => {
    const { app, hub, target, thread, calls, buddyTarget } = await linkedNotificationFixture(t);
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const wait = () => { started.resolve(); return resume.promise; };
    if (stage === 'draft') {
      await app.routeNotification(buddyTarget);
      app.editDraft('previous');
      app.cache.write = async key => { if (key.includes('draft')) await wait(); };
    } else {
      const api = hub.api;
      hub.api = async (path, body) => {
        if (stage === 'roster' ? path === '/me' : path.endsWith('/messages/' + thread)) await wait();
        if (stage === 'failed thread' && path.endsWith('/messages/' + thread)) throw new Error('stale thread');
        return api(path, body);
      };
    }
    const revision = app.state.notificationRevision;
    app.external({ target: { ...target, thread } });
    const flight = app.openNotification();
    await started.promise;
    await app.openTask('manual');
    app.editDraft('keep me');
    resume.resolve();
    await flight;
    assert.equal(app.state.task, 'manual');
    assert.equal(app.state.draft, 'keep me');
    assert.equal(app.state.error, '');
    assert.equal(app.state.cloudCompanion, undefined);
    assert.equal(app.state.notificationRevision, revision);
    assert.ok(!calls.some(call => call.channel === 'device-link:unsubscribe'));
  });
}

async function observeSharePicker(app) {
  const source = new URL('../entry/src/main/ets/pages/navigationPanels.ts', import.meta.url);
  const bundle = await build({ entryPoints: [fileURLToPath(source)], write: false, format: 'esm' });
  const { sharePickerAfterUpdate } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  let previous = { ...app.state }, picking = false;
  app.changed = next => {
    picking = sharePickerAfterUpdate(previous, next, picking);
    previous = next;
  };
  return () => picking;
}

for (const destination of ['group', 'thread', 'task']) {
  test('Harmony suspends the share picker without consuming the share for a ' + destination + ' notification', async t => {
    const { app, group, thread, target, buddyTarget, writes } = await linkedNotificationFixture(t);
    const picking = await observeSharePicker(app);
    const share = { text: 'Keep this', uris: ['file://org.test.sender/share/sample.pdf'] };
    app.external({ share });
    assert.equal(picking(), true);
    app.external({ target: destination === 'task' ? buddyTarget : { ...target, thread: destination === 'thread' ? thread : '' } });
    await app.openNotification();
    if (destination === 'task') assert.equal(app.state.task, buddyTarget.task);
    else {
      assert.equal(app.state.cloudCompanion.id, group);
      assert.equal(app.state.cloudThread, destination === 'thread' ? thread : '');
    }
    assert.equal(picking(), false);
    assert.equal(app.share, share);
    assert.equal(app.state.shareLabel, share.text);
    assert.equal(app.state.shareText, share.text);
    assert.deepEqual(app.state.shareFiles, ['sample.pdf']);
    assert.equal(app.state.draft, '');
    assert.deepEqual(writes, []);
    app.external({ share: { text: share.text, uris: [] } });
    assert.equal(picking(), true);
    app.dismissShare();
    assert.equal(picking(), false);
  });
}

test('Harmony keeps the share picker ahead of a notification queued before sign-in', async t => {
  const { app } = await chatNotificationFixture(t);
  const picking = await observeSharePicker(app);
  app.external({ share: { text: '', uris: ['file://org.test.sender/share/sample.pdf'] } });
  await app.openNotification();
  assert.equal(picking(), true);
  assert.equal(app.state.shareLabel, 'sample.pdf');
  assert.equal(app.state.cloudCompanion, undefined);
  assert.ok(!app.state.notificationRevision);
});

test('Harmony keeps the share picker open for rejected or superseded chat notifications', async t => {
  const { app, target, other, hub } = await linkedNotificationFixture(t);
  const picking = await observeSharePicker(app);
  app.external({ share: { text: 'First', uris: [] } });
  app.external({ target: { ...target, chatActorId: other } });
  await app.openNotification();
  assert.equal(picking(), true);
  assert.equal(app.state.shareText, 'First');
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const refresh = hub.refresh.bind(hub);
  hub.refresh = async () => { started.resolve(); await resume.promise; return refresh(); };
  app.external({ target });
  const flight = app.openNotification();
  await started.promise;
  app.external({ share: { text: 'Later', uris: [] } });
  resume.resolve();
  await flight;
  assert.equal(picking(), true);
  assert.equal(app.state.shareText, 'Later');
  assert.equal(app.state.cloudCompanion, undefined);
  assert.ok(!app.state.notificationRevision);
});

for (const stage of ['roster', 'thread', 'group already open', 'connecting', 'lookup failure']) {
  test('Harmony newer chat notification supersedes a pending home companion selection (' + stage + ')', async t => {
    const { app, hub, buddy, group, target, thread, calls } = await linkedNotificationFixture(t);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const wait = () => { started.resolve(); return release.promise; };
    if (stage === 'connecting') {
      app.state.linked = false;
      app.home.sync = async () => {};
      app.home.load = wait;
    } else {
      const invoke = app.client.invoke;
      app.client.invoke = async (device, request) => {
        if (request.channel === 'maker:remote-resources:get') {
          await wait();
          if (stage === 'lookup failure') throw new Error('stale companion lookup');
        }
        return invoke(device, request);
      };
    }
    const opening = app.openCompanion(buddy.key);
    await started.promise;
    const loading = Promise.withResolvers(), resume = Promise.withResolvers();
    const api = hub.api;
    hub.api = async (path, body) => {
      if (stage === 'thread' ? path.endsWith('/messages/' + thread) : path === '/me') {
        loading.resolve();
        await resume.promise;
      }
      return api(path, body);
    };
    app.external({ target: { ...target, thread: stage === 'thread' ? thread : '' } });
    const flight = app.openNotification();
    await loading.promise;
    if (stage === 'group already open') {
      resume.resolve();
      await flight;
    }
    release.resolve();
    await opening;
    if (stage !== 'group already open') {
      resume.resolve();
      await flight;
    }
    assert.ok(!calls.some(call => call.channel === 'device-link:subscribe'));
    if (stage === 'connecting') assert.ok(!calls.some(call => call.channel === 'maker:remote-resources:get'));
    assert.equal(app.state.cloudCompanion.id, group);
    assert.equal(app.state.cloudThread, stage === 'thread' ? thread : '');
    assert.equal(app.state.notificationRevision, 1);
    assert.equal(app.state.error, '');
  });
}

test('Harmony keeps a later home companion selection and reports its own lookup errors', async t => {
  const { app, hub, buddy, target } = await linkedNotificationFixture(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const refresh = hub.refresh.bind(hub);
  hub.refresh = async () => { started.resolve(); await resume.promise; return refresh(); };
  app.external({ target });
  const flight = app.openNotification();
  await started.promise;
  await app.openCompanion(buddy.key);
  resume.resolve();
  await flight;
  assert.equal(app.state.taskCompanion.key, buddy.key);
  assert.ok(!app.state.notificationRevision);
  await app.back();
  app.client.invoke = async () => { throw new Error('companion unavailable'); };
  await assert.rejects(app.openCompanion(buddy.key), /companion unavailable/);
});

test('Harmony chat notification can leave an existing task but cannot replace a later manual room selection', async t => {
  const { app, hub, target, thread, group, calls } = await linkedNotificationFixture(t);
  await app.openTask('manual');
  await app.routeChatNotification(target);
  assert.equal(app.state.cloudCompanion.id, group);
  assert.ok(calls.some(call => call.channel === 'device-link:unsubscribe'));
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const root = hub.notificationRoot.bind(hub);
  hub.notificationRoot = async value => { started.resolve(); await resume.promise; return root(value); };
  const flight = app.routeChatNotification({ ...target, thread });
  await started.promise;
  await app.openCompanion(hub.open.key);
  resume.resolve();
  await flight;
  assert.equal(app.state.cloudCompanion.id, group);
  assert.equal(app.state.cloudThread, '');
  assert.equal(app.state.notificationRevision, 1);
});

test('Harmony pending chat notification survives automatic device recovery at launch', async t => {
  const { app, hub, target, group } = await linkedNotificationFixture(t);
  Object.assign(app.state, { device: '', linked: false });
  app.home.sync = async () => {};
  app.home.load = async () => {};
  const refresh = hub.refresh.bind(hub);
  hub.refresh = async () => { await app.recover(); return refresh(); };
  await app.routeChatNotification(target);
  assert.equal(app.state.device, 'host');
  assert.equal(app.state.cloudCompanion.id, group);
  assert.equal(app.state.notificationRevision, 1);
});

async function directNotificationFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = await chatNotificationFixture(t, true);
  const { app, hub } = fixture;
  const key = JSON.stringify(['host', 'buddy']);
  const calls = [], attached = [];
  const connect = () => {
    app.directoryReady = true;
    Object.assign(app.state, { relay: 'online', devices: [{ id: 'host' }], device: 'host', linked: true });
    app.home.peers.set('host', { id: 'host', opened: true, bots: { rows: [{ id: 'buddy', key, host: 'host', title: 'Cindy' }] } });
    hub.publish();
  };
  app.invoke = async (channel, [arg]) => {
    calls.push([channel, arg.ref.id]);
    return { ref: arg.ref, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'host-session' } }] };
  };
  app.attachTask = async () => attached.push(app.state.task);
  return { ...fixture, key, calls, attached, connect };
}

for (const online of [true, false]) {
  test('Harmony direct notification focuses the message before replying on a host ' + (online ? 'already online' : 'connecting after launch'), async t => {
    const { app, hub, message, key, direct, writes, calls, receipts, attached, connect } = await directNotificationFixture(t);
    if (online) connect();
    await app.openNotification();
    hub.publish();
    assert.deepEqual(calls, []);
    assert.equal(app.takeRoomFocus(key, ''), message);
    assert.equal(app.takeRoomFocus(key, ''), '');
    assert.deepEqual(writes, []);
    app.seenCompanionMessage(message, key, '');
    t.mock.timers.tick(250);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(receipts, [['/conversations/' + direct + '/read', '15']]);
    if (!online) {
      assert.deepEqual(calls, []);
      assert.equal(app.state.cloudCompanion.key, key);
      connect();
    }
    assert.deepEqual(calls, [['maker:remote-resources:get', 'buddy']]);
    hub.publish();
    t.mock.timers.tick(5000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, [['maker:remote-resources:get', 'buddy']]);
    assert.deepEqual(attached, ['host-session']);
    assert.equal(app.state.taskCompanion.key, key);
    assert.equal(app.state.cloudCompanion, undefined);
  });
}

test('Harmony direct notification preserves a visible read queued just before the focus timeout', async t => {
  const { app, key, message, direct, receipts, attached, connect } = await directNotificationFixture(t);
  connect();
  await app.openNotification();
  assert.equal(app.takeRoomFocus(key, ''), message);
  t.mock.timers.tick(900);
  app.seenCompanionMessage(message, key, '');
  t.mock.timers.tick(100);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(150);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(receipts, [['/conversations/' + direct + '/read', '15']]);
  assert.deepEqual(attached, ['host-session']);
});

test('Harmony direct notification hands off without marking a missing message read', async t => {
  const { app, target, other, writes, attached, connect } = await directNotificationFixture(t);
  connect();
  app.external({ target: { ...target, message: other } });
  await app.openNotification();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attached, ['host-session']);
  assert.deepEqual(writes, []);
});

test('Harmony direct notification cannot reopen a closed room or displace a newer group notification', async t => {
  const { app, hub, target, group, writes, calls, attached, connect } = await directNotificationFixture(t);
  await app.openNotification();
  app.closeCloudCompanion();
  connect();
  t.mock.timers.tick(5000);
  assert.deepEqual(calls, []);
  let resolveHost;
  app.invoke = (channel, [arg]) => new Promise(resolve => {
    resolveHost = () => resolve({ ref: arg.ref, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'old' } }] });
  });
  app.external({ target });
  await app.openNotification();
  t.mock.timers.tick(5000);
  assert.equal(typeof resolveHost, 'function');
  app.external({ target: { ...target, conversation: group } });
  await app.openNotification();
  resolveHost();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.open.id, group);
  assert.deepEqual(attached, []);
  assert.deepEqual(writes, []);
});

for (const stage of ['roster', 'thread', 'focus timeout', 'host reconnect']) {
  test('Harmony newer notification wins over a pending direct handoff during ' + stage, async t => {
    const { app, hub, target, group, thread, message, key, receipts, calls, attached, connect } = await directNotificationFixture(t);
    const host = Promise.withResolvers(), started = Promise.withResolvers(), resume = Promise.withResolvers();
    const invoke = app.invoke;
    app.invoke = async (...args) => {
      const result = await invoke(...args);
      await host.promise;
      return result;
    };
    if (stage !== 'host reconnect') connect();
    await app.openNotification();
    if (stage !== 'focus timeout') {
      assert.equal(app.takeRoomFocus(key, ''), message);
      app.seenCompanionMessage(message, key, '');
      t.mock.timers.tick(250);
      await new Promise(resolve => setImmediate(resolve));
    }
    const expectedCalls = stage === 'roster' || stage === 'thread' ? [['maker:remote-resources:get', 'buddy']] : [];
    assert.deepEqual(calls, expectedCalls);
    const api = hub.api;
    hub.api = async (path, body) => {
      if (stage === 'thread' ? path.endsWith('/messages/' + thread) : path === '/me') {
        started.resolve();
        await resume.promise;
      }
      return api(path, body);
    };
    app.external({ target: { ...target, conversation: group, thread: stage === 'thread' ? thread : '' } });
    const flight = app.openNotification();
    await started.promise;
    if (stage === 'focus timeout') t.mock.timers.tick(1000);
    if (stage === 'host reconnect') connect();
    host.resolve();
    await new Promise(resolve => setImmediate(resolve));
    resume.resolve();
    await flight;
    assert.deepEqual(calls, expectedCalls);
    assert.deepEqual(attached, []);
    assert.equal(app.state.cloudCompanion.id, group);
    assert.equal(app.state.cloudThread, stage === 'thread' ? thread : '');
    assert.equal(app.state.notificationRevision, 2);
    assert.equal(receipts.length, stage === 'focus timeout' ? 0 : 1);
  });
}

test('Harmony reconciles interrupted registration before rotating a token and never enables another account', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#pending-push');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner' };
  app.token = async () => 'fresh';
  const calls = [];
  let pending = true, offline = true;
  app.native = {
    restorePush: async owner => owner === 'owner' && pending ? 'pending' : 'disabled',
    enablePush: async () => calls.push('unexpected registration'),
    disablePush: async (owner, access) => {
      calls.push([owner, access]);
      if (offline) throw Object.assign(new Error(), { feedbackKey: 'push_retry' });
      pending = false;
    },
  };
  await app.refreshPush();
  assert.deepEqual(calls, [['owner', 'fresh']]);
  assert.equal(app.state.pushStatus, 'push_retry');
  assert.equal(app.state.pushEnabled, false);
  offline = false;
  await Promise.all([app.refreshPush(), app.refreshPush('rotated')]);
  assert.deepEqual(calls, [['owner', 'fresh'], ['owner', 'fresh']]);
  assert.equal(app.state.pushEnabled, false);
  assert.equal(app.state.pushStatus, '');
  pending = true;
  app.token = async () => { app.session = { id: 'other' }; return 'other-access'; };
  await app.refreshPush();
  await app.refreshPush('other-token');
  assert.equal(calls.length, 2);
});

test('Harmony push serializes token updates and ignores a late result from an old account', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#push-state');
  const app = new Workspace(() => {}, true);
  app.session = { id:'owner' };
  const calls = [];
  let bound = false, release;
  app.native = {
    restorePush:async () => bound ? 'enabled' : 'disabled',
    enablePush:async (ws, owner, prompt, value) => {
      calls.push(value || 'start');
      bound = true;
      if (value === 'late') await new Promise(resolve => { release = resolve; });
      return 'push_chat_only';
    },
    disablePush:async () => { bound = false; calls.push('stop'); }
  };
  await app.refreshPush('before');
  await app.changePush(true);
  assert.equal(app.state.pushEnabled,true);
  assert.equal(app.state.pushStatus,'push_chat_only');
  await Promise.all([app.refreshPush('next'),app.changePush(false),app.refreshPush('after')]);
  assert.deepEqual(calls,['start','next','stop']);
  const late = app.changePush(true,true,'late');
  await until(() => !!release);
  app.session = {id:'another'};
  release();
  await late;
  assert.equal(app.state.pushEnabled,false);
});

test('plugin engine tasks map acp away from built-in channels and keep engine-specific permissions and plan mode isolated', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#acp-palette-caps');
  const ws = new Workspace(() => {});
  ws.session = { id: 'user' };
  ws.taskRow = { id: 't-acp', workingDir: '/project', workspaceKind: 'project', agentKind: 'acp', providerId: 'acp-plugin:demo:eng-a', permissionMode: 'ask' };
  ws.show({ device: 'h', task: 't-acp', taskTools: true, linked: true, agent: 'acp', provider: 'acp-plugin:demo:eng-a', permission: 'ask', taskDirectory: '/project' });
  const calls = [];
  let agentsError = null;
  let enginesError = null;
  let pluginEngines = [
    {
      key: 'demo:eng-a',
      providerId: 'acp-plugin:demo:eng-a',
      name: 'Engine A',
      models: [{ id: 'm1', displayName: 'M1' }],
      permissionModes: [
        { id: 'ask', displayName: 'Default permissions' },
        { id: 'bypassPermissions', displayName: 'Full access' },
      ],
      defaultPermissionMode: 'ask',
    },
    {
      key: 'demo:eng-plan',
      providerId: 'acp-plugin:demo:eng-plan',
      name: 'Engine Plan',
      models: [{ id: 'm2', displayName: 'M2' }],
      permissionModes: [
        { id: 'ask', displayName: 'Default permissions' },
        { id: 'plan', displayName: 'Plan' },
      ],
      defaultPermissionMode: 'ask',
    },
    {
      key: 'demo:malformed-empty',
      permissionModes: [{ id: 'plan', displayName: 'Plan' }],
    },
  ];
  ws.invoke = async (ch, args = []) => {
    calls.push([ch, args]);
    if (ch === 'maker:scan-at-resources') {
      if (!['claude-code', 'codex', 'pi'].includes(args[0])) {
        return { success: false, error: 'agentKind required', items: [], truncated: false };
      }
      return { success: true, items: [{ type: 'file', relPath: 'src/app.ts', name: 'app.ts' }], truncated: false };
    }
    if (ch === 'maker:list-agent-commands') {
      if (args[0] === 'acp') return { success: false, error: "Agent 'acp' is not registered", commands: [] };
      return { success: true, commands: [{ name: 'compact', description: 'Compact' }] };
    }
    if (ch === 'maker:list-agent-skills') {
      return { success: true, skills: [{ kind: 'agent-skill', name: 'review', description: 'Review' }] };
    }
    if (ch === 'maker:list-desktop-commands') return { success: true, commands: [{ kind: 'desktop', name: 'goal' }] };
    if (ch === 'maker:list-available-agents') {
      if (agentsError) throw agentsError;
      return ['codex'];
    }
    if (ch === 'maker:get-capabilities') {
      if (args[0] !== 'codex') throw Object.assign(new Error('agent_not_registered'), { code: 'INVALID_PARAMS' });
      return {
        supportsOrcaWorkerPermissionMode: true,
        planMode: { supported: true },
        permissionModes: [
          { id: 'ask', label: 'Ask' },
          { id: 'acceptEdits', label: 'Accept Edits' },
          { id: 'plan', label: 'Plan' },
        ],
      };
    }
    if (ch === 'maker:list-plugin-engines') {
      if (enginesError) throw enginesError;
      return pluginEngines;
    }
    if (ch === 'maker:plugins:get-state') return { effectiveEnabled: true };
    if (ch === 'maker:worker-roles:get') return { roles: [{ role: 'worker', task: '' }] };
    if (ch === 'maker:orca:execution-devices') return { devices: [] };
    if (ch === 'maker:set-permission-mode') return { ok: true };
    if (ch === 'maker:set-plan-mode') assert.fail('acp task must not call maker:set-plan-mode');
    assert.fail(`unexpected channel: ${ch}`);
  };

  const actions = ws.taskActions();
  const atFiles = await actions.palette('Check @');
  assert.equal(atFiles.length, 1);
  assert.match(atFiles[0].id, /@src\/app\.ts/);
  assert.equal(calls.find(([ch]) => ch === 'maker:scan-at-resources')[1][0], 'claude-code');

  const slash = await actions.palette('/');
  assert.ok(slash.some((c) => c.title === '/review'));
  assert.equal(calls.some(([ch]) => ch === 'maker:list-agent-commands'), false);
  assert.equal(calls.find(([ch]) => ch === 'maker:list-agent-skills')[1][0], 'acp');

  const permOptions = await ws.preferences('permission');
  assert.deepEqual(permOptions.map((o) => o.id), ['ask', 'bypassPermissions']);

  const modes = await actions.modes();
  assert.deepEqual(modes, { plan: false, collab: true });
  await assert.rejects(actions.plan(true));

  const collab = await actions.collaboration();
  assert.equal(collab.canAdd, true);
  assert.ok(calls.some(([ch, a]) => ch === 'maker:get-capabilities' && a[0] === 'codex'));
  assert.equal(calls.some(([ch, a]) => ch === 'maker:get-capabilities' && (a[0] === 'acp' || a[0] === 'claude-code')), false);

  ws.show({ provider: 'acp-plugin:demo:eng-plan@openai' });
  const switchedActions = ws.taskActions();
  assert.deepEqual(await switchedActions.modes(), { plan: true, collab: true });
  await switchedActions.plan(true);
  assert.ok(calls.some(([ch, a]) => ch === 'maker:set-permission-mode' && a[1] === 'plan'));

  ws.taskRow = { ...ws.taskRow, providerId: '' };
  ws.show({ provider: '' });
  const emptyProviderPerms = await ws.preferences('permission');
  assert.deepEqual(emptyProviderPerms.map((o) => o.id), ['ask', 'bypassPermissions']);
  assert.equal((await ws.taskActions().modes()).plan, false);

  ws.taskRow = { ...ws.taskRow, providerId: 'acp-plugin:demo:eng-a' };
  ws.show({ provider: 'acp-plugin:demo:eng-a' });
  const beforeOffline = calls.length;
  agentsError = Object.assign(new Error('offline'), { code: 'OFFLINE' });
  await assert.rejects(ws.taskActions().modes(), err => err?.code === 'OFFLINE');
  assert.deepEqual(calls.slice(beforeOffline).map(([ch]) => ch), ['maker:list-available-agents']);
  agentsError = null;

  enginesError = Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
  await assert.rejects(ws.preferences('permission'), err => err?.code === 'TIMEOUT');
  await assert.rejects(ws.taskActions().modes(), err => err?.code === 'TIMEOUT');

  enginesError = Object.assign(new Error('not allowed'), { code: 'CHANNEL_NOT_ALLOWED' });
  const unsupportedPerms = await ws.preferences('permission');
  assert.deepEqual(unsupportedPerms.map((o) => o.id), ['ask', 'bypassPermissions']);
  assert.equal((await ws.taskActions().modes()).plan, false);
  enginesError = null;

  pluginEngines = [];
  ws.taskRow = { ...ws.taskRow, providerId: 'acp-plugin:demo:missing' };
  ws.show({ provider: 'acp-plugin:demo:missing' });
  const fallbackPerms = await ws.preferences('permission');
  assert.deepEqual(fallbackPerms.map((o) => o.id), ['ask', 'bypassPermissions']);
  assert.equal((await ws.taskActions().modes()).plan, false);
});

test('acp slash completion fails without caching when skill lookup fails and keeps built-in engines unchanged', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#acp-slash-error');
  const ws = new Workspace(() => {});
  ws.session = { id: 'user' };
  ws.taskRow = { id: 't-acp', workingDir: '/project', workspaceKind: 'project', agentKind: 'acp', providerId: 'acp-plugin:demo:eng-a', permissionMode: 'ask' };
  ws.show({ device: 'h', task: 't-acp', taskTools: true, linked: true, agent: 'acp', provider: 'acp-plugin:demo:eng-a', permission: 'ask', taskDirectory: '/project' });
  let skillCalls = 0;
  let builtinCalls = 0;
  let skillOutcome = () => ({ success: false, skills: [], error: 'scan failed' });
  let builtinOutcome = () => ({ success: true, commands: [{ name: 'compact', description: 'Compact' }] });
  let desktopOutcome = () => ({ success: true, commands: [{ kind: 'desktop', name: 'goal' }] });
  ws.invoke = async (ch) => {
    if (ch === 'maker:list-agent-commands') {
      builtinCalls++;
      return builtinOutcome();
    }
    if (ch === 'maker:list-agent-skills') {
      skillCalls++;
      return skillOutcome();
    }
    if (ch === 'maker:list-desktop-commands') return desktopOutcome();
    assert.fail(`unexpected channel: ${ch}`);
  };

  const actions = ws.taskActions();
  await assert.rejects(actions.palette('/'));
  assert.equal(builtinCalls, 0);
  assert.equal(skillCalls, 1);

  skillOutcome = () => ({ success: true, skills: [{ kind: 'agent-skill', name: 'review', description: 'Review' }] });
  const recovered = await actions.palette('/');
  assert.equal(skillCalls, 2);
  assert.ok(recovered.some((c) => c.title === '/review'));

  ws.paletteCache = undefined;
  skillOutcome = () => Promise.reject(Object.assign(new Error('offline'), { code: 'OFFLINE' }));
  await assert.rejects(actions.palette('/'), (err) => err?.code === 'OFFLINE');
  assert.equal(skillCalls, 3);

  desktopOutcome = () => ({ success: true, commands: [] });
  skillOutcome = () => ({ success: true, skills: [] });
  assert.deepEqual(await actions.palette('/'), []);
  assert.equal(skillCalls, 4);
  assert.deepEqual(await actions.palette('/'), []);
  assert.equal(skillCalls, 4);

  for (const engine of ['claude-code', 'codex', 'pi']) {
    ws.taskRow = { ...ws.taskRow, agentKind: engine };
    ws.show({ agent: engine });
    ws.paletteCache = undefined;
    const beforeBuiltin = builtinCalls;
    const beforeSkill = skillCalls;
    builtinOutcome = () => ({ success: true, commands: [{ name: 'compact', description: 'Compact' }] });
    skillOutcome = () => ({ success: false, skills: [] });
    const builtInOnly = await ws.taskActions().palette('/');
    assert.equal(builtinCalls, beforeBuiltin + 1);
    assert.equal(skillCalls, beforeSkill + 1);
    assert.ok(builtInOnly.some((c) => c.title === '/compact'));

    ws.paletteCache = undefined;
    builtinOutcome = () => ({ success: false, commands: [] });
    skillOutcome = () => ({ success: false, skills: [] });
    await assert.rejects(ws.taskActions().palette('/'));
    assert.equal(builtinCalls, beforeBuiltin + 2);
    assert.equal(skillCalls, beforeSkill + 2);
    builtinOutcome = () => ({ success: true, commands: [{ name: 'compact', description: 'Compact' }] });
    const retried = await ws.taskActions().palette('/');
    assert.equal(builtinCalls, beforeBuiltin + 3);
    assert.equal(skillCalls, beforeSkill + 3);
    assert.ok(retried.some((c) => c.title === '/compact'));
  }
});

test('shared task owner sending in an acp task succeeds while guest path and real permission denial stay intact', async t => {
  globalThis.harmonyPorts = {
    request: async (url) => {
      if (url.endsWith('/api/device-link/shared-tasks')) {
        return {
          sharedTasks: [
            { sharedTaskId: 'st-owner', sessionId: 'sess-owner', hostDeviceId: 'host-1', ownerAccountId: 'acct-owner', title: 'Owner ACP', revision: 1 },
            { sharedTaskId: 'st-guest', sessionId: 'sess-guest', hostDeviceId: 'host-2', ownerAccountId: 'acct-other', title: 'Guest ACP', revision: 1 },
          ],
        };
      }
      return {};
    },
  };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#acp-shared-owner');
  const app = new Workspace(() => {});
  t.after(() => { app.guestTasks.close(); });
  app.session = { id: 'acct-owner' };
  app.token = async () => 'tok-owner';
  app.available = (id) => id === 'host-1';
  const calls = [];
  let denyNextSend = false;
  app.client = {
    isLinkReady: () => true,
    hasServerCapability: () => true,
    closeLink: () => {},
    async invoke(peer, { channel, args }) {
      calls.push([peer, channel, args]);
      if (channel === 'local-db:sessions:get') {
        return { ok: true, result: { id: args[0], agentKind: 'acp', source: 'desktop', workingDir: '/repo' } };
      }
      if (channel === 'device-link:subscribe' || channel === 'device-link:unsubscribe') return { ok: true, result: {} };
      if (channel === 'local-db:messages:list') return { ok: true, result: [] };
      if (channel === 'maker:input:enqueue') {
        if (denyNextSend) {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'Access revoked' } };
        }
        const isSharedPeer = peer !== 'host-1' && peer !== 'host-2';
        if (!isSharedPeer && args[1]?.createOpts?.agentKind === 'acp') {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'Plugin engine input requires the Worker Lead computer' } };
        }
        return { ok: true, result: { accepted: true } };
      }
      return { ok: true, result: {} };
    },
  };

  await app.guestTasks.open('st-owner');
  assert.equal(app.guestTasks.active?.guest, false);
  assert.equal(app.guestTasks.active?.peer, 'host-1');
  await app.guestTasks.send('Owner message');
  assert.equal(app.guestTasks.active?.id, 'st-owner');
  const ownerSend = calls.find(([p, ch]) => p === 'host-1' && ch === 'maker:input:enqueue');
  assert.equal(ownerSend[2][1].createOpts.agentKind, 'claude-code');

  denyNextSend = true;
  await assert.rejects(app.guestTasks.send('Revoked message'), (err) => err?.code === 'PERMISSION_DENIED');
  assert.equal(app.guestTasks.active, undefined);

  denyNextSend = false;
  await app.guestTasks.open('st-guest');
  assert.equal(app.guestTasks.active?.guest, true);
  const guestPeer = app.guestTasks.active?.peer;
  assert.ok(guestPeer && guestPeer !== 'host-2' && guestPeer.includes('"st-guest"'));
  await app.guestTasks.send('Guest message');
  assert.equal(app.guestTasks.active?.id, 'st-guest');
  const guestSend = calls.find(([p, ch]) => p === guestPeer && ch === 'maker:input:enqueue');
  assert.equal(guestSend[2][1].createOpts.agentKind, 'claude-code');
  app.guestTasks.close();
});

test('home actions use the advertised owner and acknowledge only visible group messages', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-create-and-read');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner' };
  app.available = host => host === 'one';
  const hub = app.companions = new Companions(app);
  const created = [];
  const peer = { id: 'one', opened: true, canCreateBuddy: true, canCreateGroup: true,
    bots: { rows: [{ id: 'b', key: 'b', title: 'Buddy', host: 'one' }] }, groups: { rows: [] },
    async call(channel, [request]) {
      if (channel === 'maker:remote-resources:get') return { ref: request.ref,
        blocks: [{ id: 'create', primitive: 'form', data: { actionId: 'add' } }], actions: [{ id: 'add' }] };
      created.push(request);
      const group = request.collectionId === 'bot-groups';
      return { effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: request.collectionId,
        kind: group ? 'bot-group' : 'bot', id: group ? 'g' : 'b' } } }] };
    } };
  peer.bots.refresh = peer.groups.refresh = async () => {};
  hub.refresh = async () => { hub.groups.rows.set('g', { id: 'g', key: 'server-room', host: '', group: true }); };
  app.home.peers.set(peer.id, peer);
  await app.createHomeCompanion('one', 'bot', ' New ', [], 'portrait', 'fixed-draft-request-id');
  assert.deepEqual(created[0].input, { name: 'New', avatarImageBase64: 'portrait', requestId: 'fixed-draft-request-id' });
  assert.equal(created[0].actionId, 'add');
  assert.equal(await app.createHomeCompanion('one', 'group', 'Group', ['b'], '', ''), 'server-room');
  assert.deepEqual(created[1].input, { name: 'Group', botIds: ['b'] });
  await assert.rejects(app.createHomeCompanion('one', 'group', 'Group', ['other-host-buddy'], '', ''));
  await assert.rejects(app.createHomeCompanion('other', 'bot', 'New', [], 'photo', 'attempt'));
  assert.equal(created.length, 2);
  const group = { id: 'g', key: 'room', title: 'Room', group: true, unread: 3,
    unreadByThread: new Map([['main', ['5','6']], ['side', ['9']]]) };
  hub.groups.rows.set('g', group);
  hub.open = { id: 'g', key: group.key, group: true, messages: new Map([['five',{seq:'5'}],['six',{seq:'6'}]]) };
  hub.publish = () => {};
  let reply;
  const receipts = [];
  hub.api = async (path, body) => { receipts.push([path, body.readSeq]); return new Promise(resolve => { reply = resolve; }); };
  app.seenCompanionMessage('five', 'stale-room', '');
  app.seenCompanionMessage('five', 'room', 'side');
  assert.equal(hub.open.readTimer, undefined);
  app.seenCompanionMessage('five', 'room', '');
  app.seenCompanionMessage('six', 'room', '');
  t.after(() => clearTimeout(hub.open?.readTimer));
  await until(() => !!reply);
  assert.equal(group.unread, 3);
  reply({readSeq: '6'});
  await until(() => group.unread === 1);
  assert.deepEqual(receipts, [['/conversations/g/read', '6']]);
  assert.deepEqual(group.unreadByThread.get('side'), ['9']);
});

test('compose home filters and keep pinned tasks and teammate-owned work in their inbox sections', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTask, inboxGroups, readHomeDisplay, matchesHomeDisplay } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-display');
  const now = Date.UTC(2026, 0, 10);
  const task = { ...homeTask({ id: 'one', title: '[Schedule] Daily', source: 'scheduler', workingDir: '/common',
    agentKind: 'codex', updatedAt: new Date(now).toISOString(), pinnedAt: new Date(now).toISOString(),
    tags: [{ id: 'plain', name: 'Custom', color: 'none' }] }), host: 'a' };
  assert.deepEqual([task.title, task.scheduled, task.tags[0].id], ['Daily', true, 'plain']);
  const options = readHomeDisplay(JSON.stringify({ projects: [JSON.stringify(['a','/common'])], days: 3, engines: ['codex'] }));
  assert.equal(matchesHomeDisplay(task, options, now), true);
  assert.equal(matchesHomeDisplay({ ...task, host: 'b' }, options, now), false);
  assert.equal(matchesHomeDisplay({ ...task, agentKind: 'pi' }, options, now), false);
  assert.equal(matchesHomeDisplay(task, options, now + 4 * 86_400_000), false);
  const teammateTask = { ...task, pinnedAt: '', teammate: true };
  const sections = inboxGroups([task, { ...teammateTask, id: 'running', running: true },
    { ...teammateTask, id: 'waiting', interrupted: true }, { ...teammateTask, id: 'idle' }], now);
  assert.deepEqual(sections.map(s => [s.key,s.total]), [['pinned',1],['inbox-inbox',1],['inbox-working',1],['inbox-snoozed',0],['inbox-archived',0]]);
  assert.deepEqual(sections.flatMap(section => section.rows.map(row => row.id)), ['one', 'waiting', 'running']);
});

test('keep a silently completed home task out of Pending from its persisted policy without live activity', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTask, inboxGroups } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#silent-policy');
  const now = Date.UTC(2026, 11, 17);
  const row = (id, lastTurnInboxPolicy) => homeTask({ id, title: id, status: 'active', workingDir: '/repo',
    updatedAt: new Date(now - 60_000).toISOString(), ...(lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy } : {}) });
  const rows = [row('silent', 'silent'), row('ordinary', null), row('older-host'), row('corrupt', 'loud')];
  assert.equal(rows[0].lastTurnInboxPolicy, 'silent');
  assert.equal('lastTurnInboxPolicy' in rows[3], false);
  const pending = inboxGroups(rows, now).find(section => section.key === 'inbox-inbox').rows.map(item => item.id);
  assert.deepEqual(pending.sort(), ['corrupt', 'older-host', 'ordinary']);
});

test('move a home result to Working while an automatic follow-up runs and back to the same place after it', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTask, inboxGroups } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#background-run');
  const now = Date.UTC(2026, 11, 24, 12);
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const row = (id, patch, signal, schedule) => homeTask({ id, title: id, status: 'active', workingDir: '/repo',
    createdAt: ago(600), userSendAt: ago(500), updatedAt: ago(0), inboxHandledAt: null, ...patch }, signal, schedule);
  const sections = (signal, schedule, patch) => Object.fromEntries(inboxGroups([
    row('silent', { createdAt: ago(300), userSendAt: null, lastActivityAt: null }),
    row('second', { lastActivityAt: ago(60), ...patch }, signal, schedule),
    row('first', { lastActivityAt: ago(30) }),
    { ...row('watched', { lastActivityAt: ago(45), inboxHandledAt: ago(40) }), followingSchedule: true },
    { ...row('quiet', { lastActivityAt: ago(90), inboxHandledAt: ago(80) }), followingSchedule: true },
  ], now).map(section => [section.key, section.rows.map(item => item.id)]));
  const running = { isTurnRunning: true, activityPhase: 'running' };
  const expectSections = (actual, inbox, working) => {
    assert.deepEqual(actual['inbox-inbox'], inbox);
    assert.deepEqual(actual['inbox-working'], working);
  };
  const settled = [['first', 'second', 'silent'], ['watched', 'quiet']];
  const during = [['first', 'silent'], ['watched', 'second', 'quiet']];
  expectSections(sections(), ...settled);
  expectSections(sections(running), ...during);
  expectSections(sections({ ...running, autoRunStartedAtMs: now }), ...during);
  expectSections(sections(undefined, { running: true, latestRunAt: now }), ...during);
  expectSections(sections({ isTurnRunning: false, activityPhase: 'completed', turnInboxPolicy: 'silent' }), ...settled);
});

test('hold a home result in Working until its next automatic run is overdue', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, inboxGroups, scheduleInboxRefresh } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#auto-run-hold');
  const host = 'mac-auto-hold';
  const delivered = Date.parse('2026-12-24T12:00:00.000Z');
  const nextFireAt = delivered + 5 * 60_000;
  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner' };
  app.directoryReady = true;
  app.state.homeDisplay = { ...app.state.homeDisplay, inbox: true };
  app.state.devices = [{ id: host, title: 'Mac' }];
  app.cache = { read: async () => undefined, write: async () => {}, draftTasks: async () => new Set() };
  app.client = {
    openLink: async () => ({ capabilities: [] }),
    closeLink() {},
    async invoke(_host, { channel, args }, _timeout, options) {
      options?.beforeDispatch?.();
      if (channel === 'local-db:sessions:list') {
        const rows = [{
          id: 'held', title: 'Watched task', status: 'active', workingDir: '/repo', inboxHandledAt: null,
          lastActivityAt: new Date(delivered).toISOString(), userSendAt: new Date(delivered - 60_000).toISOString(),
          createdAt: new Date(delivered - 3_600_000).toISOString(), updatedAt: new Date(delivered).toISOString(),
        }];
        return { ok: true, result: rows.filter(row => args[1] === 'all' || row.status === args[1]).slice(0, args[0]) };
      }
      if (channel === 'maker:list-active') {
        return { ok: true, result: { format: 'active-sessions-v2', sessions: [] } };
      }
      if (channel === 'maker:schedule:list') {
        return { ok: true, result: [{
          id: 'watch', name: 'Watch', status: 'active', targetSessionId: 'held',
          cronExpr: '*/5 * * * *', manual: false, recurring: true, nextFireAt, summaryOnly: true,
        }] };
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        return { ok: true, result: { runs: [{
          scheduleId: 'watch', scheduleName: 'Watch', scheduleStatus: 'active', nextFireAt,
          runId: 'r-1', sessionId: 'held', status: 'success', firedAt: delivered, readAt: null,
        }] } };
      }
      if (channel === 'sidebar-settings:get-project-aliases') {
        return { ok: true, result: { aliases: [], mutedProjects: [], platform: 'darwin', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } } };
      }
      return { ok: true, result: [] };
    },
  };
  app.show({ relay: 'online' });
  await app.home.sync(true, true);
  await until(() => app.state.homeIndex.find(row => row.id === 'held')?.scheduleNextFireAt === nextFireAt);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: delivered });
  let groups;
  const refresh = () => {
    const now = Date.now();
    groups = inboxGroups(app.state.homeIndex, now);
    scheduleInboxRefresh(app.state.homeIndex, now, refresh);
  };
  refresh();
  const ids = key => groups.find(section => section.key === key).rows.map(row => row.id);
  assert.deepEqual(ids('inbox-working'), ['held']);
  assert.deepEqual(ids('inbox-inbox'), []);
  t.mock.timers.tick(6 * 60_000 - 1);
  assert.deepEqual(ids('inbox-working'), ['held']);
  t.mock.timers.tick(1);
  assert.deepEqual(ids('inbox-working'), []);
  assert.deepEqual(ids('inbox-inbox'), ['held']);
});

test('put a home result in Pending when a bound schedule failed even if another will run again soon', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, inboxGroups } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#auto-run-failed');
  const host = 'mac-auto-failed';
  const delivered = Date.parse('2026-12-24T12:00:00.000Z');
  const nextFireAt = delivered + 5 * 60_000;
  const failedAt = delivered - 10 * 60_000;
  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner' };
  app.directoryReady = true;
  app.state.homeDisplay = { ...app.state.homeDisplay, inbox: true };
  app.state.devices = [{ id: host, title: 'Mac' }];
  app.cache = { read: async () => undefined, write: async () => {}, draftTasks: async () => new Set() };
  app.client = {
    openLink: async () => ({ capabilities: [] }),
    closeLink() {},
    async invoke(_host, { channel, args }, _timeout, options) {
      options?.beforeDispatch?.();
      if (channel === 'local-db:sessions:list') {
        const rows = [{
          id: 'held', title: 'Watched task', status: 'active', workingDir: '/repo', inboxHandledAt: null,
          lastActivityAt: new Date(delivered).toISOString(), userSendAt: new Date(delivered - 60_000).toISOString(),
          createdAt: new Date(delivered - 3_600_000).toISOString(), updatedAt: new Date(delivered).toISOString(),
        }];
        return { ok: true, result: rows.filter(row => args[1] === 'all' || row.status === args[1]).slice(0, args[0]) };
      }
      if (channel === 'maker:list-active') {
        return { ok: true, result: { format: 'active-sessions-v2', sessions: [] } };
      }
      if (channel === 'maker:schedule:list') {
        return { ok: true, result: [
          { id: 'watch', name: 'Watch', status: 'active', targetSessionId: 'held',
            cronExpr: '*/5 * * * *', manual: false, recurring: true, nextFireAt, summaryOnly: true },
          { id: 'flaky', name: 'Flaky', status: 'active', targetSessionId: 'held',
            cronExpr: '0 * * * *', manual: false, recurring: true, nextFireAt: delivered + 3_600_000, summaryOnly: true },
        ] };
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        return { ok: true, result: { runs: [
          { scheduleId: 'watch', scheduleName: 'Watch', scheduleStatus: 'active', nextFireAt,
            runId: 'r-1', sessionId: 'held', status: 'success', firedAt: delivered, readAt: null },
          { scheduleId: 'flaky', scheduleName: 'Flaky', scheduleStatus: 'active', nextFireAt: delivered + 3_600_000,
            runId: 'r-2', sessionId: 'held', status: 'failed', firedAt: failedAt, readAt: failedAt + 60_000, errorMsg: 'failed' },
        ] } };
      }
      if (channel === 'sidebar-settings:get-project-aliases') {
        return { ok: true, result: { aliases: [], mutedProjects: [], platform: 'darwin', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } } };
      }
      return { ok: true, result: [] };
    },
  };
  app.show({ relay: 'online' });
  await app.home.sync(true, true);
  await until(() => app.state.homeIndex.find(row => row.id === 'held')?.scheduleNextFireAt === nextFireAt);
  const held = app.state.homeIndex.find(row => row.id === 'held');
  assert.equal(held.rightStatus, 'done');
  assert.equal(held.scheduleHasUnreadFailedRun, undefined);
  const ids = (key, now) => inboxGroups(app.state.homeIndex, now).find(section => section.key === key).rows.map(row => row.id);
  assert.deepEqual(ids('inbox-inbox', delivered), ['held']);
  assert.deepEqual(ids('inbox-working', delivered), []);
});

test('read the voice dictionary from its Host and reject a late reply after switching accounts', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#dictionary');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'account-a' };
  app.state.devices = [{id:'computer'}];
  let online = true, release;
  app.available = () => online;
  const saved = new Map();
  app.cache = { read: async key => saved.get(JSON.stringify(key)), write: async (key, val) => saved.set(JSON.stringify(key), val) };
  const calls = [];
  const peer = { id: 'computer', call: async (channel,args) => {
    calls.push([channel,args]); return { ok: true, entries: [{text:'First', frequency:1, aliases:[]}] };
  } };
  app.home.peers.set('computer',peer);
  assert.deepEqual((await app.voiceDictionary()).rows.map(r => r.text), ['First']);
  assert.deepEqual(calls,[['device-link:voice:dictionary:get',[]]]);
  online = false;
  assert.deepEqual((await app.voiceDictionary()).rows.map(r => r.text), ['First']);
  online = true;
  peer.call = () => new Promise(resolve => { release = resolve; });
  const late = app.voiceDictionary();
  await until(() => !!release);
  app.session = { id: 'account-b' };
  release({ ok:true, entries:[{text:'Late',aliases:[]}] });
  assert.deepEqual(await late, { rows:[], available:false });
  online = false;
  assert.deepEqual(await app.voiceDictionary(), { rows:[], available:false });
  assert.equal(saved.size,1);
});

test('voiceDictionary reads an online non-scoped host when Home is filtered to another computer', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-read-non-scoped');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v) };
  app.show({
    account: 'u1', relay: 'online', linked: true,
    devices: [
      { id: 'mac-a', title: 'Mac A', offline: false },
      { id: 'mac-b', title: 'Mac B', offline: false },
    ],
  });
  app.home.scope = 'mac-b';
  app.home.peers.set('mac-b', {
    id: 'mac-b',
    call: async () => ({ ok: true, emittedAt: 1000, stateVector: {}, entries: [] }),
  });
  const opened = [];
  const closed = [];
  app.client = {
    isLinkReady: () => false,
    openLink: async (host) => { opened.push(host); return { capabilities: [] }; },
    closeLink: (host, reason) => { closed.push([host, reason]); },
    invoke: async (host, { channel }) => {
      if (host === 'mac-a' && channel === 'device-link:voice:dictionary:get') {
        return {
          ok: true,
          result: { ok: true, emittedAt: 2000, stateVector: { 'mac-a': '1' }, entries: [{ text: 'Alpha', frequency: 1, aliases: [] }] },
        };
      }
      return { ok: true, result: {} };
    },
  };

  const view = await app.voiceDictionary();
  assert.deepEqual(view.rows.map(r => r.text), ['Alpha']);
  assert.equal(app.home.peers.has('mac-a'), false);
  assert.deepEqual(opened, ['mac-a']);
  assert.deepEqual(closed, []);
});

test('mutateVoiceDictionary applies returned desktop snapshots for add and delete under another Home scope', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-mutate-snapshot');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v) };
  await app.cache.write(
    ['u1', 'mac-a', '', 'voice-dictionary'],
    { entries: [{ text: 'OldTerm', frequency: 1, aliases: [] }], stateVector: { 'mac-a': '1' }, emittedAt: 1000, fetchedAt: 1000 },
  );
  app.show({
    account: 'u1', relay: 'online', linked: true,
    devices: [
      { id: 'mac-a', title: 'Mac A', offline: false },
      { id: 'mac-b', title: 'Mac B', offline: false },
    ],
  });
  app.home.scope = 'mac-b';
  app.home.peers.set('mac-b', {
    id: 'mac-b',
    call: async () => ({ ok: true, emittedAt: 1000, stateVector: { 'mac-a': '1' }, entries: [{ text: 'OldTerm', frequency: 1, aliases: [] }] }),
  });
  app.client = {
    isLinkReady: () => true,
    openLink: async () => ({ capabilities: [] }),
    invoke: async (host, { channel, args }) => {
      assert.equal(host, 'mac-a');
      if (channel === 'device-link:voice:dictionary:mutate') {
        const req = args[0];
        if (req.action === 'add') {
          return {
            ok: true,
            result: {
              ok: true,
              snapshot: {
                ok: true, emittedAt: 2000, stateVector: { 'mac-a': '2' },
                entries: [
                  { text: 'OldTerm', frequency: 1, aliases: [] },
                  { text: 'HarmonyOS', frequency: 1, aliases: [{ text: '鸿蒙', count: 1 }] },
                ],
              },
            },
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            snapshot: {
              ok: true, emittedAt: 3000, stateVector: { 'mac-a': '3' },
              entries: [{ text: 'OldTerm', frequency: 1, aliases: [] }],
            },
          },
        };
      }
      throw new Error('unexpected follow-up read failure');
    },
  };

  const added = await app.settings.mutateVoiceDictionary('mac-a', { action: 'add', text: 'HarmonyOS', aliases: ['鸿蒙'] });
  assert.deepEqual(added.rows.map(r => r.text), ['HarmonyOS', 'OldTerm']);
  assert.deepEqual(added.rows.find(r => r.text === 'HarmonyOS')?.aliases, ['鸿蒙']);
  const removed = await app.settings.mutateVoiceDictionary('mac-a', { action: 'delete', originalText: 'HarmonyOS' });
  assert.deepEqual(removed.rows.map(r => r.text), ['OldTerm']);
});

test('mutateVoiceDictionary falls back to voiceDictionary refresh when host reply omits snapshot', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-mutate-fallback');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v) };
  app.show({
    account: 'u1', relay: 'online', linked: true,
    devices: [{ id: 'mac-a', title: 'Mac A', offline: false }],
  });
  let gets = 0;
  app.home.peers.set('mac-a', {
    id: 'mac-a',
    call: async (channel) => {
      assert.equal(channel, 'device-link:voice:dictionary:get');
      gets++;
      return { ok: true, emittedAt: 2000, stateVector: { 'mac-a': '2' }, entries: [{ text: 'LegacySync', frequency: 1, aliases: [] }] };
    },
  });
  app.client = {
    isLinkReady: () => true,
    invoke: async (_host, { channel }) => {
      assert.equal(channel, 'device-link:voice:dictionary:mutate');
      return { ok: true, result: { ok: true } };
    },
  };

  const view = await app.settings.mutateVoiceDictionary('mac-a', { action: 'add', text: 'LegacySync' });
  assert.equal(gets, 1);
  assert.deepEqual(view.rows.map(r => r.text), ['LegacySync']);
});

test('voiceDictionary read keeps the reliable link open for concurrent settings requests on the same host', async t => {
  let socket;
  const seqByHost = new Map();
  let releaseDict;
  let releaseProviders;
  const receive = (kind, payload, src, id, extra = {}) =>
    socket.emit('message', JSON.stringify({ v: 1, kind, src, dst: 'phone', id, payload, ...extra }));
  globalThis.harmonyPorts = {
    relayUrl: 'ws://fixture.invalid',
    accountUrl: 'https://fixture.invalid',
    directoryUrl: '/devices',
    request: async url => url === '/devices'
      ? { devices: [
        { deviceId: 'mac-a', name: 'Mac A', online: true, platform: 'darwin', remoteControlEnabled: true },
        { deviceId: 'mac-b', name: 'Mac B', online: true, platform: 'darwin', remoteControlEnabled: true },
      ] }
      : [],
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          if (frame.kind === 'hello') {
            return receive('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'u1' }, undefined, frame.id);
          }
          if (frame.kind === 'link-open') {
            return receive('link-accept', {
              appVersion: 'fixture',
              allowlistHash: 'fixture',
              capabilities: ['reliable-transport-v1'],
              transportStreamId: 'stream-' + frame.dst,
            }, frame.dst, frame.id);
          }
          if (frame.kind !== 'invoke') return;
          const sendResult = (result) => {
            const nextSeq = (seqByHost.get(frame.dst) || 0) + 1;
            seqByHost.set(frame.dst, nextSeq);
            receive(
              'invoke-result',
              {
                __cindyDeviceLinkTransport: { version: 1, streamId: 'stream-' + frame.dst, seq: nextSeq },
                data: JSON.stringify({ ok: true, result }),
              },
              frame.dst,
              frame.id,
            );
          };
          const inner = frame.payload?.__cindyDeviceLinkTransport
            ? JSON.parse(frame.payload.data)
            : frame.payload;
          const { channel } = inner;
          if (channel === 'device-link:voice:dictionary:get' && frame.dst === 'mac-a') {
            releaseDict = () => sendResult({ ok: true, emittedAt: 2000, stateVector: { 'mac-a': '1' }, entries: [{ text: 'Alpha', frequency: 1, aliases: [] }] });
            return;
          }
          if (channel === 'maker:provider:list' && frame.dst === 'mac-a') {
            releaseProviders = () => sendResult([{ id: 'p-1', name: 'OpenAI', source: 'custom', connected: true, remoteInvocationEnabled: true }]);
            return;
          }
          sendResult([]);
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-concurrent-settings');
  const app = new Workspace(() => {}, true);
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v), forget: async () => {} };
  app.session = { id: 'u1' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.home.scope = 'mac-b';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });
  await until(() => app.state.relay === 'online' && app.state.devices.length === 2);
  assert.equal(app.home.peers.has('mac-a'), false);

  const dictRead = app.voiceDictionary();
  await until(() => !!releaseDict);
  const providersRead = app.settings.listShareableProviders('mac-a');
  await until(() => !!releaseProviders);
  releaseDict();
  const dictView = await dictRead;
  assert.deepEqual(dictView.rows.map(r => r.text), ['Alpha']);
  releaseProviders();
  const providers = await providersRead;
  assert.deepEqual(providers, [{ id: 'p-1', name: 'OpenAI' }]);
});

test('computers that never answer do not hold up the voice dictionary, and their late replies are kept only while they belong', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-unresponsive');
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v) };
  const saved = (host, owner = 'u1') => store.get(JSON.stringify([owner, host, '', 'voice-dictionary']))?.entries.map(entry => entry.text);
  const snapshot = (text, emittedAt) => ({ ok: true, emittedAt, entries: [{ text, frequency: 1, aliases: [] }] });
  const silent = ['back-later', 'removed', 'switched', 'never-a', 'never-b', 'never-c'];
  await app.cache.write(['u1', 'back-later', '', 'voice-dictionary'], { ...snapshot('Cached', 1000), fetchedAt: 1000 });
  app.show({ account: 'u1', relay: 'online', linked: true,
    devices: [...silent, 'selected'].map(id => ({ id, title: id, offline: false })) });
  app.home.scope = 'selected';
  app.home.peers.set('selected', { id: 'selected', call: async () => snapshot('Selected', 1500) });
  const answers = new Map();
  app.client = {
    isLinkReady: () => true,
    invoke: (host, { channel }) => channel === 'device-link:voice:dictionary:mutate'
      ? Promise.resolve({ ok: true, result: { ok: true, snapshot: snapshot('Added', 2000) } })
      : new Promise(resolve => { answers.set(host, text => resolve({ ok: true, result: snapshot(text, 3000) })); }),
  };

  let view;
  const reading = app.voiceDictionary().then(value => { view = value; });
  await settle();
  assert.deepEqual([...answers.keys()], silent);
  assert.deepEqual(saved('selected'), ['Selected']);
  assert.equal(view, undefined);
  t.mock.timers.tick(5000);
  await settle();
  assert.deepEqual(view?.rows.map(row => row.text), ['Selected']);
  await reading;
  const added = await app.settings.mutateVoiceDictionary('selected', { action: 'add', text: 'Added' });
  assert.deepEqual(added.rows.map(row => row.text), ['Added']);

  answers.get('back-later')('Late');
  await settle();
  assert.deepEqual(saved('back-later'), ['Late']);
  app.show({ devices: app.state.devices.filter(device => device.id !== 'removed') });
  answers.get('removed')('Late');
  await settle();
  assert.equal(saved('removed'), undefined);
  app.session = { id: 'u2' };
  answers.get('switched')('Late');
  await settle();
  assert.equal(saved('switched'), undefined);
  assert.equal(saved('switched', 'u2'), undefined);
});

test('a voice dictionary save survives an older read that finishes storing after it', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#voice-dict-save-order');
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  let finishOlder;
  app.cache = {
    read: async k => store.get(JSON.stringify(k)),
    write: async (k, v) => {
      if (v.entries[0].text === 'Older') await new Promise(resolve => { finishOlder = resolve; });
      if (v.entries[0].text === 'Unwritable') throw new Error('disk full');
      store.set(JSON.stringify(k), v);
    },
  };
  app.show({ account: 'u1', relay: 'online', linked: true, devices: [{ id: 'mac-a', title: 'Mac A', offline: false }] });
  const snapshot = (text, emittedAt) => ({ ok: true, emittedAt, entries: [{ text, frequency: 1, aliases: [] }] });
  app.home.peers.set('mac-a', { id: 'mac-a', call: async () => snapshot('Older', 1000) });
  let clock = 1000;
  app.client = {
    isLinkReady: () => true,
    invoke: async (_host, { args }) => ({ ok: true, result: { ok: true, snapshot: snapshot(args[0].text, clock += 1000) } }),
  };
  const save = text => app.settings.mutateVoiceDictionary('mac-a', { action: 'add', text });
  const texts = view => view.rows.map(row => row.text);

  const reading = app.voiceDictionary();
  await settle();
  assert.equal(typeof finishOlder, 'function');
  const saving = save('Newer');
  await settle();
  finishOlder();
  await reading;
  assert.deepEqual(texts(await saving), ['Newer']);
  assert.deepEqual([...store.values()].map(value => value.entries[0].text), ['Newer']);

  const [, next] = await Promise.all([save('Unwritable'), save('Next')]);
  assert.deepEqual(texts(next), ['Next']);
  assert.equal(app.home.dictionarySaves.size, 0);
});

test('admit an invited guest, read and send on its scoped link, then clear access on revocation', async t => {
  t.after(()=>{ delete globalThis.harmonyPorts; });
  const token='a'.repeat(43), log=[], messages=[];
  let joinError;
  const entry={sharedTaskId:'shared-1',sessionId:'guest-task',ownerAccountId:'other-account',hostDeviceId:'fixture-host',title:'Fixture',revision:1,sessionSource:null};
  const app=await roomFixture('guest-parity',async(url,body,auth)=>{
    assert.equal(auth,'test-only');log.push(url);
    if(url.endsWith('/join')){
      assert.equal(body.invitation,token);
      if(joinError) throw joinError;
      return {sharedTaskId:entry.sharedTaskId,memberId:'guest',status:'joined',created:true};
    }
    return {sharedTasks:[entry]};
  });
  const opened=[],closed=[],inputs=[];let denied=false;
  app.client={hasServerCapability:()=>true,openLink:async (p,hello)=>{
      assert.ok(hello.protocolVersion);assert.ok(hello.controllerName);
      assert.ok(hello.capabilities.includes('shared-task-v2'),'guest link must advertise shared tasks');
      opened.push(p);
    },closeLink:p=>{closed.push(p);},
    async invoke(peer,{channel,args},_timeout,{beforeDispatch}){
      beforeDispatch();assert.equal(opened[0],peer);assert.notEqual(peer,entry.hostDeviceId);
      if(denied)return {ok:false,error:{code:'IPC_ERROR',message:'[PERMISSION_DENIED] fixture'}};
      if(channel==='local-db:sessions:get')return {ok:true,result:{id:entry.sessionId,source:null,agentKind:'codex'}};
      if(channel==='device-link:subscribe'){
        assert.deepEqual(args[0].topics,['session:'+entry.sessionId]);
        assert.ok(args[0].capabilities.includes('shared-task-v2'));
        return {ok:true,result:{}};
      }
      if(channel==='local-db:messages:list'){
        if(args[1].limit>32)return {ok:false,error:{code:'PAYLOAD_TOO_LARGE'}};
        const start=args[1].before?messages.findIndex(m=>m.id===args[1].before)+1:0;
        return {ok:true,result:messages.slice(start,start+args[1].limit)};
      }
      assert.equal(channel,'maker:input:enqueue');assert.equal(args[0],entry.sessionId);
      assert.deepEqual(args[1].createOpts,{agentKind:'codex'});
      inputs.push(args[1]);
      messages.unshift({id:args[1].clientId,clientId:args[1].clientId,sessionId:entry.sessionId,content:JSON.parse(args[1].persistedContent),role:'user',createdAt:new Date().toISOString()});
      return {ok:true,result:{}};
    }};
  const guest=app.guestTasks;
  t.after(() => guest.close());
  await assert.rejects(guest.join('https://foreign.invalid/shared-task/join#'+token));
  const nativeOnly = {v:2,kind:'shared-task',invitation:'A'.repeat(43),networkId:'test',rootPublicKey:'A'.repeat(43),
    resourceId:'project',hostDeviceId:'fixture-host',region:'cn'};
  const nativeUrl='https://fixture.invalid/api/agent-net/shared-task/join#an2.'+Buffer.from(JSON.stringify(nativeOnly)).toString('base64url');
  await assert.rejects(guest.join(nativeUrl), error=>error.feedbackKey==='guest_agent_net');
  assert.equal(log.length,0);
  for (const [failure, expected] of [
    [{ httpStatus: 404 }, 'guest_invite_unavailable'],
    [{ httpStatus: 403, code: 'PERMISSION_DENIED' }, 'guest_invite_renew'],
    [{ httpStatus: 503 }, undefined],
  ]) {
    joinError = Object.assign(new Error('Join request failed'), failure);
    await assert.rejects(guest.join(token), error => expected ? error.feedbackKey === expected : error === joinError);
  }
  joinError = undefined;
  assert.equal(await guest.join(token),entry.sharedTaskId);
  assert.deepEqual(await guest.list(),[{id:entry.sharedTaskId,title:entry.title}]);
  const {taskLink}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#guest-routing');
  const peer=JSON.stringify([entry.sharedTaskId,'host',null,entry.hostDeviceId]).padEnd(129,'~');
  const uri='cindy://session/guest-task?device='+encodeURIComponent(peer);
  assert.equal(taskLink(uri).host,peer);
  assert.equal(taskLink(uri+'x'),undefined);
  await assert.rejects(guest.linkTarget({task:'unrelated-task',host:peer}));
  const hostless=await guest.linkTarget({task:entry.sessionId,message:'earlier'});
  assert.equal(hostless.id,entry.sharedTaskId);
  app.external({taskLink:taskLink(uri)});
  await app.openNotification();
  assert.deepEqual(app.guestTarget,{id:entry.sharedTaskId,task:entry.sessionId,host:entry.hostDeviceId,message:''});
  await assert.rejects(guest.open(entry.sharedTaskId,{...app.guestTarget,host:'wrong-host'}));
  assert.equal((await guest.open(entry.sharedTaskId,app.guestTarget)).rows.length,0);
  await guest.send('hello fixture');
  assert.equal((await guest.history()).rows[0].title,'hello fixture');
  for(let i=0;i<34;i++)messages.unshift({id:'page-'+i,sessionId:entry.sessionId,role:'assistant',content:'Message '+i,createdAt:new Date(100000+i).toISOString()});
  const latest=await guest.history(), earlier=await guest.history(latest.before);
  assert.equal(latest.rows.length,30);assert.equal(earlier.rows.length,5);assert.equal(earlier.before,'');
  assert.equal(new Set([...earlier.rows,...latest.rows].map(r=>r.id)).size,35);
  const currentGuest = guest.active;
  const target = { ...app.guestTarget, message: 'page-0' };
  const expanded = await guest.historyForLink(target, latest);
  assert.equal(guest.active, currentGuest);
  assert.equal(latest.rows.length, 30);
  assert.equal(expanded.rows.length, 35);
  assert.equal(expanded.rows.some(row => row.id === target.message), true);
  assert.equal(expanded.before, '');
  await assert.rejects(guest.historyForLink({ ...target, host: 'another-host' }, latest), { feedbackKey: 'guest_closed' });
  const originalHistory = guest.history;
  let reads = 0;
  guest.history = async cursor => {
    reads++;
    assert.ok(reads <= 6);
    return { rows: [{ id: 'older-' + reads, clientId: 'client-' + reads }], before: reads === 6 ? '' : cursor + '-earlier' };
  };
  try {
    assert.equal(await guest.historyForLink({ ...target, message: latest.rows[0].id }, latest), latest);
    assert.equal(reads, 0);
    const byClient = await guest.historyForLink({ ...target, message: 'client-1' }, latest);
    assert.equal(byClient.rows[0].clientId, 'client-1');
    assert.equal(reads, 1);
    const deep = await guest.historyForLink({ ...target, message: 'client-5' }, latest);
    assert.equal(deep.rows[0].clientId, 'client-5');
    assert.equal(reads, 5);
    assert.ok(deep.before);
    const missing = await guest.historyForLink({ ...target, message: 'unknown' }, deep);
    assert.equal(missing.before, '');
    assert.equal(reads, 6);
    const cursors = [];
    guest.history = async cursor => {
      cursors.push(cursor);
      assert.ok(cursors.length <= 2);
      return { rows: [{ id: 'overlap' }], before: cursors.length === 1 ? 'previous' : latest.before };
    };
    const cyclic = await guest.historyForLink(target, latest);
    assert.deepEqual(cursors, [latest.before, 'previous']);
    assert.equal(cyclic.rows.filter(row => row.id === 'overlap').length, 1);
    assert.equal(cyclic.before, '');
    let current = true;
    guest.history = async () => {
      assert.equal(current, true);
      current = false;
      return { rows: [], before: 'next' };
    };
    assert.equal(await guest.historyForLink(target, latest, () => current), latest);
    assert.equal(current, false);
    let hiddenReads = 0;
    guest.history = async () => {
      assert.equal(++hiddenReads, 1);
      guest.setForeground(false);
      return { rows: [], before: 'paused' };
    };
    assert.equal((await guest.historyForLink(target, latest)).before, 'paused');
    assert.equal(hiddenReads, 1);
    guest.setForeground(true);
    const epoch = app.authEpoch;
    guest.history = async () => {
      app.authEpoch++;
      return { rows: [{ id: target.message }], before: '' };
    };
    await assert.rejects(guest.historyForLink(target, latest), { feedbackKey: 'guest_closed' });
    app.authEpoch = epoch;
    const blocked = Promise.withResolvers();
    guest.history = () => blocked.promise;
    const stale = guest.historyForLink(target, latest);
    guest.close();
    blocked.resolve(earlier);
    await assert.rejects(stale, { feedbackKey: 'guest_closed' });
  } finally {
    guest.history = originalHistory;
  }
  const extra = Array.from({ length: 99 }, (_, i) => ({
    id:'extra-'+i, sessionId:entry.sessionId, role:'assistant', content:'Extra '+i,
    createdAt:new Date(200000-i).toISOString()
  }));
  messages.unshift(...extra);
  const distant = await guest.open(entry.sharedTaskId, target);
  assert.equal(distant.rows.length, messages.length);
  assert.equal(new Set(distant.rows.map(row=>row.id)).size, messages.length);
  assert.ok(distant.rows.some(row=>row.id===target.message));
  assert.equal(distant.before, '');
  messages.splice(0,extra.length);
  const anchored=await guest.open(entry.sharedTaskId,{...app.guestTarget,message:'page-0'});
  assert.equal(anchored.rows.length,35);
  assert.ok(anchored.rows.some(row=>row.id==='page-0'));
  messages.unshift({id:'shared-question',sessionId:entry.sessionId,role:'ask_user',content:{
    requestId:'shared-request',status:'expired',questions:[{id:'mode',question:'Which mode?'}]}});
  const guestPage=await guest.history();
  assert.equal(guestPage.rows.find(r=>r.id==='shared-question').questionHistory.canFollowUp,true);
  const answer=[{key:'mode',value:'Light'}];
  await assert.rejects(guest.followUp('another-share','shared-question',answer));
  await guest.followUp(entry.sharedTaskId,'shared-question',answer);
  assert.match(inputs.at(-1).clientId,/^question-reply:followup:shared-request:/);
  assert.equal(JSON.parse(inputs.at(-1).persistedContent).text,'> Which mode?\n\nLight');
  assert.ok(inputs.at(-1).text.includes('<cindy_question_context>'));
  guest.changed(opened[0],'local-db:messages:created',{sessionId:'other'});
  guest.changed(opened[0],'local-db:messages:created',{sessionId:entry.sessionId});
  await until(()=>app.state.guestRevision===1);
  denied=true;
  await assert.rejects(guest.history());
  assert.equal(app.state.guestLost,1);
  assert.deepEqual(closed,opened);
  await assert.rejects(guest.send('late'));
  await assert.rejects(guest.followUp(entry.sharedTaskId,'shared-question',answer));

  denied=false;
  const checks=[];
  guest.api.get=id=>new Promise((resolve,reject)=>{
    assert.equal(id,entry.sharedTaskId);
    checks.push({resolve,reject});
  });
  t.after(()=>guest.close());
  await guest.open(entry.sharedTaskId);
  assert.equal(checks.length,1,'a foreground guest must watch its membership');
  guest.setForeground(false);
  const gone=Object.assign(new Error('Membership removed'),{httpStatus:404,code:'NOT_FOUND'});
  checks[0].reject(gone);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.state.guestLost,1);
  guest.setForeground(true);
  guest.setForeground(true);
  assert.equal(checks.length,2);
  checks[1].reject(gone);
  await until(()=>app.state.guestLost===2);
  assert.equal(guest.active,undefined);
  assert.deepEqual(closed,opened);
  await assert.rejects(guest.send('after removal'));
});

test('select models and configure a separate row in new and existing tasks', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const app = await roomFixture('model-row-actions', async () => assert.fail());
  const model = { id: 'same', name: 'Same', efforts: ['low', 'high'], displayEfforts: ['low', 'high', 'ultra'],
    defaultEffort: 'low', supportsFastMode: true };
  const providers = ['one', 'two'].map(id => ({
    id, name: id, connected: true, agents: ['codex'], routing: { codex: {} }, models: { codex: [model] }
  }));
  const writes = [];
  let session, legacy = false, atomic = true, deny = false, fastAvailable = true, sessionReads = 0;
  app.show({ task: '', device: 'test-host', linked: true });
  app.invoke = async (channel, args, version) => {
    app.guard(version);
    switch (channel) {
      case 'maker:get-new-maker-defaults': return { selectedAgentKind: 'codex', model: legacy ? 'same' : '',
        providerId: legacy ? 'two' : '', permissionMode: 'ask' };
      case 'maker:list-available-agents': return ['codex'];
      case 'maker:provider:list':
        if (legacy) throw Object.assign(new Error('unsupported directory'), { code: 'NOT_FOUND' });
        return { providers };
      case 'maker:get-capabilities': return fastAvailable === undefined ? undefined :
        { availableModels: [model], hasFastMode: fastAvailable, supportsModelWindowSwitchGuard: atomic };
      case 'local-db:sessions:get-many': return [];
      case 'local-db:sessions:get': sessionReads++; return { ...session };
      case 'maker:get-session-agent-switch-intent': return null;
      case 'maker:create-session':
        session = { ...args[0] }; writes.push(channel); return { sessionId: session.id };
      case 'maker:set-model':
        writes.push([channel, args[2], args[4]]);
        if (deny) return { contextTokensForConfirmation: 0 };
        Object.assign(session, { model: args[1], providerId: args[2] }, args[4]);
        return {};
      case 'maker:set-effort': session.effort = args[1]; writes.push(channel); return {};
      case 'maker:set-fast-mode': session.fastMode = args[1]; writes.push(channel); return {};
      default: assert.fail(channel);
    }
  };
  app.openTask = async () => {
    app.resetTask(); app.ready = true;
    app.show({ task: session.id, agent: 'codex', model: session.model, provider: session.providerId,
      effort: session.effort, fastMode: session.fastMode, running: false });
  };
  app.beginNew();
  const [first, second] = await app.preferences('model');
  assert.equal(app.state.model, '');
  assert.deepEqual(second.efforts, ['low', 'high']);
  await assert.rejects(app.setModelParameter(second.id, { effort: 'ultra' }));
  await app.setModelParameter(second.id, { effort: 'high' });
  await app.setModelParameter(second.id, { fastMode: true });
  assert.equal((await app.modelSettings(first.id)).effort, 'low');
  assert.equal(app.state.model, '');
  assert.deepEqual(writes, []);
  await app.applyPreference('model', second.id);
  assert.deepEqual([app.state.model, app.state.provider, app.state.effort, app.state.fastMode], ['same', 'two', 'high', true]);
  await app.create('', '', '', '', true);
  assert.deepEqual([session.model, session.providerId, session.effort, session.fastMode], ['same', 'two', 'high', true]);
  await app.preferences('model');
  await app.setModelParameter(first.id, { effort: 'high' });
  assert.deepEqual(writes, ['maker:create-session']);
  assert.equal(app.state.provider, 'two');
  await app.setModelParameter(second.id, { effort: 'low' });
  assert.equal(session.effort, 'low');
  deny = true;
  const beforeDenial = sessionReads;
  await assert.rejects(app.applyPreference('model', first.id));
  assert.equal(sessionReads, beforeDenial);
  assert.equal(app.state.provider, 'two');
  deny = false;
  await app.applyPreference('model', first.id);
  assert.deepEqual(writes.at(-1), ['maker:set-model', 'one', { effort: 'high', fastMode: false }]);
  assert.equal(app.state.provider, 'one');
  assert.equal(session.fastMode, false);
  atomic = false;
  await app.preferences('model');
  await app.applyPreference('model', second.id);
  assert.deepEqual([session.providerId, session.effort, session.fastMode], ['two', 'low', true]);
  assert.deepEqual(writes.slice(-3), [['maker:set-model', 'two', undefined], 'maker:set-effort', 'maker:set-fast-mode']);
  fastAvailable = false;
  await app.preferences('model');
  assert.equal((await app.modelSettings(first.id)).supportsFast, false);
  await assert.rejects(app.setModelParameter(first.id, { fastMode: true }));
  fastAvailable = undefined;
  await app.preferences('model');
  assert.equal((await app.modelSettings(first.id)).supportsFast, false);
  fastAvailable = true;

  app.resetTask();
  app.show({ task: '', device: 'different-host', model: '', provider: '' });
  app.beginNew();
  await app.preferences('model');
  assert.equal((await app.modelSettings(first.id)).effort, 'low');
  legacy = true;
  await app.configureNew();
  const [flat] = await app.preferences('model');
  assert.equal(app.state.legacyPicker, true);
  await app.applyPreference('model', flat.id);
  assert.equal(app.state.model, 'same');
  await app.create('', '', '', '', true);
  assert.equal(session.providerId, 'two');
});

test('new task uses the selected worktree branch and only cleans an uncertain reservation after confirmation',async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const app=await roomFixture('new-tree-parity',async()=>assert.fail());
  const ops=[],trees=[],sessions=[];
  app.show({device:'fixture-host',linked:true});app.ready=true;
  let fail=true;
  app.invoke=async(channel,args)=>{
    ops.push(channel);
    if(channel==='worktree:detect-cwd')return {gitInstalled:true,isGitRepo:true,isInsideWorktree:false,supportsRecoveryKeyDiscard:true,repoRoot:'/fixture',currentBranch:'main'};
    if(channel==='worktree:list-branches')return {branches:['main','review']};
    if(channel==='local-db:sessions:get-many')return [];
    if(channel==='maker:get-new-maker-defaults')return {model:'fixture-model',selectedAgentKind:'codex'};
    if(channel==='worktree:create'){
      const r=args[0];trees.push(r);
      assert.equal(r.sourceBranch,'review');
      if(fail){fail=false;throw Error('lost-worktree-ack');}
      return {ok:true,meta:{...r,name:'test',path:'/fixture-tree',branch:'work/review',createdAt:'2026-12-01'}};
    }
    if(channel==='worktree:cancel-precreated'){assert.equal(args[0].recoveryKey,trees[0].recoveryKey);return {discarded:true};}
    if(channel==='maker:create-session'){sessions.push(args[0]);return {sessionId:args[0].id};}
    assert.fail(channel);
  };
  app.openTask=async id=>{app.show({task:id});};
  assert.deepEqual((await app.worktreeChoices('/fixture',true)).branches,['main','review']);
  const choice={baseRepo:'/fixture',sourceBranch:'review'};
  const create=key=>app.create('', '/fixture', '', '',true,choice,key);
  await assert.rejects(create(),/lost-worktree-ack/);
  await assert.rejects(create(),e=>e.feedbackKey==='worktree_pending');
  assert.equal(ops.includes('worktree:cancel-precreated'),false);
  assert.equal(sessions.length,0);
  const key=await app.pendingWorktreeCleanup();assert.equal(key,trees[0].recoveryKey);
  await create(key);
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].workingDir,'/fixture-tree');
  assert.equal(sessions[0].id,trees[1].sessionId);
  assert.equal(ops.filter(c=>c==='worktree:cancel-precreated').length,1);
});

test('group invitations, roles and reactions stay bound to the current group identity', async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const id=roomUuid(911), self=roomUuid(912), moderator=roomUuid(913), target=roomUuid(914);
  const token='a'.repeat(43),share='b'.repeat(32),calls=[];
  const app=await roomFixture('group-admin-parity',async(url,body,_auth,method,actor)=>{
    calls.push({url,body,method,actor});
    if(url.endsWith('/api/shares'))return {schemaVersion:1,kind:'chat-invite',includeAttribution:true,shareId:share,url:new URL(url).origin+'/chat-invite/'+share};
    if(url.endsWith('/invite-links'))return {token,expiresAt:null,reusable:true};
    if(url.endsWith('/members')||url.endsWith('/transfer'))return {ok:true};
    assert.fail(url);
  });
  const c=app.companions, room=c.open={group:true,id,key:'group-fixture',host:'',messages:new Map()};
  const profile={title:'QA',self,managerId:moderator,managerRole:'owner',revision:3,writable:true,
    members:[{id:target,kind:'human',role:'member'}]};
  c.groups.rows.set(id,{profile});c.refresh=async()=>{};
  assert.ok(app.groupChoices(target).includes('transfer'));
  await app.manageGroup('promote',target);
  assert.equal(calls.at(-1).actor,moderator);assert.equal(calls.at(-1).body.role,'admin');
  await app.manageGroup('transfer',target);
  assert.ok(calls.at(-1).url.endsWith('/transfer'));
  assert.ok((await app.groupInvitation()).endsWith('/chat-invite/'+share));
  assert.equal(calls.at(-1).body.actorId,moderator);
  profile.managerId=undefined;profile.allowInvites=false;
  const count=calls.length;
  await assert.rejects(app.manageGroup('remove',target));await assert.rejects(app.groupInvitation());
  assert.equal(calls.length,count);
  profile.allowInvites=true;await app.groupInvitation();
  assert.equal(calls.at(-1).body.actorId,self);
  c.open=undefined;
  assert.throws(()=>c.actions.groupChoices(room));
});

test('an online companion call honors microphone permission, mute, owner scope and hangup',async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const app=await roomFixture('companion-call-parity',async()=>assert.fail());
  app.show({device:'computer',task:'session',taskCompanion:{id:'bot'},linked:true});
  app.ready=true;
  let perm='denied', opened=0, stopped=0;const muted=[],operations=[],cues=[];
  app.native={callPermission:async()=>perm,callAudio:async options=>{
    opened++;assert.equal(options.sampleRate,16000);assert.ok(options.canStart());
    return {stop:async()=>{stopped++;},setCaptureMuted:async value=>{muted.push(value);},stopPlayback:async()=>({itemId:null,playedMs:0}),playCue:async kind=>{cues.push(kind);}};
  }};
  app.client={async invoke(peer,{args:[op]},_timeout,opts){
    opts.beforeDispatch();assert.equal(opts.noResultCache,true);assert.equal(peer,'computer');operations.push(op);
    return {ok:true,result:op.op==='start'?{callId:op.callId,sessionId:'session',inputGeneration:1,modelName:'fixture',voice:'fixture',playInteractionSound:opened===0}:{}};
  }};
  await app.beginCompanionCall();assert.equal(app.state.callError,'permission');assert.equal(operations.length,0);
  await app.endCompanionCall();perm='granted';await app.beginCompanionCall();
  assert.equal(app.state.callPhase,'listening');assert.equal(opened,1);
  assert.equal(operations[0].botId,'bot');assert.equal(operations[0].sessionId,'session');
  await app.muteCompanionCall();assert.ok(muted.includes(true));
  await app.endCompanionCall();assert.equal(stopped,1);assert.equal(operations.at(-1).op,'end');
  assert.deepEqual(cues,['connected']);
  await app.beginCompanionCall();
  assert.equal(app.state.callPhase, 'listening');
  await app.endCompanionCall();
  assert.deepEqual(cues,['connected']);
  app.ready=false;await assert.rejects(app.beginCompanionCall());
});

test('a companion call sends microphone PCM from the native adapter to the computer',async t=>{
  const systemAbortController=globalThis.AbortController;
  const capture=new Map();
  const device=callbacks=>({on:(event,listener)=>callbacks.set(event,listener),start:async()=>{},stop:async()=>{},release:async()=>{},flush:async()=>{}});
  const streams=[];
  globalThis.harmonyCallAudio={
    createAudioCapturer:async({streamInfo})=>{streams.push(streamInfo);return device(capture);},createAudioRenderer:async()=>device(new Map()),
    AudioSampleFormat:{},AudioEncodingType:{},SourceType:{},StreamUsage:{},AudioDataCallbackResult:{},InterruptType:{},
  };
  t.after(()=>{globalThis.AbortController=systemAbortController;delete globalThis.harmonyCallAudio;delete globalThis.harmonyPorts;});
  const ports={
    '@ohos.multimedia.audio':'export default globalThis.harmonyCallAudio',
    '@ohos.abilityAccessCtrl':'export default {createAtManager:()=>({requestPermissionsFromUser:async()=>({authResults:[0]})})}',
    '@ohos.util':'export default {Base64Helper:class {}}',
  };
  const adapter=await build({
    entryPoints:[fileURLToPath(new URL('../entry/src/main/ets/services/callAudio.js',import.meta.url))],
    bundle:true,write:false,format:'esm',
    plugins:[{name:'call-audio-ports',setup(builder){
      builder.onResolve({filter:/^@ohos\./},args=>({path:args.path,namespace:'port'}));
      builder.onLoad({filter:/.*/,namespace:'port'},args=>({contents:ports[args.path]}));
    }}],
  });
  const {callAudio,callPermission}=await import('data:text/javascript;base64,'+Buffer.from(adapter.outputFiles[0].text).toString('base64'));
  const app=await roomFixture('companion-call-uplink',async()=>assert.fail());
  app.show({device:'computer',task:'session',taskCompanion:{id:'bot'},linked:true});
  app.ready=true;
  t.after(()=>app.endCompanionCall());
  const chunks=[],operations=[];
  app.native={callPermission,callAudio:options=>callAudio({...options,onChunk:chunk=>{chunks.push(chunk);options.onChunk(chunk);}})};
  app.client={async invoke(_peer,{args:[op]},_timeout,opts){
    opts.beforeDispatch();operations.push(op);
    return {ok:true,result:op.op==='start'?{callId:op.callId,sessionId:'session',inputGeneration:7,modelName:'fixture',voice:'fixture'}:{}};
  }};

  globalThis.AbortController=undefined;
  await app.beginCompanionCall();
  assert.equal(app.state.callError,null);
  assert.equal(app.state.callPhase,'listening');
  const spoken=[2560,3200].map((bytes,index)=>new Uint8Array(new Int16Array(bytes/2).fill(1000*(index+1)).buffer));
  const before=Date.now();
  for(const pcm of spoken){capture.get('readData')(pcm.buffer);await pause(0);}
  const after=Date.now();

  const audio=operations.filter(op=>op.op==='audio');
  assert.deepEqual(audio.map(op=>[op.callId,op.inputGeneration]),audio.map(()=>[operations[0].callId,7]));
  assert.deepEqual(Buffer.concat(audio.map(op=>Buffer.from(op.pcmBase64,'base64'))),Buffer.concat(spoken));
  assert.deepEqual(chunks.map(({trace})=>[trace.chunkIndex,trace.sampleRate,trace.durationMs]),
    [[0,streams[0].samplingRate,80],[1,streams[0].samplingRate,100]]);
  for(const {trace,timestampSource} of chunks){
    assert.equal(timestampSource,'delivery');
    assert.ok(trace.capturedAt>=before && trace.capturedAt<=trace.convertedAt && trace.convertedAt<=after);
  }
  await app.endCompanionCall();
  assert.equal(operations.at(-1).op,'end');
});

test('backgrounding pauses a companion call and aborts in-flight audio startup',async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const app=await roomFixture('companion-call-background',async()=>assert.fail());
  app.show({device:'computer',task:'session',taskCompanion:{id:'bot'},linked:true});
  app.ready=true;
  let permCalls=0, opened=0, stopped=0, lastCanStart=null;
  let permHook=null, startHook=null, audioHook=null;
  const operations=[];
  let endResolve=null;
  const nextEnd=()=>new Promise(resolve=>{endResolve=resolve;});
  app.native={
    callPermission:async()=>{
      permCalls++;
      return permHook?permHook():'granted';
    },
    callAudio:async options=>{
      opened++;lastCanStart=options.canStart;
      assert.ok(options.canStart());
      if(audioHook)await audioHook(options);
      return {stop:async()=>{stopped++;},setCaptureMuted:async()=>{},stopPlayback:async()=>({itemId:null,playedMs:0}),playCue:async()=>{}};
    }
  };
  app.client={async invoke(peer,{args:[op]},_timeout,opts){
    opts.beforeDispatch();assert.equal(peer,'computer');operations.push(op);
    if(op.op==='end'){const done=endResolve;endResolve=null;done?.();return {ok:true,result:{}};}
    if(op.op==='start' && startHook)await startHook(op);
    return {ok:true,result:op.op==='start'?{callId:op.callId,sessionId:'session',inputGeneration:1,modelName:'fixture',voice:'fixture'}:{}};
  }};

  await app.beginCompanionCall();
  assert.equal(app.state.callPhase,'listening');assert.equal(opened,1);assert.equal(lastCanStart(),true);
  const pausedEnd=nextEnd();
  app.background();
  assert.equal(lastCanStart(),false);
  await pausedEnd;
  assert.equal(app.state.callPhase,'paused');assert.equal(stopped,1);assert.equal(operations.at(-1).op,'end');
  await assert.rejects(app.beginCompanionCall());
  app.foreground();
  await app.endCompanionCall();
  assert.equal(app.state.callPhase,'');assert.equal(stopped,1);
  assert.equal(operations.filter(op=>op.op==='end').length,1);

  const opsBeforeEarly=operations.length, permBeforeEarly=permCalls;
  const earlyStart=app.beginCompanionCall();
  app.background();
  await earlyStart;
  assert.equal(app.state.callPhase,'paused');assert.equal(permCalls,permBeforeEarly);
  assert.equal(opened,1);assert.equal(operations.length,opsBeforeEarly);
  app.foreground();await app.endCompanionCall();

  let enteredPerm, releasePerm;
  const permGate=new Promise(r=>{enteredPerm=r;});
  const permRelease=new Promise(r=>{releasePerm=r;});
  permHook=async()=>{enteredPerm();return permRelease;};
  const opsBeforePerm=operations.length;
  const permStart=app.beginCompanionCall();
  await permGate;
  app.background();
  releasePerm('granted');
  await permStart;
  permHook=null;
  assert.equal(app.state.callPhase,'paused');assert.equal(opened,1);assert.equal(operations.length,opsBeforePerm);
  app.foreground();await app.endCompanionCall();

  let enteredStart, releaseStart;
  const startGate=new Promise(r=>{enteredStart=r;});
  const startRelease=new Promise(r=>{releaseStart=r;});
  startHook=async()=>{enteredStart();await startRelease;};
  const startInflight=app.beginCompanionCall();
  await startGate;
  const rpcEnd=nextEnd();
  app.background();
  releaseStart();
  await Promise.all([startInflight,rpcEnd]);
  startHook=null;
  assert.equal(app.state.callPhase,'paused');assert.equal(opened,1);assert.equal(operations.at(-1).op,'end');
  app.foreground();await app.endCompanionCall();

  let enteredAudio, releaseAudio;
  const audioGate=new Promise(r=>{enteredAudio=r;});
  const audioRelease=new Promise(r=>{releaseAudio=r;});
  audioHook=async()=>{enteredAudio();await audioRelease;};
  const audioInflight=app.beginCompanionCall();
  await audioGate;
  const audioEnd=nextEnd();
  app.background();
  assert.equal(lastCanStart(),false);
  releaseAudio();
  await Promise.all([audioInflight,audioEnd]);
  audioHook=null;
  assert.equal(app.state.callPhase,'paused');assert.equal(opened,2);assert.equal(stopped,2);
  assert.equal(operations.at(-1).op,'end');
  app.foreground();await app.endCompanionCall();
});

test('park accounts and restore across restarts without exposing tokens or deleting another account’s drafts',async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const vault=new Map(), refreshes=[], invalid=new Set();
  globalThis.harmonyPorts={
    accountUrl:'https://account.invalid', deviceIdentity:async()=>'phone',
    readSession:async(key='active')=>structuredClone(vault.get(key)),
    saveSession:async(value,key='active')=>{if(value)vault.set(key,structuredClone(value));else vault.delete(key);},
    request:async(_url,{refreshToken})=>{
      refreshes.push(refreshToken);
      if(invalid.has(refreshToken))throw Object.assign(Error('expired'),{httpStatus:401});
      return {membership:{id:refreshToken[0],displayName:refreshToken[0]},refreshToken:refreshToken+'x',accessToken:'fixture'};
    }};
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#parked-accounts');
  const make=async()=>{const w=new Workspace(()=>{});w.start=()=>{};await w.init({config:{language:'en'}});return w;};
  const a=await make();
  await a.accept({membership:{id:'A',displayName:'A'},refreshToken:'Ar',accessToken:'fixture'});
  const draft=['A','fixture-host','fixture-task','draft'];await a.cache.write(draft,'keep me');
  await a.switchAccount();assert.equal(a.session,null);assert.equal(await a.cache.read(draft),'keep me');
  await a.accept({membership:{id:'B',displayName:'B'},refreshToken:'Br',accessToken:'fixture'});
  const b=await make();assert.equal(b.session.id,'B');assert.deepEqual(b.state.savedAccounts,[{id:'A',title:'A'}]);
  await b.switchAccount('A');assert.equal(b.session.id,'A');assert.deepEqual(refreshes,['Ar']);
  assert.deepEqual(b.state.savedAccounts,[{id:'B',title:'B'}]);assert.equal(await b.cache.read(draft),'keep me');
  invalid.add('Br');await assert.rejects(b.switchAccount('B'),/expired/);
  assert.equal(b.session.id,'A');assert.deepEqual(b.state.savedAccounts,[]);
  assert.equal(vault.get('active').refresh,'Arx');
});

test('manage devices, usage, automations and advertised resources using the confirmed owner and computer',async t=>{
  t.after(()=>{delete globalThis.harmonyPorts;});
  const devices=[
    {deviceId:'phone',name:'Phone',platform:'harmonyos',isSelf:true},
    {deviceId:'host',name:'Computer',platform:'darwin',online:true,remoteControlEnabled:true,deviceInfo:{modelLabel:'Fixture model'}},
    {deviceId:'old',name:'Old device',platform:'android'},
    ...[1,4,2,3].map(day=>({deviceId:'offline-'+day,name:day===4?'Computer':'Device '+day,platform:'linux',lastSeenAt:'2025-01-0'+day+'T10:00:00Z'})),
  ];
  const edits=[],ops=[];
  globalThis.harmonyPorts={directoryUrl:'https://directory.invalid/devices',
    request:async(url,_body,_token,method)=>{
      if(method==='DELETE'){const id=url.split('/').pop();devices.splice(devices.findIndex(x=>x.deviceId===id),1);return {deleted:true,deviceId:id};}
      return {devices};
    },
    patchSelfName:async(id,name)=>{devices.find(d=>d.deviceId===id).name=name;edits.push(id);return {deviceId:id,name};}};
  const {Workspace}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#manage-parity');
  const app=new Workspace(()=>{});app.session={id:'owner'};app.id='phone';app.locale='en';app.token=async()=>'fixture';
  app.show({relay:'online',devices:[{id:'host',title:'Computer'}]});app.devices=async()=>{};app.forgetHost=async id=>edits.push(id);
  const items=(ids)=>ids.map(id=>({ref:{collectionId:'fixtures',kind:'note',id},display:{title:'Note '+id}}));
  const action={id:'label',label:'Label',confirmation:{title:'Apply?'},fields:[{id:'choice',kind:'select',required:true,label:'Choice',options:[{value:'a',label:'A'}]}]};
  const schedules=[{id:'automation',name:'Fixture automation',status:'active',cronExpr:'30 10 * * *',timezone:'UTC',prompt:'fixture'}];
  let reply, loseCreateReceipt=false;
  app.client={isLinkReady:()=>false,openLink:async(_peer,hello)=>{assert.ok(hello.protocolVersion);},async invoke(host,{channel,args},_t,{beforeDispatch}){
    beforeDispatch();assert.equal(host,'host');ops.push([channel,args]);
    if(channel==='maker:schedule:list')reply=schedules;
    else if(channel==='maker:schedule:get')reply=schedules.find(item=>item.id===args[0]);
    else if(channel==='maker:get-new-maker-defaults')reply={selectedAgentKind:'codex'};
    else if(channel==='maker:schedule:list-runs')reply=[{id:'run',scheduleId:'automation',status:'completed'}];
    else if(channel==='maker:schedule:create' && loseCreateReceipt){schedules.push({...args[0],id:'new',status:'active'});return {ok:false,error:{code:'INVOKE_TIMEOUT',message:'fixture'}};}
    else if(channel.startsWith('maker:schedule:'))reply={ok:true};
    else if(channel.endsWith(':manifest'))reply={protocolVersion:1,collections:[
      {id:'fixtures',placement:'home-scope',resourceKind:'note',title:'Notes',actions:[action]},
      {id:'session-only',placement:'session:private',resourceKind:'note',title:'Hidden'}]};
    else if(channel.endsWith(':list'))reply={collectionId:'fixtures',items:items(args[0].cursor?['2']:['1']),nextCursor:args[0].cursor?undefined:'next'};
    else if(channel.endsWith(':get'))reply={...items(['2'])[0],actions:[action],blocks:[{primitive:'markdown',fallbackMarkdown:'Details'}]};
    else if(channel.endsWith(':invoke'))reply={effects:[{kind:'toast',message:'Saved'}]};
    else if(channel.includes('usage'))reply={ok:true,snapshot:{version:1,sources:[],usage:{days:['Mon'],daily:[{tokens:[2,3]}]}}};
    else assert.fail(channel);
    return {ok:true,result:structuredClone(reply)};
  }};
  const directory=app.management.open('devices');
  const catalog=await directory.list();
  assert.equal(catalog.find(r=>r.id==='phone').detail,'harmonyos');
  assert.deepEqual(catalog.filter(r=>r.device.section==='other').map(r=>r.id).sort(),['old','phone']);
  assert.deepEqual(catalog.filter(r=>r.device.section==='offline').map(r=>r.id),[4,3,2,1].map(day=>'offline-'+day));
  const computer=catalog.find(r=>r.id==='host');
  assert.equal(computer.device.section,'online');assert.equal(computer.device.status,'Controllable');
  assert.equal(computer.device.fields.find(f=>f.id==='model').detail,'Fixture model');
  assert.notEqual(computer.title,catalog.find(r=>r.id==='offline-4').title);
  assert.equal(computer.device.rawName,'Computer');
  await assert.rejects(directory.device('remove','phone'),error=>error.feedbackKey==='action_unavailable');
  await directory.device('rename','host','Renamed');await directory.device('remove','old');
  assert.deepEqual(edits,['host','old']);assert.equal(devices[1].name,'Renamed');
  const usage=app.management.open('usage','host');
  assert.match((await usage.list())[0].detail,/5 tokens/);
  const sched=app.management.open('schedules','host');assert.equal((await sched.list())[0].id,'automation');
  assert.equal((await sched.schedule('automation')).zone,'UTC');
  const fields={name:'Edited',prompt:'Fixture',cron:'0 9 * * *',zone:'UTC'};
  await sched.writeSchedule('automation',fields);loseCreateReceipt=true;
  await assert.rejects(sched.writeSchedule('',fields),error=>error.feedbackKey==='schedule_uncertain');
  await sched.writeSchedule('',fields);
  assert.equal(ops.filter(([k])=>k==='maker:schedule:create').length,1);
  for(const op of ['pause','resume','run','delete'])await sched.scheduleAction(op,'automation');
  assert.equal(ops.filter(([k])=>k==='maker:schedule:delete').length,1);
  assert.equal((await sched.scheduleAction('history','automation'))[0].id,'run');
  const resources=app.management.open('resources','host');
  assert.deepEqual((await resources.list()).map(r=>r.id),['fixtures']);
  const first=await resources.collection('fixtures');assert.equal(first.cursor,'next');
  assert.equal((await resources.collection('fixtures',first.cursor)).rows[0].id,'2');
  assert.equal(resources.collectionActions()[0].confirmation,'Apply?');
  assert.equal((await resources.detail('2')).detail,'Details');
  await assert.rejects(resources.act('2','label',{choice:'bad'}));
  await resources.act('2','label',{choice:'a'});assert.equal(ops.at(-1)[1][0].resourceRef.id,'2');
  const feedback=await resources.act('','label',{choice:'a'});assert.equal(ops.at(-1)[1][0].resourceRef,undefined);assert.equal(feedback[0].value,'Saved');
  const count=ops.length;app.authEpoch++;await assert.rejects(resources.act('','label',{choice:'a'}));assert.equal(ops.length,count);
});

test('a project HTML page gets guarded local assets and drops requests after navigation',async t=>{
  globalThis.harmonyPorts={};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace,HtmlPreview}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#html-assets');
  const app=new Workspace(()=>{});app.session={id:'owner'};app.show({task:'task',device:'host',taskDirectory:'/project',taskTools:true,linked:true});
  const reads=[];app.invoke=async(channel,[op])=>{
    assert.equal(channel,'file-browser:remote-op');assert.equal(op.workdir,'/project/guide');reads.push(op.relPath);
    return {ok:true,data:{content:op.relPath==='style.css'?'p { color: blue }':'document.title="Ready"'}};
  };
  const preview=new HtmlPreview(app,'guide/index.html','<link href="style.css"><script src="page.js"></script>',()=>true);
  const entry=await preview.read(preview.url,'GET');
  assert.match(entry.data,/Content-Security-Policy/);assert.ok(entry.data.indexOf('Content-Security-Policy')<entry.data.indexOf('src="page.js"'));
  for(const url of ['https://other.invalid/style.css',preview.origin+'/.private/data.json',preview.origin+'/bad%2fsecret.css','file:///tmp/fixture.js']){
    assert.equal(preview.permits(url,false),false);await assert.rejects(preview.read(url,'GET'));
  }
  assert.equal(preview.permits(preview.origin+'/page.js',true),false);
  const [one,two]=await Promise.all([preview.read(preview.origin+'/style.css','GET'),preview.read(preview.origin+'/style.css','GET')]);
  assert.equal(one.data,two.data);assert.deepEqual(reads,['style.css']);
  assert.equal((await preview.read(preview.origin+'/page.js','GET')).mime,'text/javascript');
  app.version++;await assert.rejects(preview.read(preview.origin+'/page.js','GET'));preview.close();
});

test('group history failures use the selected language, including after a language change',async t=>{
  globalThis.harmonyPorts={request:async()=>({})};t.after(()=>{delete globalThis.harmonyPorts;});
  const {Workspace,Companions,setFeedbackResources}=await import('data:text/javascript;base64,'+Buffer.from(bundled.outputFiles[0].text).toString('base64')+'#localized-group');
  const {readFile}=await import('node:fs/promises');
  const catalogs={};let active='en_US';
  for(const lang of ['base','en_US','ja','de','fr','es','ko','zh_TW','lzh','pt_BR','pt_PT']){
    const url=new URL('../entry/src/main/resources/'+lang+'/element/',import.meta.url);
    const files=await Promise.all(['feedback.json','string.json'].map(async f=>{try{return JSON.parse(await readFile(new URL(f,url),'utf8')).string;}catch(e){if(e.code==='ENOENT')return [];throw e;}}));
    const rows=files.flat();const names=new Set(rows.map(r=>r.name));assert.equal(names.size,rows.length,lang+' has duplicate keys');
    catalogs[lang]=Object.fromEntries(rows.map(r=>[r.name,r.value]));
    assert.ok(catalogs[lang].feedback_room_actor_invalid && catalogs[lang].feedback_room_history_invalid);
  }
  setFeedbackResources({getStringByNameSync:name=>catalogs[active][name]});const app=new Workspace(()=>{});const c=new Companions(app);
  for(const lang of ['en_US','ja','de','base']) {
    active=lang;
    await assert.rejects(c.groups.read(async()=>[],{}),e=>e.message===catalogs[lang].feedback_room_actor_invalid);
  }
  assert.notEqual(catalogs.en_US.feedback_room_actor_invalid,catalogs.base.feedback_room_actor_invalid);
});

test('an open computer group shows new replies from its own change notices without losing the last one', async t => {
  const rows = ['question'];
  const reads = [];
  let socket, held, failing = false, lists = 0;
  const receive = (kind, payload, src, id) => socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
  const changed = id => receive('push', { channel: 'maker:remote-resources:changed', payload: { collectionId: 'bot-groups',
    ...(id ? { resourceRefs: [{ collectionId: 'bot-groups', kind: 'bot-group', id }] } : {}) } }, 'mac');
  globalThis.harmonyPorts = {
    directoryUrl: '/devices', relayUrl: 'ws://fixture.invalid',
    request: async url => url === '/devices'
      ? { devices: [{ deviceId: 'mac', name: 'Mac', online: true, platform: 'darwin', remoteControlEnabled: true }] } : [],
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket() {
      socket = new EventEmitter();
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(async () => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner' });
          if (frame.kind === 'link-open') return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' });
          if (frame.kind !== 'invoke') return;
          const { channel, args: [request] } = frame.payload;
          let result = [];
          if (channel === 'maker:remote-resources:manifest') result = { collections: [{ id: 'bot-groups', resourceKind: 'bot-group' }] };
          if (channel === 'maker:remote-resources:list') {
            const groups = request.collectionId === 'bot-groups';
            if (groups) lists++;
            result = { items: (groups ? ['room', 'other'] : []).map(id => ({ ref: { collectionId: 'bot-groups', kind: 'bot-group', id },
              display: { title: id, timestamp: 1, lastReadAt: 1 } })) };
          }
          if (channel === 'maker:remote-resources:get') {
            const { id } = request.ref;
            reads.push(id);
            const messages = rows.map((content, i) => ({ id: 'm' + i, sequence: i + 1, kind: 'message', authorKind: 'bot',
              authorName: 'Bot', content, createdAt: i + 1 }));
            await held?.promise;
            if (failing) return reply('invoke-result', { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'test timeout' } });
            result = { ref: request.ref, blocks: [{ primitive: 'bot-group-chat', data: { id, name: id, members: [], messages } }] };
          }
          reply('invoke-result', { ok: true, result });
        });
      };
      setImmediate(() => socket.emit('open'));
      return socket;
    },
  };
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#open-group-changes');
  const app = new Workspace(() => {}, true);
  app.cache = { read: async () => undefined, write: async () => {}, forget: async () => {} };
  app.session = { id: 'owner' };
  app.token = async () => 'fixture';
  app.id = 'phone';
  app.start();
  t.after(() => { app.client.stop(); delete globalThis.harmonyPorts; });
  const open = id => app.openCompanion(app.state.companions.find(row => row.id === id).key);
  const shown = () => app.state.cloudMessages.map(row => row.title);
  const listed = async change => { const before = lists; change(); await until(() => lists > before); };
  await until(() => app.state.companions?.length === 2);
  await open('room');
  assert.deepEqual(shown(), ['question']);

  await listed(() => changed('other'));
  assert.deepEqual(reads, ['room']);

  held = Promise.withResolvers();
  rows.push('reply');
  await listed(() => { changed('room'); changed('other'); changed('room'); });
  await until(() => reads.length === 2);
  assert.equal(app.state.cloudLoading, false);
  rows.push('last');
  await listed(() => changed('room'));
  held.resolve();
  await until(() => shown().includes('last'));
  assert.deepEqual(shown(), ['question', 'reply', 'last']);
  assert.deepEqual(reads, ['room', 'room', 'room']);

  failing = true;
  changed();
  await until(() => app.state.cloudError);
  assert.deepEqual(shown(), ['question', 'reply', 'last']);
  assert.equal(reads.length, 4);
  failing = false;

  changed('room');
  await listed(() => { void open('other'); });
  await until(() => shown().length === 3);
  assert.deepEqual(reads.slice(4), ['other']);
  app.background();
  await listed(() => changed('other'));
  assert.equal(reads.length, 5);
});

test('home drawer reads one usage snapshot, tracks real plugin badges and isolates accounts', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-drawer');
  const app = new Workspace(() => {});
  const auth = membership => app.accept({ membership, accessToken:'fixture', refreshToken:'fixture' });
  await auth({ id:'owner', displayName:'Member', kind:'org', orgName:'Example', orgLogoUrl:'https://example.invalid/logo' });
  assert.equal(app.state.accountOrg, 'Example');
  assert.equal(app.state.accountOrgLogo, 'https://example.invalid/logo');
  app.locale = 'en';
  app.directoryReady = true;
  const hosts = ['old', 'mac', 'other', 'revoked'].map(id => ({ id, title:id, platform:id === 'mac' ? 'darwin' : 'win32' }));
  app.directoryRead = new Set(['revoked']);
  const calls = [];
  let badges = [], pending;
  const plans = Array.from({length:5}, (_, i) => ({ id:'plan'+i, kind:'subscription', name:'Plan '+i, value:'75', unit:'%', fill:.75 }));
  const source = { version:1, updatedAtMs:Date.now()-7_200_100, strings:{updatedHours:'{{n}} hours ago'},
    sources:[...plans, {id:'balance',kind:'balance'}], usage:{scope:'local',days:['2000-01-01'],
      daily:[{tokens:[600,300,100], models:[1,1,1,1,1], modelTokens:[400,310,190,95,5]}],
      models:['one','two','three','four'].map(name=>({name}))} };
  app.client = { isLinkReady:()=>true, invoke:async (host, {channel,args}, _timeout, {beforeDispatch})=>{
    beforeDispatch(); calls.push([host,channel]); assert.notEqual(host,'revoked');
    if(channel.includes('usage')) {
      if(pending) return await pending;
      return host === 'mac' ? {ok:true,result:{ok:true,snapshot:source}} : {ok:false,error:{code:'CHANNEL_NOT_ALLOWED',message:'fixture'}};
    }
    assert.equal(channel,'maker:remote-resources:list'); assert.equal(args[0].collectionId,'plugins');
    return {ok:true,result:{collectionId:'plugins',items:[{ref:{id:'p',kind:'plugin',collectionId:'plugins'},revision:'1',
      display:{title:'Fixture',badges:host==='other'?badges:[]}}]}};
  }};
  app.show({ relay:'online', devices:hosts });
  assert.equal(app.state.avatarConnection, 'connected');
  const drawer = app.management.drawer, open = () => true;
  assert.deepEqual(await drawer.usage(() => false), {kind:'waiting'});
  assert.equal(await drawer.unread(() => false), false);
  assert.equal(calls.length,0);
  const [a,b] = await Promise.all([drawer.usage(open),drawer.usage(open)]);
  assert.deepEqual(a,b);
  assert.deepEqual([a.host,a.name,a.local,a.day,a.tokens,a.stale], ['mac','mac',true,'2000-01-01','1K','2 hours ago']);
  assert.deepEqual(a.plans.map(p=>p.id), ['plan0','plan1','plan2','plan3']);
  assert.equal(a.extra,1); assert.deepEqual(a.bars,[{fraction:1,segments:[400,310,190,100]}]);
  assert.deepEqual(calls.map(c=>c[0]),['mac']);
  assert.equal(await drawer.unread(open),false);
  const count = calls.length;
  await drawer.unread(open); await drawer.usage(open); assert.equal(calls.length,count);
  badges=[{accessibilityLabel:{fallback:'Unread'}}]; drawer.invalidatePlugins('other');
  assert.equal(await drawer.unread(open),true);
  assert.deepEqual(calls.slice(count).map(c=>c[0]),['other']);
  badges=[];drawer.invalidatePlugins('other');assert.equal(await drawer.unread(open),false);
  app.setNetworkUnavailable(true);
  assert.equal(app.state.avatarConnection,'offline');
  assert.equal((await drawer.usage(open)).host,'mac');
  assert.equal(await drawer.unread(open),false);
  app.setNetworkUnavailable(false);
  app.show({devices:hosts.filter(h=>h.id!=='mac')});
  assert.deepEqual(await drawer.usage(open),{kind:'update'});
  app.show({devices:[]});assert.equal(app.state.avatarConnection,'waiting');
  assert.deepEqual(await drawer.usage(open),{kind:'waiting'});
  let release;
  pending = new Promise(resolve=>{release=resolve;});
  app.show({devices:hosts}); const late=drawer.usage(open);
  await auth({id:'visitor',kind:'personal',displayName:'Visitor'}); app.authEpoch++;
  assert.equal(app.state.accountOrg,''); assert.equal(app.state.accountOrgLogo,'');
  app.show({devices:[]}); drawer.binding();
  release({ok:true,result:{ok:true,snapshot:source}});
  assert.deepEqual(await late,{kind:'waiting'});
  assert.deepEqual(await drawer.usage(open),{kind:'waiting'});assert.equal(await drawer.unread(open),false);
});

test('home row actions, snooze, compact fallback, Pi session tree and extra dirs stay scoped', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {}, accountUrl: 'https://account.example.invalid' };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch1');
  const calls = [];
  let compactRejected = true;
  const app = new Workspace(() => {});
  const host = 'mac-1';
  const taskId = 'task-pi-1';
  const row = { id: taskId, host, title: 'Pi Work', agentKind: 'pi', project: '/repo', extraDirs: ['/lib'], status: 'active' };
  app.session = { id: 'acct-1' };
  app.cache = { read: async () => undefined, write: async () => {}, forget: async () => {} };
  app.directoryReady = true;
  app.taskRow = row;
  app.show({
    account: 'acct-1', relay: 'online', linked: true, device: host, task: taskId, taskTools: true,
    agent: 'pi', taskDirectory: '/repo', extraDirs: ['/lib'],
    devices: [{ id: host, title: 'Mac', offline: false }],
    tasks: [row], homeIndex: [row]
  });
  app.client = {
    isLinkReady: (id) => id === host,
    invoke: async (target, { channel, args }) => {
      calls.push([target, channel, args]);
      if (channel === 'local-db:sessions:get') {
        return { ok: true, result: { ...row } };
      }
      if (channel === 'local-db:sessions:patch-meta') {
        const patch = args[1] || {};
        Object.assign(row, patch);
        return { ok: true, result: { ...row } };
      }
      if (channel === 'maker:compact-session') {
        if (args[0] === 'task-cc-1' && compactRejected) {
          compactRejected = false;
          return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unsupported' } };
        }
        return { ok: true, result: { ok: true } };
      }
      if (channel === 'maker:input:compact') return { ok: true, result: { ok: true } };
      if (channel === 'maker:get-session-tree') {
        return {
          ok: true,
          result: {
            leafId: 'n2',
            activePathIds: ['n1', 'n2'],
            roots: [{
              id: 'n1', role: 'user', preview: 'First prompt',
              children: [
                { id: 'n2', role: 'assistant', preview: 'Second reply', children: [] },
                { id: 'n3', role: 'summary', preview: 'Alt branch', children: [] }
              ]
            }]
          }
        };
      }
      if (channel === 'maker:navigate-session-tree') {
        return {
          ok: true,
          result: {
            draftText: 'Restored draft',
            tree: {
              leafId: 'n3',
              activePathIds: ['n1', 'n3'],
              roots: [{
                id: 'n1', role: 'user', preview: 'First prompt',
                children: [
                  { id: 'n2', role: 'assistant', preview: 'Second reply', children: [] },
                  { id: 'n3', role: 'summary', preview: 'Alt branch', children: [] }
                ]
              }]
            }
          }
        };
      }
      if (channel === 'maker:set-extra-dirs') {
        return { ok: true, result: { ok: true, extraDirs: args[1] } };
      }
      if (channel === 'local-db:sessions:delete') {
        return { ok: true, result: { ok: true } };
      }
      if (channel === 'local-db:sessions:list' || channel === 'local-db:messages:list' || channel === 'maker:history:page') {
        return { ok: true, result: { items: [], messages: [], hasOlder: false } };
      }
      return { ok: true, result: {} };
    }
  };
  app.history = async () => {};

  const actions = app.taskActions();
  assert.equal(actions.canEditExtraDirs(), false);
  await actions.compact('keep decisions');
  assert.ok(calls.some(([, ch, a]) => ch === 'maker:compact-session' && a[0] === taskId));

  const tree = await actions.sessionTree();
  assert.equal(tree.leafId, 'n2');
  assert.equal(tree.roots.length, 1);
  assert.equal(tree.roots[0].children.length, 2);
  const nav = await actions.navigateTree('n3');
  assert.equal(nav.leafId, 'n3');
  assert.equal(app.state.draft, 'Restored draft');

  const ccRow = { id: 'task-cc-1', host, title: 'CC Work', agentKind: 'claude-code', workingDir: '/repo', extraDirs: ['/lib'] };
  app.taskRow = ccRow;
  app.show({ task: ccRow.id, agent: 'claude-code', taskDirectory: '/repo', extraDirs: ['/lib'], tasks: [row, ccRow], homeIndex: [row, ccRow] });
  const ccActions = app.taskActions();
  assert.equal(ccActions.canEditExtraDirs(), true);
  assert.deepEqual(ccActions.extraDirs(), ['/lib']);
  const nextDirs = await ccActions.setExtraDirs(['/lib', ' /docs ', '/lib']);
  assert.deepEqual(nextDirs, ['/lib', '/docs']);
  assert.deepEqual(app.state.extraDirs, ['/lib', '/docs']);
  await ccActions.compact();
  assert.ok(calls.some(([, ch, a]) => ch === 'maker:input:compact' && a[0] === ccRow.id));

  app.show({ task: '' });
  assert.ok(app.homeTaskLink(host, taskId).includes(taskId));
  await app.changeHomeTask(host, taskId, 'snooze', '2099-01-01T00:00:00.000Z');
  assert.equal(app.state.homeIndex.find(r => r.id === taskId).snoozedUntil, '2099-01-01T00:00:00.000Z');
  await app.changeHomeTask(host, taskId, 'unsnooze');
  assert.ok(!app.state.homeIndex.find(r => r.id === taskId).snoozedUntil);
  await app.changeHomeTask(host, taskId, 'delete');
  assert.equal(app.state.homeIndex.some(r => r.id === taskId), false);
});

test('shared guest task detail, approvals, attachments and leave stay scoped', async t => {
  const apiCalls = [];
  globalThis.harmonyPorts = {
    saveSession: async () => {},
    request: async (url, body, _token, method) => {
      apiCalls.push([method || 'GET', url, body]);
      if (url.endsWith('/api/device-link/shared-tasks/st-1') && (!method || method === 'GET')) {
        return {
          sharedTaskId: 'st-1', sessionId: 'sess-1', ownerAccountId: 'owner-1',
          hostDeviceId: 'host-1', title: 'Shared Plan', revision: 1, status: 'active',
          guests: [{ memberId: 'm-1', accountId: 'acct-guest', deviceIds: ['dev-1'], version: 1, displayName: 'Alice', joinedAt: 1000 }],
        };
      }
      if (url.endsWith('/api/device-link/shared-tasks/st-1/leave')) {
        return { memberId: 'm-1', status: 'left' };
      }
      return {};
    },
  };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch2');
  const app = new Workspace(() => {});
  const peerCalls = [];
  app.session = { id: 'acct-guest', name: 'Guest' };
  app.token = async () => 'tok-guest';
  let failNextEnqueue = false;
  app.client = {
    hasServerCapability: () => true,
    isLinkReady: () => true,
    closeLink: async () => {},
    invoke: async (peer, { channel, args }) => {
      peerCalls.push([peer, channel, args]);
      if (channel === 'maker:get-pending-interactions') {
        return {
          ok: true,
          result: [
            { request: { requestId: 'req-1', kind: 'permission', toolName: 'Bash', input: { command: 'ls' } } },
            {
              request: {
                requestId: 'req-risk',
                kind: 'permission',
                toolName: 'Bash',
                input: { command: 'git push --force origin main' },
              },
            },
          ],
        };
      }
      if (channel === 'maker:input:enqueue' && failNextEnqueue) {
        failNextEnqueue = false;
        throw new Error('timeout');
      }
      if (channel === 'maker:resolve-interaction' || channel === 'maker:input:enqueue' || channel === 'maker:input:stop') {
        return { ok: true, result: { ok: true } };
      }
      return { ok: true, result: {} };
    },
  };
  app.guestTasks.active = {
    id: 'st-1', peer: 'shared-task:st-1:host-1', guest: true, client: app.client,
    task: 'sess-1', owner: 'acct-guest', epoch: app.authEpoch, title: 'Shared Plan',
    agentKind: 'claude-code', questions: new Map(),
  };

  const detail = await app.guestTasks.detail('st-1');
  assert.equal(detail.guest, true);
  assert.equal(detail.members.length, 1);
  assert.equal(detail.members[0].name, 'Alice');

  const approvals = await app.guestTasks.pendingApprovals();
  assert.equal(approvals.length, 2);
  assert.equal(approvals[0].id, 'req-1');
  assert.equal(approvals[1].id, 'req-risk');
  assert.ok(approvals[1].risk);
  assert.ok(approvals[1].approvalKey);
  await assert.rejects(app.guestTasks.resolveApproval('req-risk', true));
  await app.guestTasks.resolveApproval('req-risk', true, approvals[1].approvalKey);
  await app.guestTasks.resolveApproval('req-1', true);
  assert.ok(
    peerCalls.some(
      ([, ch, a]) =>
        ch === 'maker:resolve-interaction' &&
        a[0] === 'req-1' &&
        a[1]?.kind === 'permission' &&
        a[1]?.behavior === 'allow',
    ),
  );

  const imgAtt = {
    id: 'att-1', name: 'spec.png', path: 'cindy-attachment://oss/spec', mimeType: 'image/png',
    size: 120, sha256: 'abc', category: 'image',
  };
  const docAtt = {
    id: 'att-2', name: 'notes.txt', path: 'cindy-attachment://oss/notes', mimeType: 'text/plain',
    size: 80, sha256: 'def', category: 'text',
  };
  let guestTransfer;
  const uploadSharedTaskIds = [];
  app.native = {
    pickFile: async () => ['file://spec.png', 'file://notes.txt'],
    uploadFile: async (_ctx, uri, _tok, transfer, _existing, _chatApi, _displayName, sharedTaskId) => {
      guestTransfer = transfer;
      uploadSharedTaskIds.push(sharedTaskId);
      return uri.endsWith('spec.png') ? imgAtt : docAtt;
    },
  };
  const pickedAtts = await app.guestTasks.pickAttachments('image');
  assert.equal(pickedAtts.length, 2);
  assert.ok(guestTransfer?.tickets instanceof Map);
  assert.deepEqual(uploadSharedTaskIds, ['st-1', 'st-1']);
  failNextEnqueue = true;
  await assert.rejects(app.guestTasks.send('Look at this', undefined, pickedAtts), /timeout/);
  await assert.rejects(app.guestTasks.send('Look at this', undefined, [docAtt]));
  await app.guestTasks.send('Look at this', undefined, pickedAtts);
  const enqCalls = peerCalls.filter(([, ch]) => ch === 'maker:input:enqueue');
  assert.equal(enqCalls.length, 2);
  assert.equal(enqCalls[0][2][1].clientId, enqCalls[1][2][1].clientId);
  const enq = enqCalls[1];
  assert.equal(enq[2][1].attachments, undefined);
  assert.equal(enq[2][1].files.length, 2);
  assert.equal(enq[2][1].files[0].id, 'att-1');
  assert.equal(enq[2][1].chatMessage.images.length, 1);
  assert.equal(enq[2][1].chatMessage.images[0].url, 'cindy-attachment://oss/spec');
  assert.equal(enq[2][1].chatMessage.files.length, 1);
  assert.equal(enq[2][1].chatMessage.files[0].path, 'cindy-attachment://oss/notes');
  const persisted = JSON.parse(enq[2][1].persistedContent);
  assert.equal(persisted.attachments, undefined);
  assert.equal(persisted.images.length, 1);
  assert.equal(persisted.files.length, 1);

  await app.guestTasks.stop();
  assert.ok(peerCalls.some(([, ch, a]) => ch === 'maker:input:stop' && a[0] === 'sess-1' && a[1]?.keepQueue === true));

  const revBefore = app.state.guestRevision || 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  app.guestTasks.changed(app.guestTasks.active.peer, 'maker:interaction-request', { sessionId: 'sess-1' });
  t.mock.timers.tick(150);
  assert.equal(app.state.guestRevision, revBefore + 1);
  app.guestTasks.changed(app.guestTasks.active.peer, 'maker:interaction-dismissed', { sessionId: 'sess-1' });
  t.mock.timers.tick(150);
  assert.equal(app.state.guestRevision, revBefore + 2);
  t.mock.timers.reset();

  await app.guestTasks.leave('st-1');
  assert.equal(app.guestTasks.active, undefined);
  assert.ok(apiCalls.some(([m, u]) => m === 'POST' && u.endsWith('/st-1/leave')));
});

test('provider shares mark computers that reject the share command as needing an update', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#provider-shares-old-host');
  const app = new Workspace(() => {});
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const messages = {
    'mac-old-action': '[INVALID_PARAMS] unknown provider group action',
    'mac-old-command': '[INVALID_PARAMS] Unknown command',
    'mac-no-capability': '[UNSUPPORTED_CAPABILITY] provider groups are not supported',
  };
  app.show({
    account: 'u1', relay: 'online', linked: true,
    devices: Object.keys(messages).map(id => ({ id, title: id, offline: false })),
  });
  app.client = {
    isLinkReady: () => true,
    invoke: async host => ({ ok: false, error: { code: 'IPC_ERROR', message: messages[host] } }),
  };

  const groups = await app.settings.listProviderShares();
  assert.deepEqual(
    groups.map(g => [g.deviceId, g.unsupported, g.error]),
    Object.keys(messages).map(id => [id, true, '']),
  );
});

test('provider shares name each computer that failed to load and keep the healthy ones', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#provider-shares-partial-failure');
  const app = new Workspace(() => {});
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const share = { shareId: 'sh-1', providerId: 'prov-1', providerLabel: 'OpenAI', members: [], requests: [] };
  const replies = {
    'Healthy Mac': { ok: true, result: { result: { ready: true, shares: [share] } } },
    'Unshared Mac': { ok: true, result: { result: { ready: true, shares: [] } } },
    'Slow Mac': { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'request timed out' } },
    'Booting Mac': { ok: true, result: { result: { ready: false, shares: [] } } },
    'Blank Mac': { ok: true, result: { result: null } },
    'Invalid Mac': { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid command' } },
    'Headless Host': { ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Share management is not available' } },
  };
  app.show({
    account: 'u1', relay: 'online', linked: true,
    devices: Object.keys(replies).map(title => ({ id: title, title, offline: false })),
  });
  const calls = [];
  app.client = { isLinkReady: () => true, invoke: async host => { calls.push(host); return replies[host]; } };

  const groups = await app.settings.listProviderShares();
  assert.deepEqual(groups.map(g => [g.deviceName, g.shares.map(s => s.shareId), g.unsupported, g.error || '']), [
    ['Healthy Mac', ['sh-1'], false, ''],
    ['Unshared Mac', [], false, ''],
    ['Slow Mac', [], false, '连接失败，请重试'],
    ['Booting Mac', [], false, '连接失败，请重试'],
    ['Blank Mac', [], false, '连接失败，请重试'],
    ['Invalid Mac', [], false, '连接失败，请重试'],
    ['Headless Host', [], false, '当前电脑或任务无法使用此操作'],
  ]);
  assert.deepEqual(calls, Object.keys(replies));
});

const relayRequire = createRequire(new URL('../../../packages/device-link-relay/package.json', import.meta.url));
const { tsImport } = relayRequire('tsx/esm/api');

async function connectionFixture(t, ports = {}) {
  globalThis.harmonyPorts = ports;
  t.after(() => { delete globalThis.harmonyPorts; });
  const helpers = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#' + t.name);
  const app = new helpers.Workspace(() => {}, true);
  app.id = 'phone';
  app.cache = { read: async () => null, write: async () => {} };
  app.session = { id: 'account' };
  app.available = id => id === 'a' || id === 'b';
  app.show({ devices: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'offline', offline: true }] });
  app.client = { isLinkReady: () => true };
  const { nodeRelayAuthCrypto: relayCrypto } = await tsImport('../../../packages/device-link/src/nodeRelayCrypto.ts', import.meta.url);
  const auth = await tsImport('../../../packages/device-link/src/selfHostedRelayAuth.ts', import.meta.url);
  const { buildRelayJoinLink } = await tsImport('../../../packages/device-link/src/selfHostedRelay.ts', import.meta.url);
  return { app, relayCrypto, buildRelayJoinLink, ...auth };
}

test('Harmony MCP uses host actions, validates credential changes and confirms a lost reply without replay', async t => {
  const { app } = await connectionFixture(t);
  const calls = [];
  const field = (name, value) => ({ name, value, label: name, kind: 'text', required: true, maxLength: 128 });
  const action = (id, label, fields = []) => ({ id, label: 'management.' + label, fields, intent: 'edit', expiresAt: Date.now() + 60000 });
  const server = { id: 'mcp:docs', label: 'Docs', actions: [
    action('edit', 'actions.edit', [field('url', 'https://docs.example.com/mcp'), field('name', 'Docs'), field('transport', 'http')]),
    action('token', 'setToken', [field('bearerToken')]), action('remove', 'removeToken'),
    action('header', 'setHeader', [field('headerName'),field('headerValue')]), action('delete', 'actions.delete'),
    action('clear', 'removeHeader', [{ ...field('headerName'), options: [{ label: 'X-Project', value: 'X-Project' }] }])
  ] };
  const create = { id: 'mcp:create', label: 'Add', actions: [action('new', 'actions.create')] };
  app.client.invoke = async (host, { channel, args }, unused, opts) => {
    assert.equal(host, 'a');
    assert.equal(channel, 'device-link:remote-settings:v1');
    assert.equal(opts.noResultCache, true);
    opts.preSend();
    opts.beforeDispatch();
    if (args[0].op === 'open') return { ok: true, result: {
      version: 1, runtimeId: 'rt', ownerGeneration: 2, domains: ['general'], managementV1: true, runtimeKind: 'desktop'
    } };
    const command = args[0].command.command;
    if (command.operation === 'list') return { ok: true, result: { ok: true, management: {
      kind: 'page', section: 'mcp', offset: command.offset, items: command.offset ? [server] : [create],
      ...(command.offset ? {} : { nextOffset: 1 })
    } } };
    calls.push(command);
    if (command.actionId === 'token') { opts.onRequestWritten(); throw new Error('timeout'); }
    return { ok: true, result: { ok: true, management: { kind: 'operation', operationId: command.operationId, phase: 'succeeded' } } };
  };
  const page = app.settings.computerSettings();
  const view = await page.loadMcp('a');
  assert.equal(view.error, '');
  assert.equal(view.create, true);
  assert.deepEqual(view.servers[0].headerNames, ['X-Project']);
  assert.equal(page.infer('https://docs.example.com/sse').suggestedTransport, 'sse');
  const id = 'mcp:docs';
  const input = { name: 'New', url: 'https://new.example.com/mcp', transport: 'http' };
  assert.equal(await page.changeMcp('edit', id, input), 'mcp.errors.clearCredentialsFirst');
  assert.equal(await page.changeMcp('create', '', { ...input, url: 'ftp://bad' }), 'mcp.errors.invalidUrl');
  assert.equal(await page.changeMcp('setHeader', id, { header: 'bad name' }), 'mcp.errors.invalidHeaderName');
  assert.equal(calls.length, 0);
  assert.equal(await page.changeMcp('setToken', id, { secret: '  test  ' }), '');
  assert.deepEqual(calls.map(c => c.operation), ['run', 'status']);
  assert.equal(calls[0].operationId, calls[1].operationId);
  assert.deepEqual(calls[0].values, { bearerToken: 'test' });
  assert.equal(await page.changeMcp('delete', id, {}), 'mcp.errors.changed');
  for (const [kind, values] of [['create', input], ['setHeader', { headerName: 'X-Project', headerValue: 'Demo' }],
    ['removeHeader', { headerName: 'X-Project' }], ['removeToken', {}], ['delete', {}]]) {
    await page.loadMcp('a');
    assert.equal(await page.changeMcp(kind, id, { ...input, header: 'X-Project', secret: 'Demo' }), '');
    assert.deepEqual(calls.at(-1).values, values);
  }
  await page.loadMcp('a');
  app.authEpoch++;
  await assert.rejects(page.changeMcp('delete', id, {}));
  assert.deepEqual(page.hosts(), []);
});

test('Harmony global voice applies only confirmed global fields, resolves tier and custom voices, and drops stale hosts', async t => {
  const { app } = await connectionFixture(t);
  let late, failed = false;
  const writes = [];
  const base = {
    globalMode: 'realtime', globalRealtimeTier: 'standard', sentencePlayback: true, openingGreeting: true,
    models: [{ providerId: 'xd', id: 'voice', recommendedTier: 'standard', protocol: 'openai-realtime', protocolLocked: true }],
    resolvedDefault: { providerId: 'xd', modelId: 'voice', mode: 'realtime', protocol: 'openai-realtime', voice: 'marin' },
    speechModels: [{ id: 'byok', providerId: 'custom' }]
  };
  app.client.invoke = async (host, { channel, args }) => {
    assert.equal(channel, 'device-link:voice:call');
    const req = args[0];
    if (host === 'b') return new Promise(resolve => { late = resolve; });
    if (req.op === 'get-settings') return { ok: true, result: base };
    if (req.op === 'get-voices') return { ok: true, result: { voices: [{ id: 'nova', name: 'Nova' }] } };
    writes.push(req);
    return { ok: !failed, result: { ...base, ...req } };
  };
  const page = app.settings.computerSettings();
  const old = page.loadVoice('b');
  const view = await page.loadVoice('a');
  late({ ok: true, result: { ...base, globalMode: 'speech' } });
  assert.ok((await old).error);
  assert.deepEqual(view.switches.map(s => s.key), ['sentencePlayback','openingGreeting']);
  await page.changeVoice('realtimeSpeed', '1.25');
  assert.deepEqual(writes.at(-1), { op: 'set-settings', scope: 'global', realtimeTier: 'standard', realtimeTierVoice: { speed: 1.25 } });
  const speech = view.rows.find(r => r.key === 'speechModel').options.at(-1);
  assert.equal((await page.changeVoice('speechModel', speech.id)).draft, true);
  const draft = await page.changeVoice('speechProtocol', 'openai');
  assert.equal(draft.rows.find(r => r.key === 'speechVoice').options[0].id, 'nova');
  assert.equal(writes.length, 1);
  await page.changeVoice('speechVoice', 'nova');
  assert.deepEqual(writes.at(-1).speechSelection, { mode: 'speech', providerId: 'custom', modelId: 'byok', protocol: 'openai', voice: 'nova' });
  failed = true;
  await assert.rejects(page.changeVoice('openingGreeting', 'false'));
  assert.equal(view.switches[1].enabled, true);
  failed = false;
  assert.equal((await page.changeVoice('openingGreeting', 'false')).switches[1].enabled, false);
  await page.changeVoice('reset', '');
  assert.equal(writes.at(-1).openingGreeting, null);
  assert.ok(writes.every(w => w.scope === 'global' && !('botId' in w)));
  app.client.invoke = async () => ({ ok: true, result: { models: [] } });
  assert.equal((await page.loadVoice('a')).error, 'callSettings.hostUpgrade');
});

test('Harmony self-hosted relay pairs against a local server, verifies certificates and isolates routes on cancellation, restore and leave', { timeout: 5000 }, async t => {
  const stored = new Map();
  let rejectStorage = false;
  const { app, relayCrypto, createRelaySigningKey, issueRelayDeviceCert, buildRelayJoinLink, createRelayPairSecret,
    verifyRelayPairProof } = await connectionFixture(t, {
    readSession: async key => stored.get(key),
    saveSession: async (value, key) => {
      if (rejectStorage) throw new Error('storage');
      if (value) stored.set(key, value);
      else stored.delete(key);
    },
    relayFetch: (url, init) => fetch(url, { ...init, signal: undefined, redirect: 'error' })
  });
  const owner = createRelaySigningKey(relayCrypto);
  const relayId = crypto.randomUUID();
  const pairSecret = createRelayPairSecret(relayCrypto);
  const left = Promise.withResolvers();
  let cert, unauthorized = 0, deleted = 0, proofValid = false, malformed = true, attempt = 0;
  const server = createServer(async (req, res) => {
    const path = req.url.slice('/api/device-link/'.length);
    const send = value => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(value)); };
    if (req.headers.authorization && req.headers.authorization !== 'CindyRelay fixture') unauthorized++;
    if (path === 'relay/info') return send({ name: 'Studio', relayId, protocolVersion: 1, features: ['pairing-v1','device-signatures-v1'] });
    if (path === 'relay/pair') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { publicKey, proof, deviceId, accountUserId } = JSON.parse(body);
      proofValid = accountUserId === 'account' && verifyRelayPairProof(relayCrypto, pairSecret, { relayId, deviceId, publicKey, proof });
      cert = issueRelayDeviceCert(relayCrypto, owner.seed, { relayId, deviceId: malformed ? 'other' : deviceId, publicKey, role: 'member', issuedAt: Date.now() });
      return send({ requestId: 'id', pollToken: 'poll', verifyCode: '4821' });
    }
    if (path.startsWith('relay/pair/id?') && req.headers['x-cindy-relay-poll-token'] === 'poll') {
      return send({ status: 'approved', credential: 'fixture', cert, deviceId: 'phone' });
    }
    if (req.headers.authorization !== 'CindyRelay fixture') unauthorized++;
    if (path === 'relay/certs') return send({ certs: [cert] });
    if (path === 'devices') return send({ devices: [] });
    if (path === 'devices/phone' && req.method === 'DELETE') { deleted++; left.resolve(); return send({ deleted: true }); }
    res.statusCode = 404;
    send({});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const link = buildRelayJoinLink({ app: 'cindycn', baseUrl, code: 'a'.repeat(32), ownerPublicKey: owner.publicKey, pairSecret });
  const relay = app.settings.relays;
  app.restartForRelay = () => { attempt++; };
  const join = (progress = () => {}) => relay.switchTo(link, undefined, progress);
  assert.equal(relay.preview('bad').error, 'relay.join.invalidLink');
  assert.equal(relay.preview(link + '&g=' + 'a'.repeat(32) + '&h=' + 'b'.repeat(22)).error, 'relay.join.openOnComputer');
  assert.equal(await join(), 'relay.errors.ownerMismatch');
  assert.ok(proofValid);
  malformed = false;
  assert.equal(await join(() => relay.cancel()), 'relay.join.cancelled');
  rejectStorage = true;
  assert.equal(await join(), 'relay.errors.saveFailed');
  assert.equal(stored.size + attempt, 0);
  rejectStorage = false;
  let code;
  assert.equal(await join(value => { code = value; }), '');
  assert.equal(code, '4821');
  assert.equal(attempt, 1);
  const config = relay.connection();
  assert.equal(config.authorizationScheme, 'CindyRelay');
  assert.equal(await config.getToken(), 'fixture');
  assert.equal(config.getWsUrl(), baseUrl.replace('http:', 'ws:') + '/api/device-link/ws');
  assert.equal(config.frameAuth().verify({ src: 'mac', kind: 'push' }), false);
  assert.deepEqual(await relay.directory(), { devices: [] });
  assert.equal(JSON.stringify(app.state).includes('fixture'), false);
  const cache = new Map();
  const local = { read: k => cache.get(JSON.stringify(k)), write: (k,v) => cache.set(JSON.stringify(k),v) };
  const k = ['account','a','task','draft'];
  local.write(k, 'official');
  const scoped = relay.scopeCache(local);
  scoped.write(k, 'self-hosted');
  assert.equal(scoped.read(k), 'self-hosted');
  assert.equal(local.read(k), 'official');
  relay.reset('account', true);
  await assert.rejects(config.getToken());
  app.session = { id: 'other' };
  await relay.restore();
  assert.equal(relay.name(), '');
  app.session = { id: 'account' };
  await relay.restore();
  assert.equal(relay.name(), 'Studio');
  assert.equal(await relay.switchTo('', undefined, () => {}), '');
  assert.equal(stored.size, 0);
  assert.deepEqual(relay.connection(), {});
  await left.promise;
  assert.equal(deleted, 1);
  assert.equal(unauthorized, 0);
  stored.set('cn.relay.account', { owner: 'account', deviceId: 'other' });
  await relay.restore();
  assert.equal(relay.connection().transportAllowed(), false);
  assert.equal(await relay.connection().getToken(), null);
  assert.equal(await relay.switchTo('', undefined, () => {}), '');
  assert.equal(stored.size, 0);
});

test('Harmony relay account invite opens the repository relay over WebSocket and keeps device media on that relay', { timeout: 15000 }, async t => {
  const { initializeRelay, startRelayServer, createDeviceCredential } =
    await tsImport('../../../packages/device-link-relay/src/index.ts', import.meta.url);
  const dataDir = await mkdtemp(join(tmpdir(), 'harmony-relay-'));
  const saved = new Map();
  const connected = Promise.withResolvers();
  const { app, relayCrypto, createRelaySigningKey, createRelayPairSecret, issueRelayDeviceCert, buildRelayJoinLink, verifyRelayPairProof } =
    await connectionFixture(t, {
      saveSession: async (value, key) => saved.set(key, value),
      readSession: async key => saved.get(key),
      relayFetch: (url, init) => fetch(url, { ...init, signal: undefined, redirect: 'error' }),
      createSocket: (url, headers) => {
        if (!url.startsWith(base) || !headers.authorization.startsWith('CindyRelay ')) throw new Error('Wrong relay');
        return new WebSocket(url, { headers });
      }
    });
  const owner = createDeviceCredential();
  const ownerKey = createRelaySigningKey(relayCrypto);
  const relayId = crypto.randomUUID();
  const ownerDeviceId = 'desktop';
  const certFor = (deviceId, publicKey, role) => issueRelayDeviceCert(relayCrypto, ownerKey.seed,
    { relayId, deviceId, publicKey, role, issuedAt: Date.now() });
  let relay;
  t.after(async () => {
    app.client?.stop();
    await relay?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await initializeRelay({
    dataDir, relayId, name: 'Local', ownerDeviceId, ownerUserId: app.session.id, ownerDeviceName: 'Desktop',
    ownerCredentialHash: owner.credentialHash, ownerPublicKey: ownerKey.publicKey,
    ownerCert: certFor(ownerDeviceId, ownerKey.publicKey, 'owner')
  });
  relay = await startRelayServer({ dataDir, port: 0 });
  const base = relay.localUrl.replace(/^http/, 'ws');
  const admin = async (path, method, payload) => {
    const response = await fetch(relay.localUrl + '/api/device-link/relay/admin/' + path, {
      method, headers: { authorization: 'CindyRelay ' + owner.credential, 'Content-Type': 'application/json' },
      body: payload && JSON.stringify(payload)
    });
    assert.ok(response.ok);
    return response.json();
  };
  const { code } = await admin('join-codes', 'POST');
  const pairSecret = createRelayPairSecret(relayCrypto);
  const link = buildRelayJoinLink({ app: 'cindycn', baseUrl: relay.localUrl, code, ownerPublicKey: ownerKey.publicKey, pairSecret });
  const offer = { name: 'Local', baseUrl: relay.localUrl, relayId, ownerPublicKey: ownerKey.publicKey, ownerDeviceName: 'Desktop',
    kind: 'server', updatedAt: Date.now() };
  let board, revision = 0, conflicts = 0;
  app.companions = { api: async (path, body, method) => {
    if (method === 'POST') {
      if (!conflicts++) throw Object.assign(new Error('revision'), { httpStatus: 409, code: 'REVISION_CONFLICT' });
      assert.equal(body.expectedRevision, revision++);
      board = structuredClone(body.value);
      if (board.requests.phone) {
        board.invites.phone = { link, requestId: board.requests.phone.requestId, relayId, expiresAt: Date.now() + 30000 };
      }
      return {};
    }
    if (path.endsWith('relay.offers.v1')) return [{ key: 'relay.offers.v1', value: { v: 1, offers: { desktop: offer } } }];
    return [{ key: 'relay.join.v1', value: board, revision }];
  } };
  app.taskHome = false;
  app.home = null;
  app.token = async () => null;
  app.client.stop = () => {};
  app.changed = state => { if (state.relay === 'online') connected.resolve(); };
  const api = app.settings.relays;
  const offers = await api.offers();
  assert.equal(offers[0].name, 'Local');
  const waiting = Promise.withResolvers();
  const joining = api.switchTo('', offers[0], waiting.resolve);
  const displayed = await Promise.race([waiting.promise, joining.then(error => { throw new Error(error || 'No approval'); })]);
  const pending = (await admin('pair-requests', 'GET')).requests[0];
  assert.equal(displayed, pending.verifyCode);
  assert.equal(pending.platform, 'harmonyos');
  assert.ok(verifyRelayPairProof(relayCrypto, pairSecret, { ...pending, relayId }));
  await admin('pair-requests/' + pending.requestId + '/approve', 'POST',
    { cert: certFor(app.id, pending.publicKey, 'member') });
  assert.equal(await joining, '');
  await connected.promise;
  assert.equal(app.state.relay, 'online');
  assert.notEqual(app.client.crossAccountConnection(), app.client);
  assert.equal(board.requests.phone, undefined);
  assert.equal(board.invites.phone, undefined);
  assert.equal(revision, 2);
  assert.equal((await api.directory()).devices.length, 2);
  assert.equal((await api.directory('PATCH', app.id, 'Harmony')).name, 'Harmony');
  const media = api.media();
  const content = 'harmony';
  const put = await media('put', { size: content.length, ext: 'txt', contentType: 'text/plain' });
  const upload = await fetch(put.putUrl, { method: 'PUT', body: content, headers: { 'Content-Type': 'text/plain' } });
  assert.ok(upload.ok);
  const get = await media('get', { key: put.key });
  assert.equal(await (await fetch(get.getUrl)).text(), content);
  api.reset(app.session.id, true);
  await assert.rejects(media('get', { key: put.key }));
});

test('settings service handles voice dictionary CRUD, provider shares, gift cards and account deletion', async t => {
  const httpCalls = [];
  const peerCalls = [];
  let loggedOut = false;
  globalThis.harmonyPorts = {
    accountUrl: 'https://auth.example.invalid',
    saveSession: async () => {},
    request: async (url, body, _token, method) => {
      httpCalls.push([method || 'GET', url, body]);
      if (url.endsWith('/api/gift-cards/preview')) {
        return {
          card: {
            status: 'AVAILABLE',
            amount: '20',
            faceCode: 'cindy',
            face: null,
            senderName: 'Alice',
            message: 'Enjoy Cindy',
            destination: 'PROMOTIONAL',
            claimDeadline: '2099-01-01T00:00:00Z',
            validityDays: 30,
            claimedAt: null,
          },
        };
      }
      if (url.endsWith('/api/gift-cards/redeem')) {
        if (body?.code === 'G123456789ABCDEF') {
          return {
            card: {
              status: 'CLAIMED_BY_YOU',
              amount: '25',
              faceCode: 'cindy',
              face: null,
              senderName: 'Bob',
              message: null,
              destination: 'PURCHASED',
              claimDeadline: null,
              validityDays: null,
              claimedAt: '2026-12-11T00:00:00Z',
            },
            credit: { state: 'PENDING', amount: '25', expiresAt: null },
          };
        }
        return {
          card: {
            status: 'CLAIMED_BY_YOU',
            amount: '20',
            faceCode: 'cindy',
            face: null,
            senderName: 'Alice',
            message: 'Enjoy Cindy',
            destination: 'PROMOTIONAL',
            claimDeadline: '2099-01-01T00:00:00Z',
            validityDays: 30,
            claimedAt: '2026-12-11T00:00:00Z',
          },
          credit: { state: 'APPLIED', amount: '20', expiresAt: '2099-02-01T00:00:00Z' },
        };
      }
      if (url.endsWith('/api/auth/account/deletion')) return { available: true, verification: { maskedTarget: '138****0000' } };
      if (url.endsWith('/api/auth/account/deletion/challenge')) return { challengeId: 'ch-1', receiptToken: 'rc-1', maskedTarget: '138****0000' };
      if (url.endsWith('/api/auth/account/deletion/confirm')) return { status: 'deleted' };
      return {};
    },
  };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch3');
  const app = new Workspace(() => {});
  app.session = { id: 'acct-3', name: 'Tester' };
  app.token = async () => 'tok-3';
  app.directoryReady = true;
  app.cache = { read: async () => undefined, write: async () => {}, forget: async () => {} };
  app.logout = async () => { loggedOut = true; };
  app.voiceDictionary = async () => ({ available: true, rows: [{ key: 'cindy', text: 'Cindy', aliases: ['辛迪'] }] });
  app.show({
    account: 'acct-3', relay: 'online', linked: true,
    devices: [{ id: 'mac-1', title: 'Mac Studio', appVersion: '1.2.3', platform: 'darwin', offline: false }],
  });
  app.client = {
    isLinkReady: () => true,
    invoke: async (host, { channel, args }) => {
      peerCalls.push([host, channel, args]);
      if (channel === 'device-link:voice:dictionary:mutate') return { ok: true, result: { ok: true } };
      if (channel === 'maker:provider:list') {
        return {
          ok: true,
          result: {
            providers: host === 'mac-empty'
              ? [
                  { id: 'prov-disconnected', name: 'Anthropic', source: 'builtin', connected: false, remoteInvocationEnabled: true },
                  { id: 'prov-no-remote', name: 'Local Only', source: 'builtin', connected: true, remoteInvocationEnabled: false },
                ]
              : [
                  { id: 'prov-1', name: 'OpenAI', source: 'builtin', connected: true, remoteInvocationEnabled: true },
                  { id: 'prov-disconnected', name: 'Anthropic', source: 'builtin', connected: false, remoteInvocationEnabled: true },
                  { id: 'prov-suspended', name: 'Suspended', source: 'custom', connected: true, suspended: true, remoteInvocationEnabled: true },
                  { id: 'prov-removed', name: 'Removed', source: 'custom', connected: true, removed: true, remoteInvocationEnabled: true },
                  { id: 'prov-no-remote', name: 'Local Only', source: 'builtin', connected: true, remoteInvocationEnabled: false },
                  { id: 'acp-plugin:gh:claude', name: 'Plugin Engine', source: 'custom', connected: true, remoteInvocationEnabled: true },
                  { id: 'openai-pool', name: 'Pool Alias', source: 'builtin', connected: true, subscriptionPoolAlias: true, remoteInvocationEnabled: true },
                ],
          },
        };
      }
      if (channel === 'provider-group:remote') {
        const cmd = args[0]?.command?.action;
        if (cmd === 'owned') {
          return {
            ok: true,
            result: {
              result: {
                shares: [{
                  shareId: 'sh-1', providerId: 'prov-1', providerName: 'OpenAI', status: 'active',
                  members: [{ memberId: 'mem-1', displayName: 'Bob', status: 'active', runningTasks: 0 }],
                  requests: [{ requestId: 'req-1', displayName: 'Carol', pairingCode: '123456' }],
                }],
              },
            },
          };
        }
        if (cmd === 'create-link') return { ok: true, result: { result: { link: 'https://cindy.cn/s/abc', linkId: 'lnk-1', expiresAt: '2099-01-01T00:00:00Z' } } };
        return { ok: true, result: { result: { ok: true } } };
      }
      return { ok: true, result: {} };
    },
  };

  const dict = await app.settings.mutateVoiceDictionary('mac-1', { action: 'add', text: 'Cindy', aliases: ['辛迪', '辛迪'] });
  assert.equal(dict.rows[0].text, 'Cindy');
  const dictCall = peerCalls.find(([, ch]) => ch === 'device-link:voice:dictionary:mutate');
  assert.deepEqual(dictCall[2][0].aliases, ['辛迪']);

  const shareGroups = await app.settings.listProviderShares();
  assert.equal(shareGroups.length, 1);
  assert.equal(shareGroups[0].shares[0].shareId, 'sh-1');
  const providers = await app.settings.listShareableProviders('mac-1');
  assert.deepEqual(providers, [{ id: 'prov-1', name: 'OpenAI' }]);
  app.show({
    devices: [
      { id: 'mac-1', title: 'Mac Studio', appVersion: '1.2.3', platform: 'darwin', offline: false },
      { id: 'mac-empty', title: 'Mac Empty', appVersion: '1.2.3', platform: 'darwin', offline: false },
    ],
  });
  assert.deepEqual(await app.settings.listShareableProviders('mac-empty'), []);
  const link = await app.settings.createProviderShareLink('mac-1', 'prov-1');
  assert.equal(link.link, 'https://cindy.cn/s/abc');
  await app.settings.decideProviderShareRequest('mac-1', 'req-1', 'approve');
  await app.settings.updateProviderShareMember('mac-1', 'sh-1', 'mem-1', 'pause-member');
  await app.settings.updateProviderShareMember('mac-1', 'sh-1', 'mem-1', 'resume-member');
  await app.settings.updateProviderShareMember('mac-1', 'sh-1', 'mem-1', 'remove-member');
  const setMemberCmds = peerCalls
    .filter(([, ch, a]) => ch === 'provider-group:remote' && a[0]?.command?.action === 'set-member')
    .map(([, , a]) => a[0].command);
  assert.deepEqual(setMemberCmds, [
    { action: 'set-member', memberId: 'mem-1', status: 'pause' },
    { action: 'set-member', memberId: 'mem-1', status: 'resume' },
    { action: 'set-member', memberId: 'mem-1', status: 'remove' },
  ]);
  assert.equal(app.settings.closeProviderShare, undefined);

  const preview = await app.settings.previewGiftCard('C123-4567-89AB-CDEF');
  assert.equal(preview.code, 'C123456789ABCDEF');
  assert.equal(preview.amountLabel, '¥20');
  assert.equal(preview.status, 'AVAILABLE');
  assert.equal(preview.senderName, 'Alice');
  assert.ok(preview.note.includes('Alice'));
  const redeemed = await app.settings.redeemGiftCard('C123-4567-89AB-CDEF');
  assert.equal(redeemed.ok, true);
  assert.equal(redeemed.state, 'APPLIED');
  assert.equal(redeemed.amountLabel, '¥20');
  assert.ok(redeemed.title.includes('¥20'));
  const pending = await app.settings.redeemGiftCard('G123-4567-89AB-CDEF');
  assert.equal(pending.ok, true);
  assert.equal(pending.state, 'PENDING');
  assert.equal(pending.amountLabel, '$25');
  assert.ok(pending.message.includes('$25'));

  const avail = await app.settings.accountDeletionAvailability();
  assert.equal(avail.available, true);
  const chal = await app.settings.requestAccountDeletionChallenge();
  assert.equal(chal.challengeId, 'ch-1');
  await app.settings.confirmAccountDeletion(chal.challengeId, chal.receiptToken, '123456');
  assert.equal(loggedOut, true);
  assert.ok(httpCalls.some(([m, u]) => m === 'POST' && u.endsWith('/api/auth/account/deletion/confirm')));
});

test('provider share picker isolates pages, cancels stale loads/links and invalidates on account switch', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#share-pick-race');
  const app = new Workspace(() => {});
  app.session = { id: 'owner-1' };
  app.authEpoch = 1;
  app.locale = 'zh-CN';
  app.state.devices = [
    { id: 'mac-a', title: 'Mac A', offline: false },
    { id: 'mac-b', title: 'Mac B', offline: false },
  ];
  app.available = (id) => id === 'mac-a' || id === 'mac-b';

  const pending = new Map();
  app.client = {
    isLinkReady: () => true,
    openLink: async () => {},
    invoke(peer, { channel }) {
      const key = `${peer}:${channel}`;
      return new Promise((resolve, reject) => {
        const list = pending.get(key) || [];
        list.push({ resolve, reject });
        pending.set(key, list);
      });
    },
  };
  const nextCall = (peer, channel = 'maker:provider:list') => pending.get(`${peer}:${channel}`).shift();
  const shareable = (id, name) => ({ id, name, source: 'custom', connected: true, remoteInvocationEnabled: true });

  const picker = app.settings.createProviderSharePicker();

  const pickA1 = picker.load('mac-a');
  const pickB1 = picker.load('mac-b');
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b', 'Provider B')] });
  assert.deepEqual(await pickB1, { current: true, providers: [{ id: 'p-b', name: 'Provider B' }], error: '' });
  nextCall('mac-a').resolve({ ok: true, result: [shareable('p-a', 'Provider A')] });
  assert.deepEqual(await pickA1, { current: false, providers: [], error: '' });

  const pickA2 = picker.load('mac-a');
  const pickB2 = picker.load('mac-b');
  nextCall('mac-a').reject(new Error('Mac A timed out'));
  assert.deepEqual(await pickA2, { current: false, providers: [], error: '' });
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b2', 'Provider B2')] });
  assert.deepEqual(await pickB2, { current: true, providers: [{ id: 'p-b2', name: 'Provider B2' }], error: '' });

  const pickA2b = picker.load('mac-a');
  const pickB2b = picker.load('mac-b');
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b2b', 'Provider B2b')] });
  assert.deepEqual(await pickB2b, { current: true, providers: [{ id: 'p-b2b', name: 'Provider B2b' }], error: '' });
  nextCall('mac-a').reject(new Error('Mac A late error'));
  assert.deepEqual(await pickA2b, { current: false, providers: [], error: '' });

  const staleSideEffects = [];
  const staleLinkA = picker.createLink('mac-a', 'p-a', {
    onLink: (link) => staleSideEffects.push(['link', link]),
    copyLink: async (link) => staleSideEffects.push(['copy', link]),
    onCopied: () => staleSideEffects.push(['toast']),
    refresh: async () => staleSideEffects.push(['refresh']),
  });
  assert.equal(picker.cancel(), true);
  assert.equal(picker.cancel(), false);
  const pickB3 = picker.load('mac-b');
  nextCall('mac-a', 'provider-group:remote').resolve({ ok: true, result: { result: { link: 'https://cindy.cn/s/stale-a' } } });
  assert.deepEqual(await staleLinkA, { current: false, link: '', error: '' });
  assert.deepEqual(staleSideEffects, []);
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b3', 'Provider B3')] });
  assert.deepEqual(await pickB3, { current: true, providers: [{ id: 'p-b3', name: 'Provider B3' }], error: '' });

  const staleErrLinkA = picker.createLink('mac-a', 'p-a');
  const pickB3b = picker.load('mac-b');
  nextCall('mac-a', 'provider-group:remote').reject(new Error('Mac A link failed'));
  assert.deepEqual(await staleErrLinkA, { current: false, link: '', error: '' });
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b3b', 'Provider B3b')] });
  assert.deepEqual(await pickB3b, { current: true, providers: [{ id: 'p-b3b', name: 'Provider B3b' }], error: '' });

  const okSideEffects = [];
  const okLinkB = picker.createLink('mac-b', 'p-b3b', {
    onLink: (link) => okSideEffects.push(['link', link]),
    copyLink: async (link) => okSideEffects.push(['copy', link]),
    onCopied: () => okSideEffects.push(['toast']),
    refresh: async () => okSideEffects.push(['refresh']),
  });
  nextCall('mac-b', 'provider-group:remote').resolve({ ok: true, result: { result: { link: 'https://cindy.cn/s/ok-b' } } });
  assert.deepEqual(await okLinkB, { current: true, link: 'https://cindy.cn/s/ok-b', error: '' });
  assert.deepEqual(okSideEffects, [
    ['link', 'https://cindy.cn/s/ok-b'],
    ['copy', 'https://cindy.cn/s/ok-b'],
    ['toast'],
    ['refresh'],
  ]);

  const expiringEffects = [];
  const createExpiringLink = async expiresAt => {
    const result = picker.createLink('mac-b', 'p-b3b', {
      onLink: (link, expiry) => expiringEffects.push(['link', link, expiry]),
      copyLink: async link => expiringEffects.push(['copy', link]),
      onCopied: () => expiringEffects.push(['toast']),
      refresh: async () => expiringEffects.push(['refresh']),
    });
    nextCall('mac-b', 'provider-group:remote').resolve({ ok: true, result: { result: { link: 'https://cindy.cn/s/limited', expiresAt } } });
    return result;
  };
  const expired = '2020-01-01T00:00:00Z', valid = '2099-01-01T00:00:00Z';
  assert.deepEqual(await createExpiringLink(expired), { current: true, link: '', error: '' });
  assert.deepEqual(expiringEffects.splice(0), [['link', '', Date.parse(expired)]]);
  assert.ok((await createExpiringLink('invalid')).error);
  assert.deepEqual(expiringEffects, []);
  assert.equal((await createExpiringLink(valid)).link, 'https://cindy.cn/s/limited');
  assert.deepEqual(expiringEffects, [
    ['link', 'https://cindy.cn/s/limited', Date.parse(valid)],
    ['copy', 'https://cindy.cn/s/limited'],
    ['toast'],
    ['refresh'],
  ]);

  const closedClipboard = [];
  const closedPicker = app.settings.createProviderSharePicker();
  const closingLink = closedPicker.createLink('mac-a', 'p-a', {
    onLink: (link) => closedClipboard.push(['link', link]),
    copyLink: async (link) => closedClipboard.push(['copy', link]),
    onCopied: () => closedClipboard.push(['toast']),
    refresh: async () => closedClipboard.push(['refresh']),
  });
  assert.equal(closedPicker.dispose(), true);
  nextCall('mac-a', 'provider-group:remote').resolve({ ok: true, result: { result: { link: 'https://cindy.cn/s/after-close' } } });
  assert.deepEqual(await closingLink, { current: false, link: '', error: '' });
  assert.deepEqual(closedClipboard, []);

  const pageA = app.settings.createProviderSharePicker();
  const pageB = app.settings.createProviderSharePicker();
  const pageALoad = pageA.load('mac-a');
  const pageBLoad = pageB.load('mac-b');
  assert.equal(pageA.dispose(), true);
  nextCall('mac-a').resolve({ ok: true, result: [shareable('p-a4', 'Provider A4')] });
  nextCall('mac-b').resolve({ ok: true, result: [shareable('p-b4', 'Provider B4')] });
  assert.deepEqual(await pageALoad, { current: false, providers: [], error: '' });
  assert.deepEqual(await pageBLoad, { current: true, providers: [{ id: 'p-b4', name: 'Provider B4' }], error: '' });

  const switchPicker = app.settings.createProviderSharePicker();
  const switchEffects = [];
  const switchedLoad = switchPicker.load('mac-a');
  app.authEpoch = 2;
  app.session = { id: 'owner-2' };
  nextCall('mac-a').resolve({ ok: true, result: [shareable('p-old-owner', 'Old Owner')] });
  assert.deepEqual(await switchedLoad, { current: false, providers: [], error: '' });

  const switchedLink = switchPicker.createLink('mac-b', 'p-b', {
    onLink: (link) => switchEffects.push(['link', link]),
    copyLink: async (link) => switchEffects.push(['copy', link]),
    onCopied: () => switchEffects.push(['toast']),
    refresh: async () => switchEffects.push(['refresh']),
  });
  app.authEpoch = 3;
  nextCall('mac-b', 'provider-group:remote').resolve({ ok: true, result: { result: { link: 'https://cindy.cn/s/old-epoch' } } });
  assert.deepEqual(await switchedLink, { current: false, link: '', error: '' });
  assert.deepEqual(switchEffects, []);

  const errLoad = switchPicker.load('mac-b');
  nextCall('mac-b').reject(new Error('Mac B offline'));
  assert.deepEqual(await errLoad, { current: true, providers: [], error: 'Mac B offline' });
});

test('schedule writes send project or dialogue workspaceKind and omit it when workingDir is unchanged', async t => {
  const peerCalls = [];
  const stored = new Map([
    ['sch-script', {
      id: 'sch-script', name: 'Script Check', prompt: 'Run check', cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai', workingDir: '/repo', workspaceKind: 'project',
      executionMode: 'script', model: '', status: 'active',
    }],
    ['sch-agent', {
      id: 'sch-agent', name: 'Daily Digest', prompt: 'Summarize', cronExpr: '0 9 * * *',
      timezone: 'Asia/Shanghai', workingDir: '/repo', workspaceKind: 'project',
      executionMode: 'agent', model: '', status: 'active',
    }],
  ]);
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#schedule-workspace-kind');
  const app = new Workspace(() => {});
  app.session = { id: 'acct-1' };
  app.state.devices = [{ id: 'mac-sch', title: 'Mac Studio', offline: false }];
  app.available = (id) => id === 'mac-sch';
  app.client = {
    isLinkReady: () => true,
    async invoke(peer, { channel, args }) {
      peerCalls.push([peer, channel, args]);
      if (channel === 'maker:schedule:list') return { ok: true, result: [...stored.values()] };
      if (channel === 'maker:schedule:get') return { ok: true, result: stored.get(args[0]) };
      if (channel === 'maker:get-new-maker-defaults') return { ok: true, result: { selectedAgentKind: 'codex' } };
      if (channel === 'maker:schedule:create') {
        const input = args[0];
        if (input.workspaceKind !== undefined && input.workspaceKind !== 'project' && input.workspaceKind !== 'dialogue') {
          return { ok: false, error: { code: 'INVALID_PARAMS', message: 'invalid workspaceKind' } };
        }
        return { ok: true, result: { id: 'sch-created-' + peerCalls.length } };
      }
      if (channel === 'maker:schedule:update') {
        const [id, patch] = args;
        const existing = stored.get(id);
        if (!existing) return { ok: false, error: { code: 'NOT_FOUND', message: 'Schedule not found' } };
        if (patch.workspaceKind !== undefined && patch.workspaceKind !== 'project' && patch.workspaceKind !== 'dialogue') {
          return { ok: false, error: { code: 'INVALID_PARAMS', message: 'invalid workspaceKind' } };
        }
        const candidate = { ...existing, ...patch };
        if (candidate.executionMode === 'script' && (candidate.workspaceKind !== 'project' || !String(candidate.workingDir || '').trim())) {
          return { ok: false, error: { code: 'INVALID_PARAMS', message: 'script execution requires a local project workspace' } };
        }
        stored.set(id, candidate);
        return { ok: true, result: candidate };
      }
      return { ok: true, result: {} };
    },
  };

  const view = app.management.open('schedules', 'mac-sch');
  await view.list();

  await view.writeSchedule('', { name: 'Repo Job', prompt: 'Check repo', cron: '0 9 * * *', zone: 'Asia/Shanghai', workingDir: '/repo', model: '' });
  await view.writeSchedule('', { name: 'Chat Job', prompt: 'Check chat', cron: '0 9 * * *', zone: 'Asia/Shanghai', workingDir: '', model: '' });

  const creates = peerCalls.filter(([, ch]) => ch === 'maker:schedule:create').map(([, , a]) => a[0]);
  assert.equal(creates.length, 2);
  assert.equal(creates[0].workingDir, '/repo');
  assert.equal(creates[0].workspaceKind, 'project');
  assert.equal(creates[1].workingDir, undefined);
  assert.equal(creates[1].workspaceKind, 'dialogue');

  await view.writeSchedule('sch-script', { name: 'Script Check', prompt: 'Run check', cron: '0 9 * * *', zone: 'Asia/Shanghai', workingDir: '/repo-next', model: '' });
  await view.writeSchedule('sch-agent', { name: 'Daily Digest Renamed', prompt: 'Summarize', cron: '0 9 * * *', zone: 'Asia/Shanghai', workingDir: '/repo', model: '' });
  await view.writeSchedule('sch-agent', { name: 'Daily Digest Renamed', prompt: 'Summarize', cron: '0 9 * * *', zone: 'Asia/Shanghai', workingDir: '', model: '' });

  const updates = peerCalls.filter(([, ch]) => ch === 'maker:schedule:update').map(([, , a]) => a);
  assert.equal(updates.length, 3);
  assert.equal(updates[0][0], 'sch-script');
  assert.equal(updates[0][1].workingDir, '/repo-next');
  assert.equal(updates[0][1].workspaceKind, 'project');

  assert.equal(updates[1][0], 'sch-agent');
  assert.equal(updates[1][1].name, 'Daily Digest Renamed');
  assert.equal('workingDir' in updates[1][1], false);
  assert.equal('workspaceKind' in updates[1][1], false);

  assert.equal(updates[2][0], 'sch-agent');
  assert.equal(updates[2][1].workingDir, null);
  assert.equal(updates[2][1].workspaceKind, 'dialogue');
  view.close();
});

test('management view supports peer update, machine status, session import and schedule run details', async t => {
  const peerCalls = [];
  let sessionJobPolls = 0;
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch4');
  const app = new Workspace(() => {});
  app.session = { id: 'acct-4' };
  app.directoryReady = true;
  app.show({
    account: 'acct-4', relay: 'online', linked: true,
    devices: [{ id: 'mac-4', title: 'Mac Pro', offline: false }],
  });
  app.client = {
    isLinkReady: () => true,
    invoke: async (host, { channel, args }) => {
      peerCalls.push([host, channel, args]);
      if (channel === 'device-link:peer-app-update:v1') {
        if (args[0].action === 'status') {
          return { ok: true, result: { state: 'available', currentVersion: '1.0.0', targetVersion: '1.1.0', busy: false, canManageAutoUpdate: true, autoRelaunchOnIdle: false } };
        }
        return { ok: true, result: { ok: true } };
      }
      if (channel === 'maker:machine:status') {
        return { ok: true, result: { cpu: { busyPercent: 32.4 }, memory: { totalBytes: 17179869184, availableBytes: 8589934592 }, disk: { freeBytes: 107374182400 }, runningTasks: 2 } };
      }
      if (channel === 'maker:remote-resources:get' && args[0]?.ref?.collectionId === 'session-import') {
        assert.equal(args[0].client?.protocolVersion, 1);
        assert.equal(args[0].ref.kind, 'import');
        if (args[0].ref.id === 'scan') {
          return {
            ok: true,
            result: {
              ref: args[0].ref,
              blocks: [{
                id: 'import',
                primitive: 'session-import',
                data: {
                  kind: 'scan',
                  total: 1,
                  candidates: [{ key: 'codex:1', source: 'codex', title: 'Imported Chat', groupName: 'cindy', unsupported: false }],
                },
              }],
            },
          };
        }
        if (args[0].ref.id === 'job:job-1') {
          sessionJobPolls++;
          const done = sessionJobPolls >= 2;
          return {
            ok: true,
            result: {
              ref: args[0].ref,
              blocks: [{
                id: 'import',
                primitive: 'session-import',
                data: done
                  ? {
                      kind: 'job',
                      requestId: 'job-1',
                      status: 'done',
                      items: [
                        { key: 'codex:1', status: 'ready', sessionId: 'sess-imp-1', issue: null },
                        { key: 'codex:2', status: 'failed', sessionId: null, issue: 'read-failed' },
                      ],
                    }
                  : {
                      kind: 'job',
                      requestId: 'job-1',
                      status: 'running',
                      items: [
                        { key: 'codex:1', status: 'running', sessionId: null, issue: null },
                        { key: 'codex:2', status: 'queued', sessionId: null, issue: null },
                      ],
                    },
              }],
            },
          };
        }
        if (args[0].ref.id === 'job:job-fail') {
          return {
            ok: true,
            result: {
              ref: args[0].ref,
              blocks: [{
                id: 'import',
                primitive: 'session-import',
                data: {
                  kind: 'job',
                  requestId: 'job-fail',
                  status: 'done',
                  items: [{ key: 'codex:bad', status: 'failed', sessionId: null, issue: 'read-failed' }],
                },
              }],
            },
          };
        }
      }
      if (channel === 'maker:remote-resources:invoke' && args[0].actionId === 'import') {
        assert.equal(args[0].client?.protocolVersion, 1);
        const failJob = args[0]?.input?.keys?.[0] === 'codex:bad';
        const requestId = failJob ? 'job-fail' : 'job-1';
        return {
          ok: true,
          result: {
            result: {
              kind: 'job',
              requestId,
              status: 'running',
              items: args[0].input.keys.map((key) => ({ key, status: 'queued', sessionId: null, issue: null })),
            },
            effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'session-import', kind: 'import', id: 'job:' + requestId } } }],
          },
        };
      }
      if (channel === 'maker:schedule:list') return { ok: true, result: [{ id: 'sch-1', name: 'Daily', status: 'active' }] };
      if (channel === 'maker:get-new-maker-defaults') return { ok: true, result: { selectedAgentKind: 'codex' } };
      if (channel === 'maker:schedule:create') return { ok: true, result: { id: 'sch-2' } };
      if (channel === 'maker:schedule:list-runs') {
        return {
          ok: true,
          result: [
            { id: 'run-1', scheduleId: 'sch-1', status: 'success', firedAt: 1764838800000, finishedAt: 1764838920000, sessionId: 'sess-run-1', resultText: 'All green' },
            { id: 'run-2', scheduleId: 'sch-1', status: 'failed', firedAt: 1764842400000, errorMsg: 'Timed out' },
          ],
        };
      }
      return { ok: true, result: {} };
    },
  };

  const devView = app.management.open('devices');
  const upd = await devView.peerUpdateStatus('mac-4', true);
  assert.equal(upd.state, 'available');
  assert.equal(upd.targetVersion, '1.1.0');
  await devView.peerUpdateInstall('mac-4', '1.1.0');
  await devView.peerUpdatePolicy('mac-4', true);

  const ms = await devView.deviceMachineStatus('mac-4');
  assert.equal(ms.cpuPercent, 32);
  assert.equal(ms.memTotalGb, 16);
  assert.equal(ms.runningTasks, 2);

  const imports = await devView.listSessionImports('mac-4');
  assert.equal(imports.items.length, 1);
  const imported = await devView.importSessions('mac-4', ['codex:1', 'codex:2'], { pollIntervalMs: 0 });
  assert.equal(sessionJobPolls, 2);
  assert.equal(imported.importedCount, 1);
  assert.equal(imported.failedCount, 1);
  assert.equal(imported.sessionId, 'sess-imp-1');
  await assert.rejects(devView.importSessions('mac-4', ['codex:bad'], { pollIntervalMs: 0 }), /read-failed/);
  devView.close();

  const schView = app.management.open('schedules', 'mac-4');
  await schView.list();
  await schView.writeSchedule('', { name: 'Digest', prompt: 'Summarize PRs', cron: '0 9 * * 1-5', zone: 'Asia/Shanghai', workingDir: '/repo', model: 'gpt-5' });
  const createCall = peerCalls.find(([, ch]) => ch === 'maker:schedule:create');
  assert.equal(createCall[2][0].workingDir, '/repo');
  assert.equal(createCall[2][0].workspaceKind, 'project');
  assert.equal(createCall[2][0].model, 'gpt-5');

  const runs = await schView.scheduleAction('history', 'sch-1');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].detail, new Date(1764838800000).toLocaleString(app.locale));
  assert.equal(runs[0].run.status, 'success');
  assert.equal(runs[0].run.startedAt, new Date(1764838800000).toLocaleString(app.locale));
  assert.equal(runs[0].run.finishedAt, new Date(1764838920000).toLocaleString(app.locale));
  assert.equal(runs[0].run.sessionId, 'sess-run-1');
  assert.equal(runs[0].run.summary, 'All green');
  assert.equal(runs[0].run.error, '');
  assert.equal(runs[1].run.status, 'failed');
  assert.equal(runs[1].run.startedAt, new Date(1764842400000).toLocaleString(app.locale));
  assert.equal(runs[1].run.finishedAt, '');
  assert.equal(runs[1].run.summary, '');
  assert.equal(runs[1].run.error, 'Timed out');
  schView.close();
});

test('group profile management updates topic, description, assistant, avatar and revokes invites', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch5');
  const app = new Workspace(() => {});
  const apiCalls = [];
  const room = { id: '11111111-1111-1111-1111-111111111111', host: '', group: true, lastInviteToken: 'a'.repeat(43) };
  const profile = {
    title: 'Design Team', topic: 'Old', description: 'Old desc', revision: 4,
    writable: true, self: '22222222-2222-2222-2222-222222222222',
    managerId: '22222222-2222-2222-2222-222222222222', managerRole: 'owner',
    supportsGroupAssistant: true, assistantEnabled: true, allowInvites: true,
    members: [{ id: '22222222-2222-2222-2222-222222222222', role: 'owner', kind: 'human' }],
  };
  const { Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch5c');
  const comps = new Companions(app);
  comps.open = room;
  comps.groupProfile = () => profile;
  comps.groups.rows.set(room.id, { profile, revision: 4 });
  comps.refresh = async () => {};
  comps.api = async (path, body, method, actor) => {
    apiCalls.push([method || 'POST', path, body, actor]);
    return { ok: true, revoked: true };
  };
  app.companions = comps;

  const choices = app.groupChoices();
  assert.ok(choices.includes('topic'));
  assert.ok(choices.includes('description'));
  assert.ok(choices.includes('assistant'));
  assert.ok(choices.includes('avatar'));

  await app.manageGroup('topic', '', 'Launch Q4');
  await app.manageGroup('description', '', 'Release checklist');
  await app.manageGroup('assistant', '', 'false');
  let avatarUri;
  app.native = {
    pickFile: async () => ['file://avatar.png'],
    uploadPublicAvatar: async (_ctx, uri) => {
      avatarUri = uri;
      return 'https://img.example.invalid/a.png';
    },
  };
  assert.equal(await comps.actions.pickGroupAvatar(room), true);
  assert.equal(avatarUri, 'file://avatar.png');
  await app.revokeGroupInvitation();

  assert.ok(apiCalls.some(([m, p, b]) => m === 'PATCH' && p.endsWith(room.id) && b.topic === 'Launch Q4' && b.expectedRevision === 4));
  assert.ok(apiCalls.some(([m, p, b]) => m === 'PATCH' && p.endsWith(room.id) && b.description === 'Release checklist'));
  assert.ok(apiCalls.some(([m, p, b]) => m === 'PATCH' && p.endsWith(room.id) && b.assistant === false));
  assert.ok(apiCalls.some(([m, p, b]) => m === 'POST' && p.endsWith('/nickname') && b.avatar === 'https://img.example.invalid/a.png'));
  assert.ok(apiCalls.some(([m, p, b]) => m === 'POST' && p.endsWith('/invite-links/revoke') && b.token === 'a'.repeat(43)));
  assert.equal(room.lastInviteToken, undefined);
});

test('plugin detail, readme, setup action and task plugin listing work end to end', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#batch6');
  const app = new Workspace(() => {});
  const host = 'mac-6';
  app.session = { id: 'acct-6' };
  app.directoryReady = true;
  app.taskRow = { id: 'task-6', host, workingDir: '/repo' };
  app.show({
    account: 'acct-6', relay: 'online', linked: true, device: host, task: 'task-6', taskTools: true, taskDirectory: '/repo',
    devices: [{ id: host, title: 'Mac 6', offline: false }],
  });
  const pluginRefs = [];
  app.client = {
    isLinkReady: () => true,
    invoke: async (_host, { channel, args }) => {
      if (channel === 'maker:remote-resources:get') {
        pluginRefs.push(['get', args[0]?.ref?.id]);
        return {
          ok: true,
          result: {
            ref: { collectionId: 'plugins', kind: 'plugin', id: args[0]?.ref?.id },
            blocks: [
              { id: 'about', primitive: 'markdown', fallbackMarkdown: 'GitHub integration' },
              {
                id: 'capabilities',
                primitive: 'plugin-capabilities',
                data: {
                  readme: true,
                  permissions: [
                    { kind: 'network', labelKey: 'network', title: 'Access network', description: 'api.github.com' },
                    { kind: 'ui', labelKey: 'panel', title: '   ', description: '' },
                    { kind: 'storage', labelKey: 'workspace', title: 'Read workspace files', description: '' },
                  ],
                },
              },
            ],
            actions: [{ id: 'configure', label: { fallback: 'Configure' }, fields: [{ id: 'org', kind: 'text', label: { fallback: 'Org' } }] }],
          },
        };
      }
      if (channel === 'maker:remote-resources:invoke' && args[0].actionId === 'readme:get') {
        pluginRefs.push(['readme', args[0]?.resourceRef?.id]);
        return { ok: true, result: { result: { markdown: '# GitHub Plugin\nHello' } } };
      }
      if (channel === 'maker:remote-resources:invoke' && args[0].actionId === 'configure') {
        pluginRefs.push(['action', args[0]?.resourceRef?.id]);
        return { ok: true, result: { effects: [{ kind: 'toast', message: 'Saved' }] } };
      }
      if (channel === 'maker:plugins:list') {
        return {
          ok: true,
          result: [
            { id: 'gh-plugin', name: 'GitHub', description: 'PR tools', source: 'hub', essential: false, effectiveEnabled: true, productDefaultEnabled: true },
            { id: 'cindy-browser', name: 'Browser', description: 'Built-in browser', source: 'builtin', essential: false, effectiveEnabled: false, productDefaultEnabled: true },
          ],
        };
      }
      return { ok: true, result: {} };
    },
  };

  const view = app.management.open('plugins', host);
  view.plugins = { detail: async () => ({}) };
  view.snapshot = {
    ghosts: [{
      instanceKey: '_ns__org__gh-plugin', enabled: true, builtin: false,
      manifest: { id: 'gh-plugin', name: 'GitHub', version: '2.0.0', author: 'Cindy', description: 'PR tools', tools: [{ name: 'pr_list' }] },
    }],
    market: { items: [] },
  };

  const detail = await view.pluginDetail('installed:_ns__org__gh-plugin');
  assert.equal(detail.name, 'GitHub');
  assert.equal(detail.pluginId, '_ns__org__gh-plugin');
  assert.equal(detail.hasReadme, true);
  assert.deepEqual(detail.permissions, ['Access network', 'Read workspace files']);
  assert.deepEqual(detail.tools, ['pr_list']);
  assert.equal(detail.actions[0].id, 'configure');

  const md = await view.pluginReadme(detail.pluginId);
  assert.ok(md.includes('# GitHub Plugin'));

  const eff = await view.runPluginAction(detail.pluginId, 'configure', { org: 'makecindy' });
  assert.equal(eff[0].kind, 'toast');
  assert.equal(eff[0].value, 'Saved');
  assert.deepEqual(pluginRefs, [
    ['get', '_ns__org__gh-plugin'],
    ['readme', '_ns__org__gh-plugin'],
    ['action', '_ns__org__gh-plugin'],
  ]);
  view.close();

  const taskPlugins = await app.taskActions().taskPlugins();
  assert.equal(taskPlugins.length, 2);
  assert.equal(taskPlugins[0].name, 'GitHub');
  assert.equal(taskPlugins[0].enabled, true);
  assert.equal(taskPlugins[0].toolCount, 0);
  assert.equal(taskPlugins[1].id, 'cindy-browser');
  assert.equal(taskPlugins[1].enabled, false);
});

test('Harmony market plugin installs send the market list attribution source', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#plugin-install-source');
  const app = new Workspace(() => {});
  const host = 'mac-plugins-attribution';
  app.session = { id: 'acct-attribution' };
  app.directoryReady = true;
  app.show({
    account: 'acct-attribution', relay: 'online', linked: true, device: host,
    devices: [{ id: host, title: 'Mac Attribution', offline: false }],
  });
  const marketItem = {
    pluginId: 'market/demo', ghostId: 'demo', releaseId: 'demo@1', name: 'Demo', version: '1.0.0',
    description: null, author: null, organizationId: null, scope: 'public', defaultInstall: false,
    publishedAt: '', installState: 'not-installed', sourceType: 'server', sourceMarketName: null,
    enabled: null, icon: null,
  };
  const detail = { ...marketItem, manifest: { schemaVersion: 3, id: 'demo', name: 'Demo', version: '1.0.0' } };
  const begins = [];
  app.client = {
    isLinkReady: () => true,
    invoke: async (_host, { channel, args }) => {
      if (channel === 'maker:remote-resources:manifest') {
        return { ok: true, result: { collections: [{ id: 'plugins', actions: [{ id: 'management:snapshot' }] }] } };
      }
      if (channel === 'maker:remote-resources:invoke') {
        const request = args[0];
        if (request.actionId === 'management:snapshot') {
          return { ok: true, result: { result: {
            version: 1, ghosts: [], installSource: true,
            market: { items: [marketItem], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] },
          } } };
        }
        if (request.actionId === 'management:market-detail') return { ok: true, result: { result: detail } };
        if (request.actionId === 'management:begin') {
          begins.push(request.input);
          return { ok: true, result: { result: { operationId: request.input.operationId, phase: 'succeeded' } } };
        }
      }
      throw new Error('Unexpected request ' + channel);
    },
  };
  const view = app.management.open('plugins', host);
  const rows = await view.list();
  assert.deepEqual(rows.map(row => row.id), ['market:market/demo']);
  assert.deepEqual(rows[0].actions, ['install']);
  await view.plugin('install', 'market:market/demo', async () => false);
  assert.equal(begins.length, 1);
  assert.equal(begins[0].kind, 'install');
  assert.equal(begins[0].installSource, 'market_list');
  view.close();
});

test('taskPlugins reads effectiveEnabled with enabled fallback and pluginDetail falls back to manifest permissions', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#plugin-fields');
  const app = new Workspace(() => {});
  const host = 'mac-plugins-2';
  app.session = { id: 'u1', token: 'tok' };
  app.directoryReady = true;
  app.taskRow = { id: 'task-1', host, workingDir: '/repo' };
  app.show({
    account: 'u1', relay: 'online', linked: true, device: host, task: 'task-1', taskTools: true, taskDirectory: '/repo',
    devices: [{ id: host, title: 'Mac Plugins 2', offline: false }],
  });
  app.client = {
    isLinkReady: () => true,
    invoke: async (_host, { channel }) => {
      if (channel === 'maker:plugins:list') {
        return {
          ok: true,
          result: [
            { id: 'cindy-browser', name: 'Browser', source: 'builtin', essential: false, effectiveEnabled: false, productDefaultEnabled: true },
            { id: 'legacy-off', name: 'Legacy Off', enabled: false },
            { id: 'legacy-on', name: 'Legacy On', enabled: true, tools: ['pr_list'] },
          ],
        };
      }
      if (channel === 'maker:remote-resources:get') {
        return {
          ok: true,
          result: {
            ref: { collectionId: 'plugins', kind: 'plugin', id: 'legacy-plugin' },
            blocks: [{ id: 'capabilities', primitive: 'plugin-capabilities', data: { readme: false } }],
            actions: [],
          },
        };
      }
      return { ok: true, result: {} };
    },
  };

  const taskPlugins = await app.taskActions().taskPlugins();
  assert.deepEqual(
    taskPlugins.map((p) => [p.id, p.enabled, p.toolCount]),
    [['cindy-browser', false, 0], ['legacy-off', false, 0], ['legacy-on', true, 1]],
  );

  const view = app.management.open('plugins', host);
  view.plugins = { detail: async (id) => (id === 'market-tools' ? { manifest: { tools: [{ name: 'search_issues' }, 'create_pr'] } } : {}) };
  view.snapshot = {
    ghosts: [{
      instanceKey: 'legacy-plugin', enabled: true, builtin: false,
      manifest: { id: 'legacy-plugin', name: 'Legacy', version: '1.0.0', permissions: ['network'], tools: [] },
    }],
    market: { items: [{ pluginId: 'market-tools' }, { pluginId: 'market-empty' }] },
  };
  const detail = await view.pluginDetail('installed:legacy-plugin');
  assert.deepEqual(detail.permissions, ['network']);
  assert.deepEqual((await view.pluginDetail('market:market-tools')).tools, ['search_issues', 'create_pr']);
  assert.deepEqual((await view.pluginDetail('market:market-empty')).tools, []);
  view.close();
});

test('companion details handles profile, memories, import flow and voice call settings', async () => {
  globalThis.harmonyPorts = {};
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#companion-details');
  const app = new Workspace(() => {});
  const host = 'mac-companion';
  app.session = { id: 'owner' };
  app.state.devices = [{ id: host, title: 'Mac Studio', offline: false }];
  app.available = (id) => id === host;
  let savedOverride = null;
  let importStatusReads = 0;
  const actionsSent = [];
  app.client = {
    isLinkReady: () => true,
    openLink: async () => {},
    async invoke(peer, { channel, args }) {
      assert.equal(peer, host);
      if (channel === 'maker:remote-resources:get') {
        const ref = args[0]?.ref;
        if (ref?.collectionId === 'teammates' && ref.id === 'bot-1') {
          return {
            ok: true,
            result: {
              ref,
              revision: 'rev-1',
              display: { title: 'Ada', subtitle: 'Research partner' },
              blocks: [
                { id: 'persona', primitive: 'text', title: 'Persona', data: { text: 'Focused researcher' } },
                { id: 'memories', primitive: 'list', data: { entries: [{ id: 'list', resourceId: 'bot-1:memories', title: 'Memories' }] } },
                { id: 'artifacts', primitive: 'list', data: { entries: [{ id: 'a1', resourceId: 'a1', title: 'report.md', subtitle: 'Summary report' }] } },
                {
                  id: 'rename', primitive: 'form', title: 'Rename',
                  data: {
                    values: { name: 'Ada' },
                    action: { id: 'bot:rename', label: 'Save', fields: [{ id: 'name', label: 'Name', kind: 'text' }] },
                  },
                },
              ],
            },
          };
        }
        if (ref?.collectionId === 'teammates' && ref.id === 'bot-1:memories') {
          return {
            ok: true,
            result: {
              ref,
              blocks: [{ id: 'recent', primitive: 'list', title: 'Recent', data: { count: 1, entries: [{ id: 'm1', resourceId: 'mem-1', title: 'Prefers concise diffs' }] } }],
            },
          };
        }
        if (ref?.collectionId === 'teammates' && ref.id === 'mem-1') {
          return {
            ok: true,
            result: {
              ref,
              revision: 'm-rev-1',
              display: { title: 'Prefers concise diffs', subtitle: 'Preference' },
              blocks: [
                { id: 'entry', primitive: 'form', data: { values: { title: 'Prefers concise diffs', body: 'Keep diffs minimal.' }, action: { id: 'memory:update', label: 'Save', fields: [{ id: 'title', label: 'Title', kind: 'text' }, { id: 'body', label: 'Body', kind: 'multiline' }] } } },
                {
                  id: 'remove',
                  primitive: 'actions',
                  data: {
                    action: {
                      id: 'memory:delete',
                      label: 'Delete',
                      tone: 'destructive',
                      confirmation: {
                        title: { fallback: 'Delete memory?' },
                        body: { fallback: 'Remove this memory permanently.' },
                        confirmLabel: { fallback: 'Delete' },
                      },
                    },
                  },
                },
              ],
            },
          };
        }
        if (ref?.collectionId === 'companion-import' && ref.id === 'sources') {
          return { ok: true, result: { blocks: [{ primitive: 'companion-import', data: { sources: [{ id: 'src-1', name: 'Hermes Ada', kind: 'hermes' }] } }] } };
        }
        if (ref?.collectionId === 'companion-import' && (ref.id === 'preview:src-1' || ref.id.startsWith('chunk:chk-1:'))) {
          const chunkSize = 256 * 1024;
          const payload = JSON.stringify({
            preview: {
              id: 'p-1',
              source: { id: 'src-1', kind: 'hermes', name: 'Hermes Ada' },
              name: 'Ada Imported',
              entries: [
                { id: 'e1', name: 'Telegram Main', category: 'bots', platform: 'telegram', selected: true, exclusiveWith: ['e2'], description: 'x'.repeat(chunkSize) },
                { id: 'e2', name: 'Telegram Alt', category: 'bots', platform: 'telegram', selected: false, exclusiveWith: ['e1'] },
                { id: 'e3', name: 'Old Memory', category: 'memory', selected: false },
              ],
            },
          });
          const offset = ref.id === 'preview:src-1' ? 0 : Number(ref.id.split(':')[2]);
          return {
            ok: true,
            result: {
              blocks: [{
                primitive: 'companion-import',
                data: { chunk: { id: 'chk-1', offset, total: payload.length, text: payload.slice(offset, offset + chunkSize) } },
              }],
            },
          };
        }
        if (ref?.collectionId === 'companion-import' && ref.id.startsWith('result:')) {
          const requestId = ref.id.slice('result:'.length);
          if (requestId === 'req-retry-ok') {
            return {
              ok: true,
              result: {
                blocks: [{
                  primitive: 'companion-import',
                  data: { result: { requestId, botId: 'bot-recovered', status: 'complete', saved: true, checks: [] } },
                }],
              },
            };
          }
          importStatusReads++;
          const result = importStatusReads === 1
            ? { requestId, botId: 'bot-imported', status: 'running', checks: [] }
            : {
                requestId,
                botId: 'bot-imported',
                status: 'needs-attention',
                saved: true,
                checks: [{ entryId: 'e2', status: 'needs-attention', message: 'IMPORT_IM_BOT_IN_USE' }],
              };
          return { ok: true, result: { blocks: [{ primitive: 'companion-import', data: { result } }] } };
        }
      }
      if (channel === 'maker:remote-resources:invoke') {
        actionsSent.push(args[0]);
        if (args[0]?.collectionId === 'companion-import') {
          const reqId = args[0]?.input?.requestId;
          return {
            ok: true,
            result: {
              effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: 'companion-import', kind: 'import', id: 'result:' + reqId } } }],
            },
          };
        }
        return { ok: true, result: { ok: true, effects: [{ kind: 'toast', message: 'Updated' }] } };
      }
      if (channel === 'device-link:voice:call') {
        const req = args[0];
        if (req.op === 'set-settings') savedOverride = req.override ?? null;
        return {
          ok: true,
          result: {
            models: [{ id: 'cindy/realtime', name: 'Cindy Realtime', providerId: 'xd', providerName: 'Cindy', protocol: 'openai-realtime', systemVoices: [{ id: 'alloy', name: 'Alloy' }] }],
            speechModels: [{ id: 'tts-1', name: 'Speech', providerId: 'xd', providerName: 'Cindy', protocol: 'openai', voices: [{ id: 'nova', name: 'Nova' }] }],
            globalMode: 'realtime',
            effectiveMode: savedOverride?.mode || 'realtime',
            selection: { mode: 'realtime', providerId: 'xd', modelId: 'cindy/realtime', voice: savedOverride?.realtimeVoice || 'alloy', protocol: 'openai-realtime' },
            companionOverride: savedOverride,
          },
        };
      }
      return { ok: true, result: {} };
    },
  };

  const profile = await app.companionDetails.profile(host, 'bot-1');
  assert.equal(profile.title, 'Ada');
  assert.equal(profile.memoryListId, 'bot-1:memories');
  assert.equal(profile.artifacts.length, 1);
  assert.equal(profile.artifacts[0].title, 'report.md');

  const act = await app.companionDetails.runProfileAction(host, 'bot-1', 'bot:rename', { name: 'Ada v2' }, 'rev-1');
  assert.equal(act.ok, true);
  assert.equal(act.message, 'Updated');

  const mems = await app.companionDetails.memoryList(host, profile.memoryListId, 'diff');
  assert.equal(mems.groups.length, 1);
  assert.equal(mems.groups[0].entries[0].resourceId, 'mem-1');

  const memDetail = await app.companionDetails.memoryDetail(host, 'mem-1');
  assert.equal(memDetail.body, 'Keep diffs minimal.');
  assert.equal(memDetail.editActionId, 'memory:update');
  assert.equal(memDetail.deleteActionId, 'memory:delete');
  assert.equal(memDetail.deleteConfirmTitle, 'Delete memory?');
  assert.equal(memDetail.deleteConfirmBody, 'Remove this memory permanently.');
  assert.equal(memDetail.deleteConfirmLabel, 'Delete');

  const sources = await app.companionDetails.listImports(host);
  assert.equal(sources.length, 1);
  const preview = await app.companionDetails.previewImport(host, 'src-1');
  assert.equal(preview.name, 'Ada Imported');
  assert.equal(preview.id, 'p-1');
  assert.deepEqual(preview.entries.map((e) => [e.id, e.selected, e.exclusiveWith]), [
    ['e1', true, ['e2']],
    ['e2', false, ['e1']],
    ['e3', false, []],
  ]);
  const initialSelected = preview.entries.filter((e) => e.selected).map((e) => e.id);
  assert.deepEqual(initialSelected, ['e1']);
  const toggled = app.companionDetails.toggleImportEntries(preview.entries, initialSelected, ['e2'], true);
  assert.deepEqual(toggled, ['e2']);
  const receipt = await app.companionDetails.executeImport(host, 'src-1', {
    previewId: preview.id, name: 'Ada Imported', entryIds: toggled, takeover: true, pollIntervalMs: 0,
  });
  assert.equal(importStatusReads, 2);
  assert.equal(receipt.status, 'needs-attention');
  assert.equal(receipt.saved, true);
  assert.equal(receipt.botId, 'bot-imported');
  assert.equal(receipt.companionKey, JSON.stringify([host, 'bot-imported']));
  assert.equal(receipt.checksCount, 1);
  assert.equal(receipt.issues.length, 1);
  assert.ok(receipt.summary.length > 0);
  const importAction = actionsSent.find((a) => a.collectionId === 'companion-import');
  assert.equal(importAction?.input?.previewId, 'p-1');
  assert.deepEqual(importAction?.input?.entryIds, ['e2']);

  const beforeRetryActions = actionsSent.length;
  assert.ok(app.companionDetails.newImportRequestId().length > 0);
  const recovered = await app.companionDetails.executeImport(host, 'src-1', {
    requestId: 'req-retry-ok', previewId: preview.id, name: 'Ada Imported', entryIds: toggled, takeover: true, pollIntervalMs: 0,
  });
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.botId, 'bot-recovered');
  assert.equal(actionsSent.length, beforeRetryActions);

  const vc0 = await app.companionDetails.voiceCallSettings(host, 'bot-1');
  assert.equal(vc0.isV2, true);
  assert.equal(vc0.models[0].id, 'cindy/realtime');
  assert.equal(vc0.selectedModelName, 'Cindy Realtime');
  assert.equal(vc0.selectedVoice, 'alloy');
  const vc1 = await app.companionDetails.saveVoiceCallSettings(host, 'bot-1', { override: { mode: 'realtime', realtimeVoice: 'shimmer' } });
  assert.equal(vc1.selectedVoice, 'shimmer');
  assert.equal(vc1.hasOverride, true);
  const vc2 = await app.companionDetails.saveVoiceCallSettings(host, 'bot-1', {
    selection: { mode: 'realtime', providerId: 'xd', modelId: 'cindy/realtime', voice: 'alloy', protocol: 'openai-realtime' },
  });
  assert.equal(vc2.selectedModelId, 'cindy/realtime');
});

test('runProfileAction determines companion deletion by panel id instead of raw.deleted', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#companion-delete');
  const app = new Workspace(() => {});
  const host = 'mac-companion-del';
  app.session = { id: 'owner' };
  app.locale = 'zh-CN';
  app.state.devices = [{ id: host, title: 'Mac Studio', offline: false }];
  app.available = (id) => id === host;
  let deleteMode = 'ok';
  app.client = {
    isLinkReady: () => true,
    openLink: async () => {},
    async invoke(peer, { channel, args }) {
      assert.equal(peer, host);
      assert.equal(channel, 'maker:remote-resources:invoke');
      const actionId = args[0]?.actionId;
      if (actionId === 'grant-delete') {
        if (deleteMode === 'rpc-error') {
          return { ok: false, error: { code: 'PRECONDITION_FAILED', message: 'Buddy settings changed' } };
        }
        if (deleteMode === 'soft-error') {
          return { ok: true, result: { ok: false, message: 'Delete rejected' } };
        }
        return {
          ok: true,
          result: {
            effects: [
              { kind: 'refresh-collection', collectionId: 'teammates' },
              { kind: 'toast', message: { fallback: 'Buddy deleted', translations: { 'zh-CN': '伙伴已删除' } } },
            ],
          },
        };
      }
      if (actionId === 'grant-profile') {
        return {
          ok: true,
          result: {
            deleted: true,
            effects: [
              { kind: 'refresh-collection', collectionId: 'teammates' },
              { kind: 'refresh-resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' } },
              { kind: 'toast', message: { fallback: 'Buddy settings saved', translations: { 'zh-CN': '伙伴设置已保存' } } },
            ],
          },
        };
      }
      return { ok: true, result: {} };
    },
  };

  const deleted = await app.companionDetails.runProfileAction(host, 'bot-1', 'grant-delete', { confirmName: 'Ada' }, 'rev-1', 'delete');
  assert.deepEqual(deleted, { ok: true, message: '伙伴已删除', deleted: true });

  deleteMode = 'rpc-error';
  await assert.rejects(
    app.companionDetails.runProfileAction(host, 'bot-1', 'grant-delete', { confirmName: 'Ada' }, 'rev-1', 'delete'),
    /Buddy settings changed/,
  );

  deleteMode = 'soft-error';
  const softFail = await app.companionDetails.runProfileAction(host, 'bot-1', 'grant-delete', { confirmName: 'Ada' }, 'rev-1', 'delete');
  assert.deepEqual(softFail, { ok: false, message: 'Delete rejected', deleted: false });

  const renamed = await app.companionDetails.runProfileAction(host, 'bot-1', 'grant-profile', { name: 'Ada v2' }, 'rev-1', 'profile');
  assert.deepEqual(renamed, { ok: true, message: '伙伴设置已保存', deleted: false });

  const untagged = await app.companionDetails.runProfileAction(host, 'bot-1', 'grant-profile', { name: 'Ada v3' }, 'rev-1');
  assert.deepEqual(untagged, { ok: true, message: '伙伴设置已保存', deleted: false });
});

test('home inbox parity: schedule follow-up, failed run status, worker filtering, muted/silent turns and archivedAt sort', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, inboxGroups } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#inbox-parity');
  const host = 'mac-inbox';
  const rows = [
    { id: 'cron-run', title: '[Schedule] Daily Check', source: 'scheduler', status: 'active', workingDir: '/repo', inboxHandledAt: null, lastActivityAt: '2026-12-06T09:00:00.000Z', updatedAt: '2026-12-06T09:00:00.000Z' },
    { id: 'cron-failed', title: '[Schedule] Sentry Audit', source: 'scheduler', status: 'active', workingDir: '/repo', inboxHandledAt: null, lastActivityAt: '2026-12-06T09:05:00.000Z', updatedAt: '2026-12-06T09:05:00.000Z' },
    { id: 'bound-handled', title: 'PR Follow-up', status: 'active', workingDir: '/repo', inboxHandledAt: '2026-12-06T08:30:00.000Z', lastActivityAt: '2026-12-06T08:00:00.000Z', updatedAt: '2026-12-06T08:00:00.000Z' },
    { id: 'bound-unhandled', title: 'PR Needs Review', status: 'active', workingDir: '/repo', inboxHandledAt: null, lastActivityAt: '2026-12-06T08:10:00.000Z', updatedAt: '2026-12-06T08:10:00.000Z' },
    { id: 'orca-lead', title: 'Team Lead', status: 'active', orcaRole: 'lead', workingDir: '/repo', inboxHandledAt: '2026-12-06T08:30:00.000Z', lastActivityAt: '2026-12-06T08:00:00.000Z', updatedAt: '2026-12-06T08:00:00.000Z' },
    { id: 'orca-worker-follow', title: 'Worker · reviewer', status: 'active', orcaRole: 'worker', orcaLeadSessionId: 'orca-lead', workingDir: '/repo', updatedAt: '2026-12-06T08:20:00.000Z' },
    { id: 'orca-worker-archived', title: 'Worker · old', status: 'archived', orcaRole: 'worker', orcaLeadSessionId: 'orca-lead', workingDir: '/repo', updatedAt: '2026-12-05T08:00:00.000Z' },
    { id: 'make-row', title: 'Hidden Make', source: 'cindy-make', status: 'active', workingDir: '/repo', updatedAt: '2026-12-06T08:00:00.000Z' },
    { id: 'feishu-dm', title: '[飞书·DM] Direct', source: 'bot', status: 'active', updatedAt: '2026-12-06T08:00:00.000Z' },
    { id: 'side-chat-row', title: 'Side Chat', source: 'side-chat', status: 'active', updatedAt: '2026-12-06T08:00:00.000Z' },
    { id: 'muted-idle', title: 'Muted Idle', status: 'active', workingDir: '/muted', inboxHandledAt: null, lastActivityAt: '2026-12-06T08:50:00.000Z', updatedAt: '2026-12-06T08:50:00.000Z' },
    { id: 'muted-error', title: 'Muted Error', status: 'active', workingDir: '/muted', inboxHandledAt: null, lastActivityAt: '2026-12-06T09:15:00.000Z', updatedAt: '2026-12-06T09:15:00.000Z' },
    { id: 'silent-turn', title: 'Silent Turn', status: 'active', workingDir: '/repo', inboxHandledAt: null, lastActivityAt: null, updatedAt: '2026-12-06T09:10:00.000Z' },
    { id: 'silent-after-delivery', title: 'Pending Result', status: 'active', workingDir: '/repo', inboxHandledAt: null, lastActivityAt: '2026-12-06T09:10:00.000Z', updatedAt: '2026-12-06T09:10:00.000Z' },
    { id: 'pin-unhandled', title: 'Pinned Pending', status: 'active', workingDir: '/repo', pinnedAt: '2026-12-06T09:20:00.000Z', inboxHandledAt: null, lastActivityAt: '2026-12-06T09:20:00.000Z', updatedAt: '2026-12-06T09:20:00.000Z' },
    { id: 'pin-handled', title: 'Pinned Settled', status: 'active', workingDir: '/repo', pinnedAt: '2026-12-06T07:00:00.000Z', inboxHandledAt: '2026-12-06T09:30:00.000Z', lastActivityAt: '2026-12-06T09:00:00.000Z', updatedAt: '2026-12-06T09:00:00.000Z' },
    { id: 'arch-old-just-done', title: 'Old Just Done', status: 'archived', workingDir: '/repo', lastActivityAt: '2026-12-01T00:00:00.000Z', archivedAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'arch-newer-earlier-done', title: 'Newer Earlier Done', status: 'archived', workingDir: '/repo', lastActivityAt: '2026-12-06T09:00:00.000Z', archivedAt: '2026-12-06T09:30:00.000Z', updatedAt: '2026-12-06T09:00:00.000Z' },
  ];
  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner' };
  app.directoryReady = true;
  app.state.homeDisplay = { ...app.state.homeDisplay, inbox: true };
  app.state.devices = [{ id: host, title: 'Mac' }];
  app.cache = { read: async () => undefined, write: async () => {}, draftTasks: async () => new Set() };
  app.client = {
    openLink: async () => ({ capabilities: [] }),
    closeLink() {},
    async invoke(_host, { channel, args }, _timeout, options) {
      options?.beforeDispatch?.();
      if (channel === 'local-db:sessions:list') {
        return { ok: true, result: rows.filter(r => args[1] === 'all' || r.status === args[1]).slice(0, args[0]) };
      }
      if (channel === 'maker:list-active') {
        return { ok: true, result: { format: 'active-sessions-v2', sessions: [
          { sessionId: 'muted-error', isTurnRunning: false, activityPhase: 'error', activityAttention: true },
        ] } };
      }
      if (channel === 'maker:schedule:list') {
        return { ok: true, result: [
          { id: 'daily-cron', name: 'Daily Check', status: 'active' },
          { id: 'failed-cron', name: 'Sentry Audit', status: 'active' },
          { id: 'bound-1', name: 'PR Watch 1', status: 'active', targetSessionId: 'bound-handled' },
          { id: 'bound-2', name: 'PR Watch 2', status: 'active', targetSessionId: 'bound-unhandled' },
          { id: 'worker-sch', name: 'Worker Watch', status: 'active', targetSessionId: 'orca-worker-follow' },
        ] };
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        return { ok: true, result: { runs: [
          { scheduleId: 'daily-cron', scheduleName: 'Daily Check', scheduleStatus: 'active', runId: 'r-ok', sessionId: 'cron-run', status: 'success', firedAt: Date.parse('2026-12-06T09:00:00.000Z'), readAt: Date.parse('2026-12-06T09:01:00.000Z') },
          { scheduleId: 'failed-cron', scheduleName: 'Sentry Audit', scheduleStatus: 'active', runId: 'r-fail', sessionId: 'cron-failed', status: 'failed', firedAt: Date.parse('2026-12-06T09:05:00.000Z'), readAt: null, errorMsg: 'boom' },
        ] } };
      }
      if (channel === 'sidebar-settings:get-project-aliases') {
        return { ok: true, result: { aliases: [], mutedProjects: ['local:/muted'], platform: 'darwin', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } } };
      }
      return { ok: true, result: [] };
    },
  };
  app.show({ relay: 'online' });
  await app.home.sync(true, true);
  await until(() => {
    const cron = app.state.homeIndex.find(r => r.id === 'cron-failed');
    const muted = app.state.homeIndex.find(r => r.id === 'muted-idle');
    const lead = app.state.homeIndex.find(r => r.id === 'orca-lead');
    return cron?.rightStatus === 'error' && muted?.projectMuted === true && lead?.followingSchedule === true;
  });

  for (const sessionId of ['silent-turn', 'silent-after-delivery']) {
    app.home.push(host, 'local-db:sessions:activity', { sessionId, phase: 'completed', attention: false, turnInboxPolicy: 'silent' });
  }
  app.home.push(host, 'local-db:sessions:activity', { sessionId: 'bound-unhandled', phase: 'running', attention: false });

  const byId = id => app.state.homeIndex.find(r => r.id === id);
  assert.equal(byId('orca-worker-follow'), undefined);
  assert.equal(byId('orca-worker-archived'), undefined);
  assert.equal(byId('make-row'), undefined);
  assert.equal(byId('feishu-dm'), undefined);
  assert.equal(byId('side-chat-row'), undefined);
  assert.equal(byId('cron-run').scheduled, true);
  assert.equal(byId('cron-run').followingSchedule, false);
  assert.equal(byId('cron-failed').rightStatus, 'error');
  assert.equal(byId('cron-failed').scheduleHasUnreadFailedRun, true);
  assert.equal(byId('cron-failed').followingSchedule, false);

  const sections = inboxGroups(app.state.homeIndex, Date.parse('2026-12-06T10:30:00.000Z'));
  const ids = key => sections.find(s => s.key === key).rows.map(r => r.id);
  assert.deepEqual(ids('pinned'), ['pin-unhandled', 'pin-handled']);
  assert.deepEqual(ids('inbox-inbox'), ['pin-unhandled', 'muted-error', 'silent-after-delivery', 'cron-failed', 'cron-run']);
  assert.deepEqual(ids('inbox-working'), ['bound-unhandled', 'bound-handled', 'orca-lead']);
  assert.deepEqual(ids('inbox-snoozed'), []);
  assert.deepEqual(ids('inbox-archived'), ['arch-old-just-done', 'arch-newer-earlier-done']);
});

test('an open group survives its computer reconnecting and leaves only when a fresh list drops it', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#group-reconnect');
  const app = new Workspace(() => {}, true);
  app.locale = 'en';
  app.cache = { read: async () => undefined, write: async () => {}, forget: async () => {} };
  app.directoryReady = true;
  let listGroups = async () => ['kept', 'removed'];
  let listBuddies = async () => ['buddy'];
  let content = 'history';
  const start = owner => {
    app.session = { id: owner };
    app.client = { openLink: async () => ({}), closeLink() {}, stop() {}, invoke: async (host, { channel, args: [request] }) => {
      let result = [];
      if (channel === 'maker:remote-resources:manifest') result = { collections: [{ id: 'bot-groups', resourceKind: 'bot-group' }] };
      if (channel === 'maker:remote-resources:list') {
        const group = request.collectionId === 'bot-groups';
        const ids = host === 'mac' ? await (group ? listGroups() : listBuddies()) : [];
        if (!ids) return { ok: false, error: { code: 'TIMEOUT' } };
        result = { items: ids.map(id => ({ ref: { collectionId: request.collectionId, kind: group ? 'bot-group' : 'bot', id }, display: { title: id, lastReadAt: 1 } })) };
      }
      if (channel === 'maker:remote-resources:get') result = { ref: request.ref, blocks: [{ primitive: 'bot-group-chat', data: { id: request.ref.id,
        name: request.ref.id, members: [], messages: [{ id: 'm', sequence: 1, kind: 'message', authorKind: 'bot', content, createdAt: 1 }] } }] };
      return { ok: true, result };
    } };
    app.companions = new Companions(app);
    app.companions.refresh = async () => {};
    app.show({ relay: 'online', devices: [{ id: 'mac' }, { id: 'pc' }] });
    return app.home.sync();
  };
  const groups = () => app.state.companions.filter(row => row.group).map(row => row.id);
  const buddies = () => app.state.companions.filter(row => !row.group).map(row => row.id);
  const settled = () => until(() => { const peer = app.home.peers.get('mac'); return peer?.groups && !peer.groups.flight && !peer.bots.flight; });
  const hold = () => {
    const waiting = Promise.withResolvers();
    listGroups = () => waiting.promise;
    return waiting.resolve;
  };
  const pending = () => until(() => { const peer = app.home.peers.get('mac'); return peer?.groups?.flight && !peer.bots.flight; });
  const shown = () => [app.state.cloudCompanion?.id, app.state.cloudMessages.map(row => row.title), groups()];
  await start('owner');
  await settled();
  await app.openCompanion(app.state.companions.find(row => row.id === 'removed').key);
  const before = ['removed', ['history'], ['kept', 'removed']];
  assert.deepEqual(shown(), before);

  let answer = hold();
  app.setHomeScope('pc');
  app.setHomeScope('mac');
  await pending();
  assert.deepEqual(shown(), before);
  content = 'sent while away';
  before[1] = [content];
  answer(['kept', 'removed']);
  await settled();
  await until(() => app.state.cloudMessages[0]?.title === content);
  assert.deepEqual(shown(), before);

  answer = hold();
  listBuddies = async () => undefined;
  app.peerClosed('mac', 'transport-timeout');
  app.home.sync();
  await pending();
  assert.deepEqual(shown(), before);
  assert.deepEqual(buddies(), ['buddy']);
  answer();
  await settled();
  assert.deepEqual(shown(), before);
  assert.equal(app.state.companionError, true);

  listGroups = async () => ['kept'];
  listBuddies = async () => ['new buddy'];
  await app.refreshCompanions();
  assert.deepEqual(buddies(), ['new buddy']);
  assert.deepEqual(shown(), [undefined, [], ['kept']]);
  assert.equal(app.state.companionError, false);

  await app.clearAccount(true);
  answer = hold();
  listBuddies = async () => undefined;
  start('other');
  await pending();
  assert.deepEqual(groups(), []);
  assert.deepEqual(buddies(), []);
  answer([]);
  await settled();
});

test('home devices sort online alphabetically with ordinal duplicate names and keep buddies account-wide across scopes', async t => {
  const roster = [
    { deviceId: 'mac-b', name: 'MacBook Pro', online: true, platform: 'darwin', remoteControlEnabled: true },
    { deviceId: 'mac-0', name: 'MacBook Pro', online: false, platform: 'darwin', remoteControlEnabled: true },
    { deviceId: 'beta-1', name: 'Beta Desk', online: false, platform: 'darwin', remoteControlEnabled: true },
    { deviceId: 'alpha-1', name: 'Alpha Mini', online: true, platform: 'darwin', remoteControlEnabled: true },
    { deviceId: 'mac-a', name: 'MacBook Pro', online: true, platform: 'darwin', remoteControlEnabled: true },
    { deviceId: 'ios-1', name: 'MacBook Pro', online: true, platform: 'ios', remoteControlEnabled: true },
    { deviceId: 'phone', name: 'Harmony', online: true, platform: 'harmonyos', remoteControlEnabled: false, isSelf: true },
  ];
  globalThis.harmonyPorts = {
    directoryUrl: 'https://dir.test',
    request: async () => ({ devices: roster }),
  };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions, formatDeviceLabel, matchingCompanions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-devices-and-buddies');
  const app = new Workspace(() => {}, true);
  app.id = 'phone';
  app.locale = 'zh-CN';
  app.session = { id: 'owner' };
  app.access = 'tok';
  app.expires = Date.now() + 3600000;
  app.homePresence = new Map();
  app.suppressedPeers = new Set();
  app.peerRecovery = { cancel() {}, getSnapshot: () => ({ phase: 'idle' }) };
  app.requestPeerRecovery = () => {};
  const cachedDevices = [{ id: 'beta-1', title: 'Beta Desk', offline: true }];
  app.cache = {
    read: async key => (key[3] === 'devices' ? cachedDevices : undefined),
    write: async () => {},
    forget: async () => {},
    draftTasks: async () => new Set(),
  };
  app.client = { openLink: async () => ({ capabilities: [] }), closeLink() {}, invoke: async () => ({ ok: true, result: [] }) };
  app.companions = new Companions(app);
  app.show({ relay: 'online' });
  app.state.devices = cachedDevices;
  await app.devices(false);
  assert.deepEqual(app.state.devices.map(d => d.id), ['alpha-1', 'mac-a', 'mac-b', 'beta-1']);
  assert.deepEqual(
    app.state.devices.map(d => formatDeviceLabel(d, app.state.devices, 'zh-CN')),
    ['Alpha Mini', 'MacBook Pro (2)', 'MacBook Pro (3)', 'Beta Desk'],
  );

  app.homePresenceChanged({ deviceId: 'alpha-1', online: false, remoteControlEnabled: true });
  assert.deepEqual(app.state.devices.map(d => d.id), ['mac-a', 'mac-b', 'alpha-1', 'beta-1']);
  app.homePresenceChanged({ deviceId: 'alpha-1', online: true, remoteControlEnabled: true });
  assert.deepEqual(app.state.devices.map(d => d.id), ['alpha-1', 'mac-a', 'mac-b', 'beta-1']);

  const peerAlpha = {
    id: 'alpha-1', client: app.client, loaded: true, opened: true, filter: 'active', canCreateBuddy: true, canCreateGroup: false,
    bots: { rows: [{ id: 'b-alpha', key: 'alpha-1:b-alpha', title: 'Alpha Buddy', host: 'alpha-1', unread: 1, updated: 20 }] },
    groups: { rows: [] },
    callReads: new Map(),
  };
  const peerMac = {
    id: 'mac-a', client: app.client, loaded: true, opened: true, filter: 'active', canCreateBuddy: true, canCreateGroup: true,
    bots: { rows: [{ id: 'b-mac', key: 'mac-a:b-mac', title: 'Mac Buddy', host: 'mac-a', unread: 0, updated: 10 }] },
    groups: { rows: [] },
    callReads: new Map(),
  };
  app.home.peers.set('alpha-1', peerAlpha);
  app.home.peers.set('mac-a', peerMac);
  app.companions.publish();
  assert.deepEqual(app.state.companions.map(c => c.key), ['alpha-1:b-alpha', 'mac-a:b-mac']);
  assert.deepEqual(app.state.creationHosts.map(h => h.id), ['alpha-1', 'mac-a']);

  app.setHomeScope('mac-a');
  assert.deepEqual(app.state.liveHosts, ['mac-a']);
  assert.deepEqual(app.state.companions.map(c => c.key), ['alpha-1:b-alpha', 'mac-a:b-mac']);
  assert.deepEqual(matchingCompanions(app.state.companions, '', '').map(c => c.key), ['alpha-1:b-alpha', 'mac-a:b-mac']);
  assert.deepEqual(app.state.creationHosts.map(h => h.id), ['alpha-1', 'mac-a']);

  await app.forgetHost('alpha-1');
  assert.deepEqual(app.state.companions.map(c => c.key), ['mac-a:b-mac']);
  assert.deepEqual(app.state.creationHosts.map(h => h.id), ['mac-a']);
});

async function openGroupOutsideHomeFilter(t, tag, respond) {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#' + tag);
  const app = new Workspace(() => {}, true);
  app.session = { id: 'u1' };
  app.directoryReady = true;
  const store = new Map();
  app.cache = { read: async k => store.get(JSON.stringify(k)), write: async (k, v) => store.set(JSON.stringify(k), v), forget: async () => {} };
  app.companions = new Companions(app);
  const links = [], calls = [];
  let linked = false;
  app.client = {
    isLinkReady: () => linked,
    openLink: async host => { links.push(['open', host]); linked = true; return { capabilities: [] }; },
    closeLink: host => { links.push(['close', host]); linked = false; },
    invoke: async (host, { channel, args }) => {
      if (host === 'mac-a' && channel === 'device-link:media:fetch') return respond('media', args[0]);
      if (host !== 'mac-a' || !channel.startsWith('maker:remote-resources:')) return { ok: true, result: [] };
      const action = channel.split(':').at(-1);
      calls.push(action);
      return respond(action, args[0]);
    },
  };
  app.show({ account: 'u1', relay: 'online', linked: true,
    devices: [{ id: 'mac-a', title: 'Mac A', offline: false }, { id: 'mac-b', title: 'Mac B', offline: false }] });
  const key = JSON.stringify(['group', 'mac-a', 'local']);
  for (const id of ['mac-a', 'mac-b']) app.home.peers.set(id, { id, client: app.client, loaded: true, opened: true, filter: 'active',
    bots: { rows: [] }, groups: { rows: id === 'mac-b' ? [] : [
      { id: 'local', key, host: id, group: true, localGroup: true, title: 'Mac A Group', memberLinks: [], updated: 100 }] } });
  app.companions.publish();
  app.setHomeScope('mac-b');
  await app.home.sync();
  assert.equal(app.home.peers.has('mac-a'), false);
  links.length = calls.length = 0;
  linked = false;
  await app.openCompanion(key);
  return { app, key, links, calls, listed: () => app.state.companions.some(row => row.key === key) };
}
const localGroupPage = (ref, members = []) => ({ ok: true, result: { ref, blocks: [{ primitive: 'bot-group-chat', data: { id: 'local', name: 'Mac A Group',
  members, messages: [{ id: 'm1', sequence: 1, kind: 'message', authorKind: 'bot', authorName: 'Writer', content: 'hello', createdAt: 100 }] } }] } });
const hostFailure = code => ({ ok: false, error: { code, message: code } });

test('a local group outside the home filter opens, and a reply survives leaving or failing', async t => {
  const sent = [];
  let answer;
  const { app, key, links } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) => {
    if (action === 'get') return localGroupPage(request.ref);
    sent.push(request.input);
    return new Promise(resolve => { answer = resolve; });
  });
  assert.deepEqual(app.state.cloudMessages.map(row => row.title), ['hello']);
  const leaveWhileSending = async () => {
    const sending = app.sendRoom('hi', [], [], '');
    await until(() => !!answer);
    app.closeCloudCompanion();
    return sending;
  };

  const failing = assert.rejects(leaveWhileSending(), { code: 'INVOKE_TIMEOUT' });
  await until(() => !!answer && !app.companions.open);
  answer(hostFailure('INVOKE_TIMEOUT'));
  await failing;
  await app.openCompanion(key);
  assert.equal(app.state.cloudPending?.text, 'hi');

  answer = undefined;
  const retried = leaveWhileSending();
  await until(() => !!answer && !app.companions.open);
  answer({ ok: true, result: {} });
  await retried;
  await app.openCompanion(key);
  assert.equal(app.state.cloudPending, undefined);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].clientId, sent[1].clientId);

  assert.deepEqual(links, [['open', 'mac-a']]);
  assert.equal(app.home.peers.has('mac-a'), false);
  assert.deepEqual(app.state.liveHosts, ['mac-b']);
});

test('a local group unlocks the composer after a definitive computer rejection and stays locked on uncertain failures', async t => {
  const longText = '字'.repeat(8001);
  const sent = [];
  const pendingKey = ['u1', 'mac-a', 'local', 'group-send:'];
  const { app, key } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) => {
    if (action === 'get') return localGroupPage(request.ref);
    sent.push(request.input);
    if (Array.from(request.input.text).length > 8000) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] INVALID_PARAMS' } };
    }
    return { ok: true, result: {} };
  });

  await assert.rejects(app.sendRoom(longText, [], [], ''), { code: 'INVALID_PARAMS' });
  assert.equal(await app.cache.read(pendingKey), null);
  assert.equal(app.state.cloudPending?.signature, undefined);
  assert.equal(app.state.cloudPending?.text, longText);

  app.closeCloudCompanion();
  await app.openCompanion(key);
  assert.equal(app.state.cloudPending, undefined);

  await app.sendRoom('改短后的消息', [], [], '');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].clientId, sent[1].clientId);
  assert.equal(app.state.cloudPending, undefined);
});

test('a local group retry rejected by the computer clears pending state while keeping editable text, attachments, and mentions', async t => {
  const attachment = { id: 'att-1', name: 'bad.bin' };
  const tracked = [{ botId: 'writer', label: 'Writer', start: 0 }];
  const sent = [];
  const pendingKey = ['u1', 'mac-a', 'local', 'group-send:'];
  let mode = 'timeout';
  const { app, key } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) => {
    if (action === 'get') {
      const page = localGroupPage(request.ref, [{ botId: 'writer', name: 'Writer' }]);
      page.result.blocks[0].data.supportsAttachments = true;
      return page;
    }
    sent.push(request.input);
    if (mode === 'timeout') return hostFailure('INVOKE_TIMEOUT');
    if (mode === 'reject') return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] INVALID_ATTACHMENT' } };
    return { ok: true, result: {} };
  });

  app.saveRoomDraft(key, '', { text: '@Writer check file', tracked, mentionIds: [], files: [attachment], quoteId: '' });
  await assert.rejects(app.sendRoom('@Writer check file', ['writer'], [attachment], ''), { code: 'INVOKE_TIMEOUT' });
  assert.ok(app.state.cloudPending?.signature);
  await assert.rejects(app.sendRoom('other text', [], [], ''), /重试/);

  app.closeCloudCompanion();
  await app.openCompanion(key);
  assert.ok(app.state.cloudPending?.signature);
  assert.deepEqual(app.state.cloudPending?.tracked, tracked);

  mode = 'reject';
  await assert.rejects(app.sendRoom('@Writer check file', ['writer'], [attachment], ''), { code: 'INVALID_PARAMS' });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].clientId, sent[1].clientId);
  assert.equal(await app.cache.read(pendingKey), null);
  assert.equal(app.state.cloudPending?.signature, undefined);
  assert.equal(app.state.cloudPending?.text, '@Writer check file');
  assert.deepEqual(app.state.cloudPending?.files, [attachment]);
  assert.deepEqual(app.state.cloudPending?.tracked, tracked);

  mode = 'ok';
  await app.sendRoom('@Writer check without file', ['writer'], [], '');
  assert.equal(sent.length, 3);
  assert.notEqual(sent[1].clientId, sent[2].clientId);
  assert.equal(app.state.cloudPending, undefined);
});

test('a local group distinguishes definitive host refusals from uncertain IPC and transport errors', async t => {
  const cases = [
    ['wrapped-not-found', { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] NOT_FOUND' } }, 'NOT_FOUND', true],
    ['wrapped-permission', { ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] denied' } }, 'PERMISSION_DENIED', true],
    ['wrapped-unsupported', { ok: false, error: { code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] unavailable' } }, 'UNSUPPORTED_CAPABILITY', true],
    ['wrapped-precondition', { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] stale' } }, 'PRECONDITION_FAILED', true],
    ['wrapped-plan-open', { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] PLAN_OPEN' } }, 'INVALID_PARAMS', true],
    ['direct-invalid', { ok: false, error: { code: 'INVALID_PARAMS', message: 'INVALID_PARAMS' } }, 'INVALID_PARAMS', true],
    ['payload-too-large', { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'too large' } }, 'PAYLOAD_TOO_LARGE', true],
    ['wrapped-invalid-internal', { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] INTERNAL' } }, 'INVALID_PARAMS', false],
    ['wrapped-invalid-timeout', { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] REQUEST_TIMEOUT' } }, 'INVALID_PARAMS', false],
    ['wrapped-invalid-unknown', { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] unexpected write error' } }, 'INVALID_PARAMS', false],
    ['wrapped-internal', { ok: false, error: { code: 'IPC_ERROR', message: '[INTERNAL] remote resource provider failed' } }, 'IPC_ERROR', false],
    ['peer-reset', hostFailure('PEER_RESET'), 'PEER_RESET', false],
  ];
  for (const [name, reply, expectedCode, definitive] of cases) {
    const pendingKey = ['u1', 'mac-a', 'local', 'group-send:'];
    const { app, key } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) =>
      action === 'get' ? localGroupPage(request.ref) : reply);
    await assert.rejects(app.sendRoom('hello', [], [], ''), { code: expectedCode }, name);
    assert.equal(Boolean(app.state.cloudPending?.signature), !definitive, name);
    assert.equal(Boolean(await app.cache.read(pendingKey)), !definitive, name);
    app.closeCloudCompanion();
    await app.openCompanion(key);
    assert.equal(Boolean(app.state.cloudPending?.signature), !definitive, name);
  }
});

test('a local group keeps the pending clientId locked when [INVALID_PARAMS] wraps INTERNAL', async t => {
  const sent = [];
  const pendingKey = ['u1', 'mac-a', 'local', 'group-send:'];
  let attempt = 0;
  const { app, key } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) => {
    if (action === 'get') return localGroupPage(request.ref);
    sent.push(request.input);
    attempt++;
    if (attempt === 1) return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] INTERNAL' } };
    return { ok: true, result: {} };
  });

  await assert.rejects(app.sendRoom('keep id', [], [], ''), { code: 'INVALID_PARAMS' });
  assert.ok(app.state.cloudPending?.signature);
  assert.equal((await app.cache.read(pendingKey))?.body?.clientId, sent[0].clientId);
  await assert.rejects(app.sendRoom('different text', [], [], ''), /重试/);

  app.closeCloudCompanion();
  await app.openCompanion(key);
  assert.ok(app.state.cloudPending?.signature);

  await app.sendRoom('keep id', [], [], '');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].clientId, sent[1].clientId);
  assert.equal(await app.cache.read(pendingKey), null);
  assert.equal(app.state.cloudPending, undefined);
});

test('requestHost decodes bracketed NOT_SUPPORTED and MODEL_SELECTION_UNAVAILABLE codes with trailing detail', async t => {
  const cases = [
    ['NOT_SUPPORTED', 'feature disabled on host'],
    ['MODEL_SELECTION_UNAVAILABLE', 'model unavailable for engine'],
  ];
  for (const [expectedCode, expectedDetail] of cases) {
    const { app } = await openGroupOutsideHomeFilter(t, 'local-group-reply', (action, request) =>
      action === 'get' ? localGroupPage(request.ref) : { ok: true, result: {} });
    const client = {
      invoke: async () => ({ ok: false, error: { code: 'IPC_ERROR', message: `[${expectedCode}] ${expectedDetail}` } }),
    };
    await assert.rejects(
      app.requestHost(client, 'mac-a', 'maker:create-session', [], () => {}),
      error => {
        assert.equal(error.code, expectedCode);
        assert.equal(error.remoteDetail, expectedDetail);
        return true;
      },
      expectedCode,
    );
  }
});

test('group settings: managing a group outside the home filter targets its own computer without changing the filter', async t => {
  const writes = [];
  let name = 'Mac A Group';
  const { app, key, links, listed } = await openGroupOutsideHomeFilter(t, 'local-group-settings', (action, request) => {
    if (action === 'get') {
      const page = localGroupPage(request.ref);
      page.result.blocks[0].data.name = name;
      return page;
    }
    if (action === 'list') return { ok: true, result: { items: [{
      ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'local' }, display: { title: name, lastReadAt: 50 },
    }] } };
    writes.push([request.resourceRef.id, request.actionId, request.input]);
    if (request.input.name) name = request.input.name;
    return { ok: true, result: {} };
  });
  const settings = app.groupSettings(key);
  await settings.save('rename', '', 'New name');
  assert.equal(app.state.cloudProfile.title, 'New name');
  assert.equal(app.state.cloudCompanion.title, 'New name');
  await settings.save('delete');
  assert.deepEqual(writes, [['local', 'update', { name: 'New name' }], ['local', 'delete', {}]]);
  assert.equal(listed(), false);
  assert.equal(app.state.cloudCompanion, undefined);
  assert.deepEqual(links, [['open', 'mac-a']]);
  assert.deepEqual(app.state.liveHosts, ['mac-b']);
  assert.equal(app.home.peers.has('mac-a'), false);
});

test('group settings: a late deletion reply outside the home filter cannot close the reopened room', async t => {
  let finish;
  const { app, key, calls, listed } = await openGroupOutsideHomeFilter(t, 'local-group-late-delete', (action, request) => {
    if (action === 'get') return localGroupPage(request.ref);
    assert.equal(request.actionId, 'delete');
    return new Promise(resolve => { finish = resolve; });
  });
  const deleting = assert.rejects(app.groupSettings(key).save('delete'), { feedbackKey: 'room_switched' });
  await until(() => !!finish);
  app.closeCloudCompanion();
  await app.openCompanion(key);
  finish({ ok: true, result: {} });
  await deleting;
  assert.equal(listed(), true);
  assert.equal(app.state.cloudCompanion.key, key);
  assert.deepEqual(calls, ['get', 'invoke', 'get']);
  assert.deepEqual(app.state.liveHosts, ['mac-b']);
});

test('a local group outside the home filter is removed only when its computer confirms it is gone', async t => {
  const row = { ref: { collectionId: 'bot-groups', kind: 'bot-group', id: 'local' }, display: { title: 'Mac A Group', timestamp: 100, lastReadAt: 50 } };
  for (const [name, list, kept] of [
    ['list-fails', hostFailure('INVOKE_TIMEOUT'), true],
    ['still-listed', { ok: true, result: { items: [row] } }, true],
    ['not-listed', { ok: true, result: { items: [] } }, false],
  ]) {
    const { app, calls, listed } = await openGroupOutsideHomeFilter(t, 'local-group-' + name, action => action === 'list' ? list : hostFailure('NOT_FOUND'));
    assert.equal(listed(), kept, name);
    assert.equal(!!app.companions.open, kept, name);
    assert.equal(app.state.cloudError, kept, name);
    assert.equal(app.state.cloudLoading, false, name);
    assert.deepEqual(calls, ['get', 'list'], name);
  }
});

test('a local group outside the home filter closes when its computer revokes access', async t => {
  let revoked = false;
  const { app, listed } = await openGroupOutsideHomeFilter(t, 'local-group-revoked', (_action, request) =>
    revoked ? hostFailure('ACCESS_REVOKED') : localGroupPage(request.ref));
  assert.equal(app.state.cloudMessages.length, 1);
  revoked = true;
  await app.cloudHistory(false);
  assert.equal(listed(), false);
  assert.deepEqual(app.state.cloudMessages, []);
  assert.deepEqual(app.state.devices.map(device => device.id), ['mac-b']);
});

test('a hosted member portrait outside the home filter loads from that computer', async t => {
  const managed = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=', 'base64');
  const media = [];
  const { app } = await openGroupOutsideHomeFilter(t, 'local-group-portrait', (action, request) => {
    if (action === 'get') return localGroupPage(request.ref, [{ botId: 'writer', name: 'Writer', avatar: managed }]);
    if (action === 'media') { media.push(request); return { ok: true, result: { size: png.length, mimeType: 'image/png', inlineBase64: png.toString('base64') } }; }
    return hostFailure('NOT_FOUND');
  });
  const member = app.state.cloudProfile.members.find(item => item.id === 'writer');
  assert.equal(member.avatarImage, managed);
  assert.equal(await app.companionAvatar(member, () => true), 'data:image/png;base64,' + png.toString('base64'));
  assert.deepEqual(media, [{ url: managed, thumbnail: true, prepareOnly: false }]);
  assert.equal(app.home.peers.has('mac-a'), false);
});

test('task list keeps interrupted blocking questions awaiting across automation folding', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTask, groupHomeRows } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#interrupted-questions');
  const row = { id: 'asking', title: '[Schedule] Daily', status: 'active', source: 'scheduler', workingDir: '/work',
    activeTurnStartedAt: 2000, interruptedTurnStartedAt: 2000, interruptedAwaitingAnswerAt: 2000 };
  const task = (patch, signal) => ({ ...homeTask({ ...row, ...patch }, signal, { scheduleId: 'daily' }), host: 'desktop' });
  const asking = task({});
  assert.equal(asking.rightStatus, 'awaiting');
  assert.equal(asking.running, false);
  assert.equal(asking.pendingInteractionCount, undefined);
  const ended = task({ id: 'ended', lastTurnEndedAt: 2000, updatedAt: '2026-01-01T00:00:00Z' });
  assert.equal(ended.rightStatus, 'time');
  const folded = groupHomeRows([asking, ended], false, false, false)[0].head;
  assert.equal(folded.automationGroup.total, 2);
  assert.equal(folded.rightStatus, 'awaiting');
  assert.equal(folded.id, 'asking');
  assert.equal(task({ interruptedAwaitingAnswerAt: 1000 }).rightStatus, 'error');
  assert.equal(task({}, { activityPhase: 'error', activityAttention: true }).rightStatus, 'error');
});

test('task list folds repeated automation runs before project collapse while inbox keeps runs unfolded', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { homeTask, groupHomeRows, inboxGroups, automationPreviewText, automationViewAllText, collapseAutomationChildren } =
    await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-automation-fold');
  const now = Date.parse('2026-12-06T12:00:00.000Z');
  const oldIso = hoursAgo => new Date(now - hoursAgo * 3600000).toISOString();
  const host = 'mini-1';
  const makeRow = (row, signal, schedule) => ({ ...homeTask(row, signal, schedule), host });

  const sentryRuns = Array.from({ length: 6 }, (_, i) => makeRow(
    {
      id: 'sentry-' + i,
      title: '[Schedule] Sentry Daily',
      source: 'scheduler',
      status: 'active',
      workingDir: '/work/filo',
      updatedAt: oldIso(30 + i),
      lastActivityAt: oldIso(30 + i),
    },
    undefined,
    {
      scheduleId: 'sch-sentry',
      scheduleName: 'Sentry Daily',
      scheduleStatus: 'active',
      nextFireAt: now + 5 * 3600000,
      unreadCount: i < 2 ? 1 : 0,
      hasUnreadFailedRun: i === 0,
      unreadRunIds: i < 2 ? ['run-' + i] : [],
      running: false,
      stopped: false,
    },
  ));
  const prRuns = Array.from({ length: 2 }, (_, i) => makeRow(
    {
      id: 'pr-' + i,
      title: '[Schedule] PR Check',
      source: 'scheduler',
      status: 'active',
      workingDir: '/work/filo',
      updatedAt: oldIso(40 + i),
      lastActivityAt: oldIso(40 + i),
    },
    undefined,
    {
      scheduleId: 'sch-pr',
      scheduleName: 'PR Check',
      scheduleStatus: 'active',
      nextFireAt: now + 3.5 * 3600000,
      unreadCount: 0,
      hasUnreadFailedRun: false,
      unreadRunIds: [],
      running: false,
      stopped: false,
    },
  ));
  const filoManual = makeRow({
    id: 'filo-manual',
    title: 'Fix login redirect',
    status: 'active',
    workingDir: '/work/filo',
    updatedAt: oldIso(50),
    lastActivityAt: oldIso(50),
  });
  const bigTasks = Array.from({ length: 7 }, (_, i) => makeRow({
    id: 'big-' + i,
    title: 'Big task ' + i,
    status: 'active',
    workingDir: '/work/big',
    updatedAt: oldIso(30 + i),
    lastActivityAt: oldIso(30 + i),
  }));
  const dialogueRuns = Array.from({ length: 3 }, (_, i) => makeRow(
    {
      id: 'digest-' + i,
      title: '[Schedule] Daily Digest',
      source: 'scheduler',
      status: 'active',
      updatedAt: oldIso(60 + i),
      lastActivityAt: oldIso(60 + i),
    },
    undefined,
    {
      scheduleId: 'sch-digest',
      scheduleName: 'Daily Digest',
      scheduleStatus: 'paused',
      unreadCount: 0,
      hasUnreadFailedRun: false,
      unreadRunIds: [],
      running: false,
      allStopped: true,
    },
  ));

  const allRows = [...sentryRuns, ...prRuns, filoManual, ...bigTasks, ...dialogueRuns];
  const groups = groupHomeRows(allRows, true, false, false, [host], [], true);

  const filoGroup = groups.find(g => g.kind === 'project' && g.head.project === '/work/filo');
  assert.equal(filoGroup.total, 9);
  assert.equal(filoGroup.rows.length, 3);
  assert.equal(filoGroup.hiddenCount, 0);
  const sentryRow = filoGroup.rows.find(r => r.automationGroup?.title === 'Sentry Daily');
  assert.equal(sentryRow.automationGroup.total, 6);
  assert.equal(sentryRow.automationGroup.unreadCount, 2);
  assert.equal(sentryRow.automationGroup.hasUnreadFailedRun, true);
  assert.equal(sentryRow.rightStatus, 'error');
  const prRow = filoGroup.rows.find(r => r.automationGroup?.title === 'PR Check');
  assert.equal(prRow.automationGroup.total, 2);
  assert.equal(prRow.rightStatus, 'time');

  const bigGroup = groups.find(g => g.kind === 'project' && g.head.project === '/work/big');
  assert.equal(bigGroup.total, 7);
  assert.equal(bigGroup.rows.length, 5);
  assert.equal(bigGroup.hiddenCount, 2);

  const digestGroup = groups.find(g => g.kind === 'task' && g.head.automationGroup?.title === 'Daily Digest');
  assert.equal(digestGroup.total, 3);
  assert.equal(digestGroup.head.automationGroup.allStopped, true);

  const expandedSentry = collapseAutomationChildren(sentryRow.automationGroup.items, now);
  assert.equal(expandedSentry.rows.length, 5);
  assert.equal(expandedSentry.hiddenCount, 1);
  assert.equal(automationViewAllText(6, 'zh-CN'), '查看全部 6 次运行');

  assert.equal(automationPreviewText(sentryRow.automationGroup, 'zh-CN', now), '2 个需关注');
  assert.equal(automationPreviewText({ ...sentryRow.automationGroup, unreadCount: 1, waitingCount: 1 }, 'zh-CN', now), '1 个需关注 · 等待处理 1 个');
  assert.equal(automationPreviewText({ ...prRow.automationGroup, running: true }, 'zh-CN', now), '自动化运行中');
  assert.equal(automationPreviewText(prRow.automationGroup, 'zh-CN', now), '3 小时后运行 · 共 2 次');
  assert.equal(automationPreviewText(digestGroup.head.automationGroup, 'zh-CN', now), '已停止 · 共 3 次');
  assert.equal(automationPreviewText({ total: 4, unreadCount: 0, waitingCount: 0, running: false, allStopped: false }, 'zh-CN', now), '共 4 次运行');

  const inbox = inboxGroups(allRows, now);
  const inboxAllIds = inbox.flatMap(section => section.rows.map(r => r.id));
  assert.ok(inboxAllIds.includes('sentry-0'));
  assert.ok(inboxAllIds.includes('sentry-5'));
  assert.ok(inbox.every(section => section.rows.every(r => !r.automationGroup)));
});

test('task detail explains Codex compaction stops in live and historical errors before retry', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage, taskErrorTitle, buildCompactionStormTerminalError } =
    await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#compaction');
  let view;
  const ws = new Workspace(v => { view = v; });
  ws.state.task = 'task';
  for (const switchedModel of [null, { from: 'model-a', to: 'model-b' }]) {
    const error = buildCompactionStormTerminalError({
      ineffectiveCount: 3, elapsedMs: 75000, contextTokens: 286253, switchedModel,
    });
    ws.push('maker:input:projection', {
      error: error.message, errorReason: error.reason, queuePaused: false,
      pendingQueue: [{ clientId: 'queued', text: '继续', persistedContent: '继续' }],
    });
    const [history] = taskPage([{ id: 'err', sessionId: 'task', role: 'error', content: JSON.stringify(error) }], 'task');
    assert.equal(view.queuedInputs, 1);
    assert.equal(view.taskError.rawError, error.message);
    assert.equal(history.rawError, error.message);
    for (const reason of [view.taskError.reason, history.errorReason]) {
      const title = taskErrorTitle('zh-CN', reason);
      assert.match(title, /Codex 反复压缩上下文/);
      assert.match(title, switchedModel ? /切回原模型/ : /原因尚未确定/);
      assert.match(title, /排队消息.*只读.*外部操作.*不要重复提交/);
      assert.doesNotMatch(title, /286253/);
      assert.match(taskErrorTitle('en', reason), /review queued messages.*read-only.*resubmit/);
    }
  }
  assert.equal(taskErrorTitle('zh-CN', ''), '回复未完成');
  assert.equal(taskErrorTitle('zh-CN', 'codex_reconnect_stalled'), '回复未完成');
});

test('task detail explains an ended remote run without promising recovery that is not scheduled', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, taskPage, taskErrorTitle } =
    await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#remote-run');
  let view;
  const ws = new Workspace(v => { view = v; });
  ws.state.task = 'task';
  const message = '[REMOTE_AGENT_UNAVAILABLE] The remote run is no longer available; reconnecting to the original conversation.';
  const manual = '[REMOTE_AGENT_UNAVAILABLE] The remote run has ended. Continue the conversation when the other computer is reachable.';
  const live = (errorReason, networkRecoveryWait, locale = 'zh-CN', error = errorReason === 'remote_agent_manual_recovery' ? manual : message) => {
    ws.push('maker:input:projection', { error, errorReason, networkRecoveryWait, queuePaused: false, pendingQueue: [] });
    const { reason, rawError, waitingForComputer } = view.taskError;
    return taskErrorTitle(locale, reason, rawError, waitingForComputer);
  };
  const wait = { expiresAt: Date.now() + 60_000, reason: 'remote-device' };
  assert.match(live('remote_agent_run_ended', wait), /正在等待运行所在的电脑恢复.*接着原对话继续/);
  assert.match(live('remote_agent_run_ended', null), /如果没有自动继续，可以手动/);
  assert.match(live('remote_agent_manual_recovery', null), /不会自动继续.*手动/);
  assert.equal(live('remote_agent_closed', wait), '回复未完成');
  assert.equal(live('remote_agent_run_ended', wait, 'zh-CN', 'Waiting for the remote device to reconnect'), '回复未完成');
  assert.equal(live('remote_agent_run_ended', null, 'zh-CN', 'The original remote run was cancelled.'), '回复未完成');
  for (const locale of ['en', 'zh-CN', 'zh-TW', 'zh-Hans-x-lzh', 'zh-Hant-x-lzh', 'de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT']) {
    const titles = [live('remote_agent_run_ended', wait, locale), live('remote_agent_run_ended', null, locale), live('remote_agent_manual_recovery', null, locale)];
    assert.equal(new Set(titles).size, 3);
    assert.ok(titles.every(Boolean));
  }
  const [history] = taskPage([{ id: 'err', sessionId: 'task', role: 'error',
    content: JSON.stringify({ message, reason: 'remote_agent_run_ended' }) }], 'task');
  assert.match(taskErrorTitle('zh-CN', history.errorReason, history.rawError), /如果没有自动继续，可以手动/);
  assert.equal(taskErrorTitle('zh-CN', 'remote_agent_manual_recovery',
    '[REMOTE_AGENT_SHARE_UNAVAILABLE] Shared task access changed.'), '回复未完成');
});

test('task detail parses error rows, projects retryable errors, reads automation origin, collapses long prompts and defaults project badge', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const {
    Workspace,
    taskPage,
    messageActionRows,
    redactErrorDetails,
    userMessageCollapseInfo,
    defaultProjectMark,
    projectMark,
    managementText,
  } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#task-detail-parity');

  const task = 'task-sentry-1';
  const rows = [
    {
      id: 'm-err',
      clientId: 'c-err',
      sessionId: task,
      role: 'error',
      content: JSON.stringify({ message: 'Authorization: Bearer sk-secret-1234567890 upstream failure', reason: 'stream_interrupted' }),
      createdAt: '2026-12-08T10:01:00.000Z',
    },
    {
      id: 'm-hook',
      clientId: 'c-hook',
      sessionId: task,
      role: 'user',
      content: 'From feishu hook',
      agentMeta: { origin: { kind: 'scheduler', scheduleId: 'hook:feishu-1', scheduleName: 'Hook' } },
      createdAt: '2026-12-08T10:00:30.000Z',
    },
    {
      id: 'm-auto',
      clientId: 'c-auto',
      sessionId: task,
      role: 'user',
      content: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5',
      agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'Filo 三端 Sentry 每日巡检' } },
      createdAt: '2026-12-08T10:00:00.000Z',
    },
  ];
  const parsed = taskPage(rows, task);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0].automationOrigin, { scheduleId: 'sch-1', scheduleName: 'Filo 三端 Sentry 每日巡检' });
  assert.equal(parsed[1].automationOrigin, undefined);
  assert.equal(parsed[2].role, 'error');
  assert.equal(parsed[2].errorReason, 'stream_interrupted');
  assert.ok(parsed[2].rawError.includes('upstream failure'));
  assert.notEqual(parsed[2].title, '暂不支持显示此消息');
  assert.ok(!redactErrorDetails(parsed[2].rawError).includes('sk-secret-1234567890'));

  const withActions = messageActionRows(parsed, false, true, true);
  assert.equal(withActions[0].actions, true);
  assert.equal(withActions[2].actions, undefined);

  const fiveLines = '1\n2\n3\n4\n5';
  assert.deepEqual(userMessageCollapseInfo(fiveLines, true), { collapsible: true, maxLines: 3 });
  assert.deepEqual(userMessageCollapseInfo(fiveLines, false), { collapsible: false, maxLines: 10 });
  const sixteenLines = Array.from({ length: 16 }, (_, i) => 'line ' + (i + 1)).join('\n');
  assert.deepEqual(userMessageCollapseInfo(sixteenLines, false), { collapsible: true, maxLines: 10 });

  assert.equal(managementText('zh-CN', 'taskDetail.replyFailed'), '回复未完成');
  assert.equal(managementText('zh-CN', 'taskDetail.retrySend'), '重试发送');
  assert.equal(managementText('zh-CN', 'taskDetail.showErrorDetails'), '错误详情');
  assert.equal(managementText('zh-CN', 'taskDetail.automationOriginNamed', { name: '巡检' }), '由自动化「巡检」发送');
  assert.equal(managementText('en', 'taskDetail.expand'), 'Expand');

  let view;
  const ws = new Workspace(v => { view = v; });
  ws.session = { id: 'owner-1' };
  ws.client = { isLinkReady: () => true };
  ws.state.device = 'host-1';
  ws.state.task = task;
  ws.state.linked = true;
  ws.state.account = 'owner-1';
  ws.ready = true;
  ws.taskRow = { id: task, workingDir: '/work/filo' };
  const calls = [];
  ws.invoke = async (channel, args) => {
    calls.push([channel, args]);
    if (channel === 'maker:input:retry-last-error') return { pendingQueue: [], queuePaused: false, error: null };
    if (channel === 'maker:input:clear-error') return { pendingQueue: [], queuePaused: false, error: null };
    return { pendingQueue: [], queuePaused: false, error: null };
  };

  ws.push('maker:input:projection', {
    pendingQueue: [],
    queuePaused: false,
    error: 'Upstream timeout',
    errorReason: 'stream_interrupted',
    errorRetryText: 'retry prompt',
  });
  assert.deepEqual(view.taskError, {
    rawError: 'Upstream timeout',
    reason: 'stream_interrupted',
    retryable: true,
    hasRetryText: true,
  });
  assert.equal(view.error, '');

  await ws.retryTaskError();
  assert.deepEqual(calls[0], ['maker:input:retry-last-error', [task]]);
  assert.equal(view.taskError, undefined);

  ws.push('maker:input:projection', {
    pendingQueue: [],
    queuePaused: false,
    error: 'Missing API key configuration',
    errorReason: 'auth',
    errorRetryText: '',
  });
  assert.equal(view.taskError.rawError, 'Missing API key configuration');
  await ws.clearTaskError();
  assert.deepEqual(calls[1], ['maker:input:clear-error', [task]]);
  assert.equal(view.taskError, undefined);

  const fallbackMark = defaultProjectMark('filo');
  assert.equal(fallbackMark.letters, 'F');
  assert.ok(typeof fallbackMark.color === 'string' && fallbackMark.color.length > 0);
  const autoMark = await projectMark(
    async ch => ch === 'sidebar-settings:get-project-aliases'
      ? { version: 1, settingsSupported: true, settingsVersion: 4, platform: 'darwin', ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, aliases: [], icons: {} }
      : { image: null, source: '', kind: 'none', candidate: false },
    'local:/work/filo',
    'owner-1',
    'filo',
  );
  assert.deepEqual(autoMark, fallbackMark);
  const letterMark = await projectMark(
    async () => ({ version: 1, settingsSupported: true, settingsVersion: 4, platform: 'darwin', ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, aliases: [], icons: { 'local:/work/filo': 'text:AB:teal' } }),
    'local:/work/filo',
    'owner-1',
    'filo',
  );
  assert.deepEqual(letterMark, { letters: 'AB', color: 'teal' });
  const emojiMark = await projectMark(
    async () => ({ version: 1, settingsSupported: true, settingsVersion: 4, platform: 'darwin', ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 }, aliases: [], icons: { 'local:/work/filo': '🚀' } }),
    'local:/work/filo',
    'owner-1',
    'filo',
  );
  assert.deepEqual(emojiMark, { emoji: '🚀' });
});

test('home connection notice and avatar delay align with Mobile across offline, blocking issue, and manual sync failures', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, homeAvatarNotice, homeConnectionNotice, CONNECTION_NOTICE_DELAY_MS } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#home-connection-ui');
  assert.equal(CONNECTION_NOTICE_DELAY_MS, 3000);

  assert.deepEqual(homeAvatarNotice('connected', false, '', false), { active: false, immediate: false });
  assert.deepEqual(homeAvatarNotice('connecting', false, '', false), { active: true, immediate: false });
  assert.deepEqual(homeAvatarNotice('waiting', false, '', false), { active: true, immediate: false });
  assert.deepEqual(homeAvatarNotice('connecting', false, '', true), { active: false, immediate: false });
  assert.deepEqual(homeAvatarNotice('offline', true, '', false), { active: true, immediate: true });
  assert.deepEqual(homeAvatarNotice('offline', true, '', true), { active: true, immediate: true });
  assert.deepEqual(homeAvatarNotice('offline', false, 'auth-failed', false), { active: true, immediate: true });
  assert.deepEqual(homeAvatarNotice('offline', false, 'unstable', false), { active: true, immediate: false });

  const twoDevices = [
    { id: 'mac-a', title: 'MacBook Pro', offline: false },
    { id: 'mac-b', title: 'Mac Mini', offline: true },
  ];
  const cachedRows = [
    { id: 't1', host: 'mac-a' },
    { id: 't2', host: 'mac-b' },
  ];

  assert.equal(homeConnectionNotice({
    relay: 'connecting', networkUnavailable: true, connectionIssue: 'auth-failed',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: ['mac-a'],
  }, 'zh-CN').visible, false);

  assert.equal(homeConnectionNotice({
    relay: 'connecting', networkUnavailable: false, connectionIssue: '',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: [],
  }, 'zh-CN').visible, false);

  assert.equal(homeConnectionNotice({
    relay: 'connecting', networkUnavailable: false, connectionIssue: 'unstable',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: [],
  }, 'zh-CN').visible, false);

  const authNotice = homeConnectionNotice({
    relay: 'stopped', networkUnavailable: false, connectionIssue: 'auth-failed',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: [],
  }, 'zh-CN');
  assert.equal(authNotice.visible, true);
  assert.equal(authNotice.title, '登录已失效');
  assert.equal(authNotice.showRefresh, false);
  assert.equal(authNotice.errorTone, true);

  assert.equal(homeConnectionNotice({
    relay: 'online', networkUnavailable: false, connectionIssue: '',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: [],
  }, 'zh-CN').visible, false);

  const scopedOffline = homeConnectionNotice({
    relay: 'online', networkUnavailable: false, connectionIssue: '',
    devices: twoDevices, homeIndex: cachedRows, scope: 'mac-b', manualUnsyncedHosts: [],
  }, 'zh-CN');
  assert.equal(scopedOffline.visible, true);
  assert.equal(scopedOffline.title, '电脑未连接');
  assert.equal(scopedOffline.hint, '可查看已缓存内容，更多内容需电脑在线后加载。');
  assert.equal(scopedOffline.showRefresh, false);
  assert.equal(scopedOffline.errorTone, false);

  assert.equal(homeConnectionNotice({
    relay: 'online', networkUnavailable: false, connectionIssue: '',
    devices: [{ id: 'mac-b', title: 'Mac Mini', offline: true }], homeIndex: [], scope: '', manualUnsyncedHosts: [],
  }, 'zh-CN').visible, false);

  const syncFailed = homeConnectionNotice({
    relay: 'online', networkUnavailable: false, connectionIssue: '',
    devices: twoDevices, homeIndex: cachedRows, scope: '', manualUnsyncedHosts: ['mac-a'],
  }, 'zh-CN');
  assert.equal(syncFailed.visible, true);
  assert.equal(syncFailed.title, '同步失败');
  assert.equal(syncFailed.hint, 'MacBook Pro');
  assert.equal(syncFailed.showRefresh, true);
  assert.equal(syncFailed.errorTone, true);

  const app = new Workspace(() => {}, true);
  app.session = { id: 'owner-conn', name: 'Tester' };
  app.cache = { read: async () => undefined, write: async () => {} };
  app.directoryReady = true;
  let currentIssue = null;
  app.client = { getConnectionIssue: () => currentIssue, closeLink() {} };
  app.show({ relay: 'online', devices: [{ id: 'mac-a', title: 'MacBook Pro', offline: false }] });
  assert.equal(app.state.avatarConnection, 'connected');
  assert.equal(app.state.connectionIssue, '');

  currentIssue = { kind: 'auth-failed' };
  app.show({ relay: 'stopped', connectionSignal: true });
  assert.equal(app.state.connectionIssue, 'auth-failed');
  assert.equal(app.state.avatarConnection, 'offline');

  app.background();
  assert.equal(app.state.backgrounded, true);
  app.foreground();
  assert.equal(app.state.backgrounded, false);

  app.state.device = 'mac-a';
  app.state.linked = true;
  app.state.task = '';
  app.peerClosed('mac-a', 'offline');
  assert.equal(app.state.error, '');

  app.state.device = 'mac-a';
  app.state.linked = true;
  app.state.task = 'task-1';
  app.peerClosed('mac-a', 'offline');
  assert.ok(app.state.error.length > 0);

  const recoveryRequested = [];
  app.show({ relay: 'online', devices: [
    { id: 'mac-transient', title: 'Transient Mac', offline: false },
    { id: 'mac-manual', title: 'Manual Mac', offline: false },
  ] });
  app.peerRecovery = {
    getSnapshot: id => ({ phase: recoveryRequested.includes(id) ? 'scheduled' : 'idle' }),
    request: id => { recoveryRequested.push(id); },
    cancel() {},
  };
  app.home.peers.set('mac-transient', { id: 'mac-transient' });
  app.home.peers.set('mac-manual', { id: 'mac-manual' });
  app.home.load = async id => {
    if (id === 'mac-transient') throw Object.assign(new Error('Link closed'), { code: 'LINK_NOT_OPEN' });
    throw new Error('Permission denied by host policy');
  };
  await app.home.sync();
  assert.deepEqual(app.state.unsyncedHosts, ['mac-transient', 'mac-manual']);
  assert.deepEqual(app.state.manualUnsyncedHosts, ['mac-manual']);
  assert.deepEqual(recoveryRequested, ['mac-transient']);
});

test('provider-picker-v1 fetches available catalog without retainedModel and loads suspended retained models on demand', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const app = await roomFixture('provider-picker-v1-parity', async () => assert.fail());
  const availableProviders = [
    { id: 'cindy-ai', name: 'Cindy AI', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['medium', 'high'], defaultEffort: 'medium' }] } },
    { id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'], routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['medium'], defaultEffort: 'medium' }] } },
  ];
  const suspendedProvider = {
    id: 'legacy-corp', name: 'Legacy Corp', connected: true, suspended: true, agents: ['codex'], routing: { codex: {} },
    models: { codex: [
      { id: 'legacy-m1', name: 'Legacy M1', efforts: ['low'], defaultEffort: 'low' },
      { id: 'legacy-m2', name: 'Legacy M2', efforts: ['low'], defaultEffort: 'low' },
    ] },
  };
  const providerListCalls = [];
  let session;
  let visibilityRetries = 1;
  app.show({ task: '', device: 'test-host', linked: true });
  app.invoke = async (channel, args, version) => {
    app.guard(version);
    switch (channel) {
      case 'maker:get-new-maker-defaults':
        return { selectedAgentKind: 'codex', model: '', providerId: '', permissionMode: 'ask' };
      case 'maker:list-available-agents':
        return ['codex'];
      case 'maker:provider:list': {
        providerListCalls.push(args);
        if (visibilityRetries > 0) {
          visibilityRetries--;
          throw Object.assign(new Error('Model preferences are still synchronizing.'), { code: 'MODEL_VISIBILITY_NOT_READY' });
        }
        const meta = args[0] || {};
        if (meta.retainedModel !== undefined) {
          const { agent, providerId, modelId } = meta.retainedModel || {};
          if (!['claude-code', 'codex', 'pi'].includes(agent) || typeof modelId !== 'string' || !modelId ||
              (providerId !== null && (typeof providerId !== 'string' || !providerId))) {
            throw Object.assign(new Error('[INVALID_PARAMS] Invalid retained model'), { code: 'IPC_ERROR' });
          }
          const matched = providerId === null || providerId === suspendedProvider.id ? [suspendedProvider] : [];
          return {
            providers: matched,
            providerOrder: ['openai', 'cindy-ai', 'legacy-corp'],
            modelVisibilityOverrides: { [`${agent}:${suspendedProvider.id}:${modelId}`]: true },
          };
        }
        return {
          providers: availableProviders,
          deferredProviderIds: [suspendedProvider.id],
          providerOrder: ['openai', 'cindy-ai', 'legacy-corp'],
          modelVisibilityOverrides: {},
        };
      }
      case 'local-db:sessions:get-many':
        return [];
      case 'local-db:sessions:get':
        return { ...session };
      case 'maker:get-session-agent-switch-intent':
        return null;
      case 'maker:create-session':
        session = { ...args[0] };
        return { sessionId: session.id };
      case 'maker:set-model':
        Object.assign(session, { model: args[1], providerId: args[2] });
        return {};
      default:
        assert.fail(channel);
    }
  };
  app.openTask = async () => {
    app.resetTask();
    app.ready = true;
    app.show({ task: session.id, agent: 'codex', model: session.model, provider: session.providerId,
      effort: session.effort || '', fastMode: !!session.fastMode, running: false });
  };

  app.beginNew();
  const newOptions = await app.preferences('model');
  assert.deepEqual(newOptions.map(o => [o.provider, o.model]), [['openai', 'gpt-5.4'], ['cindy-ai', 'gpt-5.4']]);
  assert.equal(providerListCalls.every(a => a[0]?.retainedModel === undefined), true);

  await app.applyPreference('model', newOptions[1].id);
  await app.create('', '', '', '', true);
  assert.deepEqual([session.providerId, session.model], ['cindy-ai', 'gpt-5.4']);

  providerListCalls.length = 0;
  const activeOptions = await app.preferences('model');
  assert.deepEqual(activeOptions.map(o => [o.provider, o.model]), [['openai', 'gpt-5.4'], ['cindy-ai', 'gpt-5.4']]);
  assert.equal(providerListCalls.length, 1);
  assert.equal(providerListCalls[0][0]?.retainedModel, undefined);

  await app.applyPreference('model', activeOptions[0].id);
  assert.deepEqual([app.state.provider, app.state.model], ['openai', 'gpt-5.4']);

  session = { id: 'suspended-task', agentKind: 'codex', providerId: 'legacy-corp', model: 'legacy-m1' };
  await app.openTask();
  providerListCalls.length = 0;
  const suspendedOptions = await app.preferences('model');
  assert.deepEqual(
    suspendedOptions.map(o => [o.provider, o.model]),
    [['openai', 'gpt-5.4'], ['cindy-ai', 'gpt-5.4'], ['legacy-corp', 'legacy-m1']],
  );
  assert.equal(providerListCalls.length, 2);
  assert.equal(providerListCalls[0][0]?.retainedModel, undefined);
  assert.deepEqual(providerListCalls[1][0]?.retainedModel, { agent: 'codex', providerId: 'legacy-corp', modelId: 'legacy-m1' });

  await app.applyPreference('model', suspendedOptions[0].id);
  assert.deepEqual([app.state.provider, app.state.model], ['openai', 'gpt-5.4']);
});

test('unified model picker aligns cross-engine switching, plugin engines, model groups, remote catalogs, favorites, pricing, quotas and hidden send guard', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, filterUnifiedOptions, formatContextWindow, providerSectionTitle } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#unified-model-picker',
  );
  assert.equal(formatContextWindow(200000), '200K');
  assert.equal(formatContextWindow(1000000), '1M');
  assert.equal(providerSectionTitle({ id: 'xd', name: 'xd' }), 'Cindy AI');
  assert.equal(providerSectionTitle({ id: 'openai', name: 'OpenAI', subscriptionAccount: { identity: 'dev@example.com' } }), 'OpenAI · dev@example.com');

  const app = new Workspace(() => {});
  app.session = { id: 'unified-user' };
  const store = new Map();
  app.cache = {
    read: async k => store.get(JSON.stringify(k)),
    write: async (k, v) => { if (v === null) store.delete(JSON.stringify(k)); else store.set(JSON.stringify(k), v); },
  };
  app.show({
    device: 'host-a',
    linked: true,
    devices: [
      { id: 'host-a', title: 'Mac Studio', platform: 'darwin', offline: false },
      { id: 'host-b', title: 'Mini Server', platform: 'darwin', offline: false },
    ],
  });
  app.available = id => id === 'host-a' || id === 'host-b';
  app.client = {
    invoke: async (peer, { channel }) => {
      if (peer === 'host-b' && channel === 'maker:provider:list') {
        return {
          ok: true,
          result: {
            providers: [{
              id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
              access: { kind: 'subscription' }, routing: { codex: {} },
              models: { codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', icon: 'openai', efforts: ['low', 'high'], defaultEffort: 'high', contextWindow: 400000 }] },
            }],
            modelVisibilityOverrides: {},
          },
        };
      }
      return { ok: false };
    },
  };

  let apiKeyPresent = true;
  let visibilityOverrides = {};
  let favorites = [];
  const switches = [];
  const groupBinds = [];
  const groupUnbinds = [];
  const effortCalls = [];
  const enqueuePayloads = [];
  let session = {
    id: 'sess-unified',
    workingDir: '/work',
    agentKind: 'codex',
    providerId: 'openai',
    model: 'gpt-5.4',
    effort: 'high',
    fastMode: false,
    permissionMode: 'ask',
  };

  const providers = [
    {
      id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
      auth: { method: 'oauth', native: 'codex' },
      access: { kind: 'subscription' },
      subscriptionAccount: { identity: 'sub@example.com' },
      routing: { codex: {} },
      models: { codex: [{ id: 'gpt-5.4', name: 'GPT-5.4', icon: 'openai', efforts: ['high', 'low', 'medium'], defaultEffort: 'high', supportsFast: true, contextWindow: 400000 }] },
    },
    {
      id: 'xd', name: 'Cindy AI', connected: true, agents: ['claude-code', 'codex', 'pi'],
      access: { kind: 'api-key' },
      routing: { 'claude-code': {}, codex: {}, pi: {} },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', icon: 'anthropic', efforts: ['high', 'medium', 'low'], defaultEffort: 'medium', contextWindow: 200000 },
        ],
        codex: [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', icon: 'anthropic', efforts: ['high', 'medium', 'low'], defaultEffort: 'medium', contextWindow: 200000 },
        ],
        pi: [
          { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', icon: 'gemini', efforts: ['low', 'high'], defaultEffort: 'high', contextWindow: 1000000 },
        ],
      },
    },
  ];

  app.invoke = async (channel, args) => {
    switch (channel) {
      case 'maker:provider:list':
        return { providers, providerOrder: ['openai', 'xd'], modelVisibilityOverrides: visibilityOverrides };
      case 'maker:list-available-agents':
        return ['claude-code', 'codex', 'pi'];
      case 'maker:list-plugin-engines':
        return [{
          key: 'cursor:acp',
          providerId: 'acp-plugin:cursor:acp',
          name: 'Cursor ACP',
          models: [{ id: 'composer-1', displayName: 'Composer 1', efforts: ['high', 'low'], defaultEffort: 'high' }],
        }];
      case 'model-groups:get':
        return {
          routes: [{
            id: 'grp-auto',
            name: 'Auto Coding',
            strategy: 'expiring',
            effort: 'high',
            candidates: [
              { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6' },
              { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
            ],
          }],
        };
      case 'model-groups:get-session-binding':
        return null;
      case 'model-groups:resolve':
        return {
          outcome: 'routed',
          groupName: 'Auto Coding',
          route: { agentKind: 'cc', providerId: 'xd', model: 'claude-sonnet-4-6', effort: args[0]?.context?.effort || 'high' },
        };
      case 'model-groups:bind-session':
        groupBinds.push(args[0]);
        return { ok: true };
      case 'model-groups:unbind-session':
        groupUnbinds.push(args[0]);
        return { unbound: true };
      case 'maker:usage:model-pricing':
        return {
          'claude-sonnet-4-6': {
            inputUsdPerMtok: 2.4,
            outputUsdPerMtok: 12,
            standardInputUsdPerMtok: 3,
            standardOutputUsdPerMtok: 15,
          },
        };
      case 'maker:api-key:present':
        return { present: apiKeyPresent };
      case 'maker:usage:codex-rate-limits':
        return { rateLimits: { limitId: 'codex', secondary: { usedPercent: 25, windowMinutes: 10080, resetsAt: Math.floor((Date.now() + 7200_000) / 1000) } } };
      case 'maker:model-favorites:get':
        return favorites;
      case 'maker:model-favorites:apply': {
        const mutation = args[0];
        if (mutation.kind === 'add') favorites = [...favorites, { ...mutation.item, uid: 'fav-' + (favorites.length + 1) }];
        if (mutation.kind === 'remove') favorites = favorites.filter(f => f.uid !== mutation.expected.uid);
        return favorites;
      }
      case 'maker:get-capabilities':
        return { hasFastMode: args[0] === 'codex' };
      case 'maker:switch-session-agent': {
        switches.push(args);
        const [, targetAgent, model, providerId, effort, fastMode, opts] = args;
        session = {
          ...session,
          agentKind: targetAgent,
          model,
          providerId: providerId || '',
          effort: effort || '',
          fastMode: fastMode || false,
          agentDeviceId: opts?.agentDeviceId || '',
          agentSwitchIntent: { targetAgentKind: targetAgent, model, providerId, effort, fastMode, agentDeviceId: opts?.agentDeviceId },
        };
        return { deferred: true };
      }
      case 'maker:set-effort':
        effortCalls.push(args);
        session = { ...session, effort: args[1] };
        return {};
      case 'maker:set-model':
        session = { ...session, model: args[1], providerId: args[2] || '' };
        return {};
      case 'local-db:sessions:get':
        return { ...session };
      case 'maker:get-session-agent-switch-intent':
        return session.agentSwitchIntent || null;
      case 'maker:input:enqueue':
        enqueuePayloads.push(args[1]);
        return { pendingQueue: [] };
      case 'maker:input:get-projection':
        return { inputDeliveryVersion: 1, pendingQueue: [] };
      default:
        assert.fail(channel);
    }
  };

  app.resetTask();
  app.ready = true;
  app.show({ task: session.id, agent: session.agentKind, provider: session.providerId, model: session.model, effort: session.effort, running: false });

  const snap = await app.loadModelPicker();
  assert.equal(snap.legacy, false);
  assert.ok(snap.filters.some(f => f.kind === 'group'));
  assert.ok(snap.filters.some(f => f.kind === 'plugin'));
  assert.ok(snap.filters.some(f => f.kind === 'remote' && f.remoteDeviceId === 'host-b'));
  assert.equal(snap.filters.find(f => f.id === 'provider:openai')?.quotaRemaining, 75);
  assert.ok(snap.subTabs.some(tab => tab.key === 'brand:anthropic'));
  assert.ok(snap.subTabs.some(tab => tab.key === 'brand:openai'));
  assert.ok(snap.subTabs.some(tab => tab.key === 'brand:google'));

  const sonnet = snap.options.find(o => o.provider === 'xd' && o.model === 'claude-sonnet-4-6');
  assert.ok(sonnet);
  assert.deepEqual(sonnet.efforts, ['low', 'medium', 'high']);
  assert.equal(sonnet.contextLabel, '200K');
  assert.match(sonnet.priceLine, /\$2\.4/);
  assert.match(sonnet.discountLabel, /20%/);

  const favRes = await app.toggleModelFavorite(sonnet.id);
  assert.equal(favRes.favorite, true);
  assert.equal(favorites.length, 1);
  const pinnedList = filterUnifiedOptions(favRes.snapshot.options, { filter: 'all', subTab: 'all', query: '', locale: 'zh-CN' });
  assert.equal(pinnedList[0].sectionKind, 'favorites');
  assert.equal(pinnedList[0].model, 'claude-sonnet-4-6');

  const searchRes = filterUnifiedOptions(favRes.snapshot.options, { filter: 'all', subTab: 'all', query: 'gemini', locale: 'zh-CN' });
  assert.deepEqual(searchRes.map(o => o.model), ['gemini-2.5-pro']);

  await app.setModelParameter(sonnet.id, { agent: 'codex' });
  assert.equal(app.modelPickerSnapshot().options.find(o => o.id === sonnet.id).agent, 'codex');
  const restored = await app.restoreModelRecommended(sonnet.id);
  assert.equal(restored.settings.agent, 'claude-code');

  const groupOpt = snap.options.find(o => o.kind === 'group' && o.modelGroupId === 'grp-auto');
  await app.applyPreference('model', groupOpt.id);
  assert.equal(groupBinds.length, 1);
  assert.equal(app.state.modelGroupId, 'grp-auto');
  assert.equal(app.state.modelGroupName, 'Auto Coding');

  const pluginOpt = snap.options.find(o => o.kind === 'plugin' && o.model === 'composer-1');
  await app.applyPreference('model', pluginOpt.id);
  assert.equal(groupUnbinds.length, 1);
  assert.equal(switches.at(-1)[1], 'acp');
  assert.equal(app.state.agent, 'acp');

  const remoteOpt = snap.options.find(o => o.remoteDeviceId === 'host-b' && o.model === 'gpt-5.4');
  await app.applyPreference('model', remoteOpt.id);
  assert.equal(switches.at(-1)[6]?.agentDeviceId, 'host-b');
  assert.equal(app.state.agentDeviceId, 'host-b');

  await app.send('hello remote');
  assert.equal(enqueuePayloads.length, 1);
  assert.equal(enqueuePayloads[0].createOpts.agentDeviceId, 'host-b');

  await app.setComposerEffort('low');
  assert.equal(effortCalls.at(-1)[1], 'low');

  apiKeyPresent = false;
  const budgetSnap = await app.loadModelPicker();
  const budgetSonnet = budgetSnap.options.find(o => o.provider === 'xd' && o.model === 'claude-sonnet-4-6');
  assert.equal(budgetSonnet.disabled, true);
  await assert.rejects(() => app.applyPreference('model', budgetSonnet.id));

  apiKeyPresent = true;
  session = { id: 'sess-hidden', workingDir: '/work', agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'high', permissionMode: 'ask' };
  visibilityOverrides = { 'codex:openai:gpt-5.4': false };
  app.show({ task: session.id, agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  assert.equal(app.state.modelWarning, 'hidden');
  await assert.rejects(() => app.send('should block'), err => err.code === 'MODEL_HIDDEN_RESELECT');
});

test('enqueue maps DB agentKind values and normalizes Claude sessions across state, hidden-model guard and usage', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#enqueue-agent-kind-normalization',
  );
  const app = new Workspace(() => {});
  app.session = { id: 'enqueue-user' };
  const store = new Map();
  app.cache = {
    read: async k => store.get(JSON.stringify(k)),
    write: async (k, v) => { if (v === null) store.delete(JSON.stringify(k)); else store.set(JSON.stringify(k), v); },
  };
  app.show({ device: 'host-a', linked: true, tasks: [{ id: 'sess-cc' }, { id: 'sess-acp' }] });
  const enqueuePayloads = [];
  let claudeRouteReads = 0;
  let session = {
    id: 'sess-cc',
    workingDir: '/work',
    agentKind: 'cc',
    providerId: '',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    fastMode: false,
    permissionMode: 'ask',
  };
  app.invoke = async (channel, args) => {
    switch (channel) {
      case 'device-link:subscribe':
      case 'device-link:unsubscribe':
        return null;
      case 'local-db:sessions:get':
        return { ...session };
      case 'local-db:messages:list':
        return [];
      case 'maker:get-pending-interactions':
      case 'maker:list-active':
        return [];
      case 'maker:goal:get-status':
        return null;
      case 'maker:get-session-agent-switch-intent':
        return null;
      case 'maker:input:get-projection':
        return { inputDeliveryVersion: 1, pendingQueue: [] };
      case 'maker:input:enqueue':
        enqueuePayloads.push(args[1]);
        return { pendingQueue: [] };
      case 'maker:get-context-usage':
        return { contextTokens: 1000, maxContextTokens: 200000 };
      case 'local-db:messages:estimatedSessionValue':
        return { totalValueUsd: 0.25 };
      case 'maker:claude-session-route:get':
        claudeRouteReads++;
        return 'subscription';
      case 'maker:usage:claude-subscription':
        return {
          subscriptionType: 'pro',
          fiveHour: { utilization: 20, resetsAt: Math.floor((Date.now() + 3600_000) / 1000) },
        };
      default:
        assert.fail(channel);
    }
  };
  t.after(() => { app.resetTask(); app.cancelDraftTimer(); });

  await app.openTask('sess-cc');
  assert.equal(app.state.agent, 'claude-code');
  app.show({ modelInfo: { title: 'Claude Sonnet 4.6' } });
  const usage = await app.taskActions().usage(true);
  assert.equal(claudeRouteReads, 1);
  assert.equal(usage.limits.length, 1);
  assert.match(usage.limits[0].value, /^80%/);

  await app.send('hello claude');
  assert.equal(enqueuePayloads.at(-1).createOpts.agentKind, 'claude-code');

  app.push('local-db:sessions:patched', { patch: { agentKind: 'cc', model: 'claude-sonnet-4-6' } });
  assert.equal(app.state.agent, 'claude-code');

  session = { ...session, providerId: 'anthropic' };
  app.modelVisibilityOverrides = { 'claude-code:anthropic:claude-sonnet-4-6': false };
  await assert.rejects(() => app.send('blocked hidden cc'), err => err.code === 'MODEL_HIDDEN_RESELECT');

  session = {
    id: 'sess-acp',
    workingDir: '/work',
    agentKind: 'acp',
    providerId: 'acp-plugin:cursor:acp',
    model: 'composer-1',
    effort: 'high',
    fastMode: false,
    permissionMode: 'ask',
  };
  await app.openTask('sess-acp');
  assert.equal(app.state.agent, 'acp');
  app.modelVisibilityOverrides = { 'acp:acp-plugin:cursor:acp:composer-1': false };
  await app.send('hello acp');
  assert.equal(enqueuePayloads.at(-1).createOpts.agentKind, 'claude-code');
});

test('deferred pendingUntilSend model updates reconcile via maker:get-session-agent-switch-intent and live patches', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#deferred-switch-intent-reconcile',
  );
  const app = new Workspace(() => {});
  app.session = { id: 'deferred-user' };
  const store = new Map();
  app.cache = {
    read: async k => store.get(JSON.stringify(k)),
    write: async (k, v) => { if (v === null) store.delete(JSON.stringify(k)); else store.set(JSON.stringify(k), v); },
  };
  app.show({ device: 'host-a', linked: true, tasks: [{ id: 'sess-def' }] });
  let session = {
    id: 'sess-def',
    workingDir: '/work',
    agentKind: 'codex',
    providerId: 'openai',
    model: 'gpt-hidden',
    effort: 'medium',
    fastMode: false,
    permissionMode: 'ask',
  };
  let liveIntent = null;
  let intentError = null;
  let holdSessionGet = null;
  let nextSetModelReply = null;
  const enqueuePayloads = [];
  const providers = [{
    id: 'openai',
    name: 'OpenAI',
    connected: true,
    agents: ['codex'],
    access: { kind: 'subscription' },
    routing: { codex: {} },
    models: {
      codex: [
        { id: 'gpt-hidden', name: 'GPT Hidden', icon: 'openai', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFast: true },
        { id: 'gpt-visible', name: 'GPT Visible', icon: 'openai', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFast: true },
      ],
    },
  }];
  app.invoke = async (channel, args) => {
    switch (channel) {
      case 'device-link:subscribe':
      case 'device-link:unsubscribe':
        return null;
      case 'local-db:sessions:get':
        if (holdSessionGet) {
          const wait = holdSessionGet;
          holdSessionGet = null;
          await wait;
        }
        return { ...session };
      case 'local-db:messages:list':
        return [];
      case 'maker:get-pending-interactions':
      case 'maker:list-active':
        return [];
      case 'maker:goal:get-status':
        return null;
      case 'maker:provider:list':
        return { providers, providerOrder: ['openai'], modelVisibilityOverrides: { 'codex:openai:gpt-hidden': false } };
      case 'maker:list-available-agents':
        return ['codex'];
      case 'maker:list-plugin-engines':
      case 'maker:model-favorites:get':
        return [];
      case 'model-groups:get':
        return { routes: [] };
      case 'model-groups:get-session-binding':
        return null;
      case 'maker:usage:model-pricing':
      case 'maker:usage:codex-rate-limits':
        return {};
      case 'maker:api-key:present':
        return { present: true };
      case 'maker:get-capabilities':
        return { hasFastMode: true, supportsModelWindowSwitchGuard: false };
      case 'maker:get-session-agent-switch-intent':
        if (intentError) throw intentError;
        return liveIntent ? { ...liveIntent } : null;
      case 'maker:set-model':
        if (nextSetModelReply) {
          const reply = nextSetModelReply;
          nextSetModelReply = null;
          return reply;
        }
        liveIntent = {
          targetAgentKind: 'codex',
          model: args[1],
          providerId: args[2] || '',
          effort: session.effort,
          fastMode: session.fastMode,
        };
        return { deferred: true, superseded: false, pendingUntilSend: true };
      case 'maker:set-effort':
        if (liveIntent) liveIntent = { ...liveIntent, effort: args[1] };
        else session = { ...session, effort: args[1] };
        return { deferred: true, superseded: false, pendingUntilSend: true };
      case 'maker:input:get-projection':
        return { inputDeliveryVersion: 1, pendingQueue: [] };
      case 'maker:input:enqueue':
        enqueuePayloads.push(args[1]);
        return { pendingQueue: [] };
      default:
        assert.fail(channel);
    }
  };
  t.after(() => { app.resetTask(); app.cancelDraftTimer(); });

  await app.openTask('sess-def');
  assert.equal(app.state.canEditHistory, true);
  const snap = await app.loadModelPicker();
  const visibleOpt = snap.options.find(o => o.provider === 'openai' && o.model === 'gpt-visible');
  assert.ok(visibleOpt);

  await app.applyPreference('model', visibleOpt.id);
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.provider, 'openai');
  assert.equal(app.state.canEditHistory, false);

  await app.setComposerEffort('high');
  assert.equal(app.state.effort, 'high');

  await app.send('staged visible model allowed');
  assert.equal(enqueuePayloads.length, 1);

  session = { ...session, agentDeviceId: 'host-b' };
  liveIntent = { targetAgentKind: 'codex', model: 'gpt-visible', providerId: 'openai', effort: 'high', fastMode: false };
  await app.openTask('sess-def');
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.agentDeviceId, 'host-b');
  assert.equal(app.state.canEditHistory, false);

  app.push('local-db:sessions:patched', { patch: { model: 'gpt-hidden', effort: 'low' } });
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.effort, 'high');

  let releaseStaleRead;
  holdSessionGet = new Promise(resolve => { releaseStaleRead = resolve; });
  const staleRead = app.readTaskPreferences('sess-def', app.version);
  session = { ...session, agentDeviceId: '' };
  liveIntent = null;
  app.push('local-db:sessions:patched', { patch: { agentDeviceId: '', agentSwitchIntent: null, agentSwitchIntentCanceled: true } });
  assert.equal(app.state.model, 'gpt-hidden');
  assert.equal(app.state.canEditHistory, true);
  releaseStaleRead();
  await staleRead;
  assert.equal(app.state.model, 'gpt-hidden');
  assert.equal(app.state.canEditHistory, true);

  let releaseRuntimeRace;
  holdSessionGet = new Promise(resolve => { releaseRuntimeRace = resolve; });
  const runtimeRaceRead = app.readTaskPreferences('sess-def', app.version);
  app.push('local-db:sessions:patched', { patch: { agentDeviceId: 'host-b', model: 'gpt-visible' } });
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.agentDeviceId, 'host-b');
  assert.equal(app.state.canEditHistory, false);
  releaseRuntimeRace();
  await runtimeRaceRead;
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.agentDeviceId, 'host-b');
  assert.equal(app.state.canEditHistory, false);

  session = { ...session, agentDeviceId: '', model: 'gpt-hidden', agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-visible', providerId: 'openai', effort: 'high', fastMode: false } };
  liveIntent = null;
  await app.openTask('sess-def');
  assert.equal(app.state.model, 'gpt-hidden');
  assert.equal(app.state.canEditHistory, true);
  session = { ...session, agentSwitchIntent: undefined };

  liveIntent = { targetAgentKind: 'codex', model: 'gpt-visible', providerId: 'openai', effort: 'high', fastMode: false };
  app.modelVisibilityOverrides = { 'codex:openai:gpt-hidden': false };
  let releaseSendGet;
  holdSessionGet = new Promise(resolve => { releaseSendGet = resolve; });
  const racingSend = app.send('blocked after cancel');
  await pause(0);
  liveIntent = null;
  app.push('local-db:sessions:patched', { patch: { agentSwitchIntent: null, agentSwitchIntentCanceled: true } });
  releaseSendGet();
  await assert.rejects(() => racingSend, err => err.code === 'MODEL_HIDDEN_RESELECT');

  assert.throws(() => app.checkModelReply({ deferred: true }), err => err.feedbackKey === 'action_unavailable');
  assert.throws(() => app.checkModelReply({ deferred: true, pendingUntilSend: true, superseded: true }), err => err.feedbackKey === 'action_unavailable');
  assert.throws(() => app.checkModelReply({ contextWindowConfirmationRequired: true }), err => err.feedbackKey === 'action_unavailable');

  const wireApp = new Workspace(() => {});
  wireApp.session = { id: 'wire-user' };
  wireApp.cache = app.cache;
  wireApp.show({ device: 'host-a', linked: true, tasks: [{ id: 'sess-def' }] });
  wireApp.client = {
    invoke: async (_host, { channel }) => {
      switch (channel) {
        case 'device-link:subscribe':
        case 'device-link:unsubscribe':
        case 'maker:goal:get-status':
          return { ok: true, result: null };
        case 'local-db:sessions:get':
          return { ok: true, result: { ...session } };
        case 'local-db:messages:list':
        case 'maker:get-pending-interactions':
        case 'maker:list-active':
          return { ok: true, result: [] };
        case 'maker:input:get-projection':
          return { ok: true, result: { inputDeliveryVersion: 1, pendingQueue: [] } };
        case 'maker:get-session-agent-switch-intent':
          return { ok: false, error: { code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] intent unavailable' } };
        default:
          assert.fail(channel);
      }
    },
  };
  t.after(() => { wireApp.resetTask(); wireApp.cancelDraftTimer(); });
  await wireApp.openTask('sess-def');
  assert.equal(wireApp.state.model, 'gpt-hidden');
  assert.equal(wireApp.state.canEditHistory, true);
  wireApp.switchIntent = { targetAgentKind: 'codex', model: 'gpt-visible', providerId: 'openai', effort: 'high', fastMode: false };
  wireApp.modelVisibilityOverrides = { 'codex:openai:gpt-hidden': false };
  const legacyRow = await wireApp.sendSession('sess-def', wireApp.version);
  assert.equal(legacyRow.id, 'sess-def');

  let releaseIntentLookup;
  const origInvoke = app.invoke;
  liveIntent = { targetAgentKind: 'codex', model: 'gpt-visible', providerId: 'openai', effort: 'high', fastMode: false };
  app.invoke = async (channel, args) => {
    if (channel === 'maker:get-session-agent-switch-intent') {
      await new Promise(resolve => { releaseIntentLookup = resolve; });
      return { ...liveIntent };
    }
    return origInvoke(channel, args);
  };
  const openWithPolicyPush = app.openTask('sess-def');
  await pause(0);
  app.push('local-db:sessions:patched', { patch: { permissionMode: 'plan' } });
  releaseIntentLookup();
  await openWithPolicyPush;
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.permission, 'plan');
  app.invoke = origInvoke;

  session = { ...session, model: 'gpt-hidden', permissionMode: 'ask', planModeEnabled: false };
  liveIntent = null;
  await app.openTask('sess-def');
  const policySnap = await app.loadModelPicker();
  const policyVisibleOpt = policySnap.options.find(o => o.provider === 'openai' && o.model === 'gpt-visible');
  let releasePolicyRead;
  holdSessionGet = new Promise(resolve => { releasePolicyRead = resolve; });
  const applyWithPolicyPush = app.applyPreference('model', policyVisibleOpt.id);
  await pause(0);
  app.push('local-db:sessions:patched', { patch: { permissionMode: 'plan', planModeEnabled: true } });
  releasePolicyRead();
  await applyWithPolicyPush;
  assert.equal(app.state.model, 'gpt-visible');
  assert.equal(app.state.permission, 'plan');
  assert.equal(app.state.planEnabled, true);
  assert.equal(app.taskRow.permissionMode, 'plan');

  intentError = Object.assign(new Error('transient timeout'), { code: 'INTERNAL_ERROR' });
  await app.openTask('sess-def');
  assert.equal(app.ready, true);

  await assert.rejects(() => app.readTaskPreferences('sess-def', app.version), err => err.code === 'INTERNAL_ERROR');
});

test('switching back from a remote execution host sends explicit agentDeviceId null and respects shared-task guests', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#remote-to-local-switch-null',
  );
  const app = new Workspace(() => {});
  app.session = { id: 'remote-switch-user' };
  const store = new Map();
  app.cache = {
    read: async k => store.get(JSON.stringify(k)),
    write: async (k, v) => { if (v === null) store.delete(JSON.stringify(k)); else store.set(JSON.stringify(k), v); },
  };
  app.show({
    device: 'host-a',
    linked: true,
    devices: [
      { id: 'host-a', title: 'Mac Studio', platform: 'darwin', offline: false },
      { id: 'host-b', title: 'Mini Server', platform: 'darwin', offline: false },
    ],
  });
  app.available = id => id === 'host-a' || id === 'host-b';
  app.client = { invoke: async () => ({ ok: false }) };

  const switches = [];
  const setModelCalls = [];
  let allowSetModel = false;
  let nextSwitchReply = null;
  let clearIntentAfterSwitch = false;
  let liveIntent = null;
  let resolvedRoute = { agentKind: 'acp', providerId: 'acp-plugin:other:acp', model: 'other-1', effort: 'high' };
  let session = {
    id: 'sess-remote',
    workingDir: '/work',
    agentKind: 'codex',
    providerId: 'openai',
    model: 'gpt-5.4',
    effort: 'high',
    fastMode: false,
    permissionMode: 'ask',
    agentDeviceId: 'host-b',
  };
  const providers = [
    {
      id: 'openai',
      name: 'OpenAI',
      connected: true,
      agents: ['codex'],
      access: { kind: 'subscription' },
      routing: { codex: {} },
      models: {
        codex: [
          { id: 'gpt-5.4', name: 'GPT-5.4', icon: 'openai', efforts: ['low', 'high'], defaultEffort: 'high' },
          { id: 'gpt-5.3', name: 'GPT-5.3', icon: 'openai', efforts: ['low', 'high'], defaultEffort: 'high' },
        ],
      },
    },
    {
      id: 'xd',
      name: 'Cindy AI',
      connected: true,
      agents: ['claude-code'],
      access: { kind: 'api-key' },
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', icon: 'anthropic', efforts: ['medium', 'high'], defaultEffort: 'medium' },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', icon: 'anthropic', efforts: ['medium', 'high'], defaultEffort: 'high' },
        ],
      },
    },
  ];

  app.invoke = async (channel, args) => {
    switch (channel) {
      case 'maker:provider:list':
        return { providers, providerOrder: ['openai', 'xd'], modelVisibilityOverrides: {} };
      case 'maker:list-available-agents':
        return ['claude-code', 'codex'];
      case 'maker:list-plugin-engines':
        return [
          {
            key: 'cursor:acp',
            providerId: 'acp-plugin:cursor:acp',
            name: 'Cursor ACP',
            models: [
              { id: 'composer-1', displayName: 'Composer 1', efforts: ['high'], defaultEffort: 'high' },
              { id: 'composer-2', displayName: 'Composer 2', efforts: ['high'], defaultEffort: 'high' },
            ],
          },
          {
            key: 'other:acp',
            providerId: 'acp-plugin:other:acp',
            name: 'Other ACP',
            models: [{ id: 'other-1', displayName: 'Other 1', efforts: ['high'], defaultEffort: 'high' }],
          },
        ];
      case 'model-groups:get':
        return {
          routes: [{
            id: 'grp-acp',
            name: 'ACP Group',
            strategy: 'expiring',
            effort: 'high',
            candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:other:acp', model: 'other-1' }],
          }],
        };
      case 'model-groups:get-session-binding':
        return null;
      case 'model-groups:resolve':
        return { outcome: 'routed', groupName: 'ACP Group', route: resolvedRoute };
      case 'model-groups:bind-session':
        return { ok: true };
      case 'model-groups:unbind-session':
        return { unbound: true };
      case 'maker:usage:model-pricing':
      case 'maker:usage:codex-rate-limits':
        return {};
      case 'maker:api-key:present':
        return { present: true };
      case 'maker:model-favorites:get':
        return [];
      case 'maker:get-capabilities':
        return { hasFastMode: false };
      case 'local-db:sessions:get':
        return { ...session };
      case 'maker:get-session-agent-switch-intent':
        return liveIntent ? { ...liveIntent } : null;
      case 'maker:switch-session-agent': {
        switches.push(args);
        if (nextSwitchReply) {
          const reply = nextSwitchReply;
          nextSwitchReply = null;
          return reply;
        }
        const [, targetAgent, model, providerId, effort, fastMode, opts] = args;
        if (clearIntentAfterSwitch) {
          clearIntentAfterSwitch = false;
          liveIntent = null;
          return { deferred: true };
        }
        liveIntent = {
          targetAgentKind: targetAgent,
          model,
          providerId: providerId || '',
          effort: effort || '',
          fastMode: fastMode || false,
          ...(opts && 'agentDeviceId' in opts ? { agentDeviceId: opts.agentDeviceId } : {}),
        };
        return { deferred: true };
      }
      case 'maker:set-model':
        if (!allowSetModel) assert.fail('expected maker:switch-session-agent instead of maker:set-model');
        setModelCalls.push(args);
        session = { ...session, model: args[1], providerId: args[2] || session.providerId };
        return {};
      case 'maker:set-effort':
        return {};
      default:
        assert.fail(channel);
    }
  };

  app.resetTask();
  app.ready = true;
  app.taskRow = { ...session };
  app.show({ task: session.id, agent: 'codex', provider: 'openai', model: 'gpt-5.4', effort: 'high', agentDeviceId: 'host-b', running: false });

  const snap = await app.loadModelPicker();
  const localGpt54 = snap.options.find(o => o.kind === 'model' && !o.remoteDeviceId && o.model === 'gpt-5.4');
  const localGpt53 = snap.options.find(o => o.kind === 'model' && !o.remoteDeviceId && o.model === 'gpt-5.3');
  const localClaude = snap.options.find(o => o.kind === 'model' && !o.remoteDeviceId && o.model === 'claude-sonnet-4-6');
  const localClaudeOpus = snap.options.find(o => o.kind === 'model' && !o.remoteDeviceId && o.model === 'claude-opus-4-6');
  const cursorPlugin = snap.options.find(o => o.kind === 'plugin' && o.provider === 'acp-plugin:cursor:acp' && o.model === 'composer-1');
  const cursorPlugin2 = snap.options.find(o => o.kind === 'plugin' && o.provider === 'acp-plugin:cursor:acp' && o.model === 'composer-2');
  const acpGroup = snap.options.find(o => o.kind === 'group' && o.modelGroupId === 'grp-acp');

  await app.applyPreference('model', localGpt54.id);
  assert.equal(switches.at(-1).length, 7);
  assert.deepEqual(switches.at(-1)[6], { agentDeviceId: null });
  assert.equal(app.state.agentDeviceId, '');

  await app.applyPreference('model', localGpt53.id);
  assert.equal(switches.at(-1).length, 7);
  assert.deepEqual(switches.at(-1)[6], { agentDeviceId: null });
  assert.equal(app.state.model, 'gpt-5.3');
  assert.equal(app.state.agentDeviceId, '');

  session = { ...session, agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: 'host-b' };
  liveIntent = null;
  app.taskRow = { ...session };
  app.show({ agent: 'acp', provider: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: 'host-b', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  await app.applyPreference('model', cursorPlugin.id);
  assert.equal(switches.at(-1).length, 7);
  assert.deepEqual(switches.at(-1)[6], { agentDeviceId: null });
  assert.equal(app.state.agentDeviceId, '');

  session = { ...session, agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: '' };
  liveIntent = null;
  app.taskRow = { ...session };
  app.show({ agent: 'acp', provider: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: '', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  await app.applyPreference('model', acpGroup.id);
  assert.equal(switches.at(-1).length, 6);
  assert.equal(switches.at(-1)[1], 'acp');
  assert.equal(switches.at(-1)[3], 'acp-plugin:other:acp');

  session = { ...session, agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: '' };
  liveIntent = null;
  app.taskRow = { ...session };
  app.show({ agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  await app.applyPreference('model', localClaude.id);
  assert.equal(switches.at(-1).length, 6);
  assert.equal(app.state.agent, 'claude-code');
  assert.equal(app.state.model, 'claude-sonnet-4-6');

  await app.applyPreference('model', localClaudeOpus.id);
  assert.equal(switches.at(-1).length, 6);
  assert.equal(switches.at(-1)[1], 'claude-code');
  assert.equal(switches.at(-1)[2], 'claude-opus-4-6');
  assert.equal(app.state.model, 'claude-opus-4-6');

  clearIntentAfterSwitch = true;
  await app.applyPreference('model', localClaude.id);
  assert.equal(app.state.agent, 'codex');
  assert.equal(app.state.model, 'gpt-5.4');
  assert.equal(app.state.canEditHistory, true);

  nextSwitchReply = { sameEngineSuperseded: true };
  await assert.rejects(() => app.applyPreference('model', localClaude.id));

  session = { ...session, agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: '' };
  liveIntent = { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high', fastMode: false };
  app.taskRow = { ...session };
  app.switchIntent = { ...liveIntent };
  app.show({ agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  allowSetModel = true;
  clearIntentAfterSwitch = true;
  await app.applyPreference('model', cursorPlugin2.id);
  assert.equal(switches.at(-1)[1], 'acp');
  assert.equal(setModelCalls.at(-1)[1], 'composer-2');
  assert.equal(app.state.agent, 'acp');
  assert.equal(app.state.model, 'composer-2');

  session = { ...session, agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: '' };
  liveIntent = { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high', fastMode: false };
  app.taskRow = { ...session };
  app.switchIntent = { ...liveIntent };
  app.show({ agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', modelGroupId: '', modelGroupName: '' });
  resolvedRoute = { agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-2', effort: 'high' };
  await app.loadModelPicker();
  clearIntentAfterSwitch = true;
  await app.applyPreference('model', acpGroup.id);
  assert.equal(switches.at(-1)[1], 'acp');
  assert.equal(setModelCalls.at(-1)[1], 'composer-2');
  assert.equal(app.state.agent, 'acp');
  assert.equal(app.state.model, 'composer-2');
  session = { ...session, agentKind: 'acp', providerId: 'acp-plugin:cursor:acp', model: 'composer-1', agentDeviceId: '' };
  liveIntent = { targetAgentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high', fastMode: false };
  app.taskRow = { ...session };
  app.switchIntent = { ...liveIntent };
  app.show({ agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', modelGroupId: 'grp-acp', modelGroupName: 'ACP Group' });
  const beforeGroupRestore = switches.length;
  await app.loadModelPicker();
  await app.restoreModelRecommended(acpGroup.id);
  assert.equal(switches.length, beforeGroupRestore);

  allowSetModel = false;
  resolvedRoute = { agentKind: 'acp', providerId: 'acp-plugin:other:acp', model: 'other-1', effort: 'high' };

  const sharedGuestDevice = JSON.stringify(['shared-1', 'guest', 'member-1', 'host-a']).padEnd(129, '~');
  session = { ...session, agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: 'host-b' };
  liveIntent = null;
  app.taskRow = { ...session };
  app.show({ device: sharedGuestDevice, agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: 'host-b', modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  await app.applyPreference('model', localClaude.id);
  assert.equal(switches.at(-1).length, 6);

  session = { ...session, agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: '', permissionMode: 'ask', planModeEnabled: false };
  liveIntent = null;
  app.taskRow = { ...session };
  app.show({ device: 'host-a', agent: 'codex', provider: 'openai', model: 'gpt-5.4', agentDeviceId: '', permission: 'ask', planEnabled: false, modelGroupId: '', modelGroupName: '' });
  await app.loadModelPicker();
  let releaseSwitchPolicyRead;
  const origSwitchInvoke = app.invoke;
  app.invoke = async (channel, args) => {
    if (channel === 'maker:get-session-agent-switch-intent') {
      await new Promise(resolve => { releaseSwitchPolicyRead = resolve; });
      return liveIntent ? { ...liveIntent } : null;
    }
    return origSwitchInvoke(channel, args);
  };
  const switchWithPolicyPush = app.applyPreference('model', localClaude.id);
  await pause(0);
  app.push('local-db:sessions:patched', { patch: { permissionMode: 'plan', planModeEnabled: true } });
  releaseSwitchPolicyRead();
  await switchWithPolicyPush;
  app.invoke = origSwitchInvoke;
  assert.equal(app.state.agent, 'claude-code');
  assert.equal(app.state.model, 'claude-sonnet-4-6');
  assert.equal(app.state.permission, 'plan');
  assert.equal(app.state.planEnabled, true);
  assert.equal(app.taskRow.permissionMode, 'plan');
});

test('Harmony taskPage formats compacted tool results, surfaces diagnostics errors, and uses projected previews', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { taskPage } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#compacted-tool-result');
  const rows = taskPage([
    {
      id: 'tr-projected',
      sessionId: 'task-1',
      clientId: 'tr-projected',
      role: 'tool_result',
      toolUseId: 'tool-2',
      createdAt: 2000,
      content: JSON.stringify({
        ok: true,
        truncated: true,
        xdt_card_id: 'card-1',
        preview: 'Projected card summary',
        diagnostics: { isError: true },
      }),
    },
    {
      id: 'tr-compacted',
      sessionId: 'task-1',
      clientId: 'tr-compacted',
      role: 'tool_result',
      toolUseId: 'tool-1',
      createdAt: 1000,
      content: JSON.stringify({
        type: 'tool_result_compacted',
        version: 1,
        originalBytes: 12 * 1024,
        compactedAt: 2000,
        diagnostics: { isError: true, errorCode: 'TIMEOUT' },
      }),
    },
  ], 'task-1');
  assert.equal(rows[0].title, '完整工具输出已释放（原始大小 12 KB）');
  assert.equal(rows[0].toolFailed, true);
  assert.equal(rows[1].title, 'Projected card summary');
  assert.equal(rows[1].toolFailed, true);
});

test('Harmony direct cloud companion room respects companion.session-clear.v1 and stops older paging at the boundary', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const id = roomUuid(950), actor = roomUuid(951), self = roomUuid(952);
  const clearAt = Date.UTC(2026, 0, 1, 0, 10);
  const prefActors = [];
  const firstPage = Array.from({ length: 100 }, (_, i) => roomMessage(200 - i, i % 2 === 0 ? actor : self, 200 - i));
  const secondPage = [
    roomMessage(100, actor, 15),
    roomMessage(99, self, 10),
    roomMessage(98, actor, 5),
  ];
  const app = await roomFixture('direct-clear-boundary', async (url, _body, _token, _method, chatActor) => {
    const path = url.split('/v1')[1];
    if (path === '/preferences?key=companion.session-clear.v1') {
      prefActors.push(chatActor);
      return [{ key: 'companion.session-clear.v1', value: { clearedAtMs: clearAt }, revision: 1 }];
    }
    if (path === '/conversations/' + id + '/messages?limit=100') return firstPage;
    if (path === '/conversations/' + id + '/messages?limit=100&before=101') return secondPage;
    throw new Error('unexpected ' + url);
  });
  const room = {
    key: 'direct:' + actor,
    id,
    actor,
    name: 'Writer',
    group: false,
    thread: '',
    messages: new Map(),
    before: null,
    loadedOlder: false,
    loading: false,
  };
  app.companions.open = room;
  await app.companions.readRoom(false);
  assert.deepEqual(prefActors, [actor]);
  assert.equal(room.clearedAt, clearAt);
  assert.equal(room.messages.size, 100);
  assert.equal(room.before, '101');

  await app.companions.readRoom(true);
  assert.deepEqual(prefActors, [actor]);
  assert.equal(room.messages.has(roomUuid(100)), true);
  assert.equal(room.messages.has(roomUuid(99)), false);
  assert.equal(room.messages.has(roomUuid(98)), false);
  assert.equal(room.before, null);
});

test('Harmony direct cloud companion refresh purges retained pre-clear cached rows using createdAt and keeps cursor when >100 post-clear messages do not overlap', async t => {
  t.after(() => { delete globalThis.harmonyPorts; });
  const id = roomUuid(960), actor = roomUuid(961), self = roomUuid(962);
  let clearAt = null;
  let stage = 0;
  const initialFirstPage = Array.from({ length: 100 }, (_, i) => roomMessage(200 - i, i % 2 === 0 ? actor : self, 200 - i));
  const initialOlderPage = [
    roomMessage(100, actor, 100),
    roomMessage(99, self, 99),
  ];
  const overlappingRefreshPage = Array.from({ length: 100 }, (_, i) => roomMessage(220 - i, i % 2 === 0 ? actor : self, 220 - i));
  const nonOverlappingRefreshPage = Array.from({ length: 100 }, (_, i) => roomMessage(500 - i, i % 2 === 0 ? actor : self, 500 - i));
  const app = await roomFixture('direct-clear-cached-refresh', async url => {
    const path = url.split('/v1')[1];
    if (path === '/preferences?key=companion.session-clear.v1') {
      return clearAt === null ? [] : [{ key: 'companion.session-clear.v1', value: { clearedAtMs: clearAt }, revision: 2 }];
    }
    if (path === '/conversations/' + id + '/messages?limit=100') {
      if (stage === 0) return initialFirstPage;
      if (stage === 1) return overlappingRefreshPage;
      return nonOverlappingRefreshPage;
    }
    if (path === '/conversations/' + id + '/messages?limit=100&before=101') return initialOlderPage;
    throw new Error('unexpected ' + url);
  });
  const room = {
    key: 'direct:' + actor,
    id,
    actor,
    name: 'Writer',
    group: false,
    thread: '',
    messages: new Map(),
    before: null,
    loadedOlder: false,
    loading: false,
  };
  app.companions.open = room;
  await app.companions.readRoom(false);
  await app.companions.readRoom(true);
  assert.equal(room.messages.has(roomUuid(99)), true);
  assert.equal(room.messages.has(roomUuid(100)), true);

  clearAt = Date.UTC(2026, 0, 1, 0, 100);
  stage = 1;
  await app.companions.readRoom(false);
  assert.equal(room.messages.has(roomUuid(99)), false);
  assert.equal(room.messages.has(roomUuid(100)), false);
  assert.equal(room.messages.has(roomUuid(101)), true);
  assert.equal(room.messages.has(roomUuid(220)), true);
  assert.equal(room.before, null);
  assert.equal(room.gap, undefined);

  const interiorBackfill = roomMessage(115, actor, 50);
  room.messages.set(interiorBackfill.id, {
    ...room.messages.get(roomUuid(115)),
    createdAt: interiorBackfill.createdAt,
  });
  room.before = '101';
  room.loadedOlder = true;
  await app.companions.readRoom(false);
  assert.equal(room.messages.has(roomUuid(115)), false);
  assert.equal(room.before, '101');

  clearAt = Date.UTC(2026, 0, 1, 0, 250);
  stage = 2;
  await app.companions.readRoom(false);
  assert.equal(room.messages.has(roomUuid(101)), false);
  assert.equal(room.messages.has(roomUuid(220)), false);
  assert.equal(room.messages.has(roomUuid(500)), true);
  assert.equal(room.messages.size, 100);
  assert.equal(room.before, '401');
  assert.equal(room.gap, undefined);
});

test('Harmony schedule create sets notify.desktop from supportsScheduleDesktopNotification capability', async t => {
  globalThis.harmonyPorts = { saveSession: async () => {} };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#schedule-notify-cap');

  const runCreate = async (capabilitiesHandler) => {
    const peerCalls = [];
    const app = new Workspace(() => {});
    app.session = { id: 'acct-sched-cap' };
    app.directoryReady = true;
    app.show({
      account: 'acct-sched-cap', relay: 'online', linked: true,
      devices: [{ id: 'host-1', title: 'Standalone Host', offline: false }],
    });
    app.client = {
      isLinkReady: () => true,
      invoke: async (host, { channel, args }, timeout) => {
        peerCalls.push([host, channel, args, timeout]);
        if (channel === 'maker:schedule:list') return { ok: true, result: [] };
        if (channel === 'maker:get-new-maker-defaults') return { ok: true, result: { selectedAgentKind: 'codex' } };
        if (channel === 'maker:get-capabilities') return capabilitiesHandler(args, timeout);
        if (channel === 'maker:schedule:create') return { ok: true, result: { id: 'sch-new' } };
        return { ok: true, result: {} };
      },
    };
    const schView = app.management.open('schedules', 'host-1');
    await schView.list();
    let caught = null;
    try {
      await schView.writeSchedule('', {
        name: 'Digest',
        prompt: 'Check PRs',
        cron: '0 9 * * 1-5',
        zone: 'Asia/Shanghai',
        workingDir: '',
        model: '',
      });
    } catch (error) {
      caught = error;
    } finally {
      schView.close();
    }
    const createCall = peerCalls.find(([, ch]) => ch === 'maker:schedule:create');
    const capCall = peerCalls.find(([, ch]) => ch === 'maker:get-capabilities');
    const capCallIndex = peerCalls.findIndex(([, ch]) => ch === 'maker:get-capabilities');
    const createCallIndex = peerCalls.findIndex(([, ch]) => ch === 'maker:schedule:create');
    return {
      notify: createCall?.[2]?.[0]?.notify,
      capTimeout: capCall?.[3],
      sawCapBeforeCreate: capCallIndex !== -1 && capCallIndex < createCallIndex,
      createCalled: Boolean(createCall),
      errorCode: caught?.code ?? null,
    };
  };

  assert.deepEqual(
    await runCreate(async () => ({ ok: true, result: { supportsScheduleDesktopNotification: false } })),
    { notify: { desktop: false }, capTimeout: 4_000, sawCapBeforeCreate: true, createCalled: true, errorCode: null },
  );
  assert.deepEqual(
    await runCreate(async () => ({ ok: true, result: { supportsScheduleDesktopNotification: true } })),
    { notify: { desktop: true }, capTimeout: 4_000, sawCapBeforeCreate: true, createCalled: true, errorCode: null },
  );
  assert.deepEqual(
    await runCreate(async () => { throw Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' }); }),
    { notify: { desktop: true }, capTimeout: 4_000, sawCapBeforeCreate: true, createCalled: true, errorCode: null },
  );
  assert.deepEqual(
    await runCreate(async () => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } })),
    { notify: undefined, capTimeout: 4_000, sawCapBeforeCreate: false, createCalled: false, errorCode: 'DEVICE_OFFLINE' },
  );
  assert.deepEqual(
    await runCreate(async () => ({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } })),
    { notify: undefined, capTimeout: 4_000, sawCapBeforeCreate: false, createCalled: false, errorCode: 'ACCESS_REVOKED' },
  );
});

async function heldVoiceWorkspace(t) {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#held-voice-regression');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'fixture-account' };
  app.cache = { read: async () => undefined, write: async () => {} };
  return app;
}

test('hold-to-send submits one clean transcription and leaves mixed or interrupted input in the composer', async t => {
  const app = await heldVoiceWorkspace(t);
  app.beginNew();
  app.show({ linked: true, device: 'mac' });
  let done;
  app.native = { dictation(_context, update, finish) {
    done = finish;
    update('录音中');
    return { finish() {}, cancel() {} };
  } };
  const sent = [];
  const submit = async () => { sent.push(app.state.draft); };
  const release = async (enabled, text, change = () => {}, error = '') => {
    assert.equal(app.startHeldVoice(), true);
    const first = app.finishHeldVoice(enabled, submit);
    await app.finishHeldVoice(enabled, submit);
    change();
    done(text, error);
    await first;
  };
  await release(true, 'one message');
  assert.deepEqual(sent, ['one message']);
  await release(true, ' added');
  assert.equal(app.state.draft, 'one messageadded');
  app.editDraft('');
  await release(false, 'draft only');
  assert.equal(app.state.draft, 'draft only');
  app.editDraft('');
  await release(true, 'late text', () => app.editDraft('typed'));
  assert.equal(app.state.draft, 'typedlate text');
  app.editDraft('');
  await release(true, 'partial', undefined, 'interrupted');
  app.editDraft('');
  await release(true, '/clear');
  app.editDraft('');
  await release(true, 'attachment', () => app.show({ attachments: [{ id: 'file' }] }));
  app.show({ attachments: [], draft: '' });
  await release(true, 'late', () => app.cancelVoice());
  assert.equal(app.state.draft, '');
  await release(true, 'switched', () => { app.authEpoch++; });
  assert.equal(app.state.draft, '');
  assert.deepEqual(sent, ['one message']);
});

test('hold-to-send waits for release after early recognition and lets cancellation discard only the preview', async t => {
  const app = await heldVoiceWorkspace(t);
  app.beginNew();
  app.show({ linked: true, device: 'mac' });
  const sent = [];
  const submit = async () => { sent.push(app.state.draft); };
  let complete, progress;
  app.native = { dictation(_context, update, finish) {
    complete = finish;
    progress = update;
    return { finish: () => assert.fail('recognition already ended'), cancel() {} };
  } };
  const recognize = text => {
    assert.equal(app.startHeldVoice(), true);
    progress('录音中', text);
    complete(text, '');
  };
  recognize('first');
  assert.equal(app.state.draft, '');
  assert.equal(app.state.voicePreview, 'first');
  assert.deepEqual(sent, []);
  await Promise.all([app.finishHeldVoice(true, submit), app.finishHeldVoice(true, submit)]);
  assert.deepEqual(sent, ['first']);
  assert.equal(app.state.voice, '');
  app.editDraft('existing');
  recognize(' temporary');
  app.cancelVoice();
  await app.finishHeldVoice(true, submit);
  assert.equal(app.state.draft, 'existing');
  assert.equal(app.state.voicePreview, '');
  recognize('extra');
  await app.finishHeldVoice(true, submit);
  assert.equal(app.state.draft, 'existingextra');
  app.editDraft('');
  recognize('draft');
  await app.finishHeldVoice(false, submit);
  assert.equal(app.state.draft, 'draft');
  app.editDraft('');
  recognize('interrupted');
  app.background();
  await app.finishHeldVoice(true, submit);
  assert.equal(app.state.draft, '');
  assert.deepEqual(sent, ['first']);
});

async function settingsWorkspace(t) {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#settings-regression');
  const app = new Workspace(() => {}, true);
  app.session = { id: 'fixture-account' };
  app.cache = { read: async () => undefined, write: async () => {} };
  return app;
}

test('settings cleanup only requests rebuildable data from the active account', async t => {
  const app = await settingsWorkspace(t);
  const calls = [];
  app.cache = { clearRebuildable: async owner => calls.push(owner), forget: () => assert.fail('full purge') };
  await app.settings.clearLocalCache();
  app.session = undefined;
  await assert.rejects(app.settings.clearLocalCache());
  assert.deepEqual(calls, ['fixture-account']);
});

async function projectFixture(t, version = 9) {
  const app = await settingsWorkspace(t);
  const row = { id: 'task', title: 'Demo', status: 'active', workingDir: '/demo', remoteHostId: 'lab:a' };
  const projectKey = 'remote:lab%3Aa:/demo';
  const ownerStamp = { dataOwnerId: app.session.id, ownerGeneration: 7 };
  const writes = [];
  let snapshot = { settingsSupported: true, settingsVersion: version, platform: 'darwin', aliases: [], icons: {}, ownerStamp };
  const peer = { id: 'mac', client: app.client, owner: app.session.id, projects: snapshot, rows: new Map([[row.id, row]]),
    signals: new Map(), schedules: new Map(), fetched: new Set(), truncated: new Set(),
    call: async (channel, args) => {
      if (channel === 'sidebar-settings:get-project-aliases') return snapshot;
      assert.equal(channel, 'sidebar-settings:set-project-info');
      writes.push(args[0]);
      if (peer.reject) throw new Error('offline');
      if (peer.receipt) return peer.receipt();
      snapshot = { ...snapshot, mutedProjects: args[0].value.notificationsMuted ? [projectKey] : [] };
      return snapshot;
    },
  };
  app.home.peers.set(peer.id, peer);
  app.show({ devices: [{ id: peer.id, title: 'Demo' }] });
  const item = () => ({ ...app.home.item(peer, row), host: peer.id });
  return { app, peer, row, projectKey, writes, item, ownerStamp };
}

test('settings mute writes only the changed project fields and refreshes both entry points', async t => {
  const { app, item, peer, writes, ownerStamp, projectKey } = await projectFixture(t);
  assert.equal(item().allowProjectMute, true);
  const editor = app.homeProject('mac', 'task');
  const profile = await editor.project();
  assert.equal(profile.allowMute, true);
  assert.equal(profile.notificationsMuted, false);
  await editor.saveProject(profile.name, profile.icon, profile.directories, false);
  assert.deepEqual(writes, []);
  await editor.saveProject('Demo', profile.icon, profile.directories, true);
  assert.deepEqual(writes[0], { projectKey, field: 'profile', value: { name: 'Demo', notificationsMuted: true }, ...ownerStamp });
  assert.equal(item().projectMuted, true);
  assert.equal(app.state.homeIndex.find(r => r.id === 'task').projectMuted, true);
  assert.equal((await app.homeProject('mac', 'task').project()).notificationsMuted, true);
  await app.setHomeProjectMuted(item(), false);
  assert.deepEqual(writes[1], { projectKey, field: 'profile', value: { notificationsMuted: false }, ...ownerStamp });
  assert.equal(!!item().projectMuted, false);
  peer.reject = true;
  await assert.rejects(app.setHomeProjectMuted(item(), true), /offline/);
  assert.equal(!!item().projectMuted, false);
});

test('settings mute respects older computers, dialogue tasks, stale selections and late receipts', async t => {
  const legacy = await projectFixture(t, 8);
  assert.equal(legacy.item().allowProjectMute, false);
  await assert.rejects(legacy.app.setHomeProjectMuted(legacy.item(), true));
  assert.deepEqual(legacy.writes, []);
  legacy.row.workspaceKind = 'dialogue';
  assert.throws(() => legacy.app.homeProject('mac', 'task'));
  const { app, peer, item, projectKey, writes, ownerStamp } = await projectFixture(t);
  await assert.rejects(app.setHomeProjectMuted({ ...item(), project: '/elsewhere' }, true));
  assert.equal(writes.length, 0);
  peer.receipt = () => ({ ...peer.projects, mutedProjects: [projectKey], ownerStamp: { ...ownerStamp, ownerGeneration: 8 } });
  await assert.rejects(app.setHomeProjectMuted(item(), true));
  peer.receipt = () => peer.projects;
  await assert.rejects(app.setHomeProjectMuted(item(), true));
  peer.receipt = () => { app.home.peers.clear(); return { ...peer.projects, mutedProjects: [projectKey] }; };
  await assert.rejects(app.setHomeProjectMuted(item(), true));
  assert.equal(!!item().projectMuted, false);
});

test('settings diagnostic log is opt-in, bounded, scoped and contains only known codes', async t => {
  const app = await settingsWorkspace(t);
  app.show({ relay: 'online' });
  assert.equal(app.settings.diagnosticLog(), '');
  app.settings.setDiagnostics(true);
  app.show({ relay: 'connecting', error: 'private task title', pushStatus: 'private text', pushDetail: 'device name' });
  const log = app.settings.diagnosticLog();
  assert.match(log, /relay\.connecting/);
  assert.match(log, /push\.unavailable/);
  assert.doesNotMatch(log, /private|device name|fixture-account/);
  app.settings.setDiagnostics(false);
  app.show({ relay: 'offline' });
  assert.equal(app.settings.diagnosticLog(), log);
  app.settings.setDiagnostics(true);
  for (let i = 0; i < 80; i++) app.show({ relay: i % 2 ? 'offline' : 'connecting' });
  assert.equal(app.settings.diagnosticLog().split('\n').length, 64);
  app.authEpoch++;
  assert.equal(app.settings.diagnosticLog(), '');
  app.show({ relay: 'online' });
  app.settings.clearDiagnostics();
  assert.equal(app.settings.diagnosticLog(), '');
});

test('settings prompt preference keeps the previous choice if flushing fails', async t => {
  let stored = true, fail = true;
  globalThis.harmonyPorts = { homeDisplayPreferences: () => ({
    getSync: () => stored,
    putSync: (_, value) => { stored = value; },
    flush: async () => { if (fail) throw new Error('fixture'); },
  }) };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#prompt-store');
  const app = new Workspace(() => {}, true);
  app.show({ promptEnabled: true });
  await assert.rejects(app.changePrompts(false));
  assert.equal(app.state.promptEnabled, true);
  assert.equal(stored, true);
  fail = false;
  await app.changePrompts(false);
  assert.equal(app.state.promptEnabled, false);
  assert.equal(stored, false);
});

test('settings provider links stay scoped to their computer and mutations require positive receipts', async t => {
  const app = await settingsWorkspace(t);
  const linkId = '1'.repeat(64);
  const createdAt = '2026-01-02T03:00:00Z', expiresAt = '2026-01-03T03:00:00Z';
  const calls = [];
  let receipt = { ok: false };
  app.show({ devices: [{ id: 'mac', title: 'Demo' }] });
  app.available = host => host === 'mac';
  app.client = {
    isLinkReady: () => true,
    async invoke(host, { channel, args }) {
      assert.equal(host, 'mac');
      assert.equal(channel, 'provider-group:remote');
      const command = args[0].command;
      calls.push(command);
      const result = command.action === 'owned' ? {
        ready: true, shares: [{ shareId: 's', providerId: 'p', links: [
          { linkId, createdAt, expiresAt, link: 'private' },
          { linkId: 'invalid', createdAt, expiresAt },
          { linkId: '2'.repeat(64), createdAt, expiresAt: 'invalid' },
        ] }],
      } : receipt;
      return { ok: true, result: { result, respondedAt: Date.now() } };
    },
  };
  const service = app.settings;
  const [group] = await service.listProviderShares();
  assert.deepEqual(group.shares[0].links, [{ linkId, createdAt: Date.parse(createdAt), expiresAt: Date.parse(expiresAt) }]);
  await assert.rejects(service.decideProviderShareRequest('mac', 'r', 'approve'));
  await assert.rejects(service.updateProviderShareMember('mac', 's', 'm', 'pause-member'));
  await assert.rejects(service.revokeProviderShareLink('mac', linkId));
  receipt = undefined;
  await assert.rejects(service.decideProviderShareRequest('mac', 'r', 'reject'));
  const count = calls.length;
  await assert.rejects(service.revokeProviderShareLink('mac', 'bad-id'));
  await assert.rejects(service.revokeProviderShareLink('other', linkId));
  assert.equal(calls.length, count);
  receipt = { ok: true };
  await service.revokeProviderShareLink('mac', linkId);
  assert.deepEqual(calls.at(-1), { action: 'revoke-link', linkId });
  app.client.invoke = async () => { app.authEpoch++; return { ok: true, result: { result: receipt } }; };
  await assert.rejects(service.revokeProviderShareLink('mac', linkId));
});

test('settings project menu refreshes an already-muted project without writing and rejects moved tasks', async t => {
  const { app, peer, item, writes, projectKey, row } = await projectFixture(t);
  const stale = item();
  const call = peer.call;
  peer.call = async (channel, args) => ({ ...await call(channel, args), mutedProjects: [projectKey] });
  await app.setHomeProjectMuted(stale, true);
  assert.equal(item().projectMuted, true);
  assert.equal(writes.length, 0);
  peer.call = async (channel, args) => {
    const result = await call(channel, args);
    row.workingDir = '/moved';
    return result;
  };
  await assert.rejects(app.setHomeProjectMuted(stale, true));
  assert.equal(writes.length, 0);
});

test('settings task detail mute updates home and rejects saving after leaving the task', async t => {
  const { app, peer, item, writes, row } = await projectFixture(t);
  app.show({ device: peer.id, linked: true, task: row.id, taskTools: true });
  app.taskRow = row;
  app.invoke = peer.call;
  const editor = app.taskActions();
  const profile = await editor.project();
  await editor.saveProject(profile.name, profile.icon, profile.directories, true);
  assert.equal(item().projectMuted, true);
  assert.deepEqual(writes[0].value, { notificationsMuted: true });
  app.version++;
  await assert.rejects(editor.saveProject(profile.name, profile.icon, profile.directories, false));
  assert.equal(writes.length, 1);
});

test('new task retry uses updated input while keeping session id when host has no session yet', async t => {
  globalThis.harmonyPorts = { request: async () => assert.fail() };
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace, Companions } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#new-task-retry-updated-input',
  );
  const providers = [{
    id: 'src',
    name: 'Source',
    connected: true,
    agents: ['codex'],
    routing: { codex: {} },
    models: {
      codex: [
        { id: 'gpt-x', name: 'gpt-x', efforts: [], supportsFastMode: false },
        { id: 'gpt-y', name: 'gpt-y', efforts: [], supportsFastMode: false },
      ],
    },
  }];
  async function createFixture(_tag, defaults, overrides = {}) {
    const app = new Workspace(() => {}, true);
    const values = new Map();
    app.cache = { read: async key => values.get(JSON.stringify(key)), write: async (key, value) => values.set(JSON.stringify(key), value) };
    app.session = { id: 'room-user' };
    app.id = 'phone';
    app.locale = 'zh-CN';
    app.token = async () => 'test-only';
    app.companions = new Companions(app);
    const created = [], attempts = [], sent = [], rows = new Map();
    app.show({ device: 'pc', linked: true, task: '' });
    app.invoke = async (channel, args, version) => {
      if (version !== undefined) app.guard(version);
      const custom = await overrides[channel]?.(args, { created, attempts, rows });
      if (custom !== undefined) return custom;
      switch (channel) {
        case 'maker:get-new-maker-defaults': return defaults;
        case 'maker:list-available-agents': return ['codex'];
        case 'maker:provider:list': return { providers };
        case 'maker:get-capabilities': return { availableModels: [], hasFastMode: false };
        case 'model-groups:get': return { routes: [] };
        case 'local-db:sessions:get-many': return args[0].map(id => rows.get(id)).filter(Boolean);
        case 'maker:create-session':
          attempts.push(args[0]);
          created.push(args[0]);
          rows.set(args[0].id, { ...args[0] });
          return { sessionId: args[0].id };
        case 'local-db:sessions:patch-meta': return {};
        default: assert.fail('Unexpected channel ' + channel);
      }
    };
    app.openTask = async id => { app.resetTask(); app.ready = true; app.show({ task: id }); };
    app.send = async text => { sent.push(text); };
    app.beginNew();
    await app.configureNew();
    const chooseModel = async modelId => {
      const option = (await app.loadModelPicker()).options.find(item => item.model === modelId);
      assert.ok(option);
      await app.applyPreference('model', option.id);
    };
    return { app, created, attempts, sent, rows, chooseModel };
  }

  {
    const fx = await createFixture('retry-missing-default-model', { selectedAgentKind: 'codex', model: '', providerId: '' });
    const creationKey = fx.app.key('creation');
    await assert.rejects(fx.app.create('', '', '第一条', ''), /默认模型/);
    assert.equal(fx.created.length, 0);
    const cachedId = (await fx.app.cache.read(creationKey))?.id;
    assert.ok(cachedId);
    await fx.chooseModel('gpt-x');
    await fx.app.create('', '', '第一条', '');
    assert.equal(fx.created.length, 1);
    assert.equal(fx.created[0].id, cachedId);
    assert.equal(fx.created[0].model, 'gpt-x');
    assert.deepEqual(fx.sent, ['第一条']);
    assert.equal(fx.app.state.error || '', '');
    assert.equal(await fx.app.cache.read(creationKey), null);
  }

  {
    const fx = await createFixture(
      'retry-rejected-default-model',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'ask' },
      {
        'maker:create-session': ([payload], { attempts }) => {
          if (payload.model === 'gpt-x') {
            attempts.push(payload);
            throw Object.assign(new Error('rejected model'), { code: 'INVALID_PARAMS' });
          }
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', ''), /rejected model/);
    assert.equal(fx.attempts.length, 1);
    assert.equal(fx.created.length, 0);
    const originalId = fx.attempts[0].id;
    await fx.chooseModel('gpt-y');
    await fx.app.create('', '/project-b', '新内容', '');
    assert.equal(fx.created.length, 1);
    assert.equal(fx.created[0].id, originalId);
    assert.equal(fx.created[0].model, 'gpt-y');
    assert.equal(fx.created[0].workingDir, '/project-b');
    assert.deepEqual(fx.sent, ['新内容']);
    assert.equal(fx.app.state.error || '', '');
  }

  {
    let loseReply = true;
    const fx = await createFixture(
      'retry-lost-reply-same-input',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'ask' },
      {
        'maker:create-session': ([payload], { created, rows }) => {
          if (loseReply) {
            loseReply = false;
            created.push(payload);
            rows.set(payload.id, { ...payload });
            throw new Error('reply lost');
          }
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '同一条', ''), /reply lost/);
    await fx.app.create('', '/project-a', '同一条', '');
    assert.equal(fx.created.length, 1);
    assert.deepEqual(fx.sent, ['同一条']);
    assert.equal(fx.app.state.error || '', '');
  }

  {
    let loseReply = true;
    const fx = await createFixture(
      'retry-lost-reply-changed-input',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'ask' },
      {
        'maker:create-session': ([payload], { created, rows }) => {
          if (loseReply) {
            loseReply = false;
            created.push(payload);
            rows.set(payload.id, { ...payload });
            throw new Error('reply lost');
          }
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', ''), /reply lost/);
    await fx.app.create('', '/project-b', '新内容', '');
    assert.equal(fx.created.length, 1);
    assert.deepEqual(fx.sent, []);
    assert.match(fx.app.state.error, /已恢复上次创建的任务/);
  }

  {
    let loseTreeAck = true;
    const fx = await createFixture(
      'retry-pending-worktree-changed-input',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'ask' },
      {
        'worktree:detect-cwd': () => ({
          gitInstalled: true,
          isGitRepo: true,
          isInsideWorktree: false,
          supportsRecoveryKeyDiscard: true,
          repoRoot: '/project-a',
          currentBranch: 'main',
        }),
        'worktree:list-branches': () => ({ branches: ['main', 'review'] }),
        'worktree:create': () => {
          if (loseTreeAck) {
            loseTreeAck = false;
            throw new Error('lost-worktree-ack');
          }
          assert.fail('worktree:create should not rerun without cleanup confirmation');
        },
      },
    );
    const worktree = { baseRepo: '/project-a', sourceBranch: 'review' };
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', '', true, worktree), /lost-worktree-ack/);
    await assert.rejects(
      fx.app.create('', '/project-b', '新内容', '', true),
      error => error.feedbackKey === 'worktree_pending',
    );
    assert.equal(fx.created.length, 0);
  }

  {
    let timedOutRequest = null;
    let getManyCalls = 0;
    const fx = await createFixture(
      'retry-timeout-in-flight-changed-input',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'bypassPermissions' },
      {
        'local-db:sessions:get-many': ([ids], { rows }) => {
          getManyCalls += 1;
          return ids.map(id => rows.get(id)).filter(Boolean);
        },
        'maker:create-session': ([payload], { created, rows }) => {
          if (!timedOutRequest) {
            timedOutRequest = { ...payload };
            throw Object.assign(new Error('invoke timeout'), { code: 'INVOKE_TIMEOUT' });
          }
          if (!rows.has(timedOutRequest.id)) {
            created.push(timedOutRequest);
            rows.set(timedOutRequest.id, { ...timedOutRequest });
          }
          const stored = rows.get(payload.id);
          assert.ok(stored);
          assert.equal(stored.permissionMode, 'bypassPermissions');
          return { sessionId: stored.id };
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', ''), /invoke timeout/);
    assert.equal(fx.created.length, 0);
    fx.app.newDraft.permission = 'ask';
    await fx.app.create('', '/project-a', '新内容', '');
    assert.equal(getManyCalls, 2);
    assert.equal(fx.created.length, 1);
    assert.equal(fx.created[0].permissionMode, 'bypassPermissions');
    assert.deepEqual(fx.sent, []);
    assert.equal(fx.app.state.draft, '旧内容');
    assert.match(fx.app.state.error, /已恢复上次创建的任务/);
  }

  {
    let timedOutRequest = null;
    const fx = await createFixture(
      'retry-ipc-invalid-params-via-request-host',
      { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'ask' },
      {
        'maker:create-session': async ([payload], { created, rows }) => {
          if (payload.model === 'gpt-x') {
            fx.app.client = {
              invoke: async () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] model rejected' } }),
            };
            await fx.app.requestHost(fx.app.client, 'pc', 'maker:create-session', [payload], () => {});
          }
          if (!timedOutRequest) {
            timedOutRequest = { ...payload };
            fx.app.client = {
              invoke: async () => ({ ok: false, error: { code: 'IPC_ERROR', message: '[RESULT_UNKNOWN] answer never arrived' } }),
            };
            await fx.app.requestHost(fx.app.client, 'pc', 'maker:create-session', [payload], () => {});
          }
          if (!rows.has(timedOutRequest.id)) {
            created.push(timedOutRequest);
            rows.set(timedOutRequest.id, { ...timedOutRequest });
          }
          return { sessionId: timedOutRequest.id };
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '第一次', ''), error => error.code === 'INVALID_PARAMS');
    await fx.chooseModel('gpt-y');
    await assert.rejects(fx.app.create('', '/project-a', '第二次', ''), error => error.code === 'IPC_ERROR');
    fx.app.newDraft.permission = 'plan';
    await fx.app.create('', '/project-a', '第三次', '');
    assert.equal(fx.created.length, 1);
    assert.equal(fx.created[0].model, 'gpt-y');
    assert.deepEqual(fx.sent, []);
    assert.equal(fx.app.state.draft, '第二次');
    assert.match(fx.app.state.error, /已恢复上次创建的任务/);
  }

  {
    let disconnectedRequest = null;
    const defaults = { selectedAgentKind: 'codex', model: 'gpt-x', providerId: 'src', permissionMode: 'bypassPermissions' };
    const fx = await createFixture(
      'retry-disconnect-version-bump-then-preflight-failure',
      defaults,
      {
        'maker:create-session': ([payload], { created, rows }) => {
          if (!disconnectedRequest) {
            disconnectedRequest = { ...payload };
            fx.app.version += 1;
            throw Object.assign(new Error('link closed'), { code: 'LINK_NOT_OPEN' });
          }
          if (!rows.has(disconnectedRequest.id)) {
            created.push(disconnectedRequest);
            rows.set(disconnectedRequest.id, { ...disconnectedRequest });
          }
          const stored = rows.get(payload.id);
          assert.ok(stored);
          assert.equal(stored.permissionMode, 'bypassPermissions');
          return { sessionId: stored.id };
        },
      },
    );
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', ''), /link closed/);
    assert.equal(fx.created.length, 0);
    defaults.model = '';
    await assert.rejects(fx.app.create('', '/project-a', '旧内容', ''), /默认模型/);
    defaults.model = 'gpt-x';
    fx.app.newDraft.permission = 'ask';
    await fx.app.create('', '/project-a', '新内容', '');
    assert.equal(fx.created.length, 1);
    assert.equal(fx.created[0].permissionMode, 'bypassPermissions');
    assert.deepEqual(fx.sent, []);
    assert.equal(fx.app.state.draft, '旧内容');
    assert.match(fx.app.state.error, /已恢复上次创建的任务/);
  }
});

test('new task refreshes displayed default permission on engine switches unless user picked permission', async t => {
  globalThis.harmonyPorts = {};
  t.after(() => { delete globalThis.harmonyPorts; });
  const { Workspace } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#new-task-engine-permission',
  );
  const providers = [
    {
      id: 'src',
      name: 'Source',
      connected: true,
      agents: ['claude-code', 'codex'],
      access: { kind: 'api-key' },
      routing: { 'claude-code': {}, codex: {} },
      models: {
        'claude-code': [
          { id: 'claude-x', name: 'Claude X', icon: 'anthropic', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
        codex: [
          { id: 'gpt-x', name: 'GPT X', icon: 'openai', efforts: ['medium', 'high'], defaultEffort: 'medium' },
          { id: 'claude-x', name: 'Claude X', icon: 'anthropic', efforts: ['medium', 'high'], defaultEffort: 'medium' },
        ],
      },
    },
  ];
  async function createHarness(selectedAgentKind, tag, overrides = {}) {
    const app = new Workspace(() => {});
    const store = new Map();
    const created = [];
    const rows = new Map();
    app.cache = {
      read: async key => store.get(JSON.stringify(key)),
      write: async (key, value) => {
        if (value === null) store.delete(JSON.stringify(key));
        else store.set(JSON.stringify(key), value);
      },
    };
    app.session = { id: 'perm-user-' + tag };
    app.show({ device: 'desk', linked: true });
    app.invoke = async (channel, args, version) => {
      if (version !== undefined) app.guard(version);
      if (overrides[channel]) {
        const custom = await overrides[channel](args, version);
        if (custom !== undefined) return custom;
      }
      switch (channel) {
        case 'maker:get-new-maker-defaults': {
          const agent = args[0] === 'claude-code' ? 'claude-code' : 'codex';
          return {
            selectedAgentKind,
            model: agent === 'claude-code' ? 'claude-x' : 'gpt-x',
            providerId: 'src',
            permissionMode: agent === 'claude-code' ? 'acceptEdits' : 'ask',
          };
        }
        case 'maker:list-available-agents':
          return ['codex', 'claude-code'];
        case 'maker:provider:list':
          return { providers, providerOrder: ['src'], modelVisibilityOverrides: {} };
        case 'maker:get-capabilities':
          return {
            availableModels: [],
            hasFastMode: false,
            permissionModes: args[0] === 'claude-code'
              ? [{ id: 'ask' }, { id: 'acceptEdits' }, { id: 'auto' }]
              : [{ id: 'ask' }, { id: 'auto' }],
          };
        case 'model-groups:get':
          return {
            routes: [{
              id: 'grp-auto',
              name: 'Auto Route',
              strategy: 'expiring',
              candidates: [
                { agentKind: 'cc', providerId: 'src', model: 'claude-x' },
                { agentKind: 'codex', providerId: 'src', model: 'gpt-x' },
              ],
            }],
          };
        case 'model-groups:resolve':
          return { outcome: 'routed', route: { agentKind: 'cc', providerId: 'src', model: 'claude-x' } };
        case 'model-groups:bind-session':
          return { ok: true };
        case 'local-db:sessions:get-many':
          return args[0].map(id => rows.get(id)).filter(Boolean);
        case 'maker:create-session':
          created.push(args[0]);
          rows.set(args[0].id, { ...args[0] });
          return { sessionId: args[0].id };
        default:
          return null;
      }
    };
    app.openTask = async id => {
      app.resetTask();
      app.ready = true;
      app.show({ task: id });
    };
    app.send = async () => {};
    app.beginNew();
    await app.configureNew();
    const pick = async pred => {
      const snap = await app.loadModelPicker();
      const option = snap.options.find(pred);
      assert.ok(option);
      await app.applyPreference('model', option.id);
      return option;
    };
    return { app, created, pick };
  }

  {
    const { app, created, pick } = await createHarness('codex', 'codex-to-claude');
    assert.equal(app.state.agent, 'codex');
    assert.equal(app.state.permission, 'ask');
    await pick(o => o.kind === 'model' && o.model === 'claude-x');
    assert.equal(app.state.agent, 'claude-code');
    assert.equal(app.state.permission, 'acceptEdits');
    await app.create('', '', 'hello', '');
    assert.equal(created[0].agentKind, 'claude-code');
    assert.equal(created[0].permissionMode, 'acceptEdits');
  }

  {
    const { app, created, pick } = await createHarness('claude-code', 'claude-to-codex');
    assert.equal(app.state.agent, 'claude-code');
    assert.equal(app.state.permission, 'acceptEdits');
    await pick(o => o.kind === 'model' && o.model === 'gpt-x');
    assert.equal(app.state.agent, 'codex');
    assert.equal(app.state.permission, 'ask');
    await app.create('', '', 'hello', '');
    assert.equal(created[0].agentKind, 'codex');
    assert.equal(created[0].permissionMode, 'ask');
  }

  {
    const { app, created } = await createHarness('claude-code', 'param-and-restore');
    const snap = await app.loadModelPicker();
    const claudeOpt = snap.options.find(o => o.kind === 'model' && o.model === 'claude-x');
    assert.ok(claudeOpt);
    await app.setModelParameter(claudeOpt.id, { agent: 'codex' });
    assert.equal(app.state.agent, 'codex');
    assert.equal(app.state.permission, 'ask');
    const restored = await app.restoreModelRecommended(claudeOpt.id);
    assert.equal(restored.settings.agent, 'claude-code');
    assert.equal(app.state.agent, 'claude-code');
    assert.equal(app.state.permission, 'acceptEdits');
    await app.create('', '', 'hello', '');
    assert.equal(created[0].agentKind, 'claude-code');
    assert.equal(created[0].permissionMode, 'acceptEdits');
  }

  {
    const { app, created, pick } = await createHarness('claude-code', 'group-switch');
    assert.equal(app.state.permission, 'acceptEdits');
    await pick(o => o.kind === 'group' && o.modelGroupId === 'grp-auto');
    assert.equal(app.state.permission, 'ask');
    await pick(o => o.kind === 'model' && o.model === 'claude-x');
    assert.equal(app.state.permission, 'acceptEdits');
    await pick(o => o.kind === 'group' && o.modelGroupId === 'grp-auto');
    assert.equal(app.state.permission, 'ask');
    await app.create('', '', 'hello', '');
    assert.equal(created[0].permissionMode, 'ask');
  }

  {
    const { app, created, pick } = await createHarness('codex', 'manual-permission');
    await app.preferences('permission');
    await app.applyPreference('permission', 'ask');
    const claudeOpt = await pick(o => o.kind === 'model' && o.model === 'claude-x');
    assert.equal(app.state.agent, 'claude-code');
    assert.equal(app.state.permission, 'ask');
    await app.setModelParameter(claudeOpt.id, { agent: 'codex' });
    assert.equal(app.state.permission, 'ask');
    await app.restoreModelRecommended(claudeOpt.id);
    assert.equal(app.state.permission, 'ask');
    await app.create('', '', 'hello', '');
    assert.equal(created[0].agentKind, 'claude-code');
    assert.equal(created[0].permissionMode, 'ask');
  }

  {
    let holdClaude = false;
    const claudeGate = Promise.withResolvers();
    const claudeStarted = Promise.withResolvers();
    const { app } = await createHarness('codex', 'stale-race', {
      'maker:get-new-maker-defaults': async args => {
        if (holdClaude && args[0] === 'claude-code') {
          claudeStarted.resolve();
          return claudeGate.promise;
        }
        return undefined;
      },
    });
    const snap = await app.loadModelPicker();
    const claudeOpt = snap.options.find(o => o.kind === 'model' && o.model === 'claude-x');
    const codexOpt = snap.options.find(o => o.kind === 'model' && o.model === 'gpt-x');
    holdClaude = true;
    const pendingClaude = app.applyPreference('model', claudeOpt.id);
    await claudeStarted.promise;
    await app.applyPreference('model', codexOpt.id);
    claudeGate.resolve({
      selectedAgentKind: 'codex',
      model: 'claude-x',
      providerId: 'src',
      permissionMode: 'acceptEdits',
    });
    await pendingClaude;
    assert.equal(app.state.agent, 'codex');
    assert.equal(app.state.permission, 'ask');
  }
});

test('codexEffortDescription distinguishes ultra parallel Subagents from max and persistent on Harmony', async () => {
  globalThis.harmonyPorts ??= {};
  const { codexEffortDescription } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#codex-effort-desc'
  );
  const gpt63 = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  assert.match(codexEffortDescription('codex', gpt63, 'ultra', 'zh-CN'), /自动拆分 Subagent/);
  assert.match(codexEffortDescription('codex', gpt63, 'max', 'zh-CN'), /不主动拆分 Subagent/);
  assert.match(codexEffortDescription('codex', gpt63, 'persistent', 'zh-CN'), /不主动拆分 Subagent/);
  assert.match(codexEffortDescription('codex', gpt63, 'ultra', 'en'), /parallel Subagents/);
  assert.equal(codexEffortDescription('claude-code', ['low', 'medium', 'high', 'max'], 'max', 'zh-CN'), '');
  assert.equal(codexEffortDescription('codex', ['low', 'medium', 'high', 'xhigh', 'max'], 'max', 'zh-CN'), '');
});

test('Harmony callTranscript preserves multiple handoffs per turn and merges updates for the same handoff id', async () => {
  globalThis.harmonyPorts ??= {};
  const { taskPage } = await import(
    'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#call-transcript-multi'
  );
  const rows = [
    {
      id: 'call-multi-row',
      sessionId: 'sess-voice',
      role: 'assistant',
      content: '',
      agentMeta: {
        voiceCall: {
          version: 1,
          callId: 'call-multi',
          startedAt: 1000,
          endedAt: 15000,
          turns: [
            { id: 'u1', role: 'user', text: '帮我看一下构建状态', complete: true, createdAt: 1100 },
            {
              id: 'u2',
              role: 'user',
              text: '查一下明天的天气，再给小王发消息说会议改到三点',
              complete: true,
              createdAt: 2100,
            },
          ],
          handoffs: [
            { id: 'voice-task:call-multi:u1', inputId: 'u1', text: '帮我看一下构建状态', state: 'sending' },
            { id: 'voice-task:call-multi:u1', inputId: 'u1', text: '帮我看一下构建状态', state: 'accepted' },
            { id: 'voice-task:call-multi:u2', inputId: 'u2', text: '查一下明天的天气', state: 'failed' },
            { id: 'voice-task:call-multi:2:u2', inputId: 'u2', text: '给小王发消息说会议改到三点', state: 'sending' },
            { id: 'voice-task:call-multi:2:u2', inputId: 'u2', text: '给小王发消息说会议改到三点', state: 'accepted' },
            { id: 'voice-task:call-multi:orphan', inputId: 'missing', text: '补发任务一', state: 'completed' },
            { id: 'voice-task:call-multi:2:orphan', inputId: 'missing', text: '补发任务二', state: 'failed' },
          ],
        },
      },
    },
  ];
  const page = taskPage(rows, 'sess-voice');
  assert.equal(page.length, 1);
  assert.deepEqual(
    page[0].voiceCall.lines.map(line => [line.role, line.text, line.status]),
    [
      ['user', '帮我看一下构建状态', 'accepted'],
      ['user', '查一下明天的天气，再给小王发消息说会议改到三点', undefined],
      ['user', '查一下明天的天气', 'failed'],
      ['user', '给小王发消息说会议改到三点', 'accepted'],
      ['user', '补发任务一', 'completed'],
      ['user', '补发任务二', 'failed'],
    ],
  );
});

let relayRecoveryModule;
let relayRecoveryPorts;

async function relayRecoveryFixture(
  t,
  { customRelay = false, startOnline = true, startCrossAccountOnline = startOnline, sharedTasks = [], linkTargetError } = {},
) {
  const directory = [
    { deviceId: 'a', name: 'A', platform: 'darwin', online: true, remoteControlEnabled: true },
  ];
  const sessionsA = [
    { id: 'task-a', title: 'Task A', status: 'active', updatedAt: '2026-12-21T10:04:00.000Z' },
    { id: 'local-worker', title: 'Local Active Worker', status: 'active', updatedAt: '2026-12-21T10:02:00.000Z', orcaRole: 'worker', orcaLeadSessionId: 'task-a' },
  ];
  const messagesA = [
    { id: 'msg-1', clientId: 'example-message', sessionId: 'local-worker', role: 'assistant', content: 'Worker output', createdAt: '2026-12-21T10:02:30.000Z' },
  ];
  let directoryCalls = 0;
  let sharedTaskListCalls = 0;
  const openDeviceCalls = [];
  const enterTaskCalls = [];
  const subscribedTopics = [];
  const reported = [];
  const pendingPrimarySockets = [];
  const pendingCrossAccountSockets = [];
  let primaryReleased = startOnline;
  let crossAccountReleased = startCrossAccountOnline;
  let crossAccountOnline = Promise.withResolvers();
  const flushList = list => {
    while (list.length) {
      const sock = list.shift();
      sock.emit('open');
    }
  };
  relayRecoveryPorts = {
    request: async url => {
      if (url === '/devices') {
        directoryCalls++;
        return { devices: directory.map(row => ({ ...row })) };
      }
      if (url.endsWith('/api/device-link/shared-tasks')) {
        sharedTaskListCalls++;
        if (linkTargetError) throw linkTargetError;
        return { sharedTasks: sharedTasks.map(row => ({ title: 'Shared Task', revision: 1, ...row })) };
      }
      return [];
    },
    homeDisplayPreferences: () => ({ getSync: (_, fallback) => fallback }),
    createSocket(url) {
      const isCrossAccount = customRelay && url === 'ws://fixture.invalid';
      const socket = new EventEmitter();
      const receive = (kind, payload, src, id) => {
        socket.emit('message', JSON.stringify({ v: 1, kind, payload, src, id, dst: 'phone' }));
      };
      socket.close = () => socket.emit('close', 1000);
      socket.send = raw => {
        const frame = JSON.parse(raw);
        queueMicrotask(() => {
          const reply = (kind, payload) => receive(kind, payload, frame.dst, frame.id);
          if (frame.kind === 'hello') return reply('hello-ack', { serverProtocolVersion: 1, deviceId: 'phone', userId: 'owner', capabilities: ['shared-task-v2'] });
          if (frame.kind === 'link-open') return reply('link-accept', { appVersion: 'fixture', allowlistHash: 'fixture' });
          if (frame.kind !== 'invoke') return;
          const { channel, args } = frame.payload;
          let result = [];
          if (channel === 'local-db:sessions:list') result = sessionsA;
          else if (channel === 'local-db:sessions:get') result = sessionsA.find(row => row.id === args[0]) || null;
          else if (channel === 'local-db:messages:list-paginated') result = { messages: args[0] === 'local-worker' ? messagesA : [], hasMore: false };
          else if (channel === 'local-db:messages:list') result = args[0] === 'local-worker' ? messagesA : [];
          else if (channel === 'maker:get-pending-interactions') result = [];
          else if (channel === 'maker:list-active') result = [];
          else if (channel === 'maker:subscribe') result = { ok: true };
          else if (channel === 'device-link:subscribe') {
            if (Array.isArray(args[0]?.topics)) subscribedTopics.push(...args[0].topics);
            result = { ok: true };
          }
          reply('invoke-result', { ok: true, result });
        });
      };
      if (isCrossAccount) {
        if (crossAccountReleased) setImmediate(() => socket.emit('open'));
        else pendingCrossAccountSockets.push(socket);
      } else {
        if (primaryReleased) setImmediate(() => socket.emit('open'));
        else pendingPrimarySockets.push(socket);
      }
      return socket;
    },
  };
  if (!relayRecoveryModule) {
    globalThis.harmonyPorts = {
      directoryUrl: '/devices',
      relayUrl: 'ws://fixture.invalid',
      request: (...args) => relayRecoveryPorts.request(...args),
      homeDisplayPreferences: (...args) => relayRecoveryPorts.homeDisplayPreferences(...args),
      createSocket: (...args) => relayRecoveryPorts.createSocket(...args),
      saveSession: async () => {},
    };
    relayRecoveryModule = await import(
      'data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64') + '#relay-recovery'
    );
  }
  const { Workspace } = relayRecoveryModule;
  const app = new Workspace(() => {}, true);
  const saved = new Map();
  app.cache = {
    read: async key => saved.get(JSON.stringify(key)),
    write: async (key, value) => saved.set(JSON.stringify(key), value),
    draftTasks: async () => new Set(),
    forget: async () => {},
  };
  app.session = { id: 'owner' };
  app.token = async () => 'test-access-token';
  app.id = 'phone';
  if (customRelay) {
    app.settings.relays.route = {
      name: 'Studio',
      owner: 'owner',
      deviceId: 'phone',
      relayId: 'relay-1',
      ownerPublicKey: 'owner-pub',
      baseUrl: 'http://relay.invalid',
      credential: 'test-relay-credential',
    };
    app.settings.relays.directory = async () => {
      directoryCalls++;
      return { devices: directory.map(row => ({ ...row })) };
    };
    app.settings.relays.connection = () => ({
      getWsUrl: () => 'ws://relay.invalid/api/device-link/ws',
      getToken: async () => 'test-relay-credential',
    });
  }
  const originalReport = app.report.bind(app);
  app.report = error => {
    reported.push(error);
    return originalReport(error);
  };
  const originalOpenDevice = app.openDevice.bind(app);
  app.openDevice = (...args) => {
    openDeviceCalls.push(args);
    return originalOpenDevice(...args);
  };
  const originalEnterTask = app.enterTask.bind(app);
  app.enterTask = (...args) => {
    enterTaskCalls.push(args);
    return originalEnterTask(...args);
  };
  let recoverSettled = Promise.withResolvers();
  const originalRecover = app.recover.bind(app);
  app.recover = () => originalRecover().finally(() => recoverSettled.resolve());
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const sharedPeer = JSON.stringify([shared.sharedTaskId, 'host', null, shared.hostDeviceId]).padEnd(129, '~');
  app.start();
  if (customRelay) {
    app.client.onSeparateCrossAccountStatus?.(status => {
      if (status === 'online') crossAccountOnline.resolve();
    });
  }
  t.after(() => {
    app.client?.stop();
    delete globalThis.harmonyPorts;
  });
  const goCrossAccountOnline = async () => {
    crossAccountReleased = true;
    flushList(pendingCrossAccountSockets);
    if (customRelay) await crossAccountOnline.promise;
    await new Promise(resolve => setImmediate(resolve));
  };
  const goPrimaryOnline = async () => {
    primaryReleased = true;
    flushList(pendingPrimarySockets);
    await recoverSettled.promise;
    await new Promise(resolve => setImmediate(resolve));
  };
  const goOnline = async () => {
    if (customRelay) await goCrossAccountOnline();
    await goPrimaryOnline();
  };
  const disconnect = () => {
    primaryReleased = false;
    crossAccountReleased = false;
    recoverSettled = Promise.withResolvers();
    crossAccountOnline = Promise.withResolvers();
    app.client.stop();
  };
  const reconnect = async () => {
    primaryReleased = true;
    crossAccountReleased = true;
    app.client.start();
    if (customRelay) {
      flushList(pendingCrossAccountSockets);
      await crossAccountOnline.promise;
    }
    flushList(pendingPrimarySockets);
    await recoverSettled.promise;
    await new Promise(resolve => setImmediate(resolve));
  };
  if (startCrossAccountOnline && customRelay) {
    await crossAccountOnline.promise;
    await new Promise(resolve => setImmediate(resolve));
  }
  if (startOnline) {
    await recoverSettled.promise;
    await new Promise(resolve => setImmediate(resolve));
  }
  return {
    app,
    shared,
    sharedPeer,
    goOnline,
    goPrimaryOnline,
    goCrossAccountOnline,
    disconnect,
    reconnect,
    getDirectoryCalls: () => directoryCalls,
    getSharedTaskListCalls: () => sharedTaskListCalls,
    openDeviceCalls,
    enterTaskCalls,
    subscribedTopics,
    reported,
  };
}

test('Harmony custom relay online opens own task link with message focus and shared task link', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const { app, sharedPeer } = await relayRecoveryFixture(t, { customRelay: true, startOnline: true, sharedTasks: [shared] });
  const beforeRevision = app.state.invitationRevision || 0;

  app.external({ taskLink: { host: 'a', task: 'local-worker', message: 'example-message' } });
  await app.openNotification();
  assert.equal(app.state.device, 'a');
  assert.equal(app.state.task, 'local-worker');
  assert.equal(app.state.focusClientId, 'example-message');

  await app.back();
  app.external({ taskLink: { host: sharedPeer, task: 'task-b', message: 'target' } });
  await app.openNotification();
  assert.deepEqual(app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
  assert.equal(app.state.invitationRevision, beforeRevision + 1);
});

test('Harmony custom relay pending task link and shared link before online open target without stalling directoryStatus', async t => {
  const own = await relayRecoveryFixture(t, { customRelay: true, startOnline: false });
  own.app.external({ taskLink: { host: 'a', task: 'local-worker', message: 'example-message' } });
  await own.goOnline();
  assert.equal(own.app.state.device, 'a');
  assert.equal(own.app.state.task, 'local-worker');
  assert.equal(own.app.state.focusClientId, 'example-message');
  assert.equal(own.app.state.directoryStatus, 'ready');
  assert.equal(own.getDirectoryCalls(), 1);
  assert.equal(own.openDeviceCalls.length, 1);
  assert.equal(own.enterTaskCalls.length, 1);

  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const guest = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, sharedTasks: [shared] });
  guest.app.external({ taskLink: { host: guest.sharedPeer, task: 'task-b', message: 'target' } });
  await guest.goOnline();
  assert.deepEqual(guest.app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
  assert.equal(guest.app.state.invitationRevision, 1);
  assert.equal(guest.app.state.directoryStatus, 'ready');
  assert.equal(guest.getDirectoryCalls(), 1);
  assert.equal(guest.app.state.device, '');
  assert.equal(guest.openDeviceCalls.length, 0);
  assert.equal((guest.app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'), true);
});

test('Harmony custom relay ignores pending legacy task push before online and still syncs directory and home', async t => {
  const { app, goOnline, getDirectoryCalls } = await relayRecoveryFixture(t, { customRelay: true, startOnline: false });
  app.external({ target: { owner: 'owner', host: 'a', task: 'local-worker' } });
  await goOnline();
  assert.equal(app.state.task, '');
  assert.equal(app.state.directoryStatus, 'ready');
  assert.equal(getDirectoryCalls(), 1);
  assert.equal(app.state.device, 'a');
  assert.equal((app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'), true);

  app.external({ target: { owner: 'owner', host: 'a', task: 'local-worker' } });
  await app.openNotification();
  assert.equal(app.state.task, '');
  assert.equal(getDirectoryCalls(), 1);
});

test('Harmony official relay pending shared task link before online finishes directory recovery on success and linkTarget error', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const ok = await relayRecoveryFixture(t, { customRelay: false, startOnline: false, sharedTasks: [shared] });
  ok.app.external({ taskLink: { host: ok.sharedPeer, task: 'task-b', message: 'target' } });
  await ok.goOnline();
  assert.deepEqual(ok.app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
  assert.equal(ok.app.state.invitationRevision, 1);
  assert.equal(ok.app.state.directoryStatus, 'ready');
  assert.equal(ok.getDirectoryCalls(), 1);
  assert.equal(ok.app.state.device, '');
  assert.equal(ok.openDeviceCalls.length, 0);
  assert.equal(ok.reported.length, 0);
  assert.equal((ok.app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'), true);

  const failed = await relayRecoveryFixture(t, { customRelay: false, startOnline: false, sharedTasks: [] });
  failed.app.external({ taskLink: { host: failed.sharedPeer, task: 'missing-task', message: 'target' } });
  await failed.goOnline();
  assert.equal(failed.app.guestTarget, undefined);
  assert.equal(failed.app.state.directoryStatus, 'ready');
  assert.equal(failed.getDirectoryCalls(), 1);
  assert.equal(failed.app.state.device, 'a');
  assert.equal((failed.app.state.homeIndex || []).some(row => row.host === 'a' && row.id === 'task-a'), true);
  assert.equal(failed.reported.length, 1);
  assert.equal(failed.reported[0]?.feedbackKey, 'guest_closed');
  assert.ok(failed.app.state.error);
});

test('Harmony official relay task push and chat notification keep single directory read and existing routing', async t => {
  const push = await relayRecoveryFixture(t, { customRelay: false, startOnline: false });
  push.app.external({ target: { owner: 'owner', host: 'a', task: 'local-worker' } });
  await push.goOnline();
  assert.equal(push.app.state.device, 'a');
  assert.equal(push.app.state.task, 'local-worker');
  assert.equal(push.app.state.directoryStatus, 'ready');
  assert.equal(push.getDirectoryCalls(), 1);
  assert.equal(push.openDeviceCalls.length, 1);
  assert.equal(push.enterTaskCalls.length, 1);

  const chat = await relayRecoveryFixture(t, { customRelay: false, startOnline: false });
  const chatTargets = [];
  chat.app.routeChatNotification = async target => {
    chatTargets.push(target);
  };
  chat.app.notification = { owner: 'owner', chatActorId: 'actor-1', conversationId: 'conv-1' };
  await chat.goOnline();
  assert.deepEqual(chat.app.notification, { owner: 'owner', chatActorId: 'actor-1', conversationId: 'conv-1' });
  assert.equal(chat.app.state.directoryStatus, 'ready');
  assert.equal(chat.getDirectoryCalls(), 1);
  assert.equal(chat.app.state.device, 'a');
  await chat.app.openNotification();
  assert.deepEqual(chatTargets, [{ owner: 'owner', chatActorId: 'actor-1', conversationId: 'conv-1' }]);
  assert.equal(chat.getDirectoryCalls(), 1);
});

for (const customRelay of [true, false]) {
  test('Harmony ' + (customRelay ? 'custom' : 'official') + ' relay reconnect with shared link keeps guest target and reattaches open task', async t => {
    const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
    const {
      app,
      sharedPeer,
      disconnect,
      reconnect,
      getDirectoryCalls,
      openDeviceCalls,
      subscribedTopics,
    } = await relayRecoveryFixture(t, { customRelay, startOnline: true, sharedTasks: [shared] });

    await app.openTask('task-a');
    assert.equal(app.state.device, 'a');
    assert.equal(app.state.task, 'task-a');
    assert.equal(app.state.linked, true);
    assert.equal(subscribedTopics.includes('session:task-a'), true);

    subscribedTopics.length = 0;
    const beforeDirectoryCalls = getDirectoryCalls();
    const beforeOpenDeviceCalls = openDeviceCalls.length;
    disconnect();
    assert.equal(app.state.linked, false);

    app.external({ taskLink: { host: sharedPeer, task: 'task-b', message: 'target' } });
    await reconnect();

    assert.deepEqual(app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
    assert.equal(app.state.invitationRevision, 1);
    assert.equal(app.state.device, 'a');
    assert.equal(app.state.task, 'task-a');
    assert.equal(app.state.linked, true);
    assert.equal(app.taskWatch?.subscribed, true);
    assert.equal(subscribedTopics.includes('session:task-a'), true);
    assert.equal(app.state.directoryStatus, 'ready');
    assert.equal(getDirectoryCalls() - beforeDirectoryCalls, 1);
    assert.equal(openDeviceCalls.length, beforeOpenDeviceCalls);
  });
}

test('Harmony custom relay defers shared task link until separate official connection is online without repeating directory read', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const {
    app,
    sharedPeer,
    goPrimaryOnline,
    goCrossAccountOnline,
    getDirectoryCalls,
    getSharedTaskListCalls,
    reported,
  } = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });

  app.external({ taskLink: { host: sharedPeer, task: 'task-b', message: 'target' } });
  await goPrimaryOnline();
  assert.equal(app.state.directoryStatus, 'ready');
  assert.equal(getDirectoryCalls(), 1);
  assert.equal(app.guestTarget, undefined);
  assert.equal(app.state.invitationRevision || 0, 0);
  assert.equal(getSharedTaskListCalls(), 0);
  assert.equal(reported.length, 0);

  await goCrossAccountOnline();
  assert.deepEqual(app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
  assert.equal(app.state.invitationRevision, 1);
  assert.equal(getDirectoryCalls(), 1);
  assert.equal(getSharedTaskListCalls(), 1);
  assert.equal(reported.length, 0);
});

test('Harmony custom relay opens shared task link immediately when official connection comes online first', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const {
    app,
    sharedPeer,
    goPrimaryOnline,
    goCrossAccountOnline,
    getDirectoryCalls,
    reported,
  } = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });

  app.external({ taskLink: { host: sharedPeer, task: 'task-b', message: 'target' } });
  await goCrossAccountOnline();
  await goPrimaryOnline();
  assert.deepEqual(app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message: 'target' });
  assert.equal(app.state.invitationRevision, 1);
  assert.equal(app.state.directoryStatus, 'ready');
  assert.equal(getDirectoryCalls(), 1);
  assert.equal(reported.length, 0);
});

test('Harmony custom relay discards deferred shared link on newer link, user navigation, or account switch', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };

  const replaced = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });
  replaced.app.external({ taskLink: { host: replaced.sharedPeer, task: 'task-b', message: 'old' } });
  await replaced.goPrimaryOnline();
  replaced.app.external({ taskLink: { host: 'a', task: 'local-worker', message: 'example-message' } });
  await replaced.app.openNotification();
  await replaced.goCrossAccountOnline();
  assert.equal(replaced.app.state.task, 'local-worker');
  assert.equal(replaced.app.guestTarget, undefined);
  assert.equal(replaced.app.state.invitationRevision || 0, 0);

  const navigated = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });
  navigated.app.external({ taskLink: { host: navigated.sharedPeer, task: 'task-b', message: 'old' } });
  await navigated.goPrimaryOnline();
  await navigated.app.openTask('task-a');
  await navigated.goCrossAccountOnline();
  assert.equal(navigated.app.state.task, 'task-a');
  assert.equal(navigated.app.guestTarget, undefined);
  assert.equal(navigated.app.state.invitationRevision || 0, 0);

  const switched = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });
  switched.app.external({ taskLink: { host: switched.sharedPeer, task: 'task-b', message: 'old' } });
  await switched.goPrimaryOnline();
  await switched.app.clearAccount(false, true);
  assert.equal(switched.app.deferredSharedLink, undefined);
  assert.equal(switched.app.guestTarget, undefined);
  assert.equal(switched.reported.length, 0);
});

test('Harmony custom relay times out deferred shared link once after 15s and ignores later official online', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };
  const {
    app,
    sharedPeer,
    goPrimaryOnline,
    goCrossAccountOnline,
    reported,
  } = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });

  app.external({ taskLink: { host: sharedPeer, task: 'task-b', message: 'target' } });
  await goPrimaryOnline();
  assert.equal(reported.length, 0);
  assert.equal(app.guestTarget, undefined);

  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reported.length, 1);
  assert.ok(app.state.error);
  assert.equal(app.guestTarget, undefined);

  t.mock.timers.reset();
  app.client.crossAccountConnection().connectNow('test');
  await goCrossAccountOnline();
  assert.equal(app.guestTarget, undefined);
  assert.equal(app.state.invitationRevision || 0, 0);
  assert.equal(reported.length, 1);
});

test('Harmony custom relay hostless links open own tasks immediately and defer missing tasks until official online', async t => {
  const shared = { sharedTaskId: 'share-b', sessionId: 'task-b', ownerAccountId: 'other', hostDeviceId: 'foreign' };

  const local = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });
  local.app.external({ taskLink: { task: 'local-worker', message: 'example-message' } });
  await local.goPrimaryOnline();
  assert.equal(local.app.state.device, 'a');
  assert.equal(local.app.state.task, 'local-worker');
  assert.equal(local.app.state.focusClientId, 'example-message');
  assert.equal(local.app.guestTarget, undefined);
  assert.equal(local.getDirectoryCalls(), 1);
  assert.equal(local.reported.length, 0);

  for (const message of ['target', '']) {
    const remote = await relayRecoveryFixture(t, { customRelay: true, startOnline: false, startCrossAccountOnline: false, sharedTasks: [shared] });
    remote.app.external({ taskLink: { task: 'task-b', message } });
    await remote.goPrimaryOnline();
    assert.equal(remote.app.state.directoryStatus, 'ready');
    assert.equal(remote.getDirectoryCalls(), 1);
    assert.equal(remote.app.guestTarget, undefined);
    assert.equal(remote.reported.length, 0);

    await remote.goCrossAccountOnline();
    assert.deepEqual(remote.app.guestTarget, { id: 'share-b', task: 'task-b', host: 'foreign', message });
    assert.equal(remote.app.state.invitationRevision, 1);
    assert.equal(remote.getDirectoryCalls(), 1);
    assert.equal(remote.reported.length, 0);
  }
});
