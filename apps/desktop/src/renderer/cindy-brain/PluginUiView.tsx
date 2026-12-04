import { useEffect, useMemo, useRef } from 'react';
import { McpAppCard } from '@/components/chat/McpAppCard';
import { getPluginToolUi } from '@cindy/plugin-protocol';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { pluginUiSelection } from './pluginUiContext';
import { getStreamingMarkdownThrottleInterval } from '@/components/chat/streamingMarkdownChunks';
import type { McpAppResourceSource } from '@cindy/maker-shared/mcp-app-controller';

// Compare the projected envelope/message fields by value without serializing body strings.
function sameContext(left: unknown, right: unknown, depth = 1): boolean {
  if (Object.is(left, right)) return true;
  if (depth < 0 || !left || !right || typeof left !== 'object' || typeof right !== 'object' ||
    Object.getPrototypeOf(left) !== Object.prototype || Object.getPrototypeOf(right) !== Object.prototype) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) &&
    sameContext((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], depth - 1));
}

function canonicalValue(value: unknown, depth = 3): unknown {
  if (depth < 0 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalValue(item, depth - 1));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) sorted[key] = canonicalValue(entry, depth - 1);
  }
  return sorted;
}

function inputCacheKey(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const entries = Object.entries(input).filter(([, value]) => value !== undefined);
  if (!entries.length) return undefined;
  try {
    return JSON.stringify(canonicalValue(input));
  } catch {
    return undefined;
  }
}

/** All placements share the standard presenter and its visible-View lifetime. */
export function PluginUiView({ ghost, viewId, composerPlacement, composerAction, sessionId: requestedSessionId, input, context, onUnavailable, onRevealStateChange, chrome = 'card', sizing = 'content' }: {
  ghost: InstalledGhost; viewId: string; sessionId: string | null; context?: Record<string, unknown> | (() => Record<string, unknown>);
  input?: Record<string, unknown>;
  composerPlacement?: string;
  composerAction?: McpAppResourceSource['composerAction'];
  onUnavailable?(): void;
  onRevealStateChange?(state: 'loading' | 'ready' | 'error'): void;
  chrome?: 'card' | 'panel'; sizing?: 'content' | 'fill' | 'sidebar-section' | 'popover';
}) {
  const host = getApprovedGhostHostUi(ghost);
  const view = host?.views?.find(view => view.id === viewId);
  const resource = view ? getPluginToolUi(ghost.manifest)?.resources.find(item => item.uri === view.resourceUri) : undefined;
  const sessionId = view?.scope === 'task' ? requestedSessionId : null;
  const instanceId = installedGhostStoragePart(ghost);
  const contextRef = useRef(context); contextRef.current = context;
  const inputRef = useRef(input); inputRef.current = input;
  const listeners = useRef(new Set<() => void>());
  useEffect(() => { for (const changed of listeners.current) changed(); }, [context, input]);
  const hasContext = host?.capabilities?.includes('context') === true;
  const contextSource = useMemo(() => ({
    read: () => ({
      input: inputRef.current ?? {},
      ...(hasContext && sessionId !== null ? { context: { sessionId, ...(typeof contextRef.current === 'function' ? contextRef.current() : contextRef.current) }, selection: pluginUiSelection(sessionId) } : {}),
    }),
    subscribe(changed: () => void) {
      const context = () => hasContext && sessionId !== null
        ? typeof contextRef.current === 'function' ? contextRef.current() : contextRef.current : undefined;
      let previousContext = context(), previousInput = inputRef.current;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const update = () => {
        const next = context(), input = inputRef.current;
        if (sameContext(previousContext, next) && sameContext(previousInput, input)) return;
        previousContext = next; previousInput = input;
        const message = next?.message as Record<string, unknown> | undefined;
        if (message?.isStreaming === true) {
          // Match the original streaming cadence, only while a presenter is subscribed.
          timer ??= setTimeout(() => { timer = undefined; changed(); },
            getStreamingMarkdownThrottleInterval(typeof message.content === 'string' ? message.content : ''));
        } else {
          clearTimeout(timer); timer = undefined; changed();
        }
      };
      listeners.current.add(update);
      // No document listener is installed by capability declarations alone.
      let lastSelection = sessionId === null ? '' : pluginUiSelection(sessionId);
      const selection = () => {
        const next = sessionId === null ? '' : pluginUiSelection(sessionId);
        if (next !== lastSelection) { lastSelection = next; changed(); }
      };
      if (hasContext && sessionId !== null) document.addEventListener('selectionchange', selection);
      return () => { clearTimeout(timer); listeners.current.delete(update); document.removeEventListener('selectionchange', selection); };
    },
  }), [sessionId, hasContext]);
  if (!view) return null;
  const panelHeightDiscriminator = inputCacheKey(input);
  return <McpAppCard key={`${instanceId}:${viewId}:${ghost.approval.state === 'approved' ? ghost.approval.revision : ''}`}
    source={{ instanceId, viewId, ...(composerAction ? { composerAction } : {}) }} composerPlacement={composerPlacement}
    panelHeightDiscriminator={panelHeightDiscriminator}
    contextSource={contextSource} onUnavailable={onUnavailable} onRevealStateChange={onRevealStateChange}
    initialHeight={resource?.initialHeight}
    sessionId={view.scope === 'task' ? sessionId : null} clientId={`${instanceId}:${viewId}`}
    chrome={chrome} sizing={sizing} title={view.title} plugin={{ name: ghost.manifest.name, source: ghost.installationSource ?? { kind: 'unknown' } }} />;
}
