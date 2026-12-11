export function createLegacyMigrationConfirmation<Frame>() {
  const recipients = new Set<Frame>();
  let pending: { resolve(): void; reject(reason: Error): void } | null = null;
  let terminal = false;
  function retire() {
    recipients.clear();
    terminal = false;
    const previous = pending;
    pending = null;
    previous?.reject(new Error('Migration confirmation retired'));
  }
  return {
    retire,
    begin() {
      retire();
      const gate = Promise.withResolvers<void>();
      pending = gate;
      return gate.promise;
    },
    terminal() {
      recipients.clear();
      terminal = true;
    },
    present(frame: Frame) {
      if (pending || terminal) recipients.add(frame);
    },
    forget(frame: Frame) {
      if (recipients.delete(frame) && !recipients.size) retire();
    },
    confirm(frame: Frame): 'accepted' | 'dismissed' | null {
      if (!recipients.has(frame)) return null;
      recipients.clear();
      if (pending) {
        const gate = pending;
        pending = null;
        gate.resolve();
        return 'accepted';
      }
      if (!terminal) return null;
      terminal = false;
      return 'dismissed';
    },
  };
}
