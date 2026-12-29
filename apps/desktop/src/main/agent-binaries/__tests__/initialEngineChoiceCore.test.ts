import { describe, expect, it, vi } from 'vitest';
import { createInitialEngineChoiceRunner, type InitialEngineChoicePorts } from '../initialEngineChoiceCore.js';

function createFixture(overrides: Partial<InitialEngineChoicePorts> = {}) {
  let quitting = false;
  let needsChoice = true;
  const ports: InitialEngineChoicePorts = {
    isQuitting: () => quitting,
    needsChoice: () => needsChoice,
    isUnattended: () => false,
    isWindows: false,
    userDataPath: () => '/tmp/cindy-user-data',
    translate: (key) => key,
    showPrompt: vi.fn(async () => 0),
    showWarning: vi.fn(async () => {}),
    chooseEngineRoot: vi.fn(async () => undefined),
    chooseWindowsLocalEngine: vi.fn(async () => ({})),
    onWindowsLocalEngineError: vi.fn(),
    selectInitialEngineRoot: vi.fn(() => {
      needsChoice = false;
    }),
    syncEngineRootProcessMarkers: vi.fn(),
    onEngineRootError: vi.fn(),
    ...overrides,
  };
  return {
    ports,
    setQuitting: (value: boolean) => {
      quitting = value;
    },
    setNeedsChoice: (value: boolean) => {
      needsChoice = value;
    },
  };
}

describe('createInitialEngineChoiceRunner', () => {
  it('returns true immediately without prompting when initial choice is not needed', async () => {
    const { ports, setNeedsChoice } = createFixture();
    setNeedsChoice(false);
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(vi.fn())).resolves.toBe(true);
    expect(ports.showPrompt).not.toHaveBeenCalled();
    expect(ports.selectInitialEngineRoot).not.toHaveBeenCalled();
  });

  it('uses the default directory without prompting on an unattended machine', async () => {
    const { ports } = createFixture({ isUnattended: () => true });
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(Promise.all([runner.ensure(vi.fn()), runner.ensure(vi.fn())])).resolves.toEqual([true, true]);
    expect(ports.selectInitialEngineRoot).toHaveBeenCalledExactlyOnceWith('');
    expect(ports.syncEngineRootProcessMarkers).toHaveBeenCalledOnce();
    expect(ports.showPrompt).not.toHaveBeenCalled();
  });

  it('continues startup without a warning when an unattended machine cannot save the default', async () => {
    const { ports } = createFixture({
      isUnattended: () => true,
      selectInitialEngineRoot: vi.fn(() => {
        throw new Error('unavailable');
      }),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(vi.fn())).resolves.toBe(true);
    expect(ports.onEngineRootError).toHaveBeenCalledOnce();
    expect(ports.showPrompt).not.toHaveBeenCalled();
    expect(ports.showWarning).not.toHaveBeenCalled();
  });

  it('aborts immediately without prompting when app is already quitting', async () => {
    const { ports, setQuitting } = createFixture();
    setQuitting(true);
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(vi.fn())).resolves.toBe(false);
    expect(ports.showPrompt).not.toHaveBeenCalled();
    expect(ports.selectInitialEngineRoot).not.toHaveBeenCalled();
  });

  it('aborts without persisting engine root when quit begins while prompt is open', async () => {
    const promptGate = Promise.withResolvers<number>();
    const { ports, setQuitting } = createFixture({
      showPrompt: vi.fn(() => promptGate.promise),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    const pending = runner.ensure(vi.fn());
    expect(ports.showPrompt).toHaveBeenCalledOnce();

    setQuitting(true);
    promptGate.resolve(0);

    await expect(pending).resolves.toBe(false);
    expect(ports.selectInitialEngineRoot).not.toHaveBeenCalled();
    expect(ports.syncEngineRootProcessMarkers).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent check-environment calls into a single async prompt', async () => {
    const promptGate = Promise.withResolvers<number>();
    const { ports } = createFixture({
      showPrompt: vi.fn(() => promptGate.promise),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    const first = runner.ensure(vi.fn());
    const second = runner.ensure(vi.fn());
    expect(ports.showPrompt).toHaveBeenCalledOnce();

    promptGate.resolve(0);

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(ports.selectInitialEngineRoot).toHaveBeenCalledExactlyOnceWith('');
    expect(ports.syncEngineRootProcessMarkers).toHaveBeenCalledOnce();
  });

  it('aborts without saving when quit begins while custom directory picker is open', async () => {
    const pickerGate = Promise.withResolvers<string | undefined>();
    const { ports, setQuitting } = createFixture({
      showPrompt: vi.fn(async () => 1),
      chooseEngineRoot: vi.fn(() => pickerGate.promise),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    const pending = runner.ensure(vi.fn());
    await vi.waitFor(() => expect(ports.chooseEngineRoot).toHaveBeenCalledOnce());

    setQuitting(true);
    pickerGate.resolve('/custom/engines');

    await expect(pending).resolves.toBe(false);
    expect(ports.selectInitialEngineRoot).not.toHaveBeenCalled();
  });

  it('skips warning dialog when quit begins before engine root error warning can display', async () => {
    const { ports, setQuitting } = createFixture({
      showPrompt: vi.fn(async () => 1),
      chooseEngineRoot: vi.fn(async () => '/bad/dir'),
      selectInitialEngineRoot: vi.fn(() => {
        setQuitting(true);
        throw new Error('unavailable');
      }),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(vi.fn())).resolves.toBe(false);
    expect(ports.onEngineRootError).toHaveBeenCalledOnce();
    expect(ports.showWarning).not.toHaveBeenCalled();
  });

  it('retries after custom directory cancellation and persists once a valid directory is chosen', async () => {
    const { ports } = createFixture({
      showPrompt: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(1),
      chooseEngineRoot: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce('/valid/engines'),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(vi.fn())).resolves.toBe(true);
    expect(ports.showPrompt).toHaveBeenCalledTimes(2);
    expect(ports.selectInitialEngineRoot).toHaveBeenCalledExactlyOnceWith('/valid/engines');
    expect(ports.syncEngineRootProcessMarkers).toHaveBeenCalledOnce();
  });

  it('verifies trusted renderer and appends chosen Windows local engine path to prompt detail', async () => {
    const assertTrusted = vi.fn();
    const { ports } = createFixture({
      isWindows: true,
      showPrompt: vi.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(0),
      chooseWindowsLocalEngine: vi.fn(async () => ({ path: 'D:\\tools\\claude.exe' })),
    });
    const runner = createInitialEngineChoiceRunner(ports);

    await expect(runner.ensure(assertTrusted)).resolves.toBe(true);
    expect(assertTrusted).toHaveBeenCalledOnce();
    expect(ports.chooseWindowsLocalEngine).toHaveBeenCalledExactlyOnceWith('claude-code');
    expect(ports.showPrompt).toHaveBeenNthCalledWith(2, expect.objectContaining({
      detail: '/tmp/cindy-user-data\nD:\\tools\\claude.exe',
    }));
  });
});
