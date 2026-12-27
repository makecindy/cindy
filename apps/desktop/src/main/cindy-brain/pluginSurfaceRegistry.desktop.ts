type SurfaceState = 'creating' | 'ready' | 'closing' | 'destroyed';

export class PluginSurfaceRegistry {
  private frozen = false;
  private readonly live = new Set<() => void>();
  private readonly closing = new Set<() => void>();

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
    return {
      state: () => state,
      markReady: () => {
        if (state !== 'creating') return false;
        state = 'ready';
        return true;
      },
      beginClose: () => {
        if (state === 'closing' || state === 'destroyed') return false;
        state = 'closing';
        this.closing.add(validate);
        return true;
      },
      finish: () => {
        state = 'destroyed';
        this.live.delete(validate);
        this.closing.delete(validate);
      },
    };
  }

  revalidate(): void {
    for (const check of [...this.live]) check();
  }

  retryClosing(): void {
    for (const retry of [...this.closing]) retry();
  }
}

export const pluginSurfaceRegistry = new PluginSurfaceRegistry();
