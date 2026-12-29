import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgentKind, CatalogModel, ProviderView } from '@cindy/model-providers';

import { Button } from '@/components/ui/button';
import { ResetGroupButton } from '@/components/ui/reset-buttons';
import {
  ModelAdvancedContent,
  ModelAdvancedRow as Row,
  ModelAdvancedSection as Section,
  modelAdvancedLayoutClasses,
} from '@/components/settings/ModelAdvancedLayout';
import { ModelCompactionSettings } from '@/components/settings/ModelCompactionSettings';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { cn } from '@/lib/utils';
import { parseContextTokenInput } from '../../../shared/modelContextLimit';
import { buildContextWindowBudgetOptions } from '../../../shared/sessionContextWindowBudget';

const AGENT_ORDER: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
const MIN_CONTEXT_TOKENS = 1_000;
const MAX_CONTEXT_TOKENS = 100_000_000;

function formatExactTokens(tokens: number, locale: string): string {
  return tokens.toLocaleString(locale);
}

function approxTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(2))}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

function formatPresetTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  const trim = (text: string): string =>
    text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
  if (tokens >= 1_000_000) return `${trim((tokens / 1_000_000).toFixed(2))}M`;
  if (tokens >= 1_000) {
    if (tokens / 1_000 >= 999.95) return `${trim((tokens / 1_000_000).toFixed(2))}M`;
    return `${trim((tokens / 1_000).toFixed(1))}K`;
  }
  return String(Math.round(tokens));
}

export interface ProviderShareModelSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  provider: ProviderView;
  providerLabel: string;
  agentDeviceId: string;
  modelId: string;
  modelName: string;
}

export function ProviderShareModelSettingsDialog({
  open,
  onOpenChange,
  provider,
  providerLabel,
  agentDeviceId,
  modelId,
  modelName,
}: ProviderShareModelSettingsDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en';

  const matched = useMemo(() => {
    const list: Array<{ agent: AgentKind; model: CatalogModel }> = [];
    for (const agent of AGENT_ORDER) {
      const entry = (provider.models[agent] ?? []).find((candidate) => candidate.id === modelId);
      if (entry) list.push({ agent, model: entry });
    }
    return list;
  }, [provider, modelId]);

  const primary = matched[0] ?? null;
  const target = useMemo(() => {
    if (!primary) return null;
    return {
      agent: primary.agent,
      providerId: provider.id,
      modelId: primary.model.id,
      agentDeviceId,
      relatedTargets: matched.slice(1).map((entry) => ({
        agent: entry.agent,
        providerId: provider.id,
        modelId: entry.model.id,
      })),
    };
  }, [primary, provider.id, agentDeviceId, matched]);

  const ctx = useModelContextLimit(open ? target : null);
  const defaultWindow = primary?.model.contextWindow ?? 0;
  const routeWindow = Math.max(
    0,
    ...matched.map((entry) => entry.model.contextWindowMax ?? entry.model.contextWindow ?? 0),
  );
  const maxOutput = primary?.model.maxOutput;
  const effectiveLimit = ctx.limit ?? (defaultWindow > 0 ? defaultWindow : null);

  const [ctxDraft, setCtxDraft] = useState('');
  const ctxDirtyRef = useRef(false);

  useEffect(() => {
    if (!open || ctxDirtyRef.current) return;
    setCtxDraft(effectiveLimit !== null && effectiveLimit > 0 ? String(effectiveLimit) : '');
  }, [open, effectiveLimit]);

  const parsedTokens = ctxDraft.trim() === '' ? null : parseContextTokenInput(ctxDraft);
  const ctxInvalid = ctxDraft.trim() !== '' && (
    parsedTokens === null
    || parsedTokens < MIN_CONTEXT_TOKENS
    || parsedTokens > MAX_CONTEXT_TOKENS
  );
  const displayedLimit = ctxDraft.trim() === ''
    ? (defaultWindow > 0 ? defaultWindow : null)
    : (parsedTokens ?? effectiveLimit);
  const overRouteWindow = !ctxInvalid
    && routeWindow > 0
    && displayedLimit !== null
    && displayedLimit > routeWindow;

  const commitCtxDraft = useCallback(() => {
    if (!ctxDirtyRef.current || ctxInvalid || ctx.loading) return;
    ctxDirtyRef.current = false;
    void ctx.setLimit(ctxDraft.trim() === '' ? null : parsedTokens);
  }, [ctx, ctxDraft, ctxInvalid, parsedTokens]);

  const resetCtx = useCallback(() => {
    ctxDirtyRef.current = false;
    setCtxDraft(defaultWindow > 0 ? String(defaultWindow) : '');
    void ctx.reset();
  }, [ctx, defaultWindow]);

  const presets = useMemo(
    () => (defaultWindow > 0 && routeWindow > 0
      ? buildContextWindowBudgetOptions({ defaultWindow, maxWindow: routeWindow })
      : []),
    [defaultWindow, routeWindow],
  );

  if (!primary) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <ModelAdvancedContent
          title={localizedModelName(modelName || primary.model.name, t)}
          providerName={providerLabel}
        >
          <div className={modelAdvancedLayoutClasses.body}>
            <Section
              title={t('settings.providers.models.advanced.contextLimit')}
              hint={t('providerShare.received.modelSettings.contextLimitHint')}
            >
              <p className="mb-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t('providerShare.received.modelSettings.localOnlyNote')}
              </p>
              {target && (
                <div
                  className="contents"
                  onBlur={(event) => {
                    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
                    commitCtxDraft();
                  }}
                >
                  {presets.length > 1 && (
                    <div className="mb-2 mt-1 flex flex-wrap gap-2" data-context-limit-presets>
                      {presets.map((preset) => {
                        const isDefaultPreset = preset.kind === 'default';
                        const isActive = !ctx.mixed && effectiveLimit === preset.tokens;
                        const sizeLabel = formatPresetTokens(preset.tokens);
                        const label = isDefaultPreset
                          ? `${sizeLabel} · ${t('settings.providers.models.advanced.compaction.defaultBadge')}`
                          : sizeLabel;
                        return (
                          <Button
                            key={`${preset.kind}-${preset.tokens}`}
                            variant={isActive ? 'primary' : 'secondary'}
                            compact
                            aria-pressed={isActive}
                            data-context-limit-preset={preset.tokens}
                            disabled={ctx.loading}
                            onClick={() => {
                              if (isDefaultPreset) {
                                if (ctx.isCustomized || ctx.mixed || ctxDirtyRef.current) resetCtx();
                                return;
                              }
                              ctxDirtyRef.current = false;
                              setCtxDraft(String(preset.tokens));
                              void ctx.setLimit(preset.tokens);
                            }}
                          >
                            {label}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                    <span
                      className={cn(
                        'inline-flex h-7 items-center gap-1 rounded-full border px-2',
                        overRouteWindow
                          ? 'border-[var(--warning-fg)]'
                          : 'border-[var(--settings-theme-card-border)]',
                      )}
                    >
                      <input
                        value={ctxDraft}
                        onChange={(event) => {
                          ctxDirtyRef.current = true;
                          setCtxDraft(event.target.value);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            commitCtxDraft();
                            event.currentTarget.blur();
                          }
                        }}
                        aria-invalid={ctxInvalid || undefined}
                        inputMode="text"
                        maxLength={32}
                        disabled={ctx.loading}
                        aria-label={t('settings.providers.models.advanced.contextLimitAria')}
                        className="w-28 bg-transparent text-center text-13 tabular-nums text-[var(--text-primary)] outline-none"
                      />
                      <span className="text-11 text-[var(--text-tertiary)]">tokens</span>
                    </span>
                    {ctx.isCustomized && (
                      <ResetGroupButton
                        onClick={resetCtx}
                        disabled={ctx.loading}
                        className="shrink-0"
                        label={t('settings.providers.models.advanced.restoreDefault')}
                      />
                    )}
                    {displayedLimit !== null && displayedLimit > 0 && (
                      <span
                        className={cn(
                          'whitespace-nowrap text-11 tabular-nums text-[var(--text-tertiary)]',
                          ctx.isCustomized && 'basis-full',
                        )}
                      >
                        {t('settings.providers.models.advanced.contextLimitRoute', {
                          tokens: ctx.mixed && (!ctxDirtyRef.current || ctxInvalid)
                            ? '—'
                            : formatExactTokens(displayedLimit, locale),
                        })}
                      </span>
                    )}
                  </div>
                  {(ctxInvalid || ctx.error || ctx.mixed) && (
                    <p role="status" className="mt-1.5 text-12 text-[var(--warning-fg)]">
                      {t(
                        `settings.providers.models.advanced.${ctxInvalid ? 'contextInvalid' : ctx.error ? 'contextWriteFailed' : 'contextMixed'}`,
                        {
                          min: formatExactTokens(MIN_CONTEXT_TOKENS, locale),
                          max: formatExactTokens(MAX_CONTEXT_TOKENS, locale),
                        },
                      )}
                    </p>
                  )}
                  {overRouteWindow && (
                    <p className="mt-1.5 flex items-start gap-1.5 text-11 leading-[1.5] text-[var(--warning-fg)]">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      {t('settings.providers.models.advanced.contextLimitOverWindow')}
                    </p>
                  )}
                </div>
              )}
              {ctx.compaction && (
                <ModelCompactionSettings
                  policy={ctx.compaction}
                  includesCodex={matched.some(({ agent }) => agent === 'codex')}
                  disabled={ctx.loading}
                  onChange={ctx.setCompaction}
                />
              )}
            </Section>

            <Section title={t('settings.providers.models.advanced.spec')}>
              <Row label={t('settings.providers.models.advanced.contextWindow')}>
                {routeWindow > 0 ? (
                  <>
                    {formatExactTokens(routeWindow, locale)}
                    <span className="ml-1 text-11 text-[var(--text-tertiary)]">
                      {t('settings.providers.models.advanced.tokensApprox', {
                        approx: approxTokens(routeWindow),
                      })}
                    </span>
                  </>
                ) : (
                  <span className="text-[var(--text-tertiary)]">
                    {t('settings.providers.models.advanced.catalogMissing')}
                  </span>
                )}
              </Row>
              {maxOutput !== undefined && (
                <Row label={t('settings.providers.models.advanced.maxOutput')}>
                  {formatExactTokens(maxOutput, locale)}
                </Row>
              )}
            </Section>
          </div>
        </ModelAdvancedContent>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
