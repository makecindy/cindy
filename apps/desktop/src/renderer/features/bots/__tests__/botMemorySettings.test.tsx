// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';

import { createIpcError } from '../../../../shared/ipc-errors';
import { BOT_MEMORY_CHANGED, type BotMemoryDetail, type BotMemorySummary } from '../../../../shared/botMemory';
import type { MakerMemoryTaskLocation } from '../../../../shared/makerMemoryEntries';

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div>,
}));
const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('@/components/ui/toast', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError, info: mocks.toastInfo },
}));

import { BotMemorySettings } from '../BotMemorySettings';
import { MemoryEntriesPanel } from '@/components/settings/MemoryEntriesPanel';
import { MemoryEntriesView, type MemoryEntriesSource } from '@/components/memory/MemoryEntriesView';
import { setMakerMemoryEnabled } from '@/lib/memorySettingsStore';

const summaries: BotMemorySummary[] = [
  { filename: 'user_quiet.md', type: 'user', title: '检查没事不说话', preview: '无变化时不播报。', updatedAt: '2026-09-23T09:35:33.152Z' },
  { filename: 'feedback_verify.md', type: 'feedback', title: '说结论前核实', preview: '回复前主动核实事实。', updatedAt: '2026-09-17T05:01:04.387Z' },
];
const detail: BotMemoryDetail = {
  filename: 'feedback_verify.md',
  type: 'feedback',
  title: '说结论前核实',
  body: '回复前主动核实事实。\n\n- 没核实的标待验证',
  updatedAt: '2026-09-17T05:01:04.387Z',
};

const api = {
  list: vi.fn<(botId: string, query?: string) => Promise<BotMemorySummary[]>>(async () => summaries),
  read: vi.fn(async () => detail),
  update: vi.fn(async (input: { title: string; body: string }) => ({
    ...detail,
    ...input,
    updatedAt: '2026-09-23T10:00:00.000Z',
  })),
  delete: vi.fn(async () => undefined),
};

function renderMemory(memoryEnabled = true) {
  const backRef: MutableRefObject<(() => Promise<boolean>) | null> = { current: null };
  const leaveRef: MutableRefObject<(() => Promise<boolean>) | null> = { current: null };
  const onMemoryEnabledChange = vi.fn();
  render(
    <BotMemorySettings
      botId="bot-1"
      botName="Cindy"
      memoryEnabled={memoryEnabled}
      onMemoryEnabledChange={onMemoryEnabledChange}
      aboutMe={{ value: '', onChange: vi.fn(), onBlur: vi.fn() }}
      backRef={backRef}
      leaveRef={leaveRef}
    />,
  );
  return { backRef, leaveRef, onMemoryEnabledChange };
}

async function openDetail() {
  fireEvent.click(await screen.findByRole('button', { name: /说结论前核实/ }));
  await screen.findByTestId('markdown');
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockClear();
  api.list.mockImplementation(async () => summaries);
  api.read.mockImplementation(async () => detail);
  api.update.mockReset().mockImplementation(async (input) => ({
    ...detail, ...input, updatedAt: '2026-09-23T10:00:00.000Z',
  }));
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.toastInfo.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { localDb: { bots: { memory: api } } };
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('BotMemorySettings', () => {
  it('groups memories by type and shows the content preview', async () => {
    renderMemory();
    const about = await screen.findByRole('region', { name: 'bots.memory.types.user' });
    expect(about.textContent).toContain('检查没事不说话');
    expect(about.textContent).toContain('无变化时不播报。');
    expect(screen.getByRole('region', { name: 'bots.memory.types.feedback' }).textContent).toContain('回复前主动核实事实。');
    expect(screen.queryByRole('region', { name: 'bots.memory.types.project' })).toBeNull();
  });

  it('shows the empty state without a search box', async () => {
    api.list.mockResolvedValueOnce([]);
    renderMemory();
    expect(await screen.findByText('bots.memory.empty')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'bots.memory.search' })).toBeNull();
  });

  it('searches through the host and reports no matches', async () => {
    renderMemory();
    await screen.findByRole('region', { name: 'bots.memory.types.user' });
    api.list.mockResolvedValueOnce([]);
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.search' }), { target: { value: '报错' } });
    expect(await screen.findByText('bots.memory.noResults')).toBeTruthy();
    expect(api.list).toHaveBeenLastCalledWith('bot-1', '报错');
  });

  it('keeps the list visible and forwards the switch when memory is off', async () => {
    const { onMemoryEnabledChange } = renderMemory(false);
    expect(screen.getByText('bots.memory.disabledHint')).toBeTruthy();
    await screen.findByRole('region', { name: 'bots.memory.types.user' });
    fireEvent.click(screen.getByRole('switch', { name: 'bots.memory.enabled' }));
    expect(onMemoryEnabledChange).toHaveBeenCalledWith(true);
  });

  it('opens the full memory once and steps back to the list', async () => {
    api.read.mockImplementation(async () => ({ ...detail }));
    const { backRef } = renderMemory();
    await openDetail();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.read).toHaveBeenCalledTimes(1);
    expect(api.read).toHaveBeenCalledWith('bot-1', 'feedback_verify.md');
    expect(screen.getByTestId('markdown').textContent).toContain('没核实的标待验证');
    await act(async () => {
      expect(await backRef.current?.()).toBe(true);
    });
    expect(await screen.findByRole('region', { name: 'bots.memory.types.user' })).toBeTruthy();
    expect(await backRef.current?.()).toBe(false);
  });

  it('autosaves edits with the version that was opened', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '先核实，再说结论。' },
    });
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(true);
    });
    expect(api.update).toHaveBeenCalledWith({
      botId: 'bot-1',
      filename: 'feedback_verify.md',
      title: '说结论前核实',
      body: '先核实，再说结论。',
      expectedUpdatedAt: detail.updatedAt,
    });
    expect(screen.getByText('bots.autosave.saved')).toBeTruthy();
  });

  it('flushes edits typed during an in-flight save before allowing the page to close', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    let finish!: (value: BotMemoryDetail) => void;
    api.update.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), { target: { value: 'First edit' } });
    let leaving!: Promise<boolean>;
    await act(async () => { leaving = leaveRef.current!(); });
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), { target: { value: 'Second edit' } });
    await act(async () => {
      finish({ ...detail, body: 'First edit', updatedAt: '2026-09-23T12:00:00.000Z' });
      expect(await leaving).toBe(true);
    });
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({
      body: 'Second edit', expectedUpdatedAt: '2026-09-23T12:00:00.000Z',
    }));
  });

  it('finishes a core title save when the stored Markdown heading is normalized', async () => {
    const core: BotMemoryDetail = { ...detail, filename: 'MEMORY.md', type: 'project', title: 'Core', body: '# Core\n- Fixture' };
    api.list.mockResolvedValueOnce([{ ...core, preview: core.body }]);
    api.read.mockResolvedValueOnce(core);
    api.update.mockResolvedValueOnce({ ...core, title: 'New title', body: '# New title\n- Fixture', updatedAt: '2026-09-23T12:00:00.000Z' });
    api.update.mockRejectedValueOnce(new Error('unexpected repeated save'));
    const { leaveRef } = renderMemory();
    fireEvent.click(await screen.findByRole('button', { name: /Core/ }));
    await screen.findByTestId('markdown');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const title = screen.getByRole('textbox', { name: 'bots.memory.titleLabel' }) as HTMLInputElement;
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: 'New title ' } });
    fireEvent.change(body, { target: { value: '# Core\n- Fixture\n' } });
    await act(async () => { expect(await leaveRef.current?.()).toBe(true); });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(title.value).toBe('New title ');
    expect(body.value).toBe('# New title\n- Fixture\n');
    expect(screen.getByText('bots.autosave.saved')).toBeTruthy();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('keeps the live title space and body newline when core autosave trims stored text', async () => {
    vi.useFakeTimers();
    const core: BotMemoryDetail = { ...detail, filename: 'MEMORY.md', type: 'project', title: 'Core', body: '# Core\n- Fixture' };
    api.list.mockResolvedValueOnce([{ ...core, preview: core.body }]);
    api.read.mockResolvedValueOnce(core);
    api.update.mockImplementation(async input => ({
      ...core, title: input.title.replace(/\s+/g, ' ').trim(), body: input.body.trim(),
      updatedAt: '2026-09-23T12:00:00.000Z',
    }));
    renderMemory();
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    fireEvent.click(screen.getByRole('button', { name: /Core/ }));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const title = screen.getByRole('textbox', { name: 'bots.memory.titleLabel' }) as HTMLInputElement;
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: 'Topic ' } });
    fireEvent.change(body, { target: { value: 'First line\n' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(title.value).toBe('Topic ');
    expect(body.value).toBe('First line\n');
    fireEvent.change(title, { target: { value: title.value + 'continued' } });
    fireEvent.change(body, { target: { value: body.value + 'Second line' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Topic continued', body: 'First line\nSecond line' }));
  });

  it('does not rewrite an unchanged core memory whose stored body preserves edge whitespace', async () => {
    const core: BotMemoryDetail = { ...detail, filename: 'MEMORY.md', type: 'project', title: 'Core', body: '\n# Core\n- Fixture\n' };
    api.list.mockResolvedValueOnce([{ ...core, preview: core.body }]);
    api.read.mockResolvedValueOnce(core);
    const { leaveRef } = renderMemory();
    fireEvent.click(await screen.findByRole('button', { name: /Core/ }));
    await screen.findByTestId('markdown');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    await act(async () => { expect(await leaveRef.current?.()).toBe(true); });
    expect(api.update).not.toHaveBeenCalled();
  });

  it('preserves a newer body edit while a core heading rename is in flight', async () => {
    const core: BotMemoryDetail = { ...detail, filename: 'MEMORY.md', type: 'project', title: 'Core', body: '# Core\n- Fixture' };
    api.list.mockResolvedValueOnce([{ ...core, preview: core.body }]);
    api.read.mockResolvedValueOnce(core);
    let finish!: (value: BotMemoryDetail) => void;
    api.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const saved = { ...core, title: 'New title', body: '# New title\n- Fixture', updatedAt: '2026-09-23T12:00:00.000Z' };
    api.update.mockResolvedValueOnce({ ...saved, body: '# New title\n- Newer fixture', updatedAt: '2026-09-23T12:01:00.000Z' });
    api.update.mockRejectedValueOnce(new Error('unexpected repeated save'));
    const { leaveRef } = renderMemory();
    fireEvent.click(await screen.findByRole('button', { name: /Core/ }));
    await screen.findByTestId('markdown');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.titleLabel' }), { target: { value: 'New title' } });
    let leaving!: Promise<boolean>;
    await act(async () => { leaving = leaveRef.current!(); });
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), { target: { value: '# Core\n- Newer fixture' } });
    await act(async () => { finish(saved); expect(await leaving).toBe(true); });
    expect(api.update).toHaveBeenCalledTimes(2);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'New title', body: '# Core\n- Newer fixture', expectedUpdatedAt: saved.updatedAt,
    }));
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value).toBe('# New title\n- Newer fixture');
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a heading after intro text',
      opened: { title: 'Old title', body: 'Intro\n\n# Old title\n\nBody' },
      edit: { title: 'New title' },
      saved: { title: 'New title', body: 'Intro\n\n# New title\n\nBody' },
    },
    {
      name: 'a headingless note',
      opened: { title: 'notes', body: '- buy milk' },
      edit: { title: 'Groceries' },
      saved: { title: 'Groceries', body: '# Groceries\n\n- buy milk' },
    },
  ])('finishes a freeform title save when the stored Markdown heading is rewritten ($name)', async ({ opened, edit, saved }) => {
    const note: BotMemoryDetail = {
      ...detail, filename: 'notes.md', type: 'project', ...opened, updatedAt: '2026-09-23T09:00:00.000Z',
    };
    api.list.mockResolvedValueOnce([{ ...note, preview: note.body }]);
    api.read.mockResolvedValueOnce(note);
    api.update.mockResolvedValueOnce({ ...note, ...saved, updatedAt: '2026-09-23T12:00:00.000Z' });
    api.update.mockRejectedValueOnce(new Error('unexpected repeated save'));
    const { leaveRef } = renderMemory();
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(opened.title) }));
    await screen.findByTestId('markdown');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const title = screen.getByRole('textbox', { name: 'bots.memory.titleLabel' }) as HTMLInputElement;
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement;
    if (edit.title !== undefined) fireEvent.change(title, { target: { value: edit.title } });
    await act(async () => { expect(await leaveRef.current?.()).toBe(true); });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(title.value).toBe(saved.title);
    expect(body.value).toBe(saved.body);
    expect(screen.getByText('bots.autosave.saved')).toBeTruthy();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('does not save an over-limit body', async () => {
    const { leaveRef } = renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '字'.repeat(20000) },
    });
    expect(screen.getByText('bots.memory.tooLong')).toBeTruthy();
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(false);
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'bots.memory.unsavedTitle' }),
    );
    await act(async () => {
      expect(await leaveRef.current?.()).toBe(true);
    });
    expect(api.update).not.toHaveBeenCalled();
  });

  it('stops on a teammate change and lets the user keep their edit', async () => {
    const latest = { ...detail, body: '伙伴刚写的', updatedAt: '2026-09-23T11:00:00.000Z' };
    api.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    renderMemory();
    await openDetail();
    api.read.mockResolvedValue(latest);
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '我的版本' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.done' }));
    expect(await screen.findByText('伙伴刚写的')).toBeTruthy();
    expect(screen.getByText('bots.memory.changedTitle:{"name":"Cindy"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.keepMine' }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    expect(api.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: '我的版本', expectedUpdatedAt: latest.updatedAt }),
    );
  });

  it('explains an empty field and moves focus to it instead of silently ignoring Done', async () => {
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const title = screen.getByRole('textbox', { name: 'bots.memory.titleLabel' });
    fireEvent.change(title, { target: { value: '  ' } });
    expect(screen.getByRole('alert').textContent).toBe('bots.memory.titleRequired');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.done' }));
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }), {
      target: { value: '' },
    });
    expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual([
      'bots.memory.titleRequired',
      'bots.memory.bodyRequired',
    ]);
  });

  it('waits for IME text to be committed before autosaving a memory', async () => {
    vi.useFakeTimers();
    renderMemory();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: /说结论前核实/ }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' });
    fireEvent.compositionStart(body);
    fireEvent.change(body, { target: { value: '先核实hexin' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.change(body, { target: { value: '先核实核心' } });
    fireEvent.compositionEnd(body);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenCalledWith(expect.objectContaining({ body: '先核实核心' }));
  });

  it('does not let a save finishing mid-composition or leaving send the IME text', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    api.update.mockImplementationOnce(
      (input: { title: string; body: string }) =>
        new Promise((resolve) => {
          finish = () => resolve({ ...detail, ...input, updatedAt: '2026-09-23T10:00:00.000Z' });
        }),
    );
    const { leaveRef } = renderMemory();
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: /说结论前核实/ }));
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.edit' }));
    const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' });
    fireEvent.change(body, { target: { value: '先核实' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(api.update).toHaveBeenCalledTimes(1);
    fireEvent.compositionStart(body);
    fireEvent.change(body, { target: { value: '先核实hexin' } });
    await act(async () => finish());
    let left: unknown;
    await act(async () => {
      left = await leaveRef.current?.();
    });
    expect(left).toBe(true);
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: '先核实' }));
  });

  it('deletes after confirmation with the opened version', async () => {
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.delete' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith({
      botId: 'bot-1',
      filename: 'feedback_verify.md',
      expectedUpdatedAt: detail.updatedAt,
    }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ confirmVariant: 'destructive' }));
    expect(mocks.toastSuccess).toHaveBeenCalledWith('bots.memory.deleted');
    expect(await screen.findByRole('region', { name: 'bots.memory.types.user' })).toBeTruthy();
  });

  it('keeps the memory when deletion is cancelled', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    renderMemory();
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.delete' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
    expect(api.delete).not.toHaveBeenCalled();
  });
});

describe('MemoryEntriesPanel (Cindy memory)', () => {
  const TASK: MakerMemoryTaskLocation = { workingDir: '/repo/packages/app' };
  const entries = {
    scopes: vi.fn(async (task?: MakerMemoryTaskLocation) => ({
      scopes: [
        { scopeKey: 'user:account', kind: 'user' as const, count: 0 },
        { scopeKey: '/repo', kind: 'project' as const, count: 2, name: 'repo', path: '/repo' },
      ],
      taskScopeKey: task?.workingDir.startsWith('/repo') ? '/repo' : null,
    })),
    list: vi.fn<(scopeKey: string, query?: string) => Promise<BotMemorySummary[]>>(async () => summaries),
    read: vi.fn(async () => detail),
    update: vi.fn(),
    delete: vi.fn(async () => undefined),
    sharing: vi.fn(async () => ({ approved: [] as string[] })),
    setSharing: vi.fn(async ({ filename, shared }: { filename: string; shared: boolean }) => ({ approved: shared ? [filename] : [] })),
  };
  const renderPanel = (initialTask: MakerMemoryTaskLocation | null, initialEntry: string | null = null) =>
    render(
      <MemoryEntriesPanel
        initialTask={initialTask}
        initialEntry={initialEntry}
        onBack={vi.fn()}
        backRef={{ current: null }}
        leaveRef={{ current: null }}
      />,
    );

  beforeEach(() => {
    for (const fn of Object.values(entries)) fn.mockClear();
    entries.list.mockImplementation(async () => summaries);
    setMakerMemoryEnabled(true);
    (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { memoryEntries: entries } };
  });

  it('opens on the project of the task a receipt came from and deletes with that scope and the opened version', async () => {
    renderPanel(TASK);
    await openDetail();
    expect(entries.scopes).toHaveBeenCalledWith(TASK);
    expect(entries.list).toHaveBeenCalledWith('/repo', undefined);
    expect(entries.read).toHaveBeenCalledWith('/repo', 'feedback_verify.md');
    fireEvent.click(screen.getByRole('button', { name: 'bots.memory.delete' }));
    await waitFor(() => expect(entries.delete).toHaveBeenCalledWith({
      scopeKey: '/repo',
      filename: 'feedback_verify.md',
      expectedUpdatedAt: detail.updatedAt,
    }));
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: 'settings.memory.entries.deleteConfirm:{"title":"说结论前核实"}',
    }));
    await waitFor(() => expect(entries.scopes).toHaveBeenCalledTimes(2));
    expect(entries.scopes).toHaveBeenLastCalledWith(undefined);
  });

  it('falls back to About you when the task has no project memory yet and shows an emptied scope as empty', async () => {
    entries.list.mockRejectedValue(createIpcError('NOT_FOUND', 'Memory scope not found'));
    renderPanel({ workingDir: '/gone' });
    expect(await screen.findByText('bots.memory.empty')).toBeTruthy();
    expect(entries.list).toHaveBeenCalledWith('user:account', undefined);
    expect(screen.getByText('settings.memory.entries.userScopeNote')).toBeTruthy();
  });

  it('lets a saved request be used with trusted shared providers only from About you', async () => {
    renderPanel(null);
    await openDetail();
    fireEvent.click(await screen.findByRole('switch', { name: 'settings.memory.entries.shareLabel' }));
    await waitFor(() => expect(entries.setSharing).toHaveBeenCalledWith({
      filename: 'feedback_verify.md', expectedUpdatedAt: detail.updatedAt, shared: true,
    }));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'));
    cleanup();

    entries.sharing.mockClear();
    renderPanel(TASK);
    await openDetail();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(entries.sharing).not.toHaveBeenCalled();
  });

  it('reloads the approved set when switching hits a version conflict', async () => {
    renderPanel(null);
    await openDetail();
    const sw = await screen.findByRole('switch', { name: 'settings.memory.entries.shareLabel' });
    entries.setSharing.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    entries.sharing.mockClear();
    fireEvent.click(sw);
    await waitFor(() => expect(entries.sharing).toHaveBeenCalledTimes(1));
  });

  it('keeps memories readable without the switch when the sharing state cannot be read', async () => {
    entries.sharing.mockRejectedValueOnce(new Error('unavailable'));
    renderPanel(null);
    await openDetail();
    expect(screen.getByRole('button', { name: 'bots.memory.delete' })).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('opens directly on initialEntry detail when deep-linked from a read receipt and falls back to list if missing', async () => {
    renderPanel(TASK, 'feedback_verify.md');
    expect(await screen.findByText('说结论前核实')).toBeTruthy();
    expect(entries.read).toHaveBeenCalledWith('/repo', 'feedback_verify.md');
  });

  it('falls back to list when initialEntry no longer exists', async () => {
    entries.read.mockRejectedValueOnce(createIpcError('NOT_FOUND', 'Memory not found'));
    renderPanel(TASK, 'deleted_entry.md');
    expect(await screen.findByText('说结论前核实')).toBeTruthy();
    expect(entries.list).toHaveBeenCalledWith('/repo', undefined);
  });
});

describe('MemoryEntriesView switching to another memory', () => {
  const entry = (filename: string, title: string): BotMemorySummary => ({
    filename, type: 'feedback', title, preview: '', updatedAt: '2026-09-17T05:01:04.387Z',
  });
  const sourceOf = (key: string, list: MemoryEntriesSource['list']): MemoryEntriesSource => ({
    key, list, read: vi.fn(), update: vi.fn(), delete: vi.fn(),
  });
  const refs = { backRef: { current: null }, leaveRef: { current: null } };
  const texts = { deleteDescription: () => '', changed: '' };

  it('does not keep showing (or opening) the previous memory while the new one loads', async () => {
    let finishB!: (items: BotMemorySummary[]) => void;
    const a = sourceOf('scope-a', async () => [entry('feedback_only-in-a.md', '只在 A 里')]);
    const b = sourceOf('scope-b', () => new Promise((resolve) => { finishB = resolve; }));
    const view = render(<MemoryEntriesView source={a} texts={texts} {...refs} />);
    expect(await screen.findByText('只在 A 里')).toBeTruthy();

    view.rerender(<MemoryEntriesView source={b} texts={texts} {...refs} />);
    expect(screen.queryByText('只在 A 里')).toBeNull();

    await act(async () => finishB([entry('feedback_only-in-b.md', '只在 B 里')]));
    expect(await screen.findByText('只在 B 里')).toBeTruthy();
    expect(screen.queryByText('只在 A 里')).toBeNull();
  });
});
