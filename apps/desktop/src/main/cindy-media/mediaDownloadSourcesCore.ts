import path from 'node:path';
import {
  MAX_MEDIA_DOWNLOAD_SOURCES,
  normalizeMediaDownloadSource,
  type MediaDownloadSources,
} from '../../shared/mediaDownloadSources.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = desktopMakerLogger.child('media-download-sources');

function normalize(raw: unknown): MediaDownloadSources {
  const saved = raw && typeof raw === 'object' ? (raw as { hosts?: unknown }).hosts : undefined;
  if (!Array.isArray(saved)) return { hosts: [] };
  const hosts = saved.filter((host): host is string =>
    typeof host === 'string' && normalizeMediaDownloadSource(host) === host);
  return { hosts: [...new Set(hosts)].slice(0, MAX_MEDIA_DOWNLOAD_SOURCES) };
}

export function createMediaDownloadSourcesStore(ports: { getUserDataDir(): string }) {
  const store = createOverrideSettingsFile<MediaDownloadSources>({
    filePath: () => path.join(ports.getUserDataDir(), 'media-download-sources.json'),
    defaults: { hosts: [] },
    normalize,
    log,
    label: 'media download sources',
    logLoadedValue: false,
  });
  const read = (): MediaDownloadSources => {
    store.invalidateIfChanged();
    return { hosts: [...store.read().hosts] };
  };
  const write = (hosts: string[]): MediaDownloadSources => {
    store.writePatch({ hosts });
    log.info('media download sources updated', { count: hosts.length });
    return read();
  };
  return {
    read,
    add(raw: unknown): MediaDownloadSources {
      const host = normalizeMediaDownloadSource(raw);
      if (!host) throwIpcError('INVALID_PARAMS', 'media download source must be a public HTTPS domain');
      const { hosts } = read();
      if (hosts.includes(host)) return { hosts };
      if (hosts.length >= MAX_MEDIA_DOWNLOAD_SOURCES) {
        throwIpcError('INVALID_PARAMS', 'media download source limit reached');
      }
      return write([...hosts, host]);
    },
    remove(raw: unknown): MediaDownloadSources {
      if (typeof raw !== 'string') throwIpcError('INVALID_PARAMS', 'media download source required');
      const { hosts } = read();
      return hosts.includes(raw) ? write(hosts.filter(host => host !== raw)) : { hosts };
    },
    isTrusted: (hostname: string): boolean => read().hosts.includes(hostname),
  };
}
