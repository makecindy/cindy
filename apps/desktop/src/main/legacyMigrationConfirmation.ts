export function createLegacyMigrationConfirmation<Frame, Answer = 'retry' | 'continue'>() {
  const recipients = new Set<Frame>();
  let pending: { resolve(answer?: Answer): void; reject(reason: Error): void } | null = null;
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
      const gate = Promise.withResolvers<Answer | undefined>();
      pending = { resolve: (answer) => gate.resolve(answer), reject: gate.reject };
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
      recipients.delete(frame);
    },
    confirm(frame: Frame, answer?: Answer): 'accepted' | 'dismissed' | null {
      if (!recipients.has(frame)) return null;
      recipients.clear();
      if (pending) {
        const gate = pending;
        pending = null;
        gate.resolve(answer);
        return 'accepted';
      }
      if (!terminal) return null;
      terminal = false;
      return 'dismissed';
    },
  };
}
