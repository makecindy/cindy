export class QueueInteractionHolders {
  private readonly sessions = new Map<string, {
    writer: object;
    clearedAt: number | null;
    holders: Map<AbortSignal, () => void>;
  }>();

  change(id: string, writer: object, clearedAt: number | null, lifetime: AbortSignal, locked: boolean,
    isCurrent: () => boolean, apply: (value: boolean) => void) {
    if (locked) lifetime.throwIfAborted();
    let session = this.sessions.get(id);
    if (session && (session.writer !== writer || session.clearedAt !== clearedAt)) {
      this.forget(id);
      session = undefined;
      if (!locked) apply(false);
    }
    if (!session) {
      if (!locked) return;
      session = { writer, clearedAt, holders: new Map() };
      this.sessions.set(id, session);
    }
    const { holders } = session;
    const release = () => {
      if (this.sessions.get(id) !== session || !isCurrent()) return;
      const stop = holders.get(lifetime);
      if (!stop) return;
      stop();
      holders.delete(lifetime);
      if (!holders.size) {
        this.sessions.delete(id);
        apply(false);
      }
    };
    if (!locked) release();
    else if (!holders.has(lifetime)) {
      lifetime.addEventListener('abort', release, { once: true });
      holders.set(lifetime, () => lifetime.removeEventListener('abort', release));
      if (holders.size === 1) apply(true);
    }
  }

  forget(id: string) {
    for (const stop of this.sessions.get(id)?.holders.values() ?? []) stop();
    this.sessions.delete(id);
  }

  dispose() {
    for (const id of this.sessions.keys()) this.forget(id);
  }
}
