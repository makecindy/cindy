// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PluginEngineUsageChip } from '../PluginEngineUsageChip';

const reading = (remainingPercent: number) => ({
  updatedAt: Date.now(),
  windows: [{ label: 'Gemini', remainingPercent }],
});

let hidden = false;
let owner = 0;

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
  setDataOwnerGeneration(`quota-polling-${++owner}`);
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function setVisibility(nextHidden: boolean) {
  hidden = nextHidden;
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  await tick(0);
}

type ChipProps = Partial<React.ComponentProps<typeof PluginEngineUsageChip>>;

async function setup(read: ReturnType<typeof vi.fn>, props: ChipProps = {}) {
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: {
      'todaySpend.claude.windowSegment': '{{label}} {{remaining}}',
      'quotaCard.usageTitle': 'Usage',
      'providerShare.insights.updated': 'Updated {{time}}',
    } } },
  });
  vi.stubGlobal('electronAPI', { maker: { getPluginEngineUsage: read }, deviceLink: { invoke: read } });
  const element = (next: ChipProps = {}) => (
    <I18nextProvider i18n={i18n}>
      <PluginEngineUsageChip engineKey="agy:agy" deviceId={null} running {...props} {...next} />
    </I18nextProvider>
  );
  const view = render(element());
  await tick(0);
  return { ...view, update: async (next: ChipProps) => {
    view.rerender(element(next));
    await tick(0);
  } };
}

const chipText = () => screen.getByTestId('task-usage-trigger').textContent;

describe('PluginEngineUsageChip running Antigravity quota checks', () => {
  it('reads the existing quota about once a minute while visible and running, without forcing', async () => {
    const read = vi.fn()
      .mockResolvedValueOnce(reading(73))
      .mockResolvedValueOnce(reading(61))
      .mockResolvedValue(reading(48));
    await setup(read);
    await tick(59_000);
    expect(read).toHaveBeenCalledTimes(1);
    await tick(1_100);
    expect(chipText()).toBe('Gemini 61%');
    await tick(60_100);
    expect(chipText()).toBe('Gemini 48%');
    expect(read.mock.calls).toEqual(Array(3).fill(['agy:agy']));
    expect(screen.getAllByTestId('task-usage-trigger')).toHaveLength(1);
  });

  it('starts when a turn starts and stops after the deferred end read and one settling read', async () => {
    const read = vi.fn().mockImplementation(async () => reading(73));
    const view = await setup(read, { running: false });
    await tick(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    await view.update({ running: true });
    expect(read).toHaveBeenCalledTimes(2);
    await tick(10_000);
    await view.update({ running: false });
    expect(read).toHaveBeenCalledTimes(2);
    await tick(50_100);
    expect(read).toHaveBeenCalledTimes(3);
    await tick(179_000);
    expect(read).toHaveBeenCalledTimes(3);
    await tick(1_100);
    expect(read).toHaveBeenCalledTimes(4);
    await tick(90 * 60_000);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('still reads once after a turn that ended while a read was in flight', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof reading>>();
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(async () => reading(41));
    const view = await setup(read);
    await view.update({ running: false });
    await act(async () => { pending.resolve(reading(73)); });
    await tick(60_100);
    expect(chipText()).toBe('Gemini 41%');
    await tick(179_000);
    expect(read).toHaveBeenCalledTimes(2);
    await tick(1_100);
    expect(read).toHaveBeenCalledTimes(3);
    await tick(90 * 60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('stops while hidden or unmounted and resumes when visible again', async () => {
    const read = vi.fn().mockImplementation(async () => reading(73));
    const view = await setup(read);
    await setVisibility(true);
    await tick(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
    await setVisibility(false);
    expect(read).toHaveBeenCalledTimes(2);
    await tick(60_100);
    expect(read).toHaveBeenCalledTimes(3);
    view.unmount();
    await tick(5 * 60_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps the last value on failure and does not retry faster than once a minute', async () => {
    const read = vi.fn().mockResolvedValueOnce(reading(73)).mockRejectedValue(new Error('synthetic'));
    await setup(read);
    await tick(60_100);
    expect(read).toHaveBeenCalledTimes(2);
    await tick(59_000);
    expect(read).toHaveBeenCalledTimes(2);
    await tick(1_100);
    expect(read).toHaveBeenCalledTimes(3);
    expect(chipText()).toContain('Gemini 73%');
    expect(chipText()).toContain('Updated ');
  });

  it('shows the last successful update time while periodic reads fail, then clears it on recovery', async () => {
    const firstUpdatedAt = Date.now();
    const formatUpdatedAt = (value: number) => new Intl.DateTimeFormat('en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(value);
    const read = vi.fn()
      .mockResolvedValueOnce({
        updatedAt: firstUpdatedAt,
        windows: [{ label: 'Gemini', remainingPercent: 73 }],
      })
      .mockRejectedValueOnce(new Error('synthetic'))
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => reading(61))
      .mockResolvedValue(reading(48));
    await setup(read);
    expect(chipText()).toBe('Gemini 73%');
    expect(chipText()).not.toContain('Updated');

    await tick(60_100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(chipText()).toContain('Gemini 73%');
    expect(chipText()).toContain(`Updated ${formatUpdatedAt(firstUpdatedAt)}`);

    await tick(60_100);
    expect(read).toHaveBeenCalledTimes(3);
    expect(chipText()).toContain('Gemini 73%');
    expect(chipText()).toContain(`Updated ${formatUpdatedAt(firstUpdatedAt)}`);
    expect(chipText()).not.toContain(formatUpdatedAt(firstUpdatedAt + 120_000));

    await tick(60_100);
    expect(read).toHaveBeenCalledTimes(4);
    expect(chipText()).toBe('Gemini 61%');
    expect(chipText()).not.toContain('Updated');
  });

  it.each<[string, ChipProps]>([
    ['another engine', { engineKey: 'other:dsh' }],
    ['another engine that borrows the name', { engineKey: 'other:dsh', name: 'Antigravity' }],
    ['another computer', { deviceId: 'computer-a' }],
    ['a borrowed engine', { hosted: true, sessionId: 'synthetic-task' }],
    ['a task controlled on another computer', { hostedForDeviceId: 'computer-a' }],
  ])('adds no reads for %s', async (_case, props) => {
    const read = vi.fn().mockImplementation(async () => reading(73));
    await setup(read, props);
    await tick(10 * 60_000);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
