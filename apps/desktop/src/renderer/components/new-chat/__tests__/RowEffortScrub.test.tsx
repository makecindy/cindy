// @vitest-environment jsdom

import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  unifiedModelEntries,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';

import type { Effort } from '@/lib/userPreferences.types';
import type { PluginEngineChoice } from '@/lib/pluginEngineSelection';
import type { PluginEngineEffort } from '../../../../shared/pluginEngines';

const LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
};

const i18nValue = {
  i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  t: (key: string, opts?: Record<string, unknown>) => {
    if (key.startsWith('effortLevels.')) {
      const level = key.slice('effortLevels.'.length);
      return LABELS[level] ?? String(opts?.defaultValue ?? level);
    }
    return String(opts?.defaultValue ?? key);
  },
};

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => i18nValue,
}));
vi.mock('@/hooks/usePluginEngineUsage', () => ({
  usePluginEngineUsage: () => ({ usage: null, now: 0 }),
  useMixedBalanceLookup: () => () => null,
}));
vi.mock('@/lib/modelDisplayNames', () => ({
  localizedModelName: (name: string) => name,
}));
vi.mock('@/lib/modelDescriptions', () => ({
  localizedModelDescription: () => null,
}));

import { EffortQuickMenu, EffortQuickMenuPopover } from '../EffortQuickMenu';
import { ModelGroupsPickerSection, type ModelGroupQuickEffortConfig } from '../ModelGroupsPickerSection';
import { PluginEngineFavoriteRow, PluginEnginesSection } from '../PluginEnginesSection';
import { UnifiedModelRow } from '../UnifiedModelRow';
import {
  EFFORT_DRAG_START_PX,
  EFFORT_LONG_PRESS_MS,
  effortScrubStepPx,
  useEffortQuickMenuState,
} from '../useEffortScrubGesture';
import { sameAnchor, type UnifiedAnchor, type UnifiedRowConfig } from '../unifiedModelSelection';

const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'max'];

function createPointerEvent(
  type: string,
  init: {
    clientX?: number;
    clientY?: number;
    pointerId?: number;
    button?: number;
    isPrimary?: boolean;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

const sampleProvider: ProviderView = {
  id: 'openai',
  name: 'OpenAI',
  source: 'builtin',
  auth: { method: 'apiKey' },
  connected: true,
  agents: ['codex'],
  routing: { codex: { upstream: 'https://api.example.test', authStrategy: 'api-key-header' } },
  models: {
    codex: [
      {
        id: 'gpt-5.6',
        name: 'GPT-5.6',
        contextWindow: 200000,
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
        mode: 'chat',
        defaultEnabled: true,
      },
    ],
  },
};

const sampleEntry: UnifiedModelEntry = unifiedModelEntries({
  providers: [sampleProvider],
  agents: ['codex'],
  isVisible: () => true,
  scope: 'draft',
})[0]!;

function makeUnifiedRowConfig(overrides: Partial<UnifiedRowConfig> = {}): UnifiedRowConfig {
  return {
    engine: 'codex',
    agent: 'codex',
    wireModelId: 'gpt-5.6',
    capability: sampleEntry.capabilities.codex!,
    efforts: ['low', 'medium', 'high', 'max'],
    effort: 'medium',
    fast: false,
    fastCapable: false,
    customized: false,
    ...overrides,
  };
}

function UnifiedRowHost({
  initialEffort = 'medium',
  configOverrides,
  onEffortChange,
  onSelectRow,
}: {
  initialEffort?: Effort | null;
  configOverrides?: Partial<UnifiedRowConfig>;
  onEffortChange: (effort: Effort) => void | boolean | Promise<void | boolean>;
  onSelectRow: () => void;
}) {
  const [effort, setEffort] = useState<Effort | null>(initialEffort);
  const quickMenu = useEffortQuickMenuState<UnifiedAnchor>(sameAnchor);
  const entry = sampleEntry;
  const anchor: UnifiedAnchor = { kind: 'model', providerId: 'openai', modelId: 'gpt-5.6' };
  const config = makeUnifiedRowConfig({ effort, ...configOverrides });

  const commitEffort = (next: Effort) => {
    setEffort(next);
    return onEffortChange(next);
  };

  return (
    <div role="listbox">
      <UnifiedModelRow
        entry={entry}
        anchor={anchor}
        config={config}
        selected={false}
        active={false}
        isFavoriteRow={false}
        justFavorited={false}
        interactionDisabled={false}
        effortLabelOf={(_agent, e) => LABELS[e] ?? e}
        providers={[sampleProvider]}
        onReveal={() => {}}
        onRevealForKeyboard={() => {}}
        onSelect={onSelectRow}
        onQuickConfig={(a, el) => quickMenu.toggle(a, el)}
        quickConfigOpen={quickMenu.isOpen(anchor)}
        quickEffortScrub={{
          onEffortChange: commitEffort,
          onScrubStart: (a, el, pos) => quickMenu.openForScrub(a, el, pos),
          onScrubMove: quickMenu.updateScrubPos,
          onScrubEnd: (a, outcome) => quickMenu.endScrub(a, outcome),
        }}
      />
      {quickMenu.active && (
        <EffortQuickMenuPopover
          anchor={quickMenu.active.element}
          label="GPT-5.6 options"
          scrubbing={quickMenu.active.scrubbing}
          scrubbingRef={quickMenu.scrubbingRef}
          onClose={() => {
            if (quickMenu.active) quickMenu.closeIf(quickMenu.active.key);
          }}
        >
          <EffortQuickMenu
            efforts={config.efforts}
            effort={config.effort}
            recommended="medium"
            labelOf={(e) => LABELS[e] ?? e}
            onEffortChange={commitEffort}
            speed={null}
            externalDragChannel={quickMenu.dragChannel}
          />
        </EffortQuickMenuPopover>
      )}
    </div>
  );
}

function makePluginEngine(): PluginEngineChoice {
  return {
    key: 'plugin-cli',
    ghostId: 'plugin-cli',
    harnessId: 'plugin-cli',
    providerId: 'plugin-cli',
    name: 'Plugin CLI',
    availability: { state: 'available' },
    permissionModes: [],
    defaultPermissionMode: 'default',
    models: [
      {
        id: 'model-a',
        displayName: 'Model Alpha',
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'medium',
      },
    ],
  };
}

describe('Unified row-level effort long-press drag scrubbing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });

  it('UnifiedModelRow: supports long-press drag, previews row + slider, commits on release, and never triggers row selection', async () => {
    const onEffortChange = vi.fn();
    const onSelectRow = vi.fn();
    render(<UnifiedRowHost onEffortChange={onEffortChange} onSelectRow={onSelectRow} />);

    const row = screen.getByRole('option');
    const button = row.querySelector('[data-row-quick-config]') as HTMLButtonElement;
    const step = effortScrubStepPx(EFFORTS.length);

    expect(button.textContent).toContain('中');

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    expect(button.getAttribute('data-scrubbing')).toBe('true');
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    expect(document.body.style.cursor).toBe('ew-resize');

    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 120 }));
    expect(button.textContent).toContain('高');
    expect(document.querySelector('[data-effort-quick-value]')?.getAttribute('data-effort-quick-value')).toBe('high');
    expect(onEffortChange).not.toHaveBeenCalled();

    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step * 2, clientY: 120 }));
    expect(button.textContent).toContain('最高');
    expect(document.querySelector('[data-effort-quick-value]')?.getAttribute('data-effort-quick-value')).toBe('max');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step * 2, clientY: 120 }));
      fireEvent.click(row, { detail: 1 });
    });

    expect(onEffortChange).toHaveBeenCalledExactlyOnceWith('max');
    expect(onSelectRow).not.toHaveBeenCalled();
    expect(button.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
    expect(button.textContent).toContain('最高');

    fireEvent(row, createPointerEvent('pointerdown', { clientX: 80, clientY: 120 }));
    fireEvent(row, createPointerEvent('pointerup', { clientX: 80, clientY: 120 }));
    fireEvent.click(row, { detail: 1 });
    expect(onSelectRow).toHaveBeenCalledTimes(1);
  });

  it('UnifiedModelRow: enters scrubbing immediately on horizontal drag and allows re-scrubbing when popover is already open', async () => {
    const onEffortChange = vi.fn();
    const onSelectRow = vi.fn();
    render(<UnifiedRowHost initialEffort="high" onEffortChange={onEffortChange} onSelectRow={onSelectRow} />);

    const button = document.querySelector('[data-row-quick-config]') as HTMLButtonElement;
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 300, clientY: 120 }));
    fireEvent(
      document,
      createPointerEvent('pointermove', { clientX: 300 - EFFORT_DRAG_START_PX - step * 2, clientY: 120 }),
    );
    expect(button.getAttribute('data-scrubbing')).toBe('true');
    expect(button.textContent).toContain('低');

    await act(async () => {
      fireEvent(
        document,
        createPointerEvent('pointerup', { clientX: 300 - EFFORT_DRAG_START_PX - step * 2, clientY: 120 }),
      );
      fireEvent.click(button, { detail: 1 });
    });
    expect(onEffortChange).toHaveBeenCalledWith('low');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 120 }));
    fireEvent.click(button, { detail: 1 });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 120 }));
    expect(button.textContent).toContain('中');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step, clientY: 120 }));
      fireEvent.click(button, { detail: 1 });
    });
    expect(onEffortChange).toHaveBeenLastCalledWith('medium');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(onSelectRow).not.toHaveBeenCalled();
  });

  it('UnifiedModelRow: cancels dragging when a catalog refresh leaves only speed controls', () => {
    const onEffortChange = vi.fn();
    const onSelectRow = vi.fn();
    const view = (fastOnly: boolean) => (
      <UnifiedRowHost
        configOverrides={fastOnly ? { efforts: [], effort: null, fastCapable: true } : { fastCapable: true }}
        onEffortChange={onEffortChange}
        onSelectRow={onSelectRow}
      />
    );
    const { rerender } = render(view(false));
    const button = screen.getByRole('option').querySelector('[data-row-quick-config]') as HTMLButtonElement;
    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200 }));
    fireEvent(document, createPointerEvent('pointermove', { clientX: 250 }));
    expect(button.getAttribute('aria-expanded')).toBe('true');

    rerender(view(true));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 250 }));
    expect(button.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(button, { detail: 1 });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-row-quick-menu]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onSelectRow).not.toHaveBeenCalled();
  });

  it('UnifiedModelRow: does not start effort scrub for fast-only rows without an effort slider', () => {
    const onEffortChange = vi.fn();
    const onSelectRow = vi.fn();
    render(
      <UnifiedRowHost
        initialEffort={null}
        configOverrides={{ efforts: [], effort: null, fastCapable: true }}
        onEffortChange={onEffortChange}
        onSelectRow={onSelectRow}
      />,
    );

    const button = document.querySelector('[data-row-quick-config]') as HTMLButtonElement;
    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS + 50);
    });
    expect(button.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  it('ModelGroupsPickerSection: supports long-press drag from mixed unselected state and cancels cleanly on Escape', async () => {
    const onEffortChange = vi.fn();
    const onSelect = vi.fn();
    const onPicked = vi.fn();
    const activeEffort: ModelGroupQuickEffortConfig = {
      label: '自定义',
      title: '专家',
      efforts: EFFORTS,
      effort: null,
      recommended: null,
      unselectedLabel: '自定义',
      labelOf: (e) => LABELS[e] ?? e,
      onEffortChange,
    };

    render(
      <ModelGroupsPickerSection
        picker={{
          config: {
            routes: [
              {
                id: 'expert',
                name: '专家',
                strategy: 'order',
                effort: 'high',
                candidates: [],
              },
            ],
          },
          active: { type: 'route', id: 'expert' },
          onSelect,
        }}
        query=""
        onPicked={onPicked}
        activeEffort={activeEffort}
      />,
    );

    const button = document.querySelector('[data-model-group-row-effort]') as HTMLButtonElement;
    const row = button.closest('[role="option"]') as HTMLElement;
    const step = effortScrubStepPx(EFFORTS.length);
    expect(button.textContent).toContain('自定义');

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 100 }));
    expect(button.textContent).toContain('高');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(button.textContent).toContain('自定义');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step, clientY: 100 }));
    fireEvent.click(row, { detail: 1 });
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 100 }));
    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step, clientY: 100 }));
      fireEvent.click(row, { detail: 1 });
    });

    expect(onEffortChange).toHaveBeenCalledExactlyOnceWith('high');
    expect(onSelect).not.toHaveBeenCalled();
    expect(onPicked).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('PluginEnginesSection: supports long-press drag, keeps popover on idle long-press, and yields to vertical scroll', async () => {
    const onSelect = vi.fn();
    const onSelectEffort = vi.fn();
    const onPicked = vi.fn();
    const engine = makePluginEngine();

    render(
      <PluginEnginesSection
        picker={{
          engines: [engine],
          active: { providerId: 'plugin-cli', modelId: 'model-a', effort: 'medium' },
          onSelect,
          onSelectEffort,
        }}
        query=""
        onPicked={onPicked}
        configurationEnabled
      />,
    );

    const button = document.querySelector('[data-plugin-engine-effort]') as HTMLButtonElement;
    const row = button.closest('[role="option"]') as HTMLElement;
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    const verticalMove = createPointerEvent('pointermove', { clientX: 200, clientY: 124 });
    fireEvent(document, verticalMove);
    expect(verticalMove.defaultPrevented).toBe(false);
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS + 50);
    });
    expect(button.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    fireEvent(row, createPointerEvent('pointerup', { clientX: 200, clientY: 124 }));
    fireEvent.click(row, { detail: 1 });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onPicked).not.toHaveBeenCalled();
    expect(onSelectEffort).not.toHaveBeenCalled();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 100 }));
    fireEvent.click(button, { detail: 1 });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    expect(onSelectEffort).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 100 }));
    expect(button.textContent).toContain('高');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step, clientY: 100 }));
      fireEvent.click(row, { detail: 1 });
    });

    expect(onSelectEffort).toHaveBeenCalledExactlyOnceWith({
      providerId: 'plugin-cli',
      modelId: 'model-a',
      effort: 'high',
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onPicked).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('PluginEngineFavoriteRow: supports long-press drag scrubbing on favorite row effort trigger', async () => {
    const onEffortChange = vi.fn();
    const onSelect = vi.fn();
    const engine = makePluginEngine();

    function FavoriteHost() {
      const [effort, setEffort] = useState<PluginEngineEffort>('medium');
      const quickMenu = useEffortQuickMenuState<UnifiedAnchor>(sameAnchor);
      const anchor: UnifiedAnchor = { kind: 'fav', uid: 'fav-1', providerId: 'plugin-cli', modelId: 'model-a' };
      const row = {
        id: 'model-a',
        name: 'Model Alpha',
        isDefault: false,
        efforts: ['low', 'medium', 'high', 'max'] as readonly PluginEngineEffort[],
        defaultEffort: 'medium' as PluginEngineEffort,
      };
      const commit = (next: PluginEngineEffort) => {
        setEffort(next);
        onEffortChange(next);
      };
      return (
        <div role="listbox">
          <PluginEngineFavoriteRow
            resolved={{
              favorite: { uid: 'fav-1', agent: 'codex', providerId: 'plugin-cli', modelId: 'model-a', effort },
              engine,
              row,
              effort,
            }}
            anchor={anchor}
            active={false}
            onSelect={onSelect}
            onReveal={() => {}}
            onRevealForKeyboard={() => {}}
            onQuickConfig={(a, el) => quickMenu.toggle(a, el)}
            quickConfigOpen={quickMenu.isOpen(anchor)}
            quickEffortScrub={{
              onEffortChange: commit,
              onScrubStart: (a, el, pos) => quickMenu.openForScrub(a, el, pos),
              onScrubMove: quickMenu.updateScrubPos,
              onScrubEnd: (a, outcome) => quickMenu.endScrub(a, outcome),
            }}
          />
          {quickMenu.active && (
            <EffortQuickMenuPopover
              anchor={quickMenu.active.element}
              label="Favorite options"
              scrubbing={quickMenu.active.scrubbing}
              scrubbingRef={quickMenu.scrubbingRef}
              onClose={() => {
                if (quickMenu.active) quickMenu.closeIf(quickMenu.active.key);
              }}
            >
              <EffortQuickMenu
                efforts={row.efforts}
                effort={effort}
                recommended="medium"
                labelOf={(e) => LABELS[e] ?? e}
                onEffortChange={(next) => commit(next as PluginEngineEffort)}
                speed={null}
                externalDragChannel={quickMenu.dragChannel}
              />
            </EffortQuickMenuPopover>
          )}
        </div>
      );
    }

    render(<FavoriteHost />);
    const button = document.querySelector('[data-plugin-engine-effort]') as HTMLButtonElement;
    const row = button.closest('[role="option"]') as HTMLElement;
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 100 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 - step, clientY: 100 }));
    expect(button.textContent).toContain('低');
    expect(document.querySelector('[data-effort-quick-value]')?.getAttribute('data-effort-quick-value')).toBe('low');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 - step, clientY: 100 }));
      fireEvent.click(row, { detail: 1 });
    });

    expect(onEffortChange).toHaveBeenCalledExactlyOnceWith('low');
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('UnifiedModelRow: Escape before 200ms activation cancels pending press and does not reopen dismissed menu', () => {
    const onEffortChange = vi.fn();
    const onSelectRow = vi.fn();
    render(<UnifiedRowHost onEffortChange={onEffortChange} onSelectRow={onSelectRow} />);

    const row = screen.getByRole('option');
    const button = row.querySelector('[data-row-quick-config]') as HTMLButtonElement;
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 120 }));
    fireEvent.click(button, { detail: 1 });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS / 2);
    });
    expect(button.getAttribute('data-scrubbing')).toBeNull();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS + 50);
    });
    fireEvent(
      document,
      createPointerEvent('pointermove', { clientX: 200 + EFFORT_DRAG_START_PX + step, clientY: 120 }),
    );
    fireEvent(
      document,
      createPointerEvent('pointerup', { clientX: 200 + EFFORT_DRAG_START_PX + step, clientY: 120 }),
    );
    fireEvent.click(button, { detail: 1 });

    expect(button.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(onSelectRow).not.toHaveBeenCalled();

    fireEvent(button, createPointerEvent('pointerdown', { clientX: 200, clientY: 120 }));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 120 }));
    fireEvent.click(button, { detail: 1 });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
  });
});
