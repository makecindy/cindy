import { ipcRenderer } from 'electron';
import {
  COMPOSER_CLIPBOARD_LIST,
  COMPOSER_CLIPBOARD_REGISTER,
  COMPOSER_CLIPBOARD_REGISTERED,
  ComposerClipboardStore,
  parseComposerClipboardEntry,
  type ComposerClipboardBridge,
} from '../shared/composerClipboard';

function createEntryId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createComposerClipboardBridge(): ComposerClipboardBridge {
  const store = new ComposerClipboardStore();
  const remember = (value: unknown): void => {
    const entry = parseComposerClipboardEntry(value);
    if (entry) store.add(entry);
  };
  let prepared = false;
  return {
    prepare: () => {
      if (prepared) return;
      prepared = true;
      ipcRenderer.on(COMPOSER_CLIPBOARD_REGISTERED, (_event, value: unknown) => remember(value));
      void ipcRenderer.invoke(COMPOSER_CLIPBOARD_LIST)
        .then((values: unknown) => {
          if (Array.isArray(values)) values.forEach(remember);
        })
        .catch(() => {});
    },
    register: (kind, content) => {
      const entry = parseComposerClipboardEntry({ id: createEntryId(), kind, content, createdAt: Date.now() });
      if (!entry || !store.add(entry)) return null;
      ipcRenderer.send(COMPOSER_CLIPBOARD_REGISTER, entry);
      return entry.id;
    },
    resolve: (kind, id) => store.resolve(kind, id),
  };
}
