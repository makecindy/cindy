// @vitest-environment jsdom

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { act, cleanup, render } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => process.env.HOME || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const panel = vi.hoisted(() => ({ messages: [] as unknown[] }));
vi.mock('@/lib/makerTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/makerTransport')>(),
  getSessionFor: vi.fn(async () => ({ agentKind: 'cc', remoteHostId: null, sdkSessionId: null })),
  listMessagesFor: vi.fn(async () => structuredClone(panel.messages)),
  listSessionBackgroundTasksFor: vi.fn(async () => ({ tasks: [], pendingContinuations: 0 })),
}));

import { AgentTaskCard } from '@/components/chat/AgentTaskCard';
import { BackgroundTasksBody } from '@/features/right-sidebar/plugins/background-tasks/BackgroundTasksBody';
import { makerChatStore } from '@/lib/makerChatStore';
import { commitActiveAppSession } from '../../main/appSessionState';
import {
  readWorkflowProgressForTask,
  type BackgroundTaskReadSources,
} from '../../main/maker-ipc/backgroundTaskReadsCore';
import {
  accountDirectory,
  accountOwnerPrefix,
  readBoundClaudeConfigDir,
  writeAccountBindings,
} from '../../main/subscription-accounts/store';
import { configureUserDataDir, getUserDataDir } from '../../main/userDataPath';

const originalUserData = getUserDataDir();
let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wf-account-'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  vi.stubEnv('USERPROFILE', path.join(root, 'home'));
  configureUserDataDir(path.join(root, 'user-data'));
  commitActiveAppSession('local', null, true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  configureUserDataDir(originalUserData);
  fs.rmSync(root, { recursive: true, force: true });
});

async function prepareWorkflow(account: 'default' | 'secondary', fileStatus: string) {
  expect(os.homedir()).toBe(path.join(root, 'home'));
  const sessionId = `session-${path.basename(root)}`;
  const sdkSessionId = `sdk-${account}-${fileStatus}`;
  const taskId = `wf_${account}_${fileStatus}`;
  const workingDir = path.join(root, 'work');
  const accountId = account === 'default'
    ? 'default'
    : `cindy-${accountOwnerPrefix()}-12345678-1234-4123-8123-123456789abc`;
  await writeAccountBindings([`native:${sdkSessionId}`], 'anthropic', accountId);
  const configDir = accountDirectory('anthropic', accountId);
  expect(readBoundClaudeConfigDir(sdkSessionId)).toBe(account === 'default' ? undefined : configDir);

  const workflowsDir = path.join(
    configDir, 'projects', workingDir.replace(/[^a-zA-Z0-9]/g, '-'), sdkSessionId, 'workflows',
  );
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(
    path.join(workflowsDir, 'wf_1.json'),
    JSON.stringify({ runId: 'wf_1', taskId, status: fileStatus }),
  );

  const sources: BackgroundTaskReadSources = {
    findActiveSession: () => undefined,
    getLiveSession: () => undefined,
    readSessionRow: async () => ({ workingDir, sdkSessionId, remoteHostId: null }),
    homeDir: () => os.homedir(),
  };
  const getWorkflowProgress = vi.fn((session: string, task: string) =>
    readWorkflowProgressForTask(sources, session, task));
  vi.stubGlobal('electronAPI', {
    maker: { getWorkflowProgress, getPendingInteractions: async () => [] }, deviceLink: {}, localDb: {},
  });
  return { sessionId, taskId, getWorkflowProgress, result: `Workflow launched in background. Task ID: ${taskId}` };
}

async function restoreWorkflowCard(account: 'default' | 'secondary', fileStatus: string) {
  const { sessionId, taskId, getWorkflowProgress, result } = await prepareWorkflow(account, fileStatus);
  const { container } = render(React.createElement(AgentTaskCard, {
    sessionId,
    toolCall: {
      clientId: `tool-${sessionId}`,
      role: 'tool_use',
      content: '',
      toolUseId: `use-${sessionId}`,
      toolName: 'Workflow',
      toolInput: {},
    },
    result,
  }));
  expect(getWorkflowProgress).toHaveBeenCalledWith(sessionId, taskId);
  await act(async () => { await getWorkflowProgress.mock.results[0]?.value; });
  return container;
}

async function restoreWorkflowPanel(account: 'default' | 'secondary', fileStatus: string) {
  const { sessionId, taskId, getWorkflowProgress, result } = await prepareWorkflow(account, fileStatus);
  const toolUseId = `use-${sessionId}`;
  panel.messages = [
    { id: 'call', clientId: 'call', sessionId, role: 'tool_use', toolUseId, createdAt: '2026-12-07T03:00:00.000Z',
      content: { toolName: 'Workflow', toolUseId, input: {} } },
    { id: 'result', clientId: 'result', sessionId, role: 'tool_result', toolUseId, createdAt: '2026-12-07T03:00:01.000Z',
      content: result },
  ];
  const ctx = { sessionId, patchState: vi.fn() } as unknown as React.ComponentProps<typeof BackgroundTasksBody>['ctx'];
  const { container } = render(React.createElement(BackgroundTasksBody, { state: {}, ctx, active: true, shellVisible: true }));
  try {
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(getWorkflowProgress).toHaveBeenCalledWith(sessionId, taskId);
    });
    await act(async () => { await getWorkflowProgress.mock.results[0]?.value; });
    return container.textContent;
  } finally {
    cleanup();
    makerChatStore.purgeSession(sessionId);
  }
}

const recordedOutcomes = [
  ['default', 'failed', 'failed'],
  ['default', 'killed', 'stopped'],
  ['secondary', 'failed', 'failed'],
  ['secondary', 'killed', 'stopped'],
] as const;

describe('workflow history after restart', () => {
  it.each(recordedOutcomes)('shows the %s account workflow recorded as %s as %s', async (account, fileStatus, shown) => {
    const container = await restoreWorkflowCard(account, fileStatus);
    expect(container.textContent).toContain(`chat.agentTask.status.${shown}`);
    expect(container.textContent).not.toContain('chat.agentTask.status.completed');
  });

  it.each(recordedOutcomes)('lists the %s account workflow recorded as %s as %s in the background task panel', async (account, fileStatus, shown) => {
    const text = await restoreWorkflowPanel(account, fileStatus);
    expect(text).toContain(`chat.agentTask.status.${shown}`);
    expect(text).not.toContain('chat.agentTask.status.completed');
  });
});
