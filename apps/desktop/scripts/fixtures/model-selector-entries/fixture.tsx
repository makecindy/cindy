import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector, type ModelSelectorPurpose } from '../../../src/renderer/components/new-chat/ModelSelector';
import type { Effort, ProviderView } from '@cindy/model-providers';

// Every entry purpose side by side (model-selector-unified §1.2 入口表): one width rule, the narrow
// row layout, the follow-default first row and the row-end depth menu on full-config purposes.
const model = (id: string, name: string, efforts: Effort[], defaultEffort: Effort, extra: Record<string, unknown> = {}) => ({
  id, name, group: 'gpt', sortOrder: 1, contextWindow: 272000, efforts, defaultEffort, ...extra,
});
const providers = [
  {
    id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth' },
    connected: true, routing: { codex: {} },
    models: { codex: [
      model('gpt-6-astra', 'GPT-6 Astra', ['low', 'medium', 'high', 'xhigh'], 'medium', { supportsFastMode: true }),
      model('gpt-5.6-sol', 'GPT-5.6-Sol', ['low', 'medium', 'high'], 'high', { supportsFastMode: true }),
    ] },
  },
  {
    id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth' },
    connected: true, routing: { 'claude-code': {} },
    models: { 'claude-code': [
      { ...model('claude-opus-5', 'Claude Opus 5', ['low', 'medium', 'high', 'max'], 'high'), group: 'anthropic' },
    ] },
  },
] as unknown as ProviderView[];
const ready = { status: 'ready' as const, refresh: () => {} };
const stabilityProviders = [
  { ...providers[0]!, models: { codex: [model('gpt-6-astra', 'GPT-6 Astra', ['low', 'medium'], 'medium')] } },
  { ...providers[0]!, id: 'xai', name: 'xAI', models: { codex: [model('grok-4.7', 'Grok 4.7', ['low', 'medium'], 'medium')] } },
  {
    ...providers[0]!, id: 'hidden-provider', name: 'Hidden provider', hidden: true,
    models: { codex: [model('research-preview', 'Extended Context Research Model Preview', ['low', 'medium'], 'medium')] },
  },
] as ProviderView[];

interface EntrySpec {
  id: string;
  label: string;
  purpose: ModelSelectorPurpose;
  width: number;
  /** i18n keys, resolved in the page language. */
  follow?: { label: string; badge?: string };
  placeholder?: string;
  modelOnly?: boolean;
  routeSource?: boolean;
}

function Entry({ spec, catalog }: { spec: EntrySpec; catalog: ProviderView[] }) {
  const { t } = useTranslation();
  const [state, setState] = useState({
    following: !!spec.follow,
    providerId: 'openai',
    modelId: spec.placeholder ? '' : 'gpt-6-astra',
    effort: 'medium' as Effort,
    engine: 'codex' as 'cc' | 'codex' | 'pi',
  });
  return (
    <div className="flex items-center justify-between gap-4" data-entry={spec.id}>
      <span className="text-13 text-[var(--text-primary)]">{spec.label}</span>
      <div style={{ width: spec.width }} data-entry-field>
        <ModelSelector
          purpose={spec.purpose}
          remoteAgent={undefined}
          triggerVariant="field"
          popoverSide="bottom"
          modelId={state.modelId}
          currentProviderId={state.providerId}
          effort={state.effort}
          vendorKey={state.engine}
          {...(spec.modelOnly ? { configurationEnabled: false } : {})}
          {...(spec.routeSource ? { configurationEnabled: 'harness' as const, unifiedSelectionPolicy: 'official' as const } : {})}
          {...(spec.placeholder ? { placeholder: t(spec.placeholder) } : {})}
          {...(spec.follow ? {
            fallbackOption: {
              active: state.following,
              label: t(spec.follow.label),
              ...(spec.follow.badge ? { badge: t(spec.follow.badge) } : {}),
              onSelect: () => { setState((value) => ({ ...value, following: true })); return true; },
            },
          } : {})}
          onModelChange={() => {}}
          onEffortChange={(effort) => { setState((value) => ({ ...value, effort })); return true; }}
          onUnifiedSelect={(selection) => {
            setState({ following: false, providerId: selection.providerId, modelId: selection.modelId,
              effort: (selection.effort ?? 'medium') as Effort, engine: selection.engine });
            return true;
          }}
          onNavigateToProviders={() => {}}
          providersOverride={catalog}
          providersOverrideState={ready}
        />
      </div>
    </div>
  );
}

function Fixture({ entries, catalog }: { entries: EntrySpec[]; catalog: ProviderView[] }) {
  return (
    <main className="flex min-h-screen flex-col gap-3 p-6">
      {entries.map((spec) => <Entry key={spec.id} spec={spec} catalog={catalog} />)}
    </main>
  );
}

void mountPage({
  host: () => ({
    maker: {
      getModelContextLimit: async () => ({ limit: 272000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
        effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'].map((id) => ({ id, displayName: id })),
        permissionModes: [{ id: 'default', displayName: 'Default' }] }),
    },
  }),
  render: (ctx) => <Fixture entries={ctx.data.entries as EntrySpec[]} catalog={ctx.case === 'filter-stability' ? stabilityProviders : providers} />,
});
