// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LegacyMigrationDialog } from '../LegacyMigrationDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed' | null;

function installLegacyMigrationApi(
  phase: LegacyMigrationPhase,
  stage: 'db' | 'media' | 'dialogues' | 'browser' | null = null,
) {
  let listener: ((state: { phase: LegacyMigrationPhase; stage?: 'db' | 'media' | 'dialogues' | 'browser' | null }) => void) | null = null;
  const api = {
    legacyMigration: {
      getState: vi.fn().mockResolvedValue({ phase, stage }),
      onState: vi.fn((cb: typeof listener) => {
        listener = cb;
        return () => {
          listener = null;
        };
      }),
      confirm: vi.fn().mockResolvedValue(undefined),
    },
  };
  (window as unknown as { electronAPI: typeof api }).electronAPI = api;
  return {
    ...api.legacyMigration,
    emit: (next: { phase: LegacyMigrationPhase; stage?: 'db' | 'media' | 'dialogues' | 'browser' | null }) =>
      listener?.(next),
  };
}

describe('LegacyMigrationDialog states', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('legacy-confirm:确认态显示说明与唯一确认按钮', async () => {
    const api = installLegacyMigrationApi('confirm');
    render(<LegacyMigrationDialog />);

    expect(await screen.findByRole('dialog')).toBeTruthy();
    const button = await screen.findByRole('button', {
      name: 'legacyMigration.confirm',
    });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('legacyMigration.title')).toBeTruthy();
    expect(screen.getByText('legacyMigration.description')).toBeTruthy();
    expect(api.onState).toHaveBeenCalled();
  });

  it('legacy-confirm:点击容器不关闭(仅 failed 态可解除)', async () => {
    const api = installLegacyMigrationApi('confirm');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(dialog);
    expect(api.confirm).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('legacy-running:运行态显示当前阶段文案,按钮进禁用 loading', async () => {
    installLegacyMigrationApi('running', 'media');
    render(<LegacyMigrationDialog />);

    expect(await screen.findByRole('dialog')).toBeTruthy();
    const button = await screen.findByRole('button', {
      name: /legacyMigration.stage.media/,
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('legacyMigration.description')).toBeTruthy();
  });

  it('legacy-running:慢返回的 getState 不会覆盖已收到的 onState 阶段推送', async () => {
    let resolveGetState!: (value: { phase: LegacyMigrationPhase; stage?: null }) => void;
    const api = installLegacyMigrationApi('running', null);
    api.getState.mockImplementationOnce(
      () => new Promise((resolve) => { resolveGetState = resolve; }),
    );
    render(<LegacyMigrationDialog />);
    api.emit({ phase: 'running', stage: 'browser' });
    expect(await screen.findByRole('button', { name: /legacyMigration.stage.browser/ })).toBeTruthy();
    resolveGetState({ phase: 'running', stage: null });
    await Promise.resolve();
    expect(screen.getByRole('button', { name: /legacyMigration.stage.browser/ })).toBeTruthy();
  });

  it('legacy-failed:失败态显示明确继续使用按钮且仍支持点击任意处关闭并清 main 态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    const continueBtn = await screen.findByRole('button', { name: 'legacyMigration.continueUsing' });
    expect((continueBtn as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('legacyMigration.failedTitle')).toBeTruthy();
    expect(screen.getByText('legacyMigration.failedDescription')).toBeTruthy();

    fireEvent.click(dialog);
    expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('legacy-failed:点击继续使用按钮关闭并清 main 态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const continueBtn = await screen.findByRole('button', { name: 'legacyMigration.continueUsing' });
    fireEvent.click(continueBtn);
    expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('legacy-failed:Escape 关闭并清 main 态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('legacy-failed:Enter 关闭并清 main 态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('legacy-failed:Space 关闭并清 main 态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: ' ' });
    expect(api.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
