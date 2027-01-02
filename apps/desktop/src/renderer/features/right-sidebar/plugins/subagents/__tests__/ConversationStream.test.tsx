// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConversationStream } from '../ConversationStream';
import type { SubagentConversationItem } from '../subagentConversation';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'subagent-test' } }) }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => {
  vi.spyOn(console, 'error');
});

afterEach(async () => {
  try {
    await act(async () => {
      cleanup();
    });
    expect(
      vi.mocked(console.error).mock.calls.filter(
        ([message]) => typeof message === 'string' && message.includes('not wrapped in act'),
      ),
    ).toEqual([]);
  } finally {
    vi.restoreAllMocks();
  }
});

const LEGACY_MULTILINE_JSON = '{\n  "text": "partial",\n  "id": 7\n}';

describe('ConversationStream raw multiline JSON rendering', () => {
  it('preserves multiline JSON indentation in subagent replies while keeping scalar numbers and raw copy intact', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const items: SubagentConversationItem[] = [
      { kind: 'subagent', id: 'm-big', content: '1234567890123456789', occurredAt: 1000 },
      { kind: 'subagent', id: 'm-dec', content: '1.10', occurredAt: 2000 },
      { kind: 'parent', id: 'm-parent', content: LEGACY_MULTILINE_JSON, occurredAt: 3000 },
      { kind: 'subagent', id: 'm-json', content: LEGACY_MULTILINE_JSON, occurredAt: 4000 },
    ];

    let container!: HTMLElement;
    await act(async () => {
      ({ container } = render(
        <MemoryRouter>
          <Tooltip.Provider>
            <ConfirmDialogProvider>
              <ConversationStream
                agentKind="cc"
                items={items}
                workdir="/w"
                allowPrivilegedLinks={false}
                actionBarItemId="m-json"
              />
            </ConfirmDialogProvider>
          </Tooltip.Provider>
        </MemoryRouter>,
      ));
    });

    const pre = container.querySelector('pre');
    const code = container.querySelector('pre code');
    expect(pre).not.toBeNull();
    expect(pre?.classList.contains('whitespace-pre-wrap')).toBe(true);
    expect(code?.classList.contains('language-json')).toBe(true);
    expect(code?.textContent).toBe(`${LEGACY_MULTILINE_JSON}\n`);

    const paragraphs = Array.from(container.querySelectorAll('.msg-markdown p')).map((p) => p.textContent);
    expect(paragraphs).toEqual(['1234567890123456789', '1.10']);

    const assistantScope = pre!.closest<HTMLElement>('[data-selection-quote-scope]');
    expect(assistantScope).not.toBeNull();
    fireEvent.click(within(assistantScope!).getByRole('button', { name: 'chat.messageActionBar.copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LEGACY_MULTILINE_JSON));
  });
});
