// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTO_AUXILIARY_MODEL_CHAIN } from '../../../../shared/auxiliaryModelChain';
import type { AuxiliaryModelOption } from '../../../../shared/auxiliaryModelSettings';
import type { AuxiliaryModelHealthSnapshot } from '../../../../shared/auxiliaryModelHealth';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const PICKED_PIN = 'cat:remote-or:codex:openai/gpt-5-mini';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactElement }) => children,
}));

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => {
    throw new Error('AuxiliaryModelSectionView must not read local auth');
  },
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => {
    throw new Error('AuxiliaryModelSectionView must not read local visibility');
  },
  useModelVisibilityVersion: () => {
    throw new Error('AuxiliaryModelSectionView must not read local visibility');
  },
}));

vi.mock('@/cindy-brain/OneshotModelPinPicker', () => ({
  OneshotModelPinPicker: ({
    value,
    options,
    onChange,
    ariaLabel,
    disabled,
  }: {
    value?: string;
    options: readonly AuxiliaryModelOption[];
    onChange: (pin: string | null) => unknown;
    ariaLabel: string;
    disabled?: boolean;
  }) => (
    <div>
      <span data-testid={`${ariaLabel}:value`}>{value ?? 'empty'}</span>
      <span data-testid={`${ariaLabel}:options`}>{options.map((option) => option.id).join(',')}</span>
      <button
        type="button"
        aria-label={`${ariaLabel}:pick`}
        disabled={disabled}
        onClick={() => void onChange(PICKED_PIN)}
      />
    </div>
  ),
}));

import { AuxiliaryModelSectionView, type AuxiliaryModelSectionViewProps } from '../AuxiliaryModelSection';

function option(id: string, providerId: string, group: string): AuxiliaryModelOption {
  return {
    id,
    label: id,
    group,
    providerId,
    agentKind: 'codex',
    modelId: id.split(':').slice(3).join(':'),
    modelName: id,
    budget: false,
    subscription: false,
    agentSuffix: 'Codex',
    available: true,
  };
}

const OPTIONS: AuxiliaryModelOption[] = [
  ...AUTO_AUXILIARY_MODEL_CHAIN.map((id) => option(id, 'xd', 'Cindy AI')),
  option(PICKED_PIN, 'remote-or', 'OpenRouter'),
];

function renderView(overrides: Partial<AuxiliaryModelSectionViewProps> = {}) {
  const props: AuxiliaryModelSectionViewProps = {
    models: [],
    options: OPTIONS,
    pending: false,
    signInHint: false,
    drafting: false,
    setDrafting: vi.fn(),
    persistModels: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  const view = render(<AuxiliaryModelSectionView {...props} />);
  return { props, view };
}

beforeEach(() => {
  cleanup();
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
});

describe('AuxiliaryModelSectionView', () => {
  it('asks the owner to start a draft instead of persisting when Custom is chosen', async () => {
    const { props } = renderView();

    expect(screen.queryByText('settings.auxiliaryModels.preferred.label')).toBeNull();
    fireEvent.click(await screen.findByRole('combobox', { name: 'settings.auxiliaryModels.title' }));
    const custom = await screen.findByRole('option', { name: 'settings.auxiliaryModels.customize' });
    await act(async () => {
      fireEvent.click(custom);
    });

    expect(props.setDrafting).toHaveBeenCalledWith(true);
    expect(props.persistModels).not.toHaveBeenCalled();
  });

  it('seeds a draft from the injected catalog and persists it only on save', async () => {
    const { props } = renderView({ drafting: true });

    expect(screen.getByTestId('settings.auxiliaryModels.preferred.ariaLabel:value').textContent).toBe(
      AUTO_AUXILIARY_MODEL_CHAIN[0],
    );
    expect(screen.getByTestId('settings.auxiliaryModels.fallback2.ariaLabel:value').textContent).toBe(
      AUTO_AUXILIARY_MODEL_CHAIN[2],
    );

    fireEvent.click(screen.getByLabelText('settings.auxiliaryModels.preferred.ariaLabel:pick'));
    expect(props.persistModels).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.auxiliaryModels.save' }));
    });
    expect(props.persistModels).toHaveBeenCalledExactlyOnceWith([
      PICKED_PIN,
      AUTO_AUXILIARY_MODEL_CHAIN[1],
      AUTO_AUXILIARY_MODEL_CHAIN[2],
    ]);
    expect(props.setDrafting).toHaveBeenLastCalledWith(false);
  });

  it('keeps the draft when a save fails or its account changed meanwhile', async () => {
    const persistModels = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce('stale');
    const { props } = renderView({ drafting: true, persistModels });
    fireEvent.click(screen.getByLabelText('settings.auxiliaryModels.preferred.ariaLabel:pick'));
    vi.mocked(props.setDrafting).mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.auxiliaryModels.save' }));
    });
    expect(screen.getByRole('alert').textContent).toContain('settings.auxiliaryModels.saveFailed');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.auxiliaryModels.retryAction' }));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('settings.auxiliaryModels.preferred.ariaLabel:value').textContent).toBe(PICKED_PIN);
    expect(props.setDrafting).not.toHaveBeenCalled();
  });

  it('hides options taken by other slots and restores automatic through persistModels([])', () => {
    const { props } = renderView({ models: [PICKED_PIN, AUTO_AUXILIARY_MODEL_CHAIN[0]] });

    expect(
      screen.getByTestId('settings.auxiliaryModels.preferred.ariaLabel:options').textContent?.split(','),
    ).not.toContain(AUTO_AUXILIARY_MODEL_CHAIN[0]);
    expect(
      screen.getByTestId('settings.auxiliaryModels.fallback1.ariaLabel:options').textContent?.split(','),
    ).not.toContain(PICKED_PIN);

    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    expect(props.persistModels).toHaveBeenCalledWith([]);
    expect(props.setDrafting).not.toHaveBeenCalled();
  });

  it('explains a single custom fallback without raising an alert and follows the draft', () => {
    const hint = 'settings.auxiliaryModels.singleCandidateHint';
    const { props } = renderView({ models: [AUTO_AUXILIARY_MODEL_CHAIN[0]] });
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByLabelText('settings.auxiliaryModels.fallback1.ariaLabel:pick'));
    expect(screen.queryByText(hint)).toBeNull();
    expect(props.persistModels).not.toHaveBeenCalled();
    cleanup();
    renderView();
    expect(screen.queryByText(hint)).toBeNull();
  });

  it.each(['route', 'merged'] as const)('counts members for a single %s selection and updates the draft hint', kind => {
    const hint = 'settings.auxiliaryModels.singleCandidateHint';
    const group = option('route:r1', 'sroute:mine', 'My group');
    const withMembers = (members: number): AuxiliaryModelOption => ({
      ...group, route: { kind, name: group.group, members },
    });
    const { props, view } = renderView({ models: [group.id], options: [withMembers(3)] });
    expect(screen.queryByText(hint)).toBeNull();
    view.rerender(<AuxiliaryModelSectionView {...props} options={[withMembers(1)]} />);
    expect(screen.getByText(hint)).toBeTruthy();
    view.rerender(<AuxiliaryModelSectionView {...props} options={[withMembers(0), ...OPTIONS]} />);
    expect(screen.queryByText(hint)).toBeNull();
    fireEvent.click(screen.getByLabelText('settings.auxiliaryModels.fallback1.ariaLabel:pick'));
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it('does not assume a single candidate when the host omits route metadata', () => {
    const group = option('route:r1', '', 'My group');
    renderView({ models: [group.id], options: [group] });
    expect(screen.queryByText('settings.auxiliaryModels.singleCandidateHint')).toBeNull();
  });

  it('explains Auto-review billing priority and disabling Cindy AI in both modes', () => {
    renderView({ models: [PICKED_PIN] });

    expect(screen.getByText('settings.auxiliaryModels.autoReviewBillingHint')).toBeTruthy();
    expect(screen.getByText('settings.auxiliaryModels.autoReviewDisableCindyHint')).toBeTruthy();
    cleanup();

    renderView();

    expect(screen.getByText('settings.auxiliaryModels.autoReviewBillingHint')).toBeTruthy();
    expect(screen.getByText('settings.auxiliaryModels.autoReviewDisableCindyHint')).toBeTruthy();
  });

  it('localizes the Auto-review billing and disabling-provider explanations for every desktop language', () => {
    const root = join(__dirname, '../../../i18n/locales');
    const languages = readdirSync(root);
    expect(languages.length).toBeGreaterThan(10);
    const english = JSON.parse(readFileSync(join(root, 'en', 'common.json'), 'utf8')).settings.auxiliaryModels;
    expect(english.autoReviewBillingHint).toMatch(/balance/);
    expect(english.autoReviewBillingHint).toMatch(/OpenAI subscription/);
    expect(english.autoReviewDisableCindyHint).toMatch(/global/);
    const zhCN = JSON.parse(readFileSync(join(root, 'zh-CN', 'common.json'), 'utf8')).settings.auxiliaryModels;
    expect(zhCN.autoReviewBillingHint).toMatch(/余额/);
    expect(zhCN.autoReviewBillingHint).toMatch(/OpenAI 订阅/);
    expect(zhCN.autoReviewDisableCindyHint).toMatch(/全局/);
    for (const language of languages) {
      const copy = JSON.parse(readFileSync(join(root, language, 'common.json'), 'utf8')).settings.auxiliaryModels;
      expect(copy.autoReviewBillingHint, language).toBeTruthy();
      expect(copy.autoReviewDisableCindyHint, language).toBeTruthy();
      expect(copy.autoReviewBillingHint, language).not.toMatch(/{{/);
      expect(copy.autoReviewDisableCindyHint, language).not.toMatch(/{{/);
      if (language !== 'en') expect([copy.autoReviewBillingHint, copy.autoReviewDisableCindyHint], language)
        .not.toEqual([english.autoReviewBillingHint, english.autoReviewDisableCindyHint]);
    }
  });

  it('shows the sign-in hint and does not seed Cindy AI defaults when signInHint is set', () => {
    renderView({ drafting: true, signInHint: true });

    expect(screen.getByText('settings.auxiliaryModels.signInHint')).toBeTruthy();
    expect(screen.getByTestId('settings.auxiliaryModels.preferred.ariaLabel:value').textContent).toBe(
      'empty',
    );
  });

  describe('paused custom chain', () => {
    const saved = [PICKED_PIN];
    function snapshot(status: AuxiliaryModelHealthSnapshot['status'], auxiliaryRef = PICKED_PIN): AuxiliaryModelHealthSnapshot {
      return { ownerStamp: { dataOwnerId: null, ownerGeneration: 0 }, providerId: 'remote-or', auxiliaryRef, model: 'synthetic-model',
        reason: 'http_error', httpStatus: 503, status, lastErrorAt: 1_700_000_000_000, failureCount: 5, attemptCount: 5,
        failureRate: 1, switchedToBackup: true };
    }

    it('names the unchanged paused chain action as retest and save and reuses the same save', async () => {
      let settle!: (outcome: boolean) => void;
      const persistModels = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
      renderView({ models: saved, routeHealth: [snapshot('isolated')], persistModels });
      const action = screen.getByRole('button', { name: 'settings.auxiliaryModels.retestAndSave' });
      expect(action.hasAttribute('disabled')).toBe(false);
      expect(screen.queryByRole('button', { name: 'settings.auxiliaryModels.save' })).toBeNull();
      await act(async () => { fireEvent.click(action); });
      await act(async () => { fireEvent.click(action); });
      expect(persistModels).toHaveBeenCalledExactlyOnceWith(saved);
      await act(async () => { settle(false); });
      expect(screen.getByRole('alert').textContent).toContain('settings.auxiliaryModels.saveFailed');
      expect(screen.queryByText('settings.auxiliaryModels.saveSuccess')).toBeNull();
      expect(screen.getByRole('button', { name: 'settings.auxiliaryModels.retryAction' })).toBeTruthy();
    });

    it('keeps the plain save label for edited drafts and other health states', async () => {
      renderView({ models: saved, routeHealth: [snapshot('monitoring')] });
      expect(screen.getByRole('button', { name: 'settings.auxiliaryModels.save' }).hasAttribute('disabled')).toBe(true);
      cleanup();
      renderView({ models: saved, routeHealth: [snapshot('isolated', AUTO_AUXILIARY_MODEL_CHAIN[0])] });
      expect(screen.getByRole('button', { name: 'settings.auxiliaryModels.save' }).hasAttribute('disabled')).toBe(true);
      cleanup();
      renderView({ models: [AUTO_AUXILIARY_MODEL_CHAIN[0]!], routeHealth: [snapshot('isolated', AUTO_AUXILIARY_MODEL_CHAIN[0])] });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.auxiliaryModels.fallback1.ariaLabel:pick' })); });
      expect(screen.getByRole('button', { name: 'settings.auxiliaryModels.save' }).hasAttribute('disabled')).toBe(false);
      expect(screen.queryByRole('button', { name: 'settings.auxiliaryModels.retestAndSave' })).toBeNull();
    });

    it('explains the paused retry rule only on paused rows without a countdown or timer', () => {
      vi.useFakeTimers();
      try {
        renderView({ models: saved, routeHealth: [snapshot('monitoring', AUTO_AUXILIARY_MODEL_CHAIN[0])] });
        const baseline = vi.getTimerCount();
        expect(screen.queryByText('settings.auxiliaryModels.healthPausedRetry')).toBeNull();
        cleanup();
        renderView({ models: saved, routeHealth: [snapshot('isolated'), snapshot('recovered', AUTO_AUXILIARY_MODEL_CHAIN[0])] });
        const notes = screen.getAllByText('settings.auxiliaryModels.healthPausedRetry');
        expect(notes).toHaveLength(1);
        expect(notes[0]!.closest('[role="status"]')?.textContent).toContain('settings.auxiliaryModels.healthPaused');
        expect(vi.getTimerCount()).toBe(baseline);
      } finally {
        vi.useRealTimers();
      }
    });

    it('localizes both strings for every desktop language without inventing a recovery time', () => {
      const root = join(__dirname, '../../../i18n/locales');
      const languages = readdirSync(root);
      expect(languages.length).toBeGreaterThan(10);
      const english = JSON.parse(readFileSync(join(root, 'en', 'common.json'), 'utf8')).settings.auxiliaryModels;
      for (const language of languages) {
        const copy = JSON.parse(readFileSync(join(root, language, 'common.json'), 'utf8')).settings.auxiliaryModels;
        expect(copy.retestAndSave, language).toBeTruthy();
        expect(copy.healthPausedRetry, language).toBeTruthy();
        expect(copy.healthPausedRetry.match(/\d+/g), language).toEqual(['1']);
        expect(copy.healthPausedRetry, language).not.toMatch(/{{/);
        if (language !== 'en') expect([copy.retestAndSave, copy.healthPausedRetry], language).not.toEqual([english.retestAndSave, english.healthPausedRetry]);
      }
    });
  });
});
