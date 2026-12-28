type Listener = () => void;
type Unsubscribe = () => unknown;
export type ShareBoundarySubscribe = (listener: Listener) => Unsubscribe;

export interface ShareBoundaryLink {
  readonly relay: {
    online(): boolean;
    onChanged(listener: Listener): Unsubscribe;
  };
  readonly settings: { onDeviceLinkSettingChanged(listener: (key: string) => void): Unsubscribe };
}

export interface ShareBoundaryPorts {
  readonly edges: readonly ShareBoundarySubscribe[];
  readonly login: { onChanged: ShareBoundarySubscribe; facts(): string };
  link(): ShareBoundaryLink | null;
  onLinkReplaced: ShareBoundarySubscribe;
  readonly desktopWrites: {
    onCommitted(listener: (version: string | undefined) => void): Unsubscribe;
    fileVersion(): string | undefined;
    encryption(): string;
  };
  warn(message: string, error: unknown): void;
}

const POLICY_SETTINGS: ReadonlySet<string> = new Set(['agentNetEnabled', 'agentNetOnlyEncrypted']);

function createListeners(warn: ShareBoundaryPorts['warn']) {
  const entries = new Set<{ listener: Listener }>();
  return {
    add(listener: Listener): () => void {
      const entry = { listener };
      entries.add(entry);
      return () => { entries.delete(entry); };
    },
    emit(): void {
      for (const entry of [...entries]) {
        if (!entries.has(entry)) continue;
        try { entry.listener(); } catch (error) { warn('share boundary listener failed', error); }
      }
    },
    clear(): void { entries.clear(); },
  };
}

export function createShareBoundary(ports: ShareBoundaryPorts) {
  const boundary = createListeners(ports.warn);
  const relay = createListeners(ports.warn);
  const subscriptions: Unsubscribe[] = [];
  let followed: { link: ShareBoundaryLink; subscriptions: Unsubscribe[] } | undefined;
  let closed = false;
  let policy = 0;
  let facts = readable(() => ports.login.facts());
  let version = fileVersion();
  let encryption = readable(() => ports.desktopWrites.encryption());
  let desktopUnobserved = true;
  let unannounced = false;

  function readable(read: () => string | undefined): string | undefined {
    try { return read(); } catch { return undefined; }
  }

  function fileVersion(): string | undefined {
    return readable(() => ports.desktopWrites.fileVersion());
  }

  function release(list: Unsubscribe[]): void {
    for (const off of list.splice(0)) {
      try { off(); } catch (error) { ports.warn('share boundary signal release failed', error); }
    }
  }

  function account(moved: boolean): void {
    const next = fileVersion();
    if (moved || next !== version) policy++;
    version = next;
    encryption = readable(() => ports.desktopWrites.encryption());
  }

  function changed(policyMoved = false): void {
    if (closed) return;
    unannounced = false;
    facts = readable(() => ports.login.facts());
    account(policyMoved);
    boundary.emit();
  }

  function policyGeneration(): number {
    if (!closed && fileVersion() !== version) {
      account(true);
      unannounced = true;
      queueMicrotask(() => { if (unannounced) changed(); });
    }
    return policy;
  }

  function relayChanged(): void {
    if (closed) return;
    changed();
    relay.emit();
  }

  function loginChanged(): void {
    const next = readable(() => ports.login.facts());
    if (next === undefined || next !== facts) changed();
  }

  function settingsWritten(proves: (written: string | undefined) => boolean): void {
    if (closed) return;
    const written = fileVersion();
    const next = readable(() => ports.desktopWrites.encryption());
    if (next !== undefined && next === encryption && written === fileVersion() && proves(written)) version = written;
    else changed(true);
  }

  function desktopCommitted(committed: string | undefined): void {
    desktopUnobserved = committed === undefined;
    if (fileVersion() === version && (committed === undefined || committed === version)) return;
    settingsWritten(written => committed !== undefined && written === committed);
  }

  function follow(): void {
    const link = ports.link();
    if (link === (followed?.link ?? null)) return;
    if (followed) release(followed.subscriptions);
    followed = undefined;
    if (!link) return;
    const next = { link, subscriptions: [] as Unsubscribe[] };
    try {
      next.subscriptions.push(link.relay.onChanged(() => { if (followed === next) relayChanged(); }));
      next.subscriptions.push(link.settings.onDeviceLinkSettingChanged(key => {
        if (followed === next) settingsWritten(() => !POLICY_SETTINGS.has(key) && !desktopUnobserved);
      }));
    } catch (error) {
      release(next.subscriptions);
      throw error;
    }
    followed = next;
  }

  function linkReplaced(): void {
    if (closed) return;
    try { follow(); } catch (error) { ports.warn('share boundary could not follow the device link', error); }
    relayChanged();
  }

  function releaseAll(): void {
    if (followed) release(followed.subscriptions);
    followed = undefined;
    release(subscriptions);
  }

  function on(listeners: ReturnType<typeof createListeners>) {
    return (listener: Listener) => {
      if (closed) throw new Error('Share boundary signals are closed');
      return listeners.add(listener);
    };
  }

  try {
    for (const subscribe of ports.edges) subscriptions.push(subscribe(() => changed()));
    subscriptions.push(ports.login.onChanged(loginChanged));
    subscriptions.push(ports.onLinkReplaced(linkReplaced));
    subscriptions.push(ports.desktopWrites.onCommitted(desktopCommitted));
    follow();
  } catch (error) {
    closed = true;
    releaseAll();
    throw error;
  }

  return {
    online: () => !closed && followed !== undefined && ports.link() === followed.link && followed.link.relay.online(),
    policyGeneration,
    onBoundary: on(boundary),
    onRelayChanged: on(relay),
    close(): void {
      if (closed) return;
      closed = true;
      releaseAll();
      boundary.emit();
      relay.emit();
      boundary.clear();
      relay.clear();
    },
  };
}
