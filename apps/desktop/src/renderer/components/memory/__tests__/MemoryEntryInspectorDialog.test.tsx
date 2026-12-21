// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_COLLECTION_ID,
} from '@cindy/maker-shared/maker-memory-remote';

import { MemoryEntryInspectorProvider, useMemoryEntryInspector } from '../MemoryEntryInspectorDialog';
import { MemoryReadsFooter } from '../MemoryReadsFooter';
import { BotLearningFooter } from '@/features/bots/BotLearningFooter';
import { createIpcError } from '../../../../shared/ipc-errors';

const confirmMock = vi.hoisted(() => vi.fn(async () => true));
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args && 'title' in args
        ? `${key}:${String(args.title)}`
        : args && 'count' in args
          ? `${key}:${String(args.count)}`
          : key,
    i18n: { language: 'en' },
  }),
}));

vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="memory-markdown">{content}</div>,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));

vi.mock('@/components/ui/toast', () => ({
  toast: { success: toastSuccess, error: toastError },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalDataOwnerGeneration: () => 'owner-1',
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route-probe">{location.pathname + location.search}</output>;
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('MemoryEntryInspectorDialog', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    confirmMock.mockReset().mockResolvedValue(true);
    toastSuccess.mockReset();
    toastError.mockReset();
  });

  afterEach(() => {
    host.remove();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([
    {
      kind: 'user',
      scopeKey: 'user:account',
      summary: { kind: 'user', scopeKey: 'user:account', count: 3 },
      task: undefined,
      subtitle: 'settings.memory.entries.remoteScopeNote',
    },
    {
      kind: 'project',
      scopeKey: '/repo/cindy',
      summary: { kind: 'project', scopeKey: '/repo/cindy', count: 3, name: 'cindy', path: '/repo/cindy' },
      task: { workingDir: '/repo/cindy/apps/desktop' },
      subtitle: 'settings.memory.entries.remoteScopeNote · /repo/cindy',
    },
  ] as const)('shows the remote $kind memory source and saves edits to the same device', async ({
    kind, scopeKey, summary, task, subtitle,
  }) => {
    const deviceInvoke = vi.fn(async (_deviceId: string, channel: string, [payload]: [{ actionId: string; input: Record<string, unknown> }]) => {
      expect(channel).toBe(REMOTE_RESOURCE_INVOKE_CHANNEL);
      if (payload.actionId === MAKER_MEMORY_REMOTE_ACTION.READ) {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              scopeKey,
              scope: summary,
              detail: {
                filename: 'feedback_pr-pref.md',
                type: 'feedback',
                title: 'PR Follow-up Preference',
                body: 'Original remote memory body.',
                updatedAt: '2026-12-09T10:00:00.000Z',
              },
            },
          },
        };
      }
      if (payload.actionId === MAKER_MEMORY_REMOTE_ACTION.UPDATE) {
        return {
          effects: [],
          result: {
            ok: true,
            value: {
              filename: 'feedback_pr-pref.md',
              type: 'feedback',
              title: String(payload.input.title),
              body: String(payload.input.body),
              updatedAt: '2026-12-09T10:05:00.000Z',
            },
          },
        };
      }
      throw new Error(`unexpected action ${payload.actionId}`);
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { invoke: deviceInvoke },
    };

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/session/s1']}>
          <MemoryEntryInspectorProvider>
            <MemoryReadsFooter
              reads={[{ key: 'feedback_pr-pref.md', title: 'PR Follow-up Preference', scope: kind }]}
              surface="task"
              task={task}
              remoteDeviceId="mac-studio"
            />
          </MemoryEntryInspectorProvider>
          <RouteProbe />
        </MemoryRouter>,
      );
    });

    await act(async () => {
      (host.querySelector('[data-memory-reads-toggle]') as HTMLButtonElement).click();
    });
    const itemButton = host.querySelector('[data-memory-reads-list] button') as HTMLButtonElement;
    expect(itemButton).not.toBeNull();
    await act(async () => {
      itemButton.click();
    });
    expect(document.querySelector('[data-memory-entry-inspector]')?.classList.contains('z-modal')).toBe(true);
    await flush();

    const dialog = document.querySelector('[data-memory-entry-inspector]')!;
    expect(dialog).not.toBeNull();
    const renderedSubtitle = dialog.querySelector('header p')?.textContent;
    expect(dialog.textContent).toContain('PR Follow-up Preference');
    expect(dialog.querySelector('[data-testid="memory-markdown"]')!.textContent).toBe(
      'Original remote memory body.',
    );
    expect(host.querySelector('[data-testid="route-probe"]')!.textContent).toBe('/session/s1');
    expect(deviceInvoke).toHaveBeenCalledWith(
      'mac-studio',
      REMOTE_RESOURCE_INVOKE_CHANNEL,
      [
        expect.objectContaining({
          collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
          actionId: MAKER_MEMORY_REMOTE_ACTION.READ,
          input: { filename: 'feedback_pr-pref.md', scope: kind, ...(task ? { task } : {}) },
        }),
      ],
    );

    const editButton = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('bots.memory.edit'),
    ) as HTMLButtonElement;
    await act(async () => {
      editButton.click();
    });

    const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(textarea, 'Edited remotely from laptop.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const doneButton = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('bots.memory.done'),
    ) as HTMLButtonElement;
    await act(async () => {
      doneButton.click();
    });
    await flush();

    expect(deviceInvoke).toHaveBeenLastCalledWith(
      'mac-studio',
      REMOTE_RESOURCE_INVOKE_CHANNEL,
      [
        expect.objectContaining({
          collectionId: MAKER_MEMORY_REMOTE_COLLECTION_ID,
          actionId: MAKER_MEMORY_REMOTE_ACTION.UPDATE,
          input: expect.objectContaining({
            scopeKey,
            filename: 'feedback_pr-pref.md',
            body: 'Edited remotely from laptop.',
            expectedUpdatedAt: '2026-12-09T10:00:00.000Z',
          }),
        }),
      ],
    );
    expect(dialog.querySelector('[data-testid="memory-markdown"]')!.textContent).toBe(
      'Edited remotely from laptop.',
    );

    await act(async () => root.unmount());
    expect(renderedSubtitle).toBe(subtitle);
  });

  it('opens local write receipts in place and supports jumping to Saved Memories or deleting', async () => {
    const deleteMock = vi.fn(async () => {});
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        memoryEntries: {
          scopes: vi.fn(async () => ({
            scopes: [
              { scopeKey: 'user:account', kind: 'user', count: 1 },
              { scopeKey: '/repo/cindy', kind: 'project', count: 1, name: 'cindy', path: '/repo/cindy' },
            ],
            taskScopeKey: '/repo/cindy',
          })),
          list: vi.fn(async () => []),
          read: vi.fn(async () => ({
            filename: 'project_build.md',
            type: 'project',
            title: 'Build Command',
            body: 'Use pnpm for builds.',
            updatedAt: '2026-12-09T11:00:00.000Z',
          })),
          update: vi.fn(),
          delete: deleteMock,
        },
      },
    };

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/session/local-1']}>
          <MemoryEntryInspectorProvider>
            <BotLearningFooter
              receipts={[
                {
                  kind: 'memory',
                  key: 'project_build.md',
                  title: 'Build Command',
                  action: 'created',
                  scope: 'project',
                },
              ]}
              surface="task"
              task={{ workingDir: '/repo/cindy/apps/desktop' }}
            />
          </MemoryEntryInspectorProvider>
          <RouteProbe />
        </MemoryRouter>,
      );
    });

    await act(async () => {
      (host.querySelector('[data-bot-learning-footer] button') as HTMLButtonElement).click();
    });
    await flush();

    const dialog = document.querySelector('[data-memory-entry-inspector]')!;
    expect(dialog.textContent).toContain('cindy');
    expect(dialog.querySelector('header p')?.textContent).toBe('/repo/cindy');
    expect(dialog.querySelector('[data-testid="memory-markdown"]')!.textContent).toBe('Use pnpm for builds.');

    const deleteButton = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('bots.memory.delete'),
    ) as HTMLButtonElement;
    await act(async () => {
      deleteButton.click();
    });
    await flush();

    expect(deleteMock).toHaveBeenCalledWith({
      scopeKey: '/repo/cindy',
      filename: 'project_build.md',
      expectedUpdatedAt: '2026-12-09T11:00:00.000Z',
    });
    expect(document.querySelector('[data-memory-entry-inspector]')).toBeNull();

    await act(async () => root.unmount());
  });

  it.each(['project', 'user'] as const)('opens the resolved %s scope in settings for an unscoped legacy request', async (kind) => {
    const task = { workingDir: '/repo/cindy/apps/desktop', remoteHostId: 'ssh-host' };
    const userScope = { scopeKey: 'user:account', kind: 'user', count: 1 };
    const projectScope = { scopeKey: 'ssh:repo/cindy', kind: 'project', count: 1, name: 'cindy' };
    const filename = 'feedback_build.md';
    const read = vi.fn(async (scopeKey: string) => {
      if (kind === 'user' && scopeKey === projectScope.scopeKey) throw createIpcError('NOT_FOUND', 'Entry not found');
      return {
        filename,
        type: 'feedback',
        title: 'Build Command',
        body: 'Use pnpm for builds.',
        updatedAt: '2026-12-09T11:00:00.000Z',
      };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { memoryEntries: {
        scopes: vi.fn(async () => ({ scopes: [userScope, projectScope], taskScopeKey: projectScope.scopeKey })),
        read,
      } },
    };
    function OpenLegacyRequest() {
      const inspector = useMemoryEntryInspector();
      return <button type="button" onClick={() => inspector?.open({ task, filename, title: 'Build Command' })}>open</button>;
    }
    const root = createRoot(host);
    await act(async () => root.render(
      <MemoryRouter initialEntries={['/session/local-1']}>
        <MemoryEntryInspectorProvider>
          <OpenLegacyRequest />
        </MemoryEntryInspectorProvider>
        <RouteProbe />
      </MemoryRouter>,
    ));
    await act(async () => host.querySelector('button')!.click());
    await flush();
    expect(read).toHaveBeenLastCalledWith(kind === 'project' ? projectScope.scopeKey : userScope.scopeKey, filename);
    const dialog = document.querySelector('[data-memory-entry-inspector]')!;
    expect(dialog.textContent).not.toContain('settings.memory.entries.remoteScopeNote');
    const openSettings = [...dialog.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('settings.memory.entries.openInSettings'),
    )!;
    await act(async () => openSettings.click());
    const route = host.querySelector('[data-testid="route-probe"]')!.textContent!;
    await act(async () => root.unmount());
    const location = new URL(route, 'https://cindy.test');
    expect(location.pathname).toBe('/settings');
    expect(location.searchParams.get('memoryEntry')).toBe(filename);
    expect(location.searchParams.get('memoryTask')).toBe(kind === 'project' ? task.workingDir : null);
    expect(location.searchParams.get('memoryHost')).toBe(kind === 'project' ? task.remoteHostId : null);
  });

  it('shows an upgrade hint when the remote host does not expose maker-memory yet', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: {
        invoke: vi.fn(async () => {
          throw createIpcError('NOT_FOUND', 'unknown remote resource collection');
        }),
      },
    };

    const root = createRoot(host);
    await act(async () => {
      root.render(
        <MemoryEntryInspectorProvider>
          <BotLearningFooter
            receipts={[
              {
                kind: 'memory',
                key: 'user_lang.md',
                title: 'Reply in Chinese',
                action: 'updated',
                scope: 'user',
              },
            ]}
            surface="task"
            remoteDeviceId="old-mac"
          />
        </MemoryEntryInspectorProvider>,
      );
    });

    await act(async () => {
      (host.querySelector('[data-bot-learning-footer] button') as HTMLButtonElement).click();
    });
    await flush();

    const dialog = document.querySelector('[data-memory-entry-inspector]')!;
    expect(dialog.querySelector('header p')?.textContent).toBe('settings.memory.entries.remoteScopeNote');
    expect(dialog.textContent).toContain('settings.memory.entries.remoteUnsupported');

    await act(async () => root.unmount());
  });
});
