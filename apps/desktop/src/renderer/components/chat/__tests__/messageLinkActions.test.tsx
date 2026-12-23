// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listFileOpeners: vi.fn(async () => []),
  translate: (key: string, opts?: { count?: number; role?: string }) =>
    opts?.count !== undefined ? `${key}:${opts.count}` : opts?.role ? `${key}:${opts.role}` : key,
  openExternal: vi.fn(async () => ({ success: true })),
  openPath: vi.fn(async () => ({ success: true })),
  writeText: vi.fn(async () => undefined),
  sidebar: vi.fn(async () => undefined),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ i18n: { language: 'en' }, t: mocks.translate }),
}));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openUrlInSidebarBrowser: mocks.sidebar,
  pathToFileUrl: (path: string) => `file://${path}`,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../useForkAtMessage', () => ({
  useForkAtMessage: () => async () => {},
  textToTiptapDoc: () => null,
}));
vi.mock('../useDeleteMessage', () => ({ useDeleteMessage: () => async () => {} }));

import { Tooltip } from '@/components/ui/tooltip';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { UserMessageImageLink } from '../UserMessageImageLink';
import { UserMessage } from '../UserMessage';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { MemoryRouter } from 'react-router-dom';
import { toMessageAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { _resetLinkOpenPreferenceForTests } from '@/hooks/useLinkOpenPreference';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  _resetLinkOpenPreferenceForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openExternal: mocks.openExternal,
      openPath: mocks.openPath,
      listFileOpeners: mocks.listFileOpeners,
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});
afterEach(cleanup);

it('retains line breaks and different paragraph gaps in human group prose', () => {
  const { container } = render(<MarkdownRenderer workingDir="" allowPrivilegedLinks={false}
    preserveGroupMessageLines content={'一、甲\n二、乙 docs/report.md\n见附件\n\n三、丙\n\n\n**四、丁**\n\n- docs/a.md\n  docs/b.md\n  - nested'} />);
  expect(container.querySelector('li')?.querySelectorAll('br')).toHaveLength(1);
  const paragraphs = container.querySelectorAll('p');
  expect(paragraphs[0].querySelectorAll('br')).toHaveLength(2);
  expect(paragraphs[0].lastChild?.textContent).toBe('见附件');
  expect(paragraphs[1].style.marginTop).toBe('1lh');
  expect(paragraphs[2].style.marginTop).toBe('2lh');
  expect(paragraphs[2].querySelector('strong')?.textContent).toBe('四、丁');
});

describe('message link entry points', () => {
  it('uses the same preference and Shift override for assistant Markdown URLs', async () => {
    render(
      <MarkdownRenderer
        content="[Preview](http://localhost:3000)"
        currentSessionId="task"
        workingDir="/workspace"
      />,
    );
    const link = screen.getByRole('link', { name: 'Preview' });
    fireEvent.click(link);
    await waitFor(() =>
      expect(mocks.sidebar).toHaveBeenCalledWith('task', 'http://localhost:3000'),
    );
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith('http://localhost:3000'));
    expect(mocks.sidebar).toHaveBeenCalledOnce();
  });

  it.each([undefined, 2])('renders Orca history for %s workers without a misleading source link', async count => {
    const body = 'Worker A (worker-1): done\nA full report\nWorker B (worker-2): error\nB full report';
    const automationOrigin = toMessageAutomationOrigin({ kind: 'orca', senderLabel: 'A', senderSessionId: 'worker-1',
      ...(count ? { autoBridge: true, autoBridgeBatchCount: count } : {}) });
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={JSON.stringify({ orcaSource: 'worker', content: body })}
      workingDir="/workspace" automationOrigin={automationOrigin} /></MemoryRouter>, { wrapper: Tooltip.Provider });
    const message = document.querySelector('[data-agent-message]') as HTMLElement;
    expect(message.textContent).toContain(count ? `chat.userMessage.agentSender.workers:${count}` : 'A');
    const bodyElement = await waitFor(() => {
      const element = document.querySelector('[data-selection-quote-body]');
      expect(element).toBeTruthy();
      return element as HTMLElement;
    });
    expect(bodyElement.textContent).toContain('A full report');
    expect(bodyElement.textContent).toContain('B full report');
    expect(screen.queryByRole('button', { name: 'chat.userMessage.sessionSent' })).toBeNull();
    if (count) expect(screen.queryByRole('button', { name: 'chat.userMessage.agentSender.openTask' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'chat.userMessage.agentSender.openTask' })).toBeTruthy();
  });

  it('offers Fork but not Rewind on a plugin engine task message', () => {
    const pluginEngineKind = 'acp' as unknown as 'cc';
    render(<MemoryRouter><UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content="continue"
      workingDir="/workspace" sessionId="task" messageClientId="user-2" agentKind={pluginEngineKind} /></MemoryRouter>,
    { wrapper: Tooltip.Provider });
    expect(screen.getByRole('button', { name: 'chat.messageActionBar.fork' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'chat.messageActionBar.rewind' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'chat.messageActionBar.rewind' })).toBeNull();
  });

  it('copies assistant URLs from a keyboard menu even without a task context', async () => {
    render(<MarkdownRenderer content="[Website](https://example.com)" workingDir="/workspace" />);
    fireEvent.keyDown(screen.getByRole('link', { name: 'Website' }), {
      key: 'F10',
      shiftKey: true,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('https://example.com'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('provides a copy menu for in-message heading anchors', async () => {
    render(<MarkdownRenderer content="[Details](#details)" workingDir="/workspace" />);
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Details' }));
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }),
    );
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('#details'));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('gives bare user image paths preview, separate-open and path-copy actions', async () => {
    const preview = vi.fn();
    render(<UserMessageImageLink path="/images/example.png" onOpen={preview} />);
    const link = screen.getByRole('button', { name: '/images/example.png' });
    fireEvent.click(link);
    expect(preview).toHaveBeenCalledOnce();
    fireEvent.click(link, { shiftKey: true });
    await waitFor(() => expect(mocks.openPath).toHaveBeenCalledWith('/images/example.png'));
    expect(mocks.listFileOpeners).not.toHaveBeenCalled();
    fireEvent.keyDown(link, { key: 'ContextMenu' });
    const copyPath = await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyFilePath' });
    expect(mocks.listFileOpeners).toHaveBeenCalledExactlyOnceWith('/images/example.png');
    expect(screen.queryByRole('menuitem', { name: 'chat.media.openWithPlugin' })).toBeNull();
    fireEvent.click(copyPath);
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('/images/example.png'));
  });
});
