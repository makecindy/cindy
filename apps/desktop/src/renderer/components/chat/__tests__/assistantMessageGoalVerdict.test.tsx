// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { AssistantMessage, assistantDisplayContent } from '../AssistantMessage';

const BUSINESS_REPLY = '结果：\n{"goal_status":"complete","count":2}';
const PROTOCOL_REPLY = '结果：\n{"goal_status":"complete","reason":"done"}';
const PROTOCOL_BRACES_REPLY = '结果：\n{"goal_status":"complete","reason":"note {ok}"}';
const STATUS_ONLY_REPLY = '结果：\n{"goal_status":"complete"}';

let clipboardText = '';

beforeEach(() => {
  clipboardText = '';
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (text: string) => {
        clipboardText = text;
      }),
    },
  });
});

afterEach(() => {
  cleanup();
});

function renderAssistantMessage(content: string, clientId: string) {
  return render(
    <TooltipProvider>
      <MemoryRouter>
        <ConfirmDialogProvider>
          <AssistantMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            workingDir="/tmp"
            currentSessionId="s-synth"
            messageClientId={clientId}
            content={content}
            isStreaming={false}
            showActionBar
          />
        </ConfirmDialogProvider>
      </MemoryRouter>
    </TooltipProvider>,
  );
}

describe('AssistantMessage goal verdict handling', () => {
  it('preserves business JSON with extra fields in display and copy', async () => {
    expect(assistantDisplayContent(BUSINESS_REPLY)).toBe(BUSINESS_REPLY);
    renderAssistantMessage(BUSINESS_REPLY, 'c-1');
    const copyBtn = screen.getAllByRole('button').find((btn) =>
      /copy|复制/i.test(btn.getAttribute('aria-label') ?? btn.getAttribute('title') ?? btn.textContent ?? ''),
    );
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(copyBtn!);
    });
    expect(clipboardText).toBe(BUSINESS_REPLY);
  });

  it('hides supported goal protocol verdicts in display and copy', async () => {
    for (const [index, reply] of [PROTOCOL_REPLY, PROTOCOL_BRACES_REPLY, STATUS_ONLY_REPLY].entries()) {
      expect(assistantDisplayContent(reply)).toBe('结果：');
      renderAssistantMessage(reply, `c-p-${index}`);
      const copyBtn = screen.getAllByRole('button').find((btn) =>
        /copy|复制/i.test(btn.getAttribute('aria-label') ?? btn.getAttribute('title') ?? btn.textContent ?? ''),
      );
      expect(copyBtn).toBeTruthy();
      await act(async () => {
        fireEvent.click(copyBtn!);
      });
      expect(clipboardText).toBe('结果：');
      cleanup();
    }
  });
});
