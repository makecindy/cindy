// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PluginUiEntry } from '@/cindy-brain/PluginUiContributions';
import { resetModelPickerRowActionCacheForTests } from '@/cindy-brain/pluginUiModelRowAction';
import { ModelRowPluginAction } from '../ModelRowPluginAction';

const mockReadPluginUiEntries = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  readPluginUiEntries: (...args: unknown[]) => mockReadPluginUiEntries(...args),
}));

function makeEntry(): PluginUiEntry {
  return {
    instanceId: 'root:model-connection-test',
    ghost: {
      dir: '/plugins/model-connection-test',
      enabled: true,
      approval: { state: 'approved', revision: 'rev-1' },
      manifest: { id: 'model-connection-test', name: 'Model Connection Test' },
    } as unknown as PluginUiEntry['ghost'],
    contribution: {
      id: 'test-model',
      title: 'Test connection',
      position: 'model-picker.row-action',
      icon: 'plug',
      tool: 'test_model_connection',
    },
  };
}

describe('ModelRowPluginAction', () => {
  const mcpApps = vi.fn();
  const target = {
    providerId: 'api-tokenrhythm',
    modelId: 'kimi-k2.6',
    agent: 'pi' as const,
    providerName: 'Token Rhythm',
    modelName: 'Kimi K2.6',
  };

  beforeEach(() => {
    mcpApps.mockReset();
    mockReadPluginUiEntries.mockReset();
    mockReadPluginUiEntries.mockReturnValue([makeEntry()]);
    window.electronAPI = {
      maker: { mcpApps },
    } as unknown as typeof window.electronAPI;
  });

  afterEach(() => {
    cleanup();
    resetModelPickerRowActionCacheForTests();
  });

  it('stops row click propagation, renders outcome, and retries from detail popover', async () => {
    mcpApps
      .mockResolvedValueOnce({
        structuredContent: {
          status: 'error',
          summary: 'Connection failed',
          detail: 'Model not enabled for current key',
        },
      })
      .mockResolvedValueOnce({
        structuredContent: {
          status: 'ok',
          latencyMs: 286,
          summary: 'Connected · 286 ms',
        },
      });

    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <ModelRowPluginAction entry={makeEntry()} target={target} disabled={false} overlayClassName="z-modal-popover-nested" />
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Test connection' });
    fireEvent.click(trigger);

    expect(onRowClick).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(trigger.dataset.rowPluginActionStatus).toBe('error');
    });

    fireEvent.click(trigger);
    expect(onRowClick).not.toHaveBeenCalled();
    expect((await screen.findByText('Model not enabled for current key')).closest('.z-modal-popover-nested')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => {
      expect(trigger.dataset.rowPluginActionStatus).toBe('ok');
    });
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('displays latency even when summary contains the letter s', async () => {
    mcpApps.mockResolvedValueOnce({
      structuredContent: {
        status: 'ok',
        latencyMs: 286,
        summary: 'Success',
      },
    });

    render(<ModelRowPluginAction entry={makeEntry()} target={target} disabled={false} />);
    const trigger = screen.getByRole('button', { name: 'Test connection' });
    fireEvent.click(trigger);

    await waitFor(() => {
      expect(trigger.dataset.rowPluginActionStatus).toBe('ok');
    });

    fireEvent.click(trigger);
    expect(await screen.findByText('Success')).toBeTruthy();
    expect(screen.getByText('286 ms')).toBeTruthy();
  });
});
