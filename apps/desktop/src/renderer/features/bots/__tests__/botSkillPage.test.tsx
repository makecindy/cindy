// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotSettingsOp } from '../../../../shared/botRemoteSettings';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { BotProfile } from '../botStore';

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));

import { BotSettingsTargetContext } from '../botSettingsTarget';
import { BotSkillPage, type BotSkillPageView } from '../BotSkillPage';
import { createRemoteBotSettingsTarget } from '../remoteBotSettingsTarget';

const missing = 'bots.capabilities.learned.missing';
const failed = 'bots.capabilities.learned.loadFailed';
const skill = { slug: 'weekly', name: 'Weekly', description: 'Report', body: 'Saved body', enabled: true, updatedAt: '2026-01-02T00:00:00.000Z' };
const ok = (value: unknown) => ({ result: { ok: true, value }, effects: [] });
const offline = () => createIpcError('DEVICE_LINK_NOT_CONNECTED', 'offline');

function Page() {
  const [view, setView] = useState<BotSkillPageView | null>({ type: 'learned', slug: 'weekly' });
  return view
    ? <BotSkillPage bot={{ id: 'bot-1' } as BotProfile} view={view} onView={setView} onLearnedChanged={() => {}} />
    : null;
}

function renderPage() {
  const { target } = createRemoteBotSettingsTarget({
    deviceId: 'mac', deviceName: 'Studio', botId: 'bot-1',
    ops: new Set<BotSettingsOp>(['skills.read', 'skills.save']), online: () => true,
  });
  render(<BotSettingsTargetContext.Provider value={target}><Page /></BotSettingsTargetContext.Provider>);
}

beforeEach(() => {
  h.invoke.mockReset();
  Object.assign(window, { electronAPI: { deviceLink: { invoke: h.invoke } } });
});
afterEach(cleanup);

describe('learned skill page read failure', () => {
  it('reports an unreachable computer and reads the skill again on retry', async () => {
    h.invoke.mockRejectedValueOnce(offline());
    renderPage();
    expect(await screen.findByText(failed)).toBeTruthy();
    expect(screen.queryByText(missing)).toBeNull();
    h.invoke.mockResolvedValue(ok(skill));
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    expect(await screen.findByText('Saved body')).toBeTruthy();
    expect(screen.queryByText(failed)).toBeNull();
  });

  it('does not call a saved skill missing when the read after saving fails', async () => {
    let saved = false;
    h.invoke.mockImplementation(async (_device: string, _channel: string, [request]: [{ input: { op: string } }]) => {
      if (request.input.op === 'skills.save') saved = true;
      else if (saved) throw offline();
      return ok(skill);
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'bots.capabilities.learned.edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.capabilities.learned.save' }));
    await waitFor(() => expect(saved).toBe(true));
    expect(await screen.findByText(failed)).toBeTruthy();
    expect(screen.queryByText(missing)).toBeNull();
  });

  it.each([
    ['the skill was deleted', ok(null)],
    ['the teammate was deleted', { result: { ok: false, code: 'NOT_FOUND', message: 'gone' }, effects: [] }],
  ])('still says the skill is gone when %s', async (_label, response) => {
    h.invoke.mockResolvedValue(response);
    renderPage();
    expect(await screen.findByText(missing)).toBeTruthy();
    expect(screen.queryByText(failed)).toBeNull();
  });
});
