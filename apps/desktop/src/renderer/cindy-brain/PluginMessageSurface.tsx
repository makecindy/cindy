import { Component, createContext, lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type HTMLAttributes, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { Button } from '@/components/ui/button';
import { messageSlotKey, type MessageLayout } from '@/components/chat/pluginMessageDocument';
import { ghostInstallApprovalToken } from '../../shared/ghost';
import type { PluginActionMessage, PluginMessageBlock, PluginMessageDisplay, PluginMessageItem, PluginUiControlState } from '../../shared/pluginUi';
import type { PluginUiEntry } from './PluginUiContributions';

const PluginUiView = lazy(() => import('./PluginUiView').then(module => ({ default: module.PluginUiView })));
type Layer = { entry: PluginUiEntry; display: PluginMessageDisplay; visible?: boolean };
type Restoration = {
  awaitingClick: boolean;
  restoredThrough: number;
  blockedThrough: number;
  control: PluginUiControlState;
};
type Addition = { entry: PluginUiEntry; item: PluginMessageItem };
const identity = (entry: PluginUiEntry) => JSON.stringify([entry.instanceId, entry.contribution.id, ghostInstallApprovalToken(entry.ghost.approval)]);
const storageKey = 'cindy.message-display.v1';
let ephemeral: string | undefined;
function installationKey() {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored) return stored;
    const key = crypto.randomUUID();
    localStorage.setItem(storageKey, key);
    return key;
  } catch { return ephemeral ??= crypto.randomUUID(); }
}

export class PluginMessageSurface {
  private versions = new Map<string, Promise<string>>();
  private blocks?: PluginMessageBlock[];
  private layers = new Map<string, Layer>();
  private listeners = new Set<() => void>();
  private preparedTransforms = new Set<string>();
  private restorations = new Map<string, Restoration>();
  private observedRevisions = new Map<string, number>();
  private owner = getDataOwnerGeneration();
  constructor(readonly sessionId: string, readonly clientId: string, private source: string,
    private read: () => PluginMessageBlock[], private canReplace: boolean, private preservePosition?: () => void) {}

  private version(entry: PluginUiEntry) {
    const key = identity(entry);
    let version = this.versions.get(key);
    if (!version) {
      const data = JSON.stringify([installationKey(), this.owner.dataOwnerId, this.sessionId, this.clientId, key, this.source]);
      version = crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
        .then(result => Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join(''));
      this.versions.set(key, version);
    }
    return version;
  }

  async prepare(entry: PluginUiEntry): Promise<PluginActionMessage> {
    if (this.owner !== getDataOwnerGeneration() || !this.owner.dataOwnerId) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
    if (entry.contribution.messageAccess === 'transform' && this.canReplace) {
      const key = identity(entry);
      const restoration = this.restorations.get(key);
      if (restoration?.awaitingClick) {
        restoration.blockedThrough = this.observedRevisions.get(key) ?? restoration.blockedThrough;
        restoration.awaitingClick = false;
      }
      this.preparedTransforms.delete(key);
      this.preparedTransforms.add(key);
    }
    const version = await this.version(entry);
    if (this.owner !== getDataOwnerGeneration()) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
    return { clientId: this.clientId, role: 'assistant', version, blocks: this.blocks ??= this.read() };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.layers;
  private set(key: string, layer?: Layer, replacesOriginal = false) {
    if (!layer && !this.layers.has(key)) return;
    if (this.blocks && this.listeners.size) this.preservePosition?.();
    const next = new Map(this.layers);
    if (replacesOriginal) {
      for (const [other, previous] of next) {
        if (other !== key && previous.display.items.some(item => item.position === 'replace')) next.delete(other);
      }
    }
    if (layer) next.set(key, layer);
    else next.delete(key);
    this.layers = next;
    for (const listener of this.listeners) listener();
  }
  remove = (entry: PluginUiEntry) => {
    const key = identity(entry);
    this.preparedTransforms.delete(key);
    this.set(key);
  };
  restoration(entry: PluginUiEntry) {
    return this.restorations.get(identity(entry));
  }

  recordObservation(entry: PluginUiEntry, revision: number) {
    const key = identity(entry);
    if (revision > (this.observedRevisions.get(key) ?? -1)) this.observedRevisions.set(key, revision);
  }

  acceptsObservation(entry: PluginUiEntry, hasDisplay: boolean, revision?: number) {
    const restoration = this.restoration(entry);
    if (!restoration) return true;
    if (hasDisplay && restoration.awaitingClick) return false;
    const blockedThrough = hasDisplay ? restoration.blockedThrough : restoration.restoredThrough;
    return revision === undefined || revision > blockedThrough;
  }

  restore(entry: PluginUiEntry) {
    const key = identity(entry);
    const layer = this.layers.get(key);
    if (!layer) return;
    const restoredThrough = this.observedRevisions.get(key) ?? -1;
    this.restorations.set(key, { awaitingClick: true, restoredThrough, blockedThrough: restoredThrough, control: { visible: layer.visible } });
    this.remove(entry);
  }

  async publish(entry: PluginUiEntry, display: PluginMessageDisplay, signal: AbortSignal, visible?: boolean) {
    if (entry.contribution.messageAccess !== 'append' && entry.contribution.messageAccess !== 'transform') return;
    const key = identity(entry);
    const restoration = this.restorations.get(key);
    if (restoration?.awaitingClick || await this.version(entry) !== display.version ||
      restoration !== this.restorations.get(key) || signal.aborted || this.owner !== getDataOwnerGeneration()) return;
    if (visible === false) { this.remove(entry); return true; }
    const replacesOriginal = display.items.some(item => item.position === 'replace');
    if (replacesOriginal) {
      if (!this.canReplace || entry.contribution.messageAccess !== 'transform' || !this.preparedTransforms.has(key)) return;
      for (const prepared of this.preparedTransforms) {
        if (prepared === key) break;
        this.preparedTransforms.delete(prepared);
      }
    }
    this.set(key, display.items.length ? { entry, display, visible } : undefined, replacesOriginal);
    return true;
  }
}

export const MessageActionContext = createContext<PluginMessageSurface | null>(null);
export const MessageLayoutContext = createContext<MessageLayout | null>(null);
const Additions = createContext<ReadonlyMap<string, Addition[]>>(new Map());

export function useMessageAction(entry: PluginUiEntry, sessionId: string | null, clientId: string | undefined,
  active: boolean, observed?: PluginUiControlState, revision?: number) {
  const context = useContext(MessageActionContext);
  const surface = entry.contribution.messageAccess && context?.sessionId === sessionId && context.clientId === clientId ? context : null;
  const display = observed?.message;
  const transformSurface = entry.contribution.messageAccess === 'transform' ? surface : null;
  const restoration = useSyncExternalStore(transformSurface?.subscribe ?? noSubscription, () => transformSurface?.restoration(entry));
  const [accepted, setAccepted] = useState<{ surface: PluginMessageSurface; entry: PluginUiEntry;
    state: PluginUiControlState; restoration?: Restoration }>();
  const current = useRef(surface);
  useLayoutEffect(() => {
    current.current = surface;
    return () => { current.current = null; surface?.remove(entry); };
  }, [surface, entry]);
  useLayoutEffect(() => {
    if (!surface || !active || !observed) return;
    if (transformSurface) {
      if (revision !== undefined) transformSurface.recordObservation(entry, revision);
      if (!transformSurface.acceptsObservation(entry, !!display, revision)) return;
    }
    if (!display) {
      const restored = transformSurface?.restoration(entry);
      if (restored) restored.control = observed;
      surface.remove(entry);
      setAccepted(undefined);
      return;
    }
    const request = new AbortController();
    const publicationRestoration = surface.restoration(entry);
    const isCurrent = () => !request.signal.aborted && surface.restoration(entry) === publicationRestoration;
    void surface.publish(entry, display, request.signal, observed.visible).then(applied => {
      if (!isCurrent()) return;
      if (applied) {
        setAccepted({ surface, entry, state: observed, restoration: publicationRestoration });
      } else if (!display.busy) {
        setAccepted(previous => {
          const message = previous?.state.message;
          if (previous?.surface !== surface || previous.entry !== entry || previous.restoration !== publicationRestoration ||
            !message?.busy || message.version !== display.version) return previous;
          return { ...previous, state: { ...previous.state, message: { ...message, busy: false } } };
        });
      }
    }).catch(() => { if (isCurrent()) surface.remove(entry); });
    return () => request.abort();
  }, [surface, transformSurface, active, entry, observed, display, revision]);
  const prepare = surface && (async () => {
    const input = await surface.prepare(entry);
    if (surface !== current.current || restoration !== surface.restoration(entry)) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
    return input;
  });
  const state = !display
    ? (transformSurface?.acceptsObservation(entry, false, revision) === false ? undefined : observed) ?? restoration?.control
    : accepted?.surface === surface && accepted.entry === entry && accepted.restoration === restoration ? accepted.state : restoration?.control;
  return { prepare, state, restoration };
}

function layoutOf(signature: string): MessageLayout {
  const result = new Map<string, Set<PluginMessageItem['position']>>();
  for (const [block, position] of JSON.parse(signature) as [string, PluginMessageItem['position']][]) {
    const positions = result.get(block) ?? new Set();
    positions.add(position);
    result.set(block, positions);
  }
  if (result.has('*')) for (const positions of result.values()) positions.add('after');
  return result;
}

const emptyLayers = new Map<string, Layer>();
const emptySnapshot = () => emptyLayers;
const noSubscription = () => () => {};

function RestoreOriginal({ entry, surface }: { entry: PluginUiEntry; surface: PluginMessageSurface }) {
  const { t } = useTranslation();
  return <div data-chat-copy-exclude className="mb-1 flex select-none items-center gap-1 text-12 text-[var(--text-secondary)]">
    <span className="truncate">{entry.ghost.manifest.name}</span>
    <Button variant="secondary" size="xs" compact onClick={() => surface.restore(entry)}>{t('pluginUi.restoreOriginal')}</Button>
  </div>;
}

export function PluginMessageBody({ surface, children }: { surface: PluginMessageSurface | null; children: ReactNode }) {
  const layers = useSyncExternalStore(surface?.subscribe ?? noSubscription, surface?.snapshot ?? emptySnapshot);
  const { slots, signature, transformer } = useMemo(() => {
    const slots = new Map<string, Addition[]>();
    const positions: [string, PluginMessageItem['position']][] = [];
    let transformer: PluginUiEntry | undefined, trailing = false;
    for (const [, { entry, display }] of [...layers].sort(([a], [b]) => a.localeCompare(b))) {
      for (const item of display.items) {
        const key = messageSlotKey(item.block, item.position);
        if (item.position === 'replace') transformer = entry;
        if (item.position === 'after') trailing = true;
        else if (!slots.has(key)) positions.push([item.block, item.position]);
        const list = slots.get(key) ?? [];
        list.push({ item, entry });
        slots.set(key, list);
      }
    }
    if (trailing) positions.push(['*', 'after']);
    return { slots, signature: JSON.stringify(positions), transformer };
  }, [layers]);
  const layout = useMemo(() => signature === '[]' ? null : layoutOf(signature), [signature]);
  return <Additions.Provider value={slots}>
    <MessageLayoutContext.Provider value={layout}>
      {transformer && surface && <RestoreOriginal entry={transformer} surface={surface} />}
      {children}
    </MessageLayoutContext.Provider>
  </Additions.Provider>;
}

class ViewBoundary extends Component<{ fallback(): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.fallback(); }
  render() { return this.state.failed ? null : this.props.children; }
}

const BLOCK_ADDITION = 'block min-w-0 whitespace-pre-wrap break-words font-normal [unicode-bidi:isolate] [overflow-wrap:anywhere]';
const TRAILING_TEXT = `${BLOCK_ADDITION} mt-0.5 text-[var(--text-secondary-mid)]`;
const BLOCK_NOTE = `${BLOCK_ADDITION} mt-1 text-[var(--text-secondary)]`;

function MessageSlot({ name }: { name: string }) {
  const surface = useContext(MessageActionContext);
  const slots = useContext(Additions);
  if (!surface) return null;
  return slots.get(name)?.map(({ item, entry }, index) => {
    const restore = () => surface.remove(entry);
    return <span key={identity(entry) + index} data-cindy-message-addition="" dir="auto"
      className={typeof item.position === 'number' ? 'mx-1 rounded px-1 align-super text-12 text-[var(--text-secondary)] bg-[var(--msg-md-inline-code-bg)]'
        : entry.contribution.messageAccess === 'append' && item.position === 'after' && !item.view ? TRAILING_TEXT : BLOCK_NOTE}>
      {item.view ? <ViewBoundary fallback={restore}><Suspense fallback={null}>
        <PluginUiView messageActionId={entry.contribution.id} ghost={entry.ghost} viewId={item.view} sessionId={surface.sessionId}
          composerPlacement={JSON.stringify([surface.clientId, name, index])}
          input={{ clientId: surface.clientId, block: item.block, text: item.text }} onUnavailable={restore} />
      </Suspense></ViewBoundary> : item.text}
    </span>;
  });
}

export function MessageSpan({ node: _node, ...props }: HTMLAttributes<HTMLSpanElement> & { node?: unknown; 'data-cindy-message-slot'?: string }) {
  const name = props['data-cindy-message-slot'];
  return name ? <MessageSlot name={name} /> : <span {...props} />;
}
