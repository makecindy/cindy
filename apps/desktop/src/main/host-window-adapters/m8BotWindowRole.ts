import { createBotWindowAccess } from '../maker-ipc/botReadStateCore.js';
import type { BotReadStateChanged } from '../../shared/botReadStateStorage.js';

export function createM8BotWindowRole<W, S, E extends { sender: S }>(ports: {
  mainWindow(): W | null;
  isSecondary(window: W): boolean;
  isTrustedWindow(window: W): boolean;
  assertTrustedSender(event: E): void;
  windowFromSender(sender: S): W | null;
  documentOf(event: E): string | null;
  windows(): readonly W[];
  send(window: W, channel: 'maker:bot-read-state:changed', payload: BotReadStateChanged): void;
}) {
  const access = createBotWindowAccess<W, E, S>(ports);
  return {
    capture(event: E) {
      ports.assertTrustedSender(event);
      const original = ports.windowFromSender(event.sender);
      const document = ports.documentOf(event);
      return (key: string) => {
        if (!original || !document || key !== document) return null;
        ports.assertTrustedSender(event);
        if (ports.documentOf(event) !== document || ports.windowFromSender(event.sender) !== original
          || !ports.isTrustedWindow(original)) return null;
        if (!access.accepts(original)) return 'other' as const;
        return original === ports.mainWindow() ? 'main' as const : 'secondary' as const;
      };
    },
    publish(payload: BotReadStateChanged, assertOwner: () => void) {
      for (const window of ports.windows()) {
        if (!access.accepts(window)) continue;
        assertOwner();
        ports.send(window, 'maker:bot-read-state:changed', payload);
      }
    },
  };
}
