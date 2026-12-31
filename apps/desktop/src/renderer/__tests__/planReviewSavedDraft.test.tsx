// @vitest-environment jsdom

import { useState, type ComponentProps } from 'react';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p data-testid="plan-body">{content}</p>,
}));
vi.mock('@/lib/sessionService', () => ({ get: async () => ({}), update: async () => ({}) }));
type Handler = (event: unknown, params: unknown) => Promise<{ success: boolean }>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => handlers.set(channel, handler) },
}));

import { PlanReviewCards } from '@/components/new-chat/PlanReviewCards';
import { useCCAgentChat } from '@/hooks/useCCAgentChat';
import { makerChatStore, type PlanViewerState } from '@/lib/makerChatStore';
import { MAKER_INVOKE } from '../../main/maker-ipc/channels';
import { registerMakerPlanWriteIpc } from '../../main/maker-ipc/plan-write';
import {
  attachSavedPlans,
  pendingInteractionResolvers as pending,
} from '../../main/maker-ipc/pendingInteractionRegistry';

const ORIGINAL = '# Deploy\n\nRun deploy now.';
const EDIT = '# Deploy\n\nBack up the data before deploying.';
const BUTTON = 'newChat.planReview.toolbar.edit';
let sessionId = '';
let dir: string;
let planPath: string;
const writes: ReturnType<Handler>[] = [];
const resolveInteraction = vi.fn().mockResolvedValue({ accepted: true });
let request: (payload: unknown) => void;

function snapshot(remote: boolean) {
  const items = [...pending.values()].map(({ request, persistId }) => ({ request, persistId }));
  return attachSavedPlans(items, remote);
}

function openWindow() {
  const off = () => () => undefined;
  const known: Record<string, unknown> = {
    onInteractionRequest: (callback: typeof request) => ((request = callback), off()),
    getPendingInteractions: async () => structuredClone(snapshot(false)),
    writePlanFile: (params: unknown) =>
      (writes[writes.length] = handlers.get(MAKER_INVOKE.WRITE_PLAN_FILE)!({}, params)),
    resolveInteraction,
  };
  const maker = new Proxy(known, {
    get: (target, key: string) =>
      key in target ? target[key] : key.startsWith('on') ? off : async () => ({}),
  });
  const bridge = { maker, deviceLink: maker, localDb: { messages: maker }, hostClientMode: false };
  Object.assign(window, { electronAPI: bridge });
  makerChatStore.initGlobalListeners();
  makerChatStore.setSessionRuntime(sessionId, { agentKind: 'claude-code' });
  return { bridge, known };
}
function closeWindow() {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.purgeSession(sessionId);
}

beforeEach(async () => {
  sessionId = crypto.randomUUID();
  dir = await mkdtemp(join(tmpdir(), 'cindy-plan-draft-'));
  planPath = join(dir, 'plan.md');
  await writeFile(planPath, ORIGINAL, 'utf8');
  resolveInteraction.mockClear();
  writes.length = 0;
  registerMakerPlanWriteIpc();
});

afterEach(async () => {
  closeWindow();
  vi.useRealTimers();
  vi.restoreAllMocks();
  pending.clear();
  await rm(dir, { recursive: true, force: true });
});

const onRespond = (...args: [string, boolean, string?]) =>
  makerChatStore.respondToPlanReview(sessionId, ...args);
const onAnnotationsChange: ComponentProps<typeof PlanReviewCards>['onAnnotationsChange'] = (
  ...args
) => makerChatStore.setPlanReviewAnnotations(sessionId, ...args);
function PlanPane() {
  const chat = useCCAgentChat(sessionId, undefined, { streamTextToShell: false });
  const [viewerState, setViewerState] = useState<PlanViewerState>('expanded');
  if (!chat.pendingPlanReview) return null;
  return (
    <PlanReviewCards
      pending={chat.pendingPlanReview}
      onPlanContentChange={chat.updatePlanContent}
      viewerState={viewerState}
      workingDir="/repo"
      lastExpandedState="expanded"
      onStateChange={setViewerState}
      onRespond={onRespond}
      onAnnotationsChange={onAnnotationsChange}
    />
  );
}

async function mount(planFilePath: string | null = planPath, plan = ORIGINAL) {
  const window_ = openWindow();
  render(<PlanPane />);
  const payload = { kind: 'plan_review', requestId: 'review', plan, planFilePath };
  pending.set('review', { kind: 'plan_review', sessionId, request: payload } as never);
  act(() => request({ sessionId, request: payload, persistId: 'message-review' }));
  await screen.findByTestId('plan-body');
  return window_;
}

async function reopen() {
  closeWindow();
  openWindow();
  render(<PlanPane />);
  await act(() => makerChatStore.reconcilePendingInteractions(sessionId));
}

const approve = () => screen.getByRole<HTMLButtonElement>('button', { name: /\.approve$/ });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const allow = (editedPlan: string) => ({ kind: 'plan_review', behavior: 'allow', editedPlan });
async function editor() {
  if (!screen.queryByRole('textbox', { name: BUTTON })) click(BUTTON);
  return screen.findByRole('textbox', { name: BUTTON });
}
const type = async (value: string) => fireEvent.change(await editor(), { target: { value } });
async function typeAndSave(value: string) {
  await type(value);
  await waitFor(() => expect(pending.get('review')?.planDraft).toBe(value), { timeout: 3000 });
}

it.each([
  ['a plan file', () => planPath, true, EDIT],
  ['no plan file', () => null, true, ORIGINAL],
  ['a plan file that cannot be written', () => join(dir, 'missing', 'plan.md'), false, ORIGINAL],
])('reopens with the edit and approves it: %s', async (_case, path, saved, onDisk) => {
  await mount(path());
  await typeAndSave(EDIT);
  expect((await Promise.all(writes)).map((result) => result.success)).toEqual([saved]);
  await reopen();
  expect(screen.getByTestId('plan-body').textContent).toBe(EDIT);
  expect(await readFile(planPath, 'utf8')).toBe(onDisk);
  await act(async () => void fireEvent.click(approve()));
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith('review', allow(EDIT));
});

it('refuses to approve a plan cleared to whitespace, also after reopening', async () => {
  const blank = '  \n';
  await mount();
  const respond = vi.spyOn(makerChatStore, 'respondToPlanReview');
  const expectBlocked = async () => {
    expect(approve().disabled).toBe(true);
    await act(async () => void fireEvent.keyDown(window, { key: 'Enter' }));
    expect(respond).not.toHaveBeenCalled();
    act(() => makerChatStore.respondToPlanReview(sessionId, 'review', true));
    expect(resolveInteraction).not.toHaveBeenCalled();
    respond.mockClear();
  };
  await typeAndSave(blank);
  click('newChat.planReview.toolbar.exitEdit');
  await expectBlocked();
  await reopen();
  expect(screen.getByTestId('plan-body').textContent).toBe(blank);
  await expectBlocked();
  await type(EDIT);
  expect(approve().disabled).toBe(false);
  await type('');
  act(() => makerChatStore.respondToPlanReview(sessionId, 'review', false, 'Try again'));
  expect(resolveInteraction).toHaveBeenCalledOnce();
});

it('does not block a plan that arrived blank', async () => {
  await mount(planPath, '  \n');
  await act(async () => void fireEvent.click(approve()));
  expect(resolveInteraction).toHaveBeenCalledExactlyOnceWith('review', allow('  \n'));
});

it('saves a draft only for the pending plan of that task, and shows it to no other device', async () => {
  await mount();
  const save = (extra: object) =>
    handlers.get(MAKER_INVOKE.WRITE_PLAN_FILE)!(
      {},
      { sessionId, requestId: 'review', planFilePath: '', content: EDIT, ...extra },
    );
  await save({ sessionId: 'other-task' });
  await save({ requestId: 'older-review' });
  expect(pending.get('review')?.planDraft).toBeUndefined();
  await save({});
  expect(snapshot(false)).toEqual([expect.objectContaining({ savedPlan: EDIT })]);
  expect(JSON.stringify(snapshot(true))).not.toContain('Back up');
});

it.each([
  ['the background service', true, true],
  ['the web client', () => undefined, true],
  ['a detached sidebar window', false, false],
])('asks for no write of a file-less plan from %s', async (_window, hostClientMode, canWrite) => {
  const { bridge, known } = await mount(null);
  const write = vi.fn(async () => ({ success: true }));
  Object.assign(bridge, { hostClientMode });
  known.writePlanFile = canWrite ? write : undefined;
  const box = await editor();
  vi.useFakeTimers();
  fireEvent.change(box, { target: { value: EDIT } });
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(write).not.toHaveBeenCalled();
});
