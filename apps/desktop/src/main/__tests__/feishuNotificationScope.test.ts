import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import type { FeishuIM } from '@cindy/im';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<void>>(),
  desktop: vi.fn(),
  mobile: vi.fn(() => true),
  mobileGeneration: 0,
}));

vi.mock('electron', () => ({
  app: { isPackaged: true },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<void>) => {
      mocks.handlers.set(channel, handler);
    },
  },
  Notification: Object.assign(class extends EventEmitter {
    constructor(options: unknown) { super(); mocks.desktop(options); }
    show() { this.emit('close'); }
    close() {}
  }, { isSupported: () => true }),
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ isEmpty: () => true }),
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../deepLink', () => ({
  getDeepLinkMainWindow: () => null, openMainWindowChatMessage: vi.fn(), openMainWindowSession: vi.fn(),
}));
vi.mock('../agent-island/companionIdentity', () => ({ companionAvatarThumbnail: async () => undefined }));
vi.mock('../appBadgeService', () => ({ markSessionNeedsAttention: vi.fn() }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../localDb/sessionFlagRegistry', () => ({ isSessionNotificationsMutedSync: () => false }));
vi.mock('../projectNotificationMuteStore', () => ({ isSessionProjectMutedSync: () => false }));
vi.mock('../localDb/sessionDispatchSnapshot', () => ({ getSessionRowSnapshot: async () => ({}) }));
vi.mock('../messagePersistBroadcaster.desktop', () => ({ drainPersistQueue: async () => undefined }));
vi.mock('../device-link', () => ({
  getMobileNotifyGeneration: () => mocks.mobileGeneration,
  sendMobileSessionNotify: mocks.mobile,
}));

import { commitVolatileAppSession, ownerScopedUserDataPath } from '../appSessionState';
import { writePersonalChannelChoice } from '../im/shared/personalChannelStore';
import type { DbClient } from '../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../localDb/client/current';
import { botProfiles, botSessionLinks, messages, sessions } from '../localDb/schema';
import { setSessionOpeningModelAdmission } from '../localDb/sessionOpening';
import { captureBotCreatedTaskResponsibility } from '../maker-ipc/botTaskCreation';
import { setTaskResponsibility } from '../maker-ipc/botTaskResponsibility';
import { createDedicatedScheduleSessionProvisioner } from '../maker-ipc/dedicatedScheduleSession';
import { initNotificationService } from '../notificationService';
import { DesktopNotifier } from '../scheduler-host/notifier.desktop';
import { configureUserDataDir } from '../userDataPath';

const KINDS = ['done', 'error', 'needs-reply'] as const;
const OWNER = 'ou_fixture_owner';

let root: string;
let sqlite: Database.Database;
let client: DbClient;
let sendText: ReturnType<typeof vi.fn>;
let sendMarkdownText: ReturnType<typeof vi.fn>;
let feishuIm: FeishuIM;

const bindTo = (companionBotId: string | null) => writePersonalChannelChoice('feishu', { companionBotId });
const homeOf = (botId: string) => path.join(ownerScopedUserDataPath(), 'bots', botId, 'workspace');
const feishuSends = () => [...sendText.mock.calls, ...sendMarkdownText.mock.calls];

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise<void>(resolve => setImmediate(resolve));
}

async function createDedicatedTask(sourceSessionId: string): Promise<string> {
  const projectDir = path.join(root, 'project');
  drizzle(sqlite).update(sessions).set({ agentKind: 'cc', model: 'fixture-model', workingDir: projectDir })
    .where(eq(sessions.id, sourceSessionId)).run();
  setSessionOpeningModelAdmission(async body => ({ ...body, model: 'fixture-model', effort: '' }));
  let recorded: Promise<void> | undefined;
  const unused = async (): Promise<never> => { throw new Error('unexpected worktree access'); };
  const task = await createDedicatedScheduleSessionProvisioner({
    captureOwner: () => () => {},
    captureBotCreation: async (id) => {
      const record = await captureBotCreatedTaskResponsibility(id);
      return record && (sessionId => (recorded = record(sessionId)));
    },
    resolveSessionProject: async () => ({ ok: true, projectDir }),
    worktree: {
      getForSession: () => null, listAll: () => [], detectCwd: unused, suggestName: unused,
      listBranches: unused, resolveCommit: unused, createWorktree: unused,
    },
    discardWorktree: async () => {},
    broadcastCreated: () => {},
    createId: () => 'dedicated',
  })({ sourceSessionId, title: 'Fixture automation', useWorktree: false });
  task.commit?.();
  await recorded;
  return task.sessionId;
}

const assignTask = (botId: string, sessionId: string, responsible: boolean, created?: boolean) =>
  setTaskResponsibility(ownerScopedUserDataPath(), botId, sessionId, responsible, () => {}, { created });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'cindy-feishu-scope-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'fixture-account-1', true);
  mocks.mobileGeneration += 1;
  mocks.desktop.mockClear();
  mocks.mobile.mockClear();

  sqlite = new Database(':memory:');
  for (const table of [sessions, messages, botProfiles, botSessionLinks]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(`CREATE TABLE "${name}" (${columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')})`);
  }
  const db = drizzle(sqlite);
  client = { drizzle: db } as unknown as DbClient;
  setCurrentDbClient(client, 'fixture-account-1');
  const stamp = { createdAt: 1, updatedAt: 1 };
  db.insert(botProfiles).values([
    { id: 'bot-a', displayName: 'Companion A', ...stamp },
    { id: 'bot-b', displayName: 'Companion B', ...stamp },
  ]).run();
  db.insert(sessions).values([
    { id: 'a-main', source: 'bot', ...stamp },
    { id: 'a-task', source: 'desktop', workingDir: path.join(root, 'project'), ...stamp },
    { id: 'in-a-home', source: 'desktop', workingDir: homeOf('bot-a'), ...stamp },
    { id: 'b-main', source: 'bot', ...stamp },
    { id: 'a-former', source: 'bot', ...stamp },
    { id: 'a-history', source: 'bot', ...stamp },
    { id: 'a-deleted', source: 'bot', status: 'deleted', ...stamp },
    { id: 'plain', source: 'desktop', workingDir: path.join(root, 'project'), ...stamp },
    { id: 'a-ssh', source: 'desktop', remoteHostId: 'fixture-host', ...stamp },
  ]).run();
  db.insert(botSessionLinks).values([
    { id: 'l1', botId: 'bot-a', sessionId: 'a-main', role: 'canonical', createdAt: 1 },
    { id: 'l2', botId: 'bot-a', sessionId: 'a-task', role: 'collab', createdAt: 1 },
    { id: 'l3', botId: 'bot-b', sessionId: 'b-main', role: 'canonical', createdAt: 1 },
    { id: 'l4', botId: 'bot-a', sessionId: 'a-ssh', role: 'collab', createdAt: 1 },
    { id: 'l5', botId: 'bot-a', sessionId: 'a-former', role: 'history', createdAt: 1, archivedAt: 2 },
    { id: 'l6', botId: 'bot-a', sessionId: 'a-deleted', role: 'thread', createdAt: 1 },
    { id: 'l7', botId: 'bot-a', sessionId: 'a-history', role: 'history', createdAt: 1 },
  ]).run();

  sendText = vi.fn(async () => ({ messageId: 'fixture-text' }));
  sendMarkdownText = vi.fn(async () => ({ messageId: 'fixture-markdown' }));
  feishuIm = { getOwnerOpenId: () => OWNER, sendText, sendMarkdownText } as unknown as FeishuIM;
});

afterEach(() => {
  clearCurrentDbClient(client);
  sqlite.close();
  rmSync(root, { recursive: true, force: true });
});

describe('session notifications on the personal Feishu bot', () => {
  beforeEach(() => initNotificationService({ getWindow: () => null, feishuIm }));

  const start = (sessionId: string, kind: (typeof KINDS)[number], extra: Record<string, unknown> = {}) =>
    mocks.handlers.get('notification:show-session-event')!({}, {
      sessionId, kind, title: 'Companion A', channels: { desktop: true, feishu: true, mobile: true }, ...extra,
    });
  const notify = async (...args: Parameters<typeof start>) => {
    await start(...args);
    await settle();
  };

  describe.each(KINDS)('%s', (kind) => {
    it.each(['a-main', 'a-task'])('delivers %s to the companion that owns it', async (sessionId) => {
      bindTo('bot-a');
      await notify(sessionId, kind);
      expect(feishuSends()).toHaveLength(1);
    });

    it('delivers a task its companion created and still looks after', async () => {
      const sessionId = await createDedicatedTask('a-main');
      bindTo('bot-b');
      await notify(sessionId, kind);
      expect(feishuSends()).toEqual([]);
      bindTo('bot-a');
      await start(sessionId, kind);
      await vi.waitFor(() => expect(feishuSends()).toHaveLength(1));
    });

    it.each(['b-main', 'plain', 'in-a-home', 'a-former', 'a-history', 'a-deleted', 'a-ssh', 'missing'])(
      'withholds %s from another companion and keeps desktop and phone alerts', async (sessionId) => {
        bindTo('bot-a');
        await notify(sessionId, kind, { teammateBotId: 'bot-a', botId: 'bot-a' });
        expect(feishuSends()).toEqual([]);
        expect(mocks.desktop).toHaveBeenCalledOnce();
        expect(mocks.mobile).toHaveBeenCalledOnce();
      });

    it('withholds a task on another device even when its id matches a local companion task', async () => {
      bindTo('bot-a');
      await notify('a-main', kind, { remoteDeviceId: 'fixture-device', markAttention: false });
      expect(feishuSends()).toEqual([]);
      expect(mocks.desktop).toHaveBeenCalledOnce();
      expect(mocks.mobile).toHaveBeenCalledOnce();
    });

    it.each(['a-main', 'b-main', 'plain', 'missing'])('keeps sending %s while no companion is bound', async (sessionId) => {
      await notify(sessionId, kind);
      expect(feishuSends()).toHaveLength(1);
    });

    it('keeps sending tasks from another device while no companion is bound', async () => {
      await notify('remote-task', kind, { remoteDeviceId: 'fixture-device', markAttention: false });
      expect(feishuSends()).toHaveLength(1);
    });

    it('withholds the alert when ownership cannot be read', async () => {
      bindTo('bot-a');
      sqlite.exec('DROP TABLE bot_session_links');
      await notify('a-main', kind);
      expect(feishuSends()).toEqual([]);
    });

    it.each([
      ['bot-a', 'bot-b'],
      ['bot-b', 'bot-a'],
      ['bot-a', null],
      [null, 'bot-a'],
    ])('withholds the alert when the bot moves from %s to %s before sending', async (before, after) => {
      bindTo(before);
      const pending = start('a-main', kind);
      bindTo(after);
      await pending;
      await settle();
      expect(feishuSends()).toEqual([]);
    });

    it.each([null, 'bot-a'])('withholds the alert when the account changes before sending (bound to %s)', async (botId) => {
      bindTo(botId);
      const pending = start('a-main', kind);
      commitVolatileAppSession('cloud', 'fixture-account-2');
      await pending;
      await settle();
      expect(feishuSends()).toEqual([]);
    });
  });

  it.each([
    '{',
    '[]',
    JSON.stringify({ version: 1, channels: [] }),
    JSON.stringify({ version: 1, channels: { feishu: 'bot-a' } }),
    JSON.stringify({ version: 1, channels: { feishu: { companionBotId: '../bot-a' } } }),
    JSON.stringify({ version: 1, channels: { feishu: { companionBotId: 7 } } }),
  ])('withholds the alert when the saved binding is unusable: %s', async (stored) => {
    bindTo('bot-a');
    writeFileSync(ownerScopedUserDataPath('im-personal-channels.json'), stored);
    await notify('a-main', 'error');
    expect(feishuSends()).toEqual([]);
    expect(mocks.desktop).toHaveBeenCalledOnce();
  });

  it.each([
    ['bot-a', [[OWNER, 'Companion A\nFixture answer']]],
    ['bot-b', []],
  ] as const)('shows a companion reply preview only on its own bot (%s)', async (botId, expected) => {
    const db = drizzle(sqlite);
    db.insert(sessions).values({
      id: 'a-reply', source: 'bot', createdAt: 1, updatedAt: 1, activeTurnStartedAt: 100, lastTurnEndedAt: 200,
    }).run();
    db.update(botSessionLinks).set({ sessionId: 'a-reply' }).where(eq(botSessionLinks.id, 'l1')).run();
    db.insert(messages).values({
      id: 'reply', clientId: 'reply', sessionId: 'a-reply', role: 'assistant', createdAt: 150,
      content: JSON.stringify('Fixture answer'),
      agentMeta: JSON.stringify({ turnCompleted: true, assistantPhase: 'final_answer' }),
    }).run();
    bindTo(botId);
    await notify('a-reply', 'done');
    expect(feishuSends()).toEqual(expected);
  });
});

describe('automation notifications on the personal Feishu bot', () => {
  const sendSession = vi.fn(async () => undefined);
  const publishMarkdown = vi.fn(async () => undefined);
  const shouldSend = vi.fn(async () => true);
  beforeEach(() => {
    sendSession.mockClear();
    publishMarkdown.mockClear();
    shouldSend.mockReset().mockResolvedValue(true);
  });

  const automationSends = () => [...sendSession.mock.calls, ...feishuSends()];
  const notify = (schedule: Partial<Schedule>, run: Partial<ScheduleRun>) => new DesktopNotifier({
    getMainWindow: () => null,
    feishuIm,
    logger: { warn: vi.fn() },
    sendFeishuSessionNotification: sendSession,
    shouldSendFeishuOwnerNotification: shouldSend,
    shouldNotifyDesktop: () => true,
    isRunAlertShownElsewhere: () => false,
    wecomGroupPublisher: { publishMarkdown },
  }).notify(
    { id: 'schedule', name: 'Companion A', notify: { desktop: true, feishu: true, wecomGroup: true }, ...schedule } as Schedule,
    { id: 'run', scheduleId: 'schedule', firedAt: 1, finishedAt: 2, status: 'success', ...run } as ScheduleRun,
  );

  describe.each(['success', 'failed'] as const)('%s', (status) => {
    it.each([
      ['a run in its main task', 'a-main'],
      ['a main-task run that never started', undefined],
    ] as const)('delivers %s', async (_name, sessionId) => {
      bindTo('bot-a');
      await notify({ targetSessionId: 'a-main' }, { status, sessionId });
      expect(automationSends()).toHaveLength(1);
    });

    it.each([
      ['another companion', () => ({ targetSessionId: 'b-main' }), 'b-main'],
      ['an ordinary task', () => ({ targetSessionId: 'plain' }), 'plain'],
      ['a fresh run that only shares its folder', () => ({ workingDir: homeOf('bot-a') }), 'in-a-home'],
      ['a run without any task', () => ({ workingDir: homeOf('bot-a') }), undefined],
      ['a deleted task', () => ({ targetSessionId: 'missing' }), undefined],
      ['another companion reporting this companion task', () => ({ targetSessionId: 'b-main' }), 'a-main'],
      ['an unowned script naming this companion task', () => ({ workingDir: homeOf('bot-a') }), 'a-main'],
      ['a run that ended in another companion task', () => ({ targetSessionId: 'a-main' }), 'b-main'],
      ['a group target naming this companion', () => ({
        targetSessionId: 'b-main', groupDelivery: { groupId: 'group', botId: 'bot-a' },
      }), 'b-main'],
    ] as const)('withholds %s and keeps the other channels', async (_name, schedule, sessionId) => {
      bindTo('bot-a');
      await notify(schedule() as Partial<Schedule>, { status, sessionId });
      expect(automationSends()).toEqual([]);
      expect(mocks.desktop).toHaveBeenCalledOnce();
      expect(mocks.mobile).toHaveBeenCalledTimes(sessionId ? 1 : 0);
      expect(publishMarkdown).toHaveBeenCalledOnce();
    });

    it.each([
      ['another companion', { targetSessionId: 'b-main' }, 'b-main'],
      ['an unowned run', {}, undefined],
    ] as const)('keeps sending %s while no companion is bound', async (_name, schedule, sessionId) => {
      await notify(schedule, { status, sessionId });
      expect(automationSends()).toHaveLength(1);
    });
  });

  it('withholds the alert when ownership cannot be read', async () => {
    bindTo('bot-a');
    sqlite.exec('DROP TABLE bot_session_links');
    await notify({ targetSessionId: 'a-main' }, { sessionId: 'a-main' });
    expect(automationSends()).toEqual([]);
  });

  it.each([
    ['the bot moves to another companion', 'bot-a', () => { bindTo('bot-b'); }],
    ['the bot gets its first companion', null, () => { bindTo('bot-a'); }],
    ['the bot loses its companion', 'bot-a', () => { bindTo(null); }],
    ['the task leaves the companion', 'bot-a', () => {
      drizzle(sqlite).update(botSessionLinks).set({ archivedAt: 2 }).where(eq(botSessionLinks.sessionId, 'a-main')).run();
    }],
    ['the account changes', null, () => { commitVolatileAppSession('cloud', 'fixture-account-2'); }],
  ] as const)('withholds the alert when %s while routing is resolved', async (_name, before, change) => {
    bindTo(before);
    shouldSend.mockImplementationOnce(async () => { change(); return true; });
    await notify({ targetSessionId: 'a-main' }, { sessionId: 'a-main' });
    expect(automationSends()).toEqual([]);
  });

  describe('dedicated tasks created by a companion', () => {
    let taskId: string;
    beforeEach(async () => {
      taskId = await createDedicatedTask('a-main');
      bindTo('bot-a');
    });

    const updateTask = (change: Partial<typeof sessions.$inferInsert>) =>
      drizzle(sqlite).update(sessions).set(change).where(eq(sessions.id, taskId)).run();
    const linkTask = (link: Pick<typeof botSessionLinks.$inferInsert, 'botId' | 'role' | 'archivedAt'>) =>
      drizzle(sqlite).insert(botSessionLinks).values({ id: 'dedicated-link', sessionId: taskId, createdAt: 1, ...link }).run();
    const recordsFile = () => ownerScopedUserDataPath('bots', 'bot-a', 'task-responsibility.v1.json');

    it.each([
      ['success', true], ['failed', true], ['failed', false],
    ] as const)('delivers a %s run (task opened: %s)', async (status, opened) => {
      await notify({ targetSessionId: taskId }, { status, sessionId: opened ? taskId : undefined });
      expect(automationSends()).toHaveLength(1);
    });

    it.each(['success', 'failed'] as const)('withholds a %s run from another companion', async (status) => {
      bindTo('bot-b');
      await notify({ targetSessionId: taskId }, { status, sessionId: taskId });
      expect(automationSends()).toEqual([]);
      expect(mocks.desktop).toHaveBeenCalledOnce();
      expect(mocks.mobile).toHaveBeenCalledOnce();
    });

    it.each([
      ['the run moved to an ordinary task', () => taskId, () => 'plain'],
      ['the run moved to another companion', () => taskId, () => 'b-main'],
      ['an ordinary target names it as the run', () => 'plain', () => taskId],
      ['another companion names it as the run', () => 'b-main', () => taskId],
      ['a script without a target names it as the run', () => undefined, () => taskId],
    ])('withholds the alert when %s', async (_name, target, run) => {
      await notify({ targetSessionId: target() }, { sessionId: run() });
      expect(automationSends()).toEqual([]);
    });

    it.each([
      ['the companion stops looking after it', () => assignTask('bot-a', taskId, false)],
      ['its creation record is missing', () => rmSync(recordsFile())],
      ['its record only says it was assigned', async () => {
        rmSync(recordsFile());
        await assignTask('bot-a', taskId, true);
      }],
      ['its creation record is damaged', () => writeFileSync(recordsFile(), '{')],
      ['it now runs as another companion', () => linkTask({ botId: 'bot-b', role: 'collab' })],
      ['its companion link was archived', () => linkTask({ botId: 'bot-a', role: 'thread', archivedAt: 2 })],
      ['its companion link is only history', () => linkTask({ botId: 'bot-a', role: 'history' })],
      ['it was deleted', () => updateTask({ status: 'deleted' })],
      ['it moved to a remote host', () => updateTask({ remoteHostId: 'fixture-host' })],
      ['it became a worker', () => updateTask({ orcaRole: 'worker' })],
      ['it works for a lead on another device', () => updateTask({ orcaRemoteLead: 'fixture-lead' })],
      ['its origin is missing', () => updateTask({ createdBySession: null })],
      ['its companion is paused', () =>
        drizzle(sqlite).update(botProfiles).set({ status: 'paused' }).where(eq(botProfiles.id, 'bot-a')).run()],
    ] as const)('withholds the alert when %s', async (_name, change) => {
      await change();
      await notify({ targetSessionId: taskId }, { sessionId: taskId });
      expect(automationSends()).toEqual([]);
    });

    it.each([
      ['the companion stops looking after it', () => assignTask('bot-a', taskId, false)],
      ['the bot moves to another companion', async () => { bindTo('bot-b'); }],
      ['the account changes', async () => { commitVolatileAppSession('cloud', 'fixture-account-2'); }],
    ] as const)('withholds the alert when %s while routing is resolved', async (_name, change) => {
      shouldSend.mockImplementationOnce(async () => { await change(); return true; });
      await notify({ targetSessionId: taskId }, { sessionId: taskId });
      expect(automationSends()).toEqual([]);
    });

    describe('changes while the creation record is being read', () => {
      const duringRecordRead = (change: () => unknown) => {
        const file = recordsFile();
        const readFile = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<string>;
        const changed = vi.fn(change);
        const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (...args: unknown[]) => {
          const content = await readFile(...args);
          if (args[0] === file) changed();
          return content;
        }) as unknown as typeof fs.readFile);
        onTestFinished(() => spy.mockRestore());
        return changed;
      };
      const updateMainLink = (change: Partial<typeof botSessionLinks.$inferInsert>) =>
        drizzle(sqlite).update(botSessionLinks).set(change).where(eq(botSessionLinks.sessionId, 'a-main')).run();

      it.each([
        ['it joins another companion', () => taskId, () => linkTask({ botId: 'bot-b', role: 'collab' })],
        ['it is archived', () => taskId, () => updateTask({ status: 'archived' })],
        ['its origin is cleared', () => taskId, () => updateTask({ createdBySession: null })],
        ['the linked target is archived from its companion', () => 'a-main', () => updateMainLink({ archivedAt: 2 })],
        ['the linked target moves to another companion', () => 'a-main', () => updateMainLink({ botId: 'bot-b' })],
      ])('withholds the alert when %s', async (_name, target, change) => {
        const changed = duringRecordRead(change);
        await notify({ targetSessionId: target() }, { sessionId: taskId });
        expect(changed).toHaveBeenCalledOnce();
        expect(automationSends()).toEqual([]);
      });

      it.each([
        ['nothing changes', () => {}],
        ['it joins its own companion', () => linkTask({ botId: 'bot-a', role: 'collab' })],
      ])('delivers an alert with a linked target when %s', async (_name, change) => {
        const changed = duringRecordRead(change);
        await notify({ targetSessionId: 'a-main' }, { sessionId: taskId });
        expect(changed).toHaveBeenCalledOnce();
        expect(automationSends()).toHaveLength(1);
      });
    });
  });

  it('withholds a task created by another companion even when both have recorded it', async () => {
    const taskId = await createDedicatedTask('b-main');
    await assignTask('bot-a', taskId, true, true);
    bindTo('bot-a');
    await notify({ targetSessionId: taskId }, { sessionId: taskId });
    expect(automationSends()).toEqual([]);
  });

  it.each([undefined, true])('withholds a user task the companion only looks after (marked created: %s)', async (created) => {
    await assignTask('bot-a', 'plain', true, created);
    bindTo('bot-a');
    await notify({ targetSessionId: 'plain' }, { sessionId: 'plain' });
    expect(automationSends()).toEqual([]);
  });
});
