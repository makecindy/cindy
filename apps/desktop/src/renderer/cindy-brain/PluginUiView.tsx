import { useEffect, useMemo, useRef, type Ref } from 'react';
import { isScopedPeer } from '@cindy/device-link';
import { McpAppCard, type ComposerPetSurface } from '@/components/chat/McpAppCard';
import { getApprovedGhostHostUi, type InstalledGhost } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { pluginUiSelection } from './pluginUiContext';
import { getStreamingMarkdownThrottleInterval } from '@/components/chat/streamingMarkdownChunks';
import type { McpAppResourceSource } from '@cindy/maker-shared/mcp-app-controller';

function sameContext(left: unknown, right: unknown, depth = 1): boolean {
  if (Object.is(left, right)) return true;
  if (depth < 0 || !left || !right || typeof left !== 'object' || typeof right !== 'object' ||
    Object.getPrototypeOf(left) !== Object.prototype || Object.getPrototypeOf(right) !== Object.prototype) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) &&
    sameContext((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], depth - 1));
}

export function PluginUiView({
  ghost, viewId, petSurface, composerPlacement, composerAction, messageActionId,
  sessionId: requestedSessionId, deviceId, input, context, onUnavailable,
  chrome = 'card', sizing = 'content', sidebarHeight, sidebarHeightPreview, sidebarHeightCommitVersion, sidebarViewportRef,
}: {
  ghost: InstalledGhost; viewId: string; sessionId: string | null; deviceId?: string; context?: Record<string, unknown> | (() => Record<string, unknown>);
  petSurface?: ComposerPetSurface;
  sidebarHeight?: number;
  sidebarHeightPreview?: boolean;
  sidebarHeightCommitVersion?: number;
  sidebarViewportRef?: Ref<HTMLDivElement>;
  input?: Record<string, unknown>;
  composerPlacement?: string;
  composerAction?: McpAppResourceSource['composerAction'];
  messageActionId?: string;
  onUnavailable?(): void;
  chrome?: 'card' | 'panel'; sizing?: 'content' | 'fill' | 'sidebar-section';
}) {
  const host = getApprovedGhostHostUi(ghost);
  const view = host?.views?.find(view => view.id === viewId);
  const sessionId = view?.scope === 'task' ? requestedSessionId : null;
  const remoteDeviceId = deviceId;
  const contextSessionId = remoteDeviceId ? requestedSessionId : sessionId;
  const instanceId = installedGhostStoragePart(ghost);
  const contextRef = useRef(context); contextRef.current = context;
  const inputRef = useRef(input); inputRef.current = input;
  const listeners = useRef(new Set<() => void>());
  useEffect(() => { for (const changed of listeners.current) changed(); }, [context, input]);
  const hasContext = !messageActionId && host?.capabilities?.includes('context') === true;
  const contextSource = useMemo(() => ({
    read: () => ({
      input: inputRef.current ?? {},
      ...(hasContext && contextSessionId !== null ? { context: {
        sessionId: contextSessionId, ...(remoteDeviceId ? { deviceId: remoteDeviceId } : {}),
        ...(typeof contextRef.current === 'function' ? contextRef.current() : contextRef.current),
      }, selection: remoteDeviceId ? '' : pluginUiSelection(contextSessionId) } : {}),
    }),
    subscribe(changed: () => void) {
      const context = () => hasContext && contextSessionId !== null
        ? typeof contextRef.current === 'function' ? contextRef.current() : contextRef.current : undefined;
      let previousContext = context(), previousInput = inputRef.current;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const update = () => {
        const next = context(), input = inputRef.current;
        if (sameContext(previousContext, next) && sameContext(previousInput, input)) return;
        previousContext = next; previousInput = input;
        const message = next?.message as Record<string, unknown> | undefined;
        if (message?.isStreaming === true) {
          timer ??= setTimeout(() => { timer = undefined; changed(); },
            getStreamingMarkdownThrottleInterval(typeof message.content === 'string' ? message.content : ''));
        } else {
          clearTimeout(timer); timer = undefined; changed();
        }
      };
      listeners.current.add(update);
      let lastSelection = contextSessionId === null || remoteDeviceId ? '' : pluginUiSelection(contextSessionId);
      const selection = () => {
        const next = contextSessionId === null || remoteDeviceId ? '' : pluginUiSelection(contextSessionId);
        if (next !== lastSelection) { lastSelection = next; changed(); }
      };
      if (hasContext && contextSessionId !== null && !remoteDeviceId) document.addEventListener('selectionchange', selection);
      return () => { clearTimeout(timer); listeners.current.delete(update); document.removeEventListener('selectionchange', selection); };
    },
  }), [contextSessionId, hasContext, remoteDeviceId]);
  if (!view || remoteDeviceId && isScopedPeer(remoteDeviceId) || (petSurface && host?.composerPet?.view !== viewId)) return null;
  return <McpAppCard key={`${instanceId}:${viewId}:${ghost.approval.state === 'approved' ? ghost.approval.revision : ''}:${remoteDeviceId ?? ''}`}
    source={{ instanceId, viewId, ...(composerAction ? { composerAction } : {}), ...(messageActionId ? { messageActionId } : {}) }} composerPlacement={composerPlacement}
    petSurface={petSurface} contextSource={contextSource} onUnavailable={onUnavailable}
    sessionId={remoteDeviceId ? requestedSessionId : view.scope === 'task' ? sessionId : null} clientId={`${instanceId}:${viewId}`}
    deviceId={remoteDeviceId} targetDeviceId={remoteDeviceId}
    chrome={chrome} sizing={sizing} sidebarHeight={sidebarHeight} sidebarHeightPreview={sidebarHeightPreview} sidebarHeightCommitVersion={sidebarHeightCommitVersion} sidebarViewportRef={sidebarViewportRef} title={view.title}
    plugin={{ name: ghost.manifest.name, source: ghost.installationSource ?? { kind: 'unknown' } }} />;
}
