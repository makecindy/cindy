export class ProviderShareGuestLeaves {
  private readonly pending = new Set<{ file: string | null; shareId: string }>();

  async run(file: string | null, shareId: string, leave: () => Promise<void>): Promise<void> {
    const entry = { file, shareId };
    this.pending.add(entry);
    try {
      await leave();
    } finally {
      this.pending.delete(entry);
    }
  }

  async setConsent(file: string | null, shareId: string, skip: boolean, save: () => Promise<void>): Promise<void> {
    if (skip) {
      for (const leave of this.pending) {
        if (leave.file === file && leave.shareId === shareId) return;
      }
    }
    return save();
  }

  clear(): void {
    this.pending.clear();
  }
}
