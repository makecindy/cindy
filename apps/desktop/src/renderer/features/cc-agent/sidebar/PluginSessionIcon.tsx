import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Puzzle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import { useRemoteComposerGhosts } from '@/cindy-brain/useRemoteComposerGhosts';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { GhostComposerEntry } from '../../../../shared/ghostComposer';

const RemoteCatalog = createContext<ReadonlyMap<string, ReadonlyMap<string, GhostComposerEntry>>>(new Map());

function DevicePluginCatalog({ binding, deviceId, commit }: {
  binding: string;
  deviceId: string;
  commit(binding: string, ghosts?: readonly GhostComposerEntry[]): void;
}) {
  const { ghosts } = useRemoteComposerGhosts(deviceId, null, false, 0);
  useEffect(() => { commit(binding, ghosts); }, [binding, commit, ghosts]);
  useEffect(() => () => commit(binding), [binding, commit]);
  return null;
}

function catalogBinding(deviceId: string) {
  const owner = getDataOwnerGeneration();
  return JSON.stringify([owner.dataOwnerId, owner.generation, deviceId]);
}

export function PluginSessionCatalog({ devices, children }: { devices: readonly string[]; children: ReactNode }) {
  const [catalog, setCatalog] = useState<ReadonlyMap<string, ReadonlyMap<string, GhostComposerEntry>>>(() => new Map());
  const commit = useCallback((binding: string, ghosts?: readonly GhostComposerEntry[]) => {
    setCatalog(current => {
      if (!ghosts && !current.has(binding)) return current;
      const next = new Map(current);
      if (ghosts) next.set(binding, new Map(ghosts.flatMap(ghost =>
        ghost.instanceKey ? [[ghost.instanceKey, ghost] as const] : [],
      )));
      else next.delete(binding);
      return next;
    });
  }, []);
  return <RemoteCatalog.Provider value={catalog}>
    {children}
    {devices.filter(deviceId => !isSharedTaskPeer(deviceId)).map(deviceId => {
      const binding = catalogBinding(deviceId);
      return <DevicePluginCatalog key={binding} binding={binding} deviceId={deviceId} commit={commit} />;
    })}
  </RemoteCatalog.Provider>;
}

export function usePluginSessionIdentity(source?: PluginSessionSource, deviceId?: string | null) {
  const local = useInstalledGhostByInstance(deviceId ? undefined : source?.instanceId);
  const remote = useContext(RemoteCatalog);
  return deviceId && source ? remote.get(catalogBinding(deviceId))?.get(source.instanceId) : local;
}

export function PluginSessionIcon({ source, deviceId, size }: {
  source?: PluginSessionSource;
  deviceId?: string | null;
  size: number;
}) {
  const { t } = useTranslation();
  const ghost = usePluginSessionIdentity(source, deviceId);
  const name = ghost?.manifest.name ?? source?.name ?? t('mcpApps.sessionSource_plugins');
  const [broken, setBroken] = useState<string>();
  const icon = ghost?.iconDataUrl;
  return icon && broken !== icon
    ? <img src={icon} alt={name} title={name} width={size} height={size}
        className="shrink-0 object-contain" onError={() => setBroken(icon)} />
    : <Puzzle size={size} role="img" aria-label={name}><title>{name}</title></Puzzle>;
}
