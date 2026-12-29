// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { ConversationStream } from '../ConversationStream';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));

afterEach(cleanup);

const json = '{\n  "count": 9007199254740993,\n  "ratio": 1.2300,\n  "label": "**literal**"\n}';

async function reply(content: string, agentKind: 'cc' | 'pi' = 'cc') {
  const view = await act(async () => render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ConfirmDialogProvider>
          <ConversationStream
            agentKind={agentKind}
            workdir=""
            allowPrivilegedLinks={false}
            items={[{ kind: 'subagent', id: 'reply', content, occurredAt: 1 }]}
          />
        </ConfirmDialogProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  ));
  return view.container.querySelector('[data-selection-quote-body]')!;
}

it.each([json, '[\n  1,\n  2\n]'])('preserves the original lines and digits of a Claude JSON reply', async content => {
  const body = await reply(content);
  expect(body.querySelector('pre')?.textContent).toBe(content);
  expect(body.querySelector('strong')).toBeNull();
});

it('keeps Markdown for a Claude reply containing prose and a JSON example', async () => {
  const body = await reply('**Example**\n\n' + json);
  expect(body.querySelector('strong')?.textContent).toBe('Example');
});

it('does not reinterpret invalid JSON or change other providers', async () => {
  const invalid = await reply('{\n  **draft**\n}');
  expect(invalid.querySelector('strong')?.textContent).toBe('draft');
  const other = await reply(json, 'pi');
  expect(other.querySelector('strong')?.textContent).toBe('literal');
});
