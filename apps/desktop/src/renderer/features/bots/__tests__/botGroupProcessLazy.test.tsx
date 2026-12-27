// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as botGroupChat from '../../../../shared/botGroupChat';
import { BotGroupProcess } from '../BotGroupProcess';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('../botStore', () => ({ useBotProfiles: () => [{ id: 'b1' }] }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ selfDeviceId: 'self', demotedBotIds: [], enabled: false, actors: [{ id: 'b1', externalId: 'b1' }] }) }));

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
});

describe('BotGroupProcess lazy loading', () => {
  it('defers localDb aroundClientId and listeners until the process disclosure is expanded', async ({ onTestFinished }) => {
    const project = vi.spyOn(botGroupChat, 'projectBotGroupProcess');
    onTestFinished(() => project.mockRestore());
    setDataOwnerGeneration('owner', 1);
    const aroundClientId = vi.fn(async () => [
      { clientId: 'src', role: 'user', content: 'Request' },
      { clientId: 'note', role: 'assistant', content: 'Intermediate step', agentMeta: { assistantPhase: 'commentary' } },
      { clientId: 'ans', role: 'assistant', content: 'Done', agentMeta: { turnCompleted: true } },
    ]);
    const onCreated = vi.fn(() => () => {});
    Object.assign(window, {
      electronAPI: {
        localDb: {
          messages: {
            aroundClientId,
            onCreated,
          },
        },
      },
    });

    const view = render(
      <BotGroupProcess
        process={{ groupId: 'g1', executionId: 'lazy-exec-1', sessionId: 'lane-1', clientId: 'src', durationMs: 1200 }}
        member={{ botId: 'b1', name: 'Bot', isOwned: true } as never}
      />,
    );

    const toggle = screen.getByRole('button');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(aroundClientId).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(toggle);
      await Promise.resolve();
    });

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(aroundClientId).toHaveBeenCalledWith('lane-1', 'src', { radius: 80 });
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Intermediate step')).toBeTruthy();
    expect(project).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
