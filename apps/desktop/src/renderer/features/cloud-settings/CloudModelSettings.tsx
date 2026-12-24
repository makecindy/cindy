import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { subagentModelSettings } from '@/components/settings/SubagentModelSection.settings-search';
import { SubagentModelSectionView } from '@/components/settings/SubagentModelSection';
import { AuxiliaryModelSectionView } from '@/components/settings/AuxiliaryModelSection';
import { AUTO_AUXILIARY_MODEL_CHAIN_I18N_KEYS, auxiliaryRouteRefId } from '../../../shared/auxiliaryModelChain';
import { decodeCatalogModelPin } from '../../../shared/catalogModelPin';
import type { AuxiliaryModelOption } from '../../../shared/auxiliaryModelSettings';
import type { CloudSettingsDomain, CloudSettingsState } from '../../../shared/cloudSettings';

type Attempt = (
  domain: CloudSettingsDomain,
  set: Record<string, unknown>,
  clear?: string[],
) => Promise<boolean>;
type Route = { providerId: string | null; modelId: string };
const isRoute = (value: unknown): value is Route =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  typeof (value as Route).modelId === 'string';

export function CloudSubagentSettings({
  state,
  deviceId,
  disabled,
  attempt,
  headingStatus,
}: {
  state: CloudSettingsState;
  deviceId: string;
  disabled: boolean;
  attempt: Attempt | undefined;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  const route = isRoute(state.value?.claudeCode) ? state.value.claudeCode : null;
  if (!attempt) {
    const choices = state.choices?.claudeCode;
    const selected = choices?.find(({ value }) =>
      isRoute(value) && value.providerId === route?.providerId && value.modelId === route?.modelId,
    );
    const smart = subagentModelSettings.subagentModelsSmartRoutingLabel;
    const fallback = route?.providerId === null && auxiliaryRouteRefId(route.modelId)
      ? t(choices?.length && choices.every(({ value }) => isRoute(value) && value.providerId !== null)
        ? 'modelGroups.title'
        : 'settings.remoteControl.v2.popover.routeUnavailable')
      : [route?.modelId, route?.providerId].filter(Boolean).join(' · ');
    return (
      <SettingsSection
        title={t('settings.subagentModels.title')}
        action={<><Badge>{t('projectSettings.readAccess')}</Badge>{headingStatus}</>}
      >
        <SettingsCard>
          <SettingsRow
            title="Claude Code"
            value={route ? selected?.label ?? fallback : t('settings.subagentModels.unspecified')}
          />
          <SettingsRow
            title={<span id={smart.targetId}>{t(smart.titleKey)}</span>}
            trailing={
              <Switch
                data-setting-id={smart.id}
                aria-label={t('settings.subagentModels.smartRouting.aria')}
                checked={state.value?.codexSmartSubagentRouting === true}
                disabled
              />
            }
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  const customized = (key: string) => state.customizedKeys?.includes(key) ?? false;
  const sources = (state.choices?.claudeCode ?? []).map(({ value }) => value).filter(isRoute);
  return (
    <SubagentModelSectionView
      headingStatus={headingStatus}
      claudeCode={route?.modelId ?? null}
      claudeCodeProviderId={route?.providerId ?? null}
      codexSmartSubagentRouting={state.value?.codexSmartSubagentRouting === true}
      claudeCustomized={customized('claudeCode')}
      smartRoutingCustomized={customized('codexSmartSubagentRouting')}
      pending={disabled}
      providersLoading={false}
      claudeSourceDisconnected={
        !!route?.providerId &&
        !sources.some((source) => source.providerId === route.providerId)
      }
      deviceId={deviceId}
      setClaudeModel={async (modelId, providerId) => {
        if (modelId === route?.modelId && providerId === (route?.providerId ?? null)) return;
        await attempt('subagentModel', {
          claudeCode: modelId === null ? null : { providerId, modelId },
        });
        return true;
      }}
      resolveClaudeProviderId={(_modelId, providerId) => providerId}
      resetClaude={() => void attempt('subagentModel', {}, ['claudeCode'])}
      resetSmartRouting={() => void attempt('subagentModel', {}, ['codexSmartSubagentRouting'])}
      setSmartRouting={(next) =>
        void attempt('subagentModel', { codexSmartSubagentRouting: next })
      }
    />
  );
}

function auxiliaryOption(id: string, label: string, available: boolean): AuxiliaryModelOption {
  const route = decodeCatalogModelPin(id);
  const [agentSuffix = '', modelName = route?.model ?? id, group = route?.providerId ?? ''] =
    auxiliaryRouteRefId(id) ? ['', label] : label.split(' · ');
  return {
    id,
    label,
    group,
    providerId: route?.providerId ?? '',
    agentKind: route?.agentKind ?? 'pi',
    modelId: route?.model ?? id,
    modelName,
    budget: false,
    subscription: false,
    agentSuffix,
    available,
  };
}

export function CloudAuxiliarySettings({
  state,
  disabled,
  attempt,
  headingStatus,
}: {
  state: CloudSettingsState;
  disabled: boolean;
  attempt: Attempt | undefined;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  const [drafting, setDrafting] = useState(false);
  const models = Array.isArray(state.value?.models) ? state.value.models.map(String) : [];
  const fallbackLabel = (id: string) => auxiliaryRouteRefId(id)
    ? `${t('modelGroups.title')} · ${t('settings.auxiliaryModels.unavailable')}`
    : id;
  if (!attempt) {
    const slots = ['preferred', 'fallback1', 'fallback2'] as const;
    return (
      <SettingsSection
        title={t('settings.auxiliaryModels.title')}
        description={t('settings.auxiliaryModels.description')}
        action={<><Badge>{t('projectSettings.readAccess')}</Badge>{headingStatus}</>}
      >
        <SettingsCard>
          {models.length ? models.map((id, index) => (
            <SettingsRow
              key={slots[index]}
              title={t(`settings.auxiliaryModels.${slots[index]}.label`)}
              value={state.choices?.models?.find(({ value }) => value === id)?.label ?? fallbackLabel(id)}
            />
          )) : (
            <SettingsRow
              title={t('settings.auxiliaryModels.automatic')}
              value={AUTO_AUXILIARY_MODEL_CHAIN_I18N_KEYS.map(key => t(`settings.auxiliaryModels.chain.${key}`)).join(' → ')}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }
  const offered = (state.choices?.models ?? []).map(({ value, label }) =>
    auxiliaryOption(String(value), label, true),
  );
  const options = [
    ...offered,
    ...models.filter((id) => !offered.some((option) => option.id === id)).map((id) => auxiliaryOption(id, fallbackLabel(id), false)),
  ];
  return (
    <AuxiliaryModelSectionView
      headingStatus={headingStatus}
      models={models}
      options={options}
      pending={disabled}
      signInHint={false}
      drafting={drafting}
      setDrafting={setDrafting}
      persistModels={(next) => attempt('auxiliaryModel', next.length ? { models: next } : {}, next.length ? undefined : ['models'])}
    />
  );
}
