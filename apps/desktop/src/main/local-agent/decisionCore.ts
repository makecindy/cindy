import { WindowDecisionBridge } from '../windowConfirmationBridge.js';

interface OriginalPrompt<T extends object, Copy> {
  contents: T;
  frame: object;
  current(): boolean;
  send(value: Copy & { requestId: string }): void;
  dismiss(requestId: string): void;
}

export function createLocalAgentDecisions<T extends { id: number }, Copy, Result = boolean>(
  cancelResult: Result,
  isApproved: (result: Result) => boolean = (value) => value === true,
) {
  const bridge = new WindowDecisionBridge<Copy, Result>(cancelResult);
  const documents = new WeakMap<T, number>();
  let generation = 0;
  const requests = new Map<string, OriginalPrompt<T, Copy>>();
  return {
    async request(
      target: OriginalPrompt<T, Copy>, copy: Copy, signal: AbortSignal,
      register?: (current: () => boolean) => void,
    ): Promise<Result> {
      const { contents } = target;
      const initial = generation;
      const document = documents.get(contents);
      const current = () => !signal.aborted && initial === generation &&
        documents.get(contents) === document && target.current();
      let pending: string | undefined;
      try {
        const decision = await bridge.request({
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
        if (!isApproved(decision) || !current()) return cancelResult;
        register?.(current);
        return decision;
      } catch {
        return cancelResult;
      } finally {
        if (pending) requests.delete(pending);
      }
    },
    answer(contents: T, frame: object | null, id: string, answer: Result) {
      const target = requests.get(id);
      if (!target) return false;
      let current = false;
      try { current = target.current(); } catch { current = false; }
      if (!current) {
        bridge.resolveDecision(target.contents.id, id, cancelResult);
        return false;
      }
      if (target.contents !== contents || target.frame !== frame) return false;
      return bridge.resolveDecision(contents.id, id, answer);
    },
    retire(contents: T) {
      documents.set(contents, (documents.get(contents) ?? 0) + 1);
      for (const [id, target] of requests)
        if (target.contents === contents) bridge.resolveDecision(target.contents.id, id, cancelResult);
    },
    cancelAll() {
      generation++;
      bridge.cancelAll();
    },
  };
}
