import { readFileSync } from 'node:fs';
import { withRemotePluginTaskCreation } from '../../maker-ipc/remotePluginTaskReturn.js';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../mcp-providers.ts', import.meta.url), 'utf8');
const start = source.indexOf('      sendToSession: guardSharedTaskDispatch(');
const callback = source.slice(start, source.indexOf('      botMessaging:', start));
const wired = ts.transpileModule(`return {${callback}}.sendToSession;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture() {
  const record = vi.fn(async (_id: string) => { void _id; });
  const capture = vi.fn(async (_caller: string) => { void _caller; return record; });
  const finish = vi.fn();
  const begin = vi.fn((_child: string) => finish);
  const send = vi.fn(async (_params: unknown, _sessionTool?: true, opened?: (child: string) => void) => {
    opened?.('new-task');
    return { ok: true, wakeKind: 'created', targetSessionId: 'new-task' }; });
  const report = vi.fn();
  const noteRemote = vi.fn(async (_child: string) => {});
  const captureRemote = vi.fn((_caller: string) => noteRemote);
  const dependencies = {
    guardSharedTaskDispatch: (_dispatcherOf: unknown, sendToSession: unknown) => sendToSession,
    tryGetOrcaCollabService: () => ({ sendToSession: send }),
    captureBotCreatedTaskResponsibility: capture,
    beginTeammateTaskCreation: begin,
    reportGroupTaskCreated: report,
    reportGroupTaskResumed: vi.fn(),
    normalizeAutoTitle,
    getDeviceId: () => 'local',
    checkWorktreeBaseRefArg: () => ({ ok: true }),
    randomUUID: () => 'child',
    captureRemotePluginTaskOpener: captureRemote,
    withRemotePluginTaskCreation,
    remoteSessionHandoff: async () => ({ ok: true, wakeKind: 'created', targetTitle: 'Fixture' }),
    movedTaskRejection: () => null,
    withReplyAccessPrompt: <T>(result: T) => result,
    replyAccessReceipt: () => ({}),
  };
  const call = new Function(...Object.keys(dependencies), wired)(...Object.values(dependencies)) as
    (params: { targetSessionId?: string; dispatcherSessionId: string; message: string; workingDir?: string; device?: string }) => Promise<Record<string, unknown>>;
  return { call, record, capture, send, report, captureRemote, noteRemote, begin, finish };
}

it('records only a successful fresh creation, using the original caller and the returned ID', async () => {
  const f = fixture();
  const result = await f.call({ dispatcherSessionId: 'canonical-bot', message: 'Fix\n  login', workingDir: '/other-project' });
  expect(result).toMatchObject({ ok: true, targetSessionId: 'new-task' });
  expect(f.report).toHaveBeenCalledExactlyOnceWith('canonical-bot', {
    taskId: 'new-task', deviceId: null, title: 'Fix login',
  });
  expect(f.capture).toHaveBeenCalledWith('canonical-bot');
  expect(f.begin).toHaveBeenCalledExactlyOnceWith('new-task');
  expect(f.finish).toHaveBeenCalledOnce();
  expect(f.record).toHaveBeenCalledWith('new-task');
  expect(f.send).toHaveBeenCalledOnce();
});

it('binds the actual device-mode creation to the opening turn and the returned qualified task', async () => {
  const f = fixture();
  const result = await f.call({ dispatcherSessionId: 'opener', device: 'peer', message: 'Fixture' });
  expect(result).toMatchObject({ ok: true, targetSessionId: 'peer::child' });
  expect(f.captureRemote).toHaveBeenCalledExactlyOnceWith('opener');
  expect(f.noteRemote).toHaveBeenCalledExactlyOnceWith(result.targetSessionId);
});

it('does not turn a message to an existing task into responsibility', async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce({ ok: true, wakeKind: 'queued', targetSessionId: 'existing' });
  await expect(f.call({ targetSessionId: 'existing', dispatcherSessionId: 'canonical-bot', message: 'A message' }))
    .resolves.toMatchObject({ ok: true, targetSessionId: 'existing' });
  expect(f.report).not.toHaveBeenCalled();
  expect(f.capture).not.toHaveBeenCalled();
  expect(f.record).not.toHaveBeenCalled();
  expect(f.begin).not.toHaveBeenCalled();
});

it('preserves creation success if the relationship write fails, without replaying execution', async () => {
  const f = fixture();
  f.record.mockRejectedValueOnce(new Error('OWNER_SCOPE_CHANGED'));
  expect(await f.call({ dispatcherSessionId: 'canonical-bot', message: 'Work' }))
    .toMatchObject({ ok: true, targetSessionId: 'new-task', responsibilityRecorded: false });
  expect(f.send).toHaveBeenCalledOnce();
});

it('records no relationship when creation fails', async () => {
  const f = fixture();
  f.send.mockResolvedValueOnce({ ok: false, wakeKind: 'created', targetSessionId: 'missing' });
  expect(await f.call({ dispatcherSessionId: 'canonical-bot', message: 'Work' })).toMatchObject({ ok: false });
  expect(f.record).not.toHaveBeenCalled();
});


it.each(['ordinary-caller', 'remote-target', 'worker-target', 'owner-switch', 'verified-remote'])('records only a verified ordinary creation after %s', async reason => {
  const captureSource = readFileSync(new URL('../../maker-ipc/botTaskCreation.ts', import.meta.url), 'utf8');
  const begin = captureSource.indexOf('export async function captureBotCreatedTaskResponsibility');
  const end = captureSource.indexOf('export async function recordBotCollabLeadResponsibility', begin);
  const chunk = captureSource.slice(begin, end).replace('export ', '');
  const js = ts.transpileModule(`${chunk}; return captureBotCreatedTaskResponsibility;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let owner = 'owner-one';
  const save = vi.fn(async () => {});
  const deps = {
    isAppSessionBoundaryPending: () => false,
    activeOwnerScopeKey: () => owner,
    ownerScopedUserDataPath: () => '/synthetic-owner-home',
    resolveBotTaskCreator: async () => reason === 'ordinary-caller' ? null : 'creator',
    readWorkbenchTarget: async () => ({ status: 'active', botLinked: false, remoteHostId: reason === 'remote-target' ? 'remote' : null, orcaRole: reason === 'worker-target' ? 'worker' : null }),
    setTaskResponsibility: save,
    broadcastBotLinkedProjectsChanged: vi.fn(),
    broadcastBotRemoteResourceChanged: vi.fn(),
  };
  const capture = new Function(...Object.keys(deps), js)(...Object.values(deps));
  const recorder = await capture('caller', reason === 'verified-remote' ? { remoteDeviceId: 'device' } : undefined);
  if (reason === 'owner-switch') {
    owner = 'owner-two';
    await expect(recorder('new-task')).rejects.toThrow('OWNER_SCOPE_CHANGED');
  } else if (recorder) await recorder(reason === 'verified-remote' ? 'device::new-task' : 'new-task');
  if (reason === 'verified-remote') expect(save).toHaveBeenCalledWith('/synthetic-owner-home', 'creator', 'device::new-task', true, expect.any(Function), { created: true });
  else expect(save).not.toHaveBeenCalled();
});
