// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOT_GROUP_MESSAGE_MAX_CHARS } from '@cindy/maker-shared/botGroupChat';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import GroupContextDialog from '../GroupContextDialog';
import { continueGroupContext } from '../continueGroupContext';

const mocks = vi.hoisted(() => ({
  group: { id: 'group', name: 'Design', serverBacked: true, members: [{ status: 'active' }], archived: false },
  enqueue: vi.fn(),
  append: vi.fn(),
  flush: vi.fn(),
  occupied: vi.fn(),
  hydrate: vi.fn(() => Promise.resolve()),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: mocks.error } }));
vi.mock('../botGroupStore', () => ({
  useBotGroupList: () => ({ groups: [mocks.group], loaded: true }),
  getBotGroupListSnapshot: () => ({ groups: [mocks.group] }),
}));
vi.mock('../botGroupAttachments', () => ({ botGroupAttachmentScope: () => 'scope', botGroupAttachmentSignature: () => '[]' }));
vi.mock('../botGroupOutbox', () => ({ enqueueBotGroupSend: mocks.enqueue, botGroupSendSignature: () => 'signature' }));
vi.mock('@/components/ui/select', () => ({
  Select: ({ onValueChange }: { onValueChange: (id: string) => void }) =>
    <button onClick={() => onValueChange('group')}>Design</button>,
}));
vi.mock('@/features/cc-agent/lib/newTaskEntry', () => ({
  NEW_TASK_ROUTE: '/cc-agent/new',
  resolveLocalDialogueTarget: () => ({ draftKey: 'local', routeState: { deviceId: null } }),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  flushDraft: mocks.flush,
  getDraftPresence: mocks.occupied,
  appendQuoteToDraft: mocks.append,
  waitForComposerDraftHydration: mocks.hydrate,
}));

afterEach(() => {
  cleanup();
  mocks.group.archived = false;
  vi.resetAllMocks();
  mocks.hydrate.mockResolvedValue(undefined);
});

function preview() {
  const onClose = vi.fn();
  render(<GroupContextDialog onClose={onClose} request={{
    owner: getDataOwnerGeneration(), sessionId: 'private', selectedIds: ['a'],
    items: [{ key: 'a', type: 'message', message: { clientId: 'a', role: 'user', content: 'original' } }],
  }} />);
  const send = screen.getByText('scheduler.editor.fields.finishSendToGroup').closest('button')!;
  expect(send.disabled).toBe(true);
  fireEvent.click(screen.getByText('Design'));
  return { onClose, send, input: screen.getByRole('textbox') };
}

describe('group handoff', () => {
  it('enqueues only the approved edit with no files, mentions or session reference', async () => {
    const { onClose, send, input } = preview();
    expect((input as HTMLTextAreaElement).value).toContain('original');
    fireEvent.change(input, { target: { value: 'x'.repeat(BOT_GROUP_MESSAGE_MAX_CHARS + 1) } });
    expect(send.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '  approved  ' } });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    fireEvent.click(send);
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue.mock.calls[0][0]).toMatchObject({ files: [], tracked: [], quote: null, draft: 'approved' });
    expect(mocks.enqueue.mock.calls[0][0].input).toEqual({
      groupId: 'group', text: 'approved', mentions: { all: false, botIds: [] }, clientId: expect.any(String),
    });
  });

  it('rechecks the destination at submission and keeps the preview when enqueue fails', async () => {
    const { onClose, send } = preview();
    mocks.group.archived = true;
    fireEvent.click(send);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    mocks.group.archived = false;
    mocks.enqueue.mockRejectedValueOnce(new Error('unavailable'));
    fireEvent.click(send);
    await waitFor(() => expect(mocks.error).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true));
    expect(mocks.enqueue.mock.calls[1][0]).toEqual(mocks.enqueue.mock.calls[0][0]);
  });

  it('closes the preview when the same-account owner generation advances', async () => {
    const { onClose, send } = preview();
    expect(send.disabled).toBe(false);
    const current = getDataOwnerGeneration();
    act(() => {
      setDataOwnerGeneration(current.dataOwnerId, current.generation + 1);
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('waits for draft hydration, preserves an existing draft, and aborts on stale owner', async () => {
    const push = vi.fn();
    let releaseHydration!: () => void;
    mocks.hydrate.mockImplementationOnce(() => new Promise<void>(resolve => { releaseHydration = resolve; }));
    mocks.occupied.mockReturnValueOnce(true);
    const occupiedPromise = continueGroupContext('text', push);
    expect(mocks.flush).not.toHaveBeenCalled();
    releaseHydration();
    await expect(occupiedPromise).resolves.toBe('occupied');
    expect(mocks.flush).toHaveBeenCalledWith('local');
    expect(mocks.append).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();

    let releaseStale!: () => void;
    mocks.hydrate.mockImplementationOnce(() => new Promise<void>(resolve => { releaseStale = resolve; }));
    const stalePromise = continueGroupContext('stale', push);
    const owner = getDataOwnerGeneration();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation + 1);
    releaseStale();
    await expect(stalePromise).resolves.toBe('stale');
    expect(mocks.append).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();

    await expect(continueGroupContext('/run', push)).resolves.toBe('continued');
    expect(mocks.append).toHaveBeenCalledWith('local', { text: '/run' });
    expect(push).toHaveBeenCalledWith('/cc-agent/new', { deviceId: null });
  });
});
