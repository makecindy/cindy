import { useCallback, useEffect, useRef, useState } from 'react';

import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';

const log = createLogger('useDiscordChannelAccess');

export type DiscordChannelAccess = import('../../shared/botImConnection').BotImDiscordChannelAccess;
export type DiscordGuilds = DiscordBotChannelListing['guilds'];

export class DiscordChannelAccessUnsupportedError extends Error {
  constructor() {
    super('discord channel access version unsupported');
  }
}

export interface DiscordChannelAccessSource {
  load(): Promise<{ guilds: DiscordGuilds; access: DiscordChannelAccess; online?: boolean }>;
  save(access: DiscordChannelAccess): Promise<DiscordChannelAccess>;
}

export const personalDiscordChannelAccessSource: DiscordChannelAccessSource = {
  async load() {
    const [listing, access] = await Promise.all([
      window.electronAPI.discordBot.listChannels(),
      window.electronAPI.discordBot.getChannelAccess(),
    ]);
    return { guilds: listing.guilds, access, online: listing.status.kind === 'connected' };
  },
  save: (access) => window.electronAPI.discordBot.setChannelAccess(access),
};

export type DiscordChannelAccessError = 'load' | 'save' | 'unsupported';

export interface UseDiscordChannelAccessReturn {
  guilds: DiscordGuilds | null;
  access: DiscordChannelAccess | null;
  online: boolean;
  loading: boolean;
  error: DiscordChannelAccessError | null;
  update: (transform: (access: DiscordChannelAccess) => DiscordChannelAccess) => void;
  reload: () => void;
}

export function useDiscordChannelAccess(
  active: boolean,
  source: DiscordChannelAccessSource = personalDiscordChannelAccessSource,
  sourceKey = 'personal',
): UseDiscordChannelAccessReturn {
  const [guilds, setGuilds] = useState<DiscordGuilds | null>(null);
  const [access, setAccess] = useState<DiscordChannelAccess | null>(null);
  const [online, setOnline] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DiscordChannelAccessError | null>(null);
  const desiredRef = useRef<DiscordChannelAccess | null>(null);
  const pendingWrites = useRef(0);
  const saveFailed = useRef(false);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const loadVersion = useRef(0);
  const mutationRevision = useRef(0);
  const mounted = useRef(true);
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const writeEpoch = useRef(0);

  const invalidateUnsupportedAccess = useCallback(() => {
    writeEpoch.current += 1;
    pendingWrites.current = 0;
    saveFailed.current = false;
    desiredRef.current = null;
    setGuilds(null);
    setAccess(null);
    setError('unsupported');
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      writeEpoch.current += 1;
    };
  }, []);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    const owner = getDataOwnerGeneration();
    const revision = mutationRevision.current;
    setLoading(true);
    try {
      const loaded = await sourceRef.current.load();
      if (!mounted.current || version !== loadVersion.current || !isDataOwnerIdCurrent(owner))
        return;
      setGuilds(loaded.guilds);
      setOnline(loaded.online !== false);
      if (pendingWrites.current === 0 && revision === mutationRevision.current) {
        desiredRef.current = loaded.access;
        setAccess(loaded.access);
      }
      setError(null);
    } catch (err) {
      if (!mounted.current || version !== loadVersion.current || !isDataOwnerIdCurrent(owner)) return;
      log.error('load failed:', err instanceof Error ? err.message : String(err));
      if (err instanceof DiscordChannelAccessUnsupportedError) {
        invalidateUnsupportedAccess();
      } else {
        setError('load');
      }
    } finally {
      if (mounted.current && version === loadVersion.current) setLoading(false);
    }
  }, [invalidateUnsupportedAccess]);

  useEffect(() => {
    if (!active) {
      loadVersion.current += 1;
      writeEpoch.current += 1;
      pendingWrites.current = 0;
      saveFailed.current = false;
      setGuilds(null);
      setAccess(null);
      setError(null);
      setLoading(false);
      desiredRef.current = null;
      return;
    }
    void load();
    return () => {
      loadVersion.current += 1;
      writeEpoch.current += 1;
      pendingWrites.current = 0;
      saveFailed.current = false;
      desiredRef.current = null;
      setGuilds(null);
      setAccess(null);
    };
  }, [active, load, sourceKey]);

  const enqueueSave = useCallback((next: DiscordChannelAccess) => {
    mutationRevision.current += 1;
    desiredRef.current = next;
    setAccess(next);
    setError(null);
    pendingWrites.current += 1;
    const epoch = writeEpoch.current;
    const owner = getDataOwnerGeneration();
    const writeSource = sourceRef.current;
    saveQueue.current = saveQueue.current.then(async () => {
      const stale = () => epoch !== writeEpoch.current || !isDataOwnerIdCurrent(owner);
      try {
        if (stale()) return;
        const saved = await writeSource.save(next);
        if (mounted.current && !stale() && pendingWrites.current === 1) {
          desiredRef.current = saved;
          setAccess(saved);
        }
      } catch (err) {
        if (!stale()) saveFailed.current = true;
        log.error('save failed:', err instanceof Error ? err.message : String(err));
      } finally {
        if (!stale()) pendingWrites.current -= 1;
        if (!stale() && pendingWrites.current === 0 && saveFailed.current) {
          saveFailed.current = false;
          try {
            const loaded = await writeSource.load();
            if (mounted.current && !stale() && pendingWrites.current === 0) {
              desiredRef.current = loaded.access;
              setAccess(loaded.access);
            }
          } catch (err) {
            if (mounted.current && !stale() && err instanceof DiscordChannelAccessUnsupportedError) {
              invalidateUnsupportedAccess();
            }
          }
          if (mounted.current && !stale()) setError('save');
        }
      }
    });
  }, [invalidateUnsupportedAccess]);

  const update = useCallback(
    (transform: (access: DiscordChannelAccess) => DiscordChannelAccess) => {
      const base = desiredRef.current;
      if (!base) return;
      const next = transform(base);
      if (next === base) return;
      enqueueSave(next);
    },
    [enqueueSave],
  );

  const reload = useCallback(() => {
    void load();
  }, [load]);

  return {
    guilds,
    access,
    online,
    loading,
    error,
    update,
    reload,
  };
}
