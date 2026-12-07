import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { PluginEnabledDayMarks } from './operations.js';

const MAX_KEYS = 4096;

/** Store only ACK fingerprints for the newest observed day, never pending reports. */
export function createPluginEnabledDayMarks(filePath: string): PluginEnabledDayMarks {
  const defaults = { day: '', keys: [] as string[] };
  const store = createOverrideSettingsFile({
    filePath: () => filePath,
    defaults,
    label: 'plugin usage daily acknowledgements',
    // Neither fingerprints nor owner paths belong in diagnostic output.
    log: { info() {}, warn() {} },
    preserveUnreadableFile: true,
    normalize(raw) {
      const { day, keys } = (raw ?? {}) as Partial<typeof defaults>;
      return {
        day: typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : '',
        keys: Array.isArray(keys) ? keys.slice(0, MAX_KEYS).filter(key =>
          typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)) : [],
      };
    },
  });
  return {
    read(day) {
      const value = store.read();
      if (value.day && value.day < day) {
        void store.updateAtomic(({ value }) => value.day && value.day < day ? defaults : null).catch(() => {});
      }
      return value.day === day ? value.keys : [];
    },
    async remember(day, keys, guard) {
      await store.updateAtomic(({ value }) => value.day > day ? null : {
        day,
        keys: [...new Set([...(value.day === day ? value.keys : []), ...keys])].slice(0, MAX_KEYS),
      }, { assertWritable: guard });
    },
  };
}
