import { WindowConfirmationBridge } from '../windowConfirmationBridge.js';

interface OriginalPrompt<T extends object, Copy> {
  contents: T;
  frame: object;
  current(): boolean;
  send(value: Copy & { requestId: string }): void;
  dismiss(requestId: string): void;
}

export function createLocalAgentDecisions<T extends { id: number }, Copy>() {
  const bridge = new WindowConfirmationBridge<Copy>();
  const documents = new WeakMap<T, number>();
  let generation = 0;
  const requests = new Map<string, OriginalPrompt<T, Copy>>();
  return {
    async request(
      target: OriginalPrompt<T, Copy>, copy: Copy, signal: AbortSignal,
      register?: (current: () => boolean) => void,
    ) {
      const { contents } = target;
      const initial = generation;
      const document = documents.get(contents);
      const current = () => !signal.aborted && initial === generation &&
        documents.get(contents) === document && target.current();
      let pending: string | undefined;
      try {
        const accepted = await bridge.request({
          id: contents.id,
          send(request) {
            if (!current()) return false;
            pending = request.requestId;
            requests.set(pending, target);
            target.send(request);
            return true;
          },
          dismiss(id) {
            requests.delete(id);
            target.dismiss(id);
          },
        }, copy, { signal });
        if (!accepted || !current()) return false;
        register?.(current);
        return true;
      } catch {
        return false;
      } finally {
        if (pending) requests.delete(pending);
      }
    },
    answer(contents: T, frame: object | null, id: string, answer: boolean) {
      const target = requests.get(id);
      if (!target) return false;
      let current = false;
      try { current = target.current(); } catch { current = false; }
      if (!current) {
        bridge.resolve(target.contents.id, id, false);
        return false;
      }
      if (target.contents !== contents || target.frame !== frame) return false;
      return bridge.resolve(contents.id, id, answer);
    },
    retire(contents: T) {
      documents.set(contents, (documents.get(contents) ?? 0) + 1);
      for (const [id, target] of requests)
        if (target.contents === contents) bridge.resolve(contents.id, id, false);
    },
    cancelAll() {
      generation++;
      bridge.cancelAll();
    },
  };
}
