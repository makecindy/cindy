export const PROVIDER_SHARE_ENTRY_NOTES = {
  pinned: '每个分享会话最多一个入口实例，首次命令或名单读取时才建，建不成把原因抛给调用方、下次再试。会话换代或消失时旧实例立即作废，回包核对随实例身份变化而失败。',
  ending: '分享服务停下、交接或关闭时，先结束会话再等它排空，排空期间仍报得出旧会话。所以每次都另核会话是否还在用：已结束的会话既不再受理新命令，也让还在途的写在落盘前失效，不经会话的可见性写入同样如此。',
  live: 'live 每次现读，不缓存、不订阅：在途操作的提交前核对和回包核对都会再读一次。',
} as const;

export interface ShareEntryPorts<S extends object, I> {
  session(): S | null | undefined;
  live(session: S): boolean;
  open(session: S, lifetime: { signal: AbortSignal; current(): boolean }): I;
}

export function createShareEntryInstances<S extends object, I>(ports: ShareEntryPorts<S, I>) {
  let closed = false;
  let pinned: { session: S; lifetime: AbortController; instance: I } | null = null;
  const live = (session: S) => !closed && ports.session() === session && ports.live(session);

  function retire() {
    const previous = pinned;
    pinned = null;
    previous?.lifetime.abort();
  }

  return {
    current(): I | null {
      if (pinned && !live(pinned.session)) retire();
      const session = pinned?.session ?? ports.session();
      if (!session || !live(session)) return null;
      if (!pinned) {
        const lifetime = new AbortController();
        const current = () => !lifetime.signal.aborted && live(session);
        pinned = { session, lifetime, instance: ports.open(session, { signal: lifetime.signal, current }) };
      }
      return pinned.instance;
    },
    close(): void {
      closed = true;
      retire();
    },
  };
}
