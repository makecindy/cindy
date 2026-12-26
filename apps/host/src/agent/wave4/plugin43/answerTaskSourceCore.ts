export interface AnswerTaskSource {
  lease: object;
  assertCurrent(): void;
}

export interface AnswerTaskSourcePorts<S extends AnswerTaskSource> {
  enabled: boolean;
  record: string | undefined;
  instance: string;
  capture(instance: string): S | null;
  restoredInstance(): string;
  owns(instance: string): boolean;
}

export function createAnswerTaskSource<S extends AnswerTaskSource>(ports: AnswerTaskSourcePorts<S>) {
  let source = ports.enabled ? ports.capture(ports.instance) : null;
  let settled = !ports.enabled || !!source || !ports.record || ports.instance !== ports.record;
  return {
    current: () => source,
    resolve(): S | null {
      if (settled) return source;
      settled = true;
      const instance = ports.restoredInstance();
      if (instance === ports.record || !ports.owns(instance)) return null;
      source = ports.capture(instance);
      return source;
    },
  };
}
