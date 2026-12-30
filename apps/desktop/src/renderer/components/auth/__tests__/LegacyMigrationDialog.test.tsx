// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LegacyMigrationDialog } from '../LegacyMigrationDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed' | 'kept' | null;

function installLegacyMigrationApi(
  phase: LegacyMigrationPhase,
  stage: 'db' | 'media' | 'dialogues' | 'browser' | null = null,
  startsEmpty?: boolean,
) {
  let listener: ((state: { phase: LegacyMigrationPhase; stage?: 'db' | 'media' | 'dialogues' | 'browser' | null }) => void) | null = null;
  const api = {
    legacyMigration: {
      getState: vi.fn().mockResolvedValue({ phase, stage, startsEmpty }),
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

  it('legacy-confirm:点击容器不关闭', async () => {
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

  it.each([
    { startsEmpty: true, description: 'legacyMigration.failedDescription' },
    { startsEmpty: false, description: 'legacyMigration.failedFilesDescription' },
  ])('legacy-failed:startsEmpty=$startsEmpty 时说明继续使用的后果', async ({ startsEmpty, description }) => {
    installLegacyMigrationApi('failed', null, startsEmpty);
    render(<LegacyMigrationDialog />);

    const retry = await screen.findByRole('button', { name: 'legacyMigration.retry' });
    expect(document.activeElement).toBe(retry);
    expect(screen.getByRole('button', { name: 'legacyMigration.continueUsing' })).toBeTruthy();
    expect(screen.getByText('legacyMigration.failedTitle')).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
  });

  it('legacy-failed:重试留在弹窗内并回到运行态', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    fireEvent.click(await screen.findByRole('button', { name: 'legacyMigration.retry' }));
    expect(api.confirm.mock.calls).toEqual([['retry']]);
    expect(
      (screen.getByRole('button', { name: 'legacyMigration.migrating' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByRole('button', { name: 'legacyMigration.continueUsing' })).toBeNull();
  });

  it('legacy-failed:继续使用关闭弹窗', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    fireEvent.click(await screen.findByRole('button', { name: 'legacyMigration.continueUsing' }));
    expect(api.confirm.mock.calls).toEqual([['continue']]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('legacy-failed:点击空白处或按键不会替用户做选择', async () => {
    const api = installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(dialog);
    for (const key of ['Escape', 'Enter', ' ']) fireEvent.keyDown(dialog, { key });
    expect(api.confirm).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('legacy-failed:Tab 在两个按钮之间循环', async () => {
    installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    const retry = screen.getByRole('button', { name: 'legacyMigration.retry' });
    const continueUsing = screen.getByRole('button', { name: 'legacyMigration.continueUsing' });
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(document.activeElement).toBe(continueUsing);
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(retry);
  });

  it('legacy-failed:两个按钮都具备键盘焦点框样式', async () => {
    installLegacyMigrationApi('failed');
    render(<LegacyMigrationDialog />);

    const retry = await screen.findByRole('button', { name: 'legacyMigration.retry' });
    const continueUsing = screen.getByRole('button', { name: 'legacyMigration.continueUsing' });
    for (const button of [retry, continueUsing]) {
      expect(button.className).toContain('focus-visible:ring-2');
      expect(button.className).toContain('focus-visible:ring-[var(--focus-ring)]');
      expect(button.className).toContain('focus-visible:ring-offset-2');
      expect(button.className).toContain('focus-visible:ring-offset-[var(--login-callback-card-bg)]');
    }
  });

  it('legacy-kept: says the old data was not moved and closes only from its button', async () => {
    const api = installLegacyMigrationApi('kept');
    render(<LegacyMigrationDialog />);

    const dialog = await screen.findByRole('dialog');
    const button = screen.getByRole('button', { name: 'legacyMigration.confirm' });
    expect(document.activeElement).toBe(button);
    expect(screen.getByText('legacyMigration.keptTitle')).toBeTruthy();
    expect(screen.getByText('legacyMigration.keptDescription')).toBeTruthy();
    for (const key of ['Escape', 'Enter', ' ']) fireEvent.keyDown(dialog, { key });
    expect(api.confirm).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(api.confirm.mock.calls).toEqual([[]]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
