import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TriangleAlert } from 'lucide-react';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { FullAccessConfirmContent } from '@/components/new-chat/FullAccessConfirmContent';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { useTransientModelPickerPreferences } from '@/components/new-chat/modelPickerPreferences';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import type { Session } from '@/lib/ccAgent.types';
import { getPermissionModeLabel } from '@/lib/permissionModeCycle';
import { applySettings, planSettings, refreshFailedSessions, runtimeAgent, type ModelTarget, type SettingsOutcome, type SettingsPlan } from '../lib/bulkSessionSettings';

interface Props {
  sessions: readonly Session[];
  running: ReadonlySet<string>;
  refresh: () => Promise<unknown>;
  onClose: (done: boolean) => void;
}

function modelLabel(target: ModelTarget | Session) {
  const name = { cc: 'Claude Code', codex: 'Codex', pi: 'Pi' }[target.agentKind];
  return [name, target.model, target.providerId, target.effort].filter(Boolean).join(' · ');
}

function isBuiltInAgent(value: string | undefined): value is Session['agentKind'] {
  return value === 'cc' || value === 'codex' || value === 'pi';
}

export default function BulkSettingsDialog({ sessions: initialSessions, running, refresh, onClose }: Props) {
  const { t } = useTranslation();
  const [owner] = useState(getDataOwnerGeneration);
  const preferences = useTransientModelPickerPreferences();
  const [retryError, setRetryError] = useState(false);
  const [sessions, setSessions] = useState(initialSessions);
  const [editMode, setEditMode] = useState(false);
  const [editModel, setEditModel] = useState(false);
  const [requestedPermission, setPermission] = useState('ask');
  const [target, setTarget] = useState<ModelTarget>();
  const [plans, setPlans] = useState<SettingsPlan[]>();
  const [showWarning, setShowWarning] = useState(false);
  const [outcomes, setOutcomes] = useState<Map<string, SettingsOutcome>>();
  const [busy, setBusy] = useState(false);
  const runningRef = useRef(running);
  runningRef.current = running;
  const locked = useRef(false);
  const advancing = useRef(false);
  const firstBuiltInAgent = sessions.find(session => isBuiltInAgent(session.agentKind))?.agentKind;
  const vendor = (editModel && isBuiltInAgent(target?.agentKind) ? target.agentKind : undefined) || firstBuiltInAgent || 'codex';
  const agents = useModelPickerAgents(runtimeAgent(vendor));
  const capabilities = {
    cc: useAgentCapabilities('claude-code').capabilities,
    codex: useAgentCapabilities('codex').capabilities,
    pi: useAgentCapabilities('pi').capabilities,
  };
  const modeLabel = (mode: string, agent: Session['agentKind']) =>
    getPermissionModeLabel(t, mode, capabilities[agent]?.permissionModes ?? [], runtimeAgent(agent));
  const modes = {
    cc: capabilities.cc?.permissionModes.map(option => option.id) ?? [],
    codex: capabilities.codex?.permissionModes.map(option => option.id) ?? [],
    pi: capabilities.pi?.permissionModes.map(option => option.id) ?? [],
  };
  const permission = resolvePermissionModeForOptions(requestedPermission, modes[vendor] ?? []);
  const preview = (selection: readonly Session[] = sessions) => {
    setPlans(selection.map(session => planSettings(session, {
      permission: editMode ? permission : undefined,
      target: editModel ? target : undefined,
    }, modes, runningRef.current)));
  };
  const eligible = plans?.filter(plan => !plan.reason) ?? [];
  const elevated = eligible.filter(plan => plan.elevated).length;
  const success = outcomes ? [...outcomes.values()].filter(value => value === 'success').length : 0;
  const pending = outcomes ? [...outcomes.values()].filter(value => value === 'pending').length : 0;
  const apply = async () => {
    if (locked.current || !eligible.length) return;
    if (!showWarning && eligible.some(plan => plan.fullAccess)) {
      setShowWarning(true);
      return;
    }
    locked.current = true;
    setBusy(true);
    const results = new Map<string, SettingsOutcome>();
    for (const plan of eligible) {
      results.set(plan.session.id, await applySettings(plan, () => runningRef.current, owner));
    }
    await refresh().catch(() => undefined);
    setOutcomes(results);
    setShowWarning(false);
    setBusy(false);
  };
  const retryable = eligible.filter(plan => outcomes?.get(plan.session.id) === 'failed');
  const retry = async () => {
    if (busy) return;
    setBusy(true);
    const fresh = await refreshFailedSessions(retryable, owner);
    setBusy(false);
    setRetryError(!fresh);
    if (!fresh) return;
    locked.current = false;
    setSessions(fresh);
    preview(fresh);
    setOutcomes(undefined);
  };
  const selection = t('ccAgent.sidebar.bulkSelection.selected', { count: plans?.length ?? sessions.length });
  const editing = !plans;
  const close = () => { if (!busy) onClose(!!outcomes); };
  const action = outcomes ? t('ccAgent.sidebar.bulkSettings.done') :
    showWarning ? t('newChat.chatInput.fullAccessConfirmation.confirm') :
    editing ? t('ccAgent.sidebar.bulkSettings.preview') : t('ccAgent.sidebar.bulkSettings.apply');
  return (
    <ConfirmDialog
      open
      maxWidth={520}
      title={showWarning ? t('newChat.chatInput.fullAccessConfirmation.title') :
        outcomes ? t('ccAgent.sidebar.bulkSettings.results') :
        plans ? t('ccAgent.sidebar.bulkSettings.preview') : t('ccAgent.sidebar.bulkSettings.edit')}
      description={outcomes ? t('ccAgent.sidebar.bulkSettings.summary', {
        success, pending, failed: eligible.length - success - pending, skipped: (plans?.length ?? 0) - eligible.length,
      }) : showWarning ? t('newChat.chatInput.fullAccessConfirmation.description') : selection}
      confirmText={action}
      confirmIcon={showWarning ? <TriangleAlert size={14} /> : undefined}
      confirmDisabled={editing ? (!editMode && !editModel) || (editModel && !target) :
        !outcomes && !eligible.length}
      loading={busy}
      autoFocusConfirm={false}
      showCancel={!outcomes}
      showCloseButton
      onOpenChange={open => {
        if (!open && !advancing.current) close();
      }}
      onConfirm={() => {
        if (outcomes) return;
        advancing.current = true;
        queueMicrotask(() => { advancing.current = false; });
        if (editing) preview();
        else void apply();
      }}
      tertiaryText={retryable.length ? t('ccAgent.sidebar.bulkSettings.retry') :
        plans && !outcomes ? t('ccAgent.sidebar.bulkSettings.back') : undefined}
      onTertiary={() => {
        if (retryable.length) void retry();
        else if (showWarning) setShowWarning(false);
        else setPlans(undefined);
      }}
      content={showWarning ? <FullAccessConfirmContent /> : !plans ? (
        <div className="space-y-4 text-sm">
          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={editMode} onChange={event => setEditMode(event.target.checked)} />
              {t('ccAgent.sidebar.bulkSettings.permission')}
            </label>
            {editMode && (
              <PermissionSelector
                vendorKey={vendor}
                triggerVariant="field"
                permissionMode={permission}
                onPermissionModeChange={setPermission}
              />
            )}
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={editModel} onChange={event => setEditModel(event.target.checked)} />
              {t('ccAgent.sidebar.bulkSettings.model')}
            </label>
            {editModel && (
              <ModelSelector
                purpose="task-config"
                localOnlyReason="local-session-batch"
                preferenceStore={preferences}
                triggerVariant="field"
                unifiedAgents={agents}
                vendorKey={vendor}
                modelId={target?.model ?? ''}
                currentProviderId={target?.providerId}
                effort={target?.effort ?? ''}
                fastModeConfigurable={false}
                reselectEmitsChange
                onUnifiedSelect={({ engine, modelId, providerId, effort }) =>
                  setTarget({ agentKind: engine, model: modelId, providerId, effort })}
                onProviderChange={(providerId, model, effort) => {
                  if (!model) return false;
                  setTarget({ agentKind: vendor, model, providerId, effort });
                }}
                onModelChange={model => setTarget({ agentKind: vendor, model, providerId: target?.providerId ?? null })}
                onEffortChange={effort => setTarget(previous => previous && { ...previous, effort })}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-2 text-sm">
          {retryError && <div role="alert">{t('ccAgent.sidebar.bulkSettings.failed')}</div>}
          {!outcomes && elevated > 0 && (
            <div className="flex items-center gap-2 text-[var(--warning-fg)]" role="alert">
              <TriangleAlert size={15} />
              {t('ccAgent.sidebar.bulkSettings.elevated', { count: elevated })}
            </div>
          )}
          <ul className="max-h-[45vh] divide-y divide-[var(--border-default)] overflow-y-auto">
            {plans.map(({ session, reason, changeMode, changeModel, elevated: raised }) => {
              const status = reason ?? outcomes?.get(session.id);
              return (
                <li key={session.id} className="space-y-1 break-words py-2">
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 font-medium">{session.title || session.id}</span>
                    {raised && !status && <TriangleAlert size={14} className="shrink-0 text-[var(--warning-fg)]" />}
                  </div>
                  {((!status && changeModel && changeModel.agentKind !== session.agentKind) || (status === 'pending' && changeMode)) && (
                    <div className="text-xs text-[var(--warning-fg)]">{t('ccAgent.sidebar.bulkSettings.deferredHint')}</div>
                  )}
                  {status && (
                    <div className={reason ? 'text-xs text-[var(--text-secondary)]' :
                      status === 'success' ? 'text-xs' : 'text-xs text-[var(--warning-fg)]'}>
                      {t(`ccAgent.sidebar.bulkSettings.${status}`)}
                    </div>
                  )}
                  {!reason && !outcomes && changeMode && (
                    <div className="text-xs">{modeLabel(session.permissionMode, session.agentKind)} → {modeLabel(changeMode, changeModel?.agentKind ?? session.agentKind)}</div>
                  )}
                  {!reason && !outcomes && changeModel && (
                    <div className="break-all text-xs">{modelLabel(session)} → {modelLabel(changeModel)}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    />
  );
}
