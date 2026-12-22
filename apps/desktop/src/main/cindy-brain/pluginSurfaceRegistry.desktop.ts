type SurfaceState = 'creating' | 'ready' | 'closing' | 'destroyed';

export class PluginSurfaceRegistry {
  private frozen = false;
  private readonly live = new Set<() => void>();
  private readonly slots = new Set<string>();

  tryFreeze(): (() => void) | null {
    if (this.frozen || this.live.size) return null;
    this.frozen = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.frozen = false;
    };
  }

  reserve(revalidate: () => void) {
    if (this.frozen) return null;
    const validate = () => revalidate();
    this.live.add(validate);
    let state: SurfaceState = 'creating';
    let slotKey: string | undefined;
    return {
      state: () => state,
      reserveSlot: (instanceId: string, scope: string) => {
        if (state !== 'creating' || slotKey !== undefined) return false;
        const key = JSON.stringify([instanceId, scope]);
        if (this.slots.has(key)) return false;
        this.slots.add(key);
        slotKey = key;
        return true;
      },
      markReady: () => {
        if (state !== 'creating') return false;
        state = 'ready';
        return true;
      },
      beginClose: () => {
        if (state === 'closing' || state === 'destroyed') return false;
        state = 'closing';
        return true;
      },
      finish: () => {
        state = 'destroyed';
        if (slotKey !== undefined) this.slots.delete(slotKey);
        slotKey = undefined;
        this.live.delete(validate);
      },
    };
  }

  revalidate(): void {
    for (const check of [...this.live]) check();
  }
}

export const pluginSurfaceRegistry = new PluginSurfaceRegistry();
