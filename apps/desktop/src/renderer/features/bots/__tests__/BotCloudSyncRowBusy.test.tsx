// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CompanionCloudActionResult,
  CompanionCloudSnapshot,
  CompanionLocalOnly,
} from '../../../../shared/companionCloud';

const h = vi.hoisted(() => ({ owner: { dataOwnerId: 'test-owner', generation: 0 } }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => h.owner,
  isDataOwnerGenerationCurrent: (owner: unknown) => owner === h.owner,
  isDataOwnerPushCurrent: () => true,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key }),
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => [],
  ensureBotProfilesLoaded: async () => undefined,
}));

import { BotCloudSyncRow } from '../BotCloudSyncRow';
import { BotHomeComputerSetting } from '../BotHomeComputerSetting';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';

const failed = 'bots.cloud.sync.failed:{"name":"Mia"}';
const stillClearing = 'bots.cloud.sync.stillClearing:{"name":"Mia"}';
const bot = { id: 'mia', name: 'Mia' };
const busy: CompanionCloudActionResult = { ok: false, code: 'BUSY' };

let snapshot: CompanionCloudSnapshot;
const setCompanionCloudSync = vi.fn(async (): Promise<CompanionCloudActionResult> => busy);

beforeEach(() => {
  snapshot = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', actors: [], demotedBotIds: [] };
  setCompanionCloudSync.mockReset().mockResolvedValue(busy);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        getCompanionCloudState: async () => snapshot,
        onCompanionCloudChanged: () => () => undefined,
        chatDisplayCache: async () => null,
        setCompanionCloudSync,
      },
    },
  });
});
afterEach(() => {
  cleanup();
  resetCompanionCloudStoreForTests();
});

const toggle = () => fireEvent.click(screen.getByRole('switch', { name: 'bots.cloud.sync.label' }));
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const alertText = async () => (await screen.findByRole('alert')).textContent;

async function answerAfter(localOnly: CompanionLocalOnly | undefined, open: () => unknown, confirm: string, next: CompanionLocalOnly) {
  let answer: (result: CompanionCloudActionResult) => void = () => undefined;
  setCompanionCloudSync.mockImplementationOnce(() => new Promise<CompanionCloudActionResult>((resolve) => { answer = resolve; }));
  const view = render(<BotCloudSyncRow bot={bot} localOnly={localOnly} />);
  await open();
  await press(confirm);
  view.rerender(<BotCloudSyncRow bot={bot} localOnly={next} />);
  answer(busy);
  return alertText();
}

describe('a busy answer from the cloud sync switch', () => {
  it('does not claim a deletion when turning sync on without one', async () => {
    render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    toggle();
    await press('bots.cloud.sync.onConfirm');
    expect(await alertText()).toBe(failed);
    expect(setCompanionCloudSync).toHaveBeenCalledWith('mia', true, undefined);
  });

  it('does not claim a deletion when turning sync off', async () => {
    render(<BotCloudSyncRow bot={bot} localOnly={undefined} />);
    toggle();
    await press('bots.cloud.sync.offConfirm');
    expect(await alertText()).toBe(failed);
    expect(setCompanionCloudSync).toHaveBeenCalledWith('mia', false, undefined);
  });

  it('does not ask to turn sync on when clearing the cloud was refused', async () => {
    const text = await answerAfter(
      { botId: 'mia' },
      () => press('bots.cloud.sync.clearAction'),
      'bots.cloud.sync.clearConfirm',
      { botId: 'mia', clearing: true },
    );
    expect(text).toBe(failed);
    expect(setCompanionCloudSync).toHaveBeenCalledWith('mia', false, { clearCloud: true });
  });

  it('explains a deletion that became known while turning sync on', async () => {
    const text = await answerAfter(
      { botId: 'mia' },
      toggle,
      'bots.cloud.sync.onConfirm',
      { botId: 'mia', clearing: true },
    );
    expect(text).toBe(stillClearing);
  });

  it('keeps buddies with the same name apart by id', async () => {
    const actor = { name: 'Mia', avatar: null, homeDeviceId: 'desk' };
    snapshot = {
      ...snapshot,
      actors: [
        { ...actor, id: 'actor-a', externalId: 'mia-a' },
        { ...actor, id: 'actor-b', externalId: 'mia-b' },
      ],
      localOnly: [{ botId: 'mia-a', clearing: true }, { botId: 'mia-b' }],
    };
    resetCompanionCloudStoreForTests(snapshot);
    render(
      <MemoryRouter>
        <BotHomeComputerSetting bot={{ id: 'mia-b', name: 'Mia' }} cloudSync />
      </MemoryRouter>,
    );
    toggle();
    await press('bots.cloud.sync.onConfirm');
    expect(await alertText()).toBe(failed);
    expect(setCompanionCloudSync).toHaveBeenCalledWith('mia-b', true, undefined);
  });

  it.each([
    ['finished', { botId: 'mia', cleared: true }],
    ['stopped', { botId: 'mia' }],
    ['synced again', undefined],
  ] as const)('drops the deletion notice once the deletion has %s', async (_outcome, after) => {
    let answer: (result: CompanionCloudActionResult) => void = () => undefined;
    setCompanionCloudSync.mockImplementationOnce(() => new Promise<CompanionCloudActionResult>((resolve) => { answer = resolve; }));
    const view = render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    toggle();
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', clearing: true }} />);
    await press('bots.cloud.sync.onConfirm');
    answer(busy);
    expect(await alertText()).toBe(stillClearing);
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={after} />);
    expect(screen.queryByRole('alert')).toBeNull();
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', clearing: true }} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not show the deletion notice when the deletion finished before the answer', async () => {
    let answer: (result: CompanionCloudActionResult) => void = () => undefined;
    setCompanionCloudSync.mockImplementationOnce(() => new Promise<CompanionCloudActionResult>((resolve) => { answer = resolve; }));
    const view = render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    toggle();
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', clearing: true }} />);
    await press('bots.cloud.sync.onConfirm');
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', cleared: true }} />);
    answer(busy);
    expect(await alertText()).toBe(failed);
  });

  it('keeps an unrelated failure when the deletion finishes', async () => {
    const view = render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', clearing: true }} />);
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    toggle();
    await press('bots.cloud.sync.onConfirm');
    expect(await alertText()).toBe(failed);
    view.rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', cleared: true }} />);
    expect(await alertText()).toBe(failed);
  });
});
