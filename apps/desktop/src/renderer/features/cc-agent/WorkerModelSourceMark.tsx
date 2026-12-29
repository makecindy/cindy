import { getModel } from '@cindy/model-providers';
import { hasProviderLogo } from '@/components/icons/ProviderLogoMark';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { ModelIconMark } from '@/components/new-chat/ModelIconMark';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { cn } from '@/lib/utils';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';

export type WorkerModelSourceAgent = 'claude-code' | 'codex' | 'pi' | 'acp';

export interface WorkerModelSourceInput {
  agent: WorkerModelSourceAgent;
  providerId?: string | null;
  agentDeviceId?: string | null;
  taskDeviceId?: string | null;
  readRemote?: boolean;
}

export function useWorkerModelSource({ agent, providerId, agentDeviceId, taskDeviceId, readRemote = true }: WorkerModelSourceInput) {
  const hostDeviceId = taskDeviceId ?? undefined;
  const catalogDeviceId = modelCatalogKey(agentDeviceId ?? hostDeviceId, hostDeviceId);
  const plugin = usePluginEngineIdentity(agent === 'acp' ? providerId : undefined, catalogDeviceId, { readRemote });
  const local = useProviders();
  const remote = useDeviceProviders(agent !== 'acp' && providerId && readRemote ? catalogDeviceId : undefined);
  const provider = providerId ? (catalogDeviceId ? remote.providers : local.providers).find(item => item.id === providerId) : undefined;
  return { catalogDeviceId, plugin, provider };
}

export type WorkerModelSource = ReturnType<typeof useWorkerModelSource>;

export function hasWorkerModelSourceLogo(agent: WorkerModelSourceAgent, providerId: string | null | undefined, source: WorkerModelSource): boolean {
  if (!providerId) return false;
  return agent === 'acp' || !!source.provider || hasProviderLogo(providerId);
}

export function WorkerModelSourceIcon({
  agent, providerId, modelId, source, routed = false, remote = false,
  markSize = 13, routeMarkSize = markSize, compact = false, colorClassName,
}: {
  agent: WorkerModelSourceAgent;
  providerId?: string | null;
  modelId?: string | null;
  source: WorkerModelSource;
  routed?: boolean;
  remote?: boolean;
  markSize?: number;
  routeMarkSize?: number;
  compact?: boolean;
  colorClassName?: string;
}) {
  const { plugin, provider } = source;
  const vendor = agent === 'acp' ? 'acp' : agentKindToVendor(agent);
  const icon = !providerId || !hasWorkerModelSourceLogo(agent, providerId, source) ? null : agent === 'acp' ? (
    <PluginEngineIcon size={markSize} iconDataUrl={plugin.providerIconDataUrl} className="text-current" />
  ) : (
    <ModelIconMark icon={provider && modelId ? getModel(provider, modelId, agent)?.icon : undefined}
      providerId={providerId} name={provider?.name} routing={provider?.routing}
      logoKind={provider?.logoKind} customIcon={provider?.customIcon}
      colorClass="text-current" withMargin={false} dense={compact} />
  );
  if (icon) {
    return routed ? <RouteSourceMark markSize={routeMarkSize} compact={compact}>{icon}</RouteSourceMark>
      : remote ? <RemoteSourceMark markSize={markSize}>{icon}</RemoteSourceMark> : icon;
  }
  return routed ? (
    <RouteSourceMark markSize={routeMarkSize} compact={compact}>
      <VendorIcon vendor={vendor} size={markSize} className={colorClassName} iconDataUrl={plugin.iconDataUrl} />
    </RouteSourceMark>
  ) : (
    <VendorIcon vendor={vendor} size={markSize} remote={remote} className={colorClassName} iconDataUrl={plugin.iconDataUrl} />
  );
}

export function WorkerModelSourceMark({ label, modelId, routed, remote, className, ...input }: WorkerModelSourceInput & {
  label?: string;
  modelId?: string | null;
  routed?: boolean;
  remote?: boolean;
  className?: string;
}) {
  const selfDeviceId = useCurrentAuthDeviceId();
  const runsHere = (input.agentDeviceId ?? input.taskDeviceId) === selfDeviceId;
  const source = useWorkerModelSource({
    ...input,
    agentDeviceId: runsHere ? null : input.agentDeviceId,
    taskDeviceId: runsHere || input.taskDeviceId === selfDeviceId ? null : input.taskDeviceId,
  });
  return (
    <span data-worker-model-source-mark role={label ? 'img' : undefined} aria-label={label || undefined}
      aria-hidden={label ? undefined : true} title={label || undefined}
      className={cn('inline-flex shrink-0 items-center justify-center text-[var(--text-secondary)]', className)}>
      <WorkerModelSourceIcon agent={input.agent} providerId={input.providerId} modelId={modelId}
        source={source} routed={routed} remote={remote} colorClassName="text-current" />
    </span>
  );
}
