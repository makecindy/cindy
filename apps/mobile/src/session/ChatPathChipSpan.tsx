import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { Text } from '@/components/AppText';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { canOpenChatPathChip, isUncPathOutsideWorkdir, resolveChatAbsPath, toWorkdirRel, type ChatPathCandidate } from '@/session/chatPathCandidate';
import { ChatFilePathContext, MarkdownLinkActivationContext, type ChatFilePathTarget } from '@/session/chatFilePathContext';
import { useRowStateHook, type RowStateHook } from '@/session/listRowState';
import { peekRemotePathVerdict, peekRemotePathVerdictForRender, remotePathVerdictKey, subscribeRemotePathVerdictChange, verifyRemotePathCached, type RemotePathVerdict } from '@/session/remotePathVerdict';

export function ChatPathChipSpan({
  candidate,
  chipStyle,
  display,
  plainStyle,
  SpanText,
  streaming,
  explicitLink = false,
  usePathState: usePathStateOverride,
}: {
  candidate: ChatPathCandidate | null;
  chipStyle: StyleProp<TextStyle>;
  display: string;
  plainStyle: StyleProp<TextStyle>;
  SpanText: typeof Text;
  streaming?: boolean;
  explicitLink?: boolean;
  usePathState?: RowStateHook;
}) {
  const interaction = useChatPathInteraction({ candidate, streaming, explicitLink, usePathState: usePathStateOverride });
  return (
    <SpanText
      onLongPress={interaction.onLongPress}
      onPress={interaction.onPress}
      style={interaction.lit ? chipStyle : plainStyle}
      testID={interaction.lit ? 'message.markdownPathChip' : undefined}
    >
      {display}
    </SpanText>
  );
}

export function useChatPathInteraction({ candidate, streaming, explicitLink = false, usePathState: usePathStateOverride }: {
  candidate: ChatPathCandidate | null;
  streaming?: boolean;
  explicitLink?: boolean;
  usePathState?: RowStateHook;
}): { lit: boolean; onPress?: () => void; onLongPress?: () => void } {
  const activation = useContext(MarkdownLinkActivationContext);
  const rowStateHook = useRowStateHook();
  const usePathState = usePathStateOverride ?? rowStateHook;
  const ctx = useContext(ChatFilePathContext);
  const target = useMemo(() => {
    if (!ctx || !candidate) return null;
    const absPath = resolveChatAbsPath(candidate.href, ctx.workdir);
    return { absPath, relPath: toWorkdirRel(ctx.workdir, absPath) };
  }, [candidate, ctx]);
  const actionScope = useRef<{ ctx: typeof ctx; target: typeof target } | null>(null);
  useEffect(() => {
    actionScope.current = { ctx, target };
    return () => { actionScope.current = null; };
  }, [ctx, target]);
  const readVerdict = useCallback(
    () =>
      ctx && target
        ? peekRemotePathVerdictForRender(ctx, ctx.workdir, target.absPath)
        : undefined,
    [ctx, target],
  );
  const [verdict, setVerdict] = usePathState<RemotePathVerdict | undefined>(readVerdict);

  const [cacheGen, setCacheGen] = usePathState(0);
  useEffect(() => {
    if (!ctx || !target) return;
    const mine = remotePathVerdictKey(ctx, ctx.workdir, target.absPath);
    return subscribeRemotePathVerdictChange((key) => {
      if (key === mine) setCacheGen((n) => n + 1);
    }, mine);
  }, [ctx, target]);

  useEffect(() => {
    setVerdict(readVerdict());
    if (!ctx || !target) return;
    if (peekRemotePathVerdict(ctx, ctx.workdir, target.absPath)) return;
    if (streaming) return;
    if (isUncPathOutsideWorkdir(ctx.workdir, target.absPath)) return;
    let cancelled = false;
    void verifyRemotePathCached(ctx, ctx.workdir, target.absPath, ctx.statPath).then(() => {
      if (!cancelled) setVerdict(readVerdict());
    });
    return () => {
      cancelled = true;
    };
  }, [ctx, streaming, target, readVerdict, cacheGen]);

  const verdictAllowsLit = candidate?.ambiguousShape
    ? verdict === 'file' || verdict === 'directory'
    : verdict !== undefined && verdict !== 'nonfile';
  const lit = !!ctx && !!candidate && !!target && (explicitLink || verdictAllowsLit);
  if (!lit) {
    return { lit: false };
  }
  const kind: 'file' | 'directory' =
    verdict === 'directory' || (verdict !== 'file' && candidate.directoryShape) ? 'directory' : 'file';
  if (!canOpenChatPathChip(kind, target.relPath)) {
    return { lit: false };
  }
  const activate = async (action: (value: ChatFilePathTarget) => void) => {
    const owner = activation ? getMobileAuthOwner() : null;
    if (activation && (!activation.active || owner?.switching)) return;
    let actionKind = kind;
    if (explicitLink) {
      try {
        const stat = await ctx.statPath(target.absPath);
        if (stat.kind === 'dir') actionKind = 'directory';
        else if (stat.kind === 'file') actionKind = 'file';
      } catch {
      }
      const isCurrentAction = activation
        ? activation.active && owner !== null && isMobileAuthOwnerCurrent(owner)
        : actionScope.current?.ctx === ctx && actionScope.current.target?.absPath === target.absPath;
      if (!isCurrentAction) return;
    }
    if (!canOpenChatPathChip(actionKind, target.relPath)) return;
    action({
      kind: actionKind,
      relPath: target.relPath,
      absPath: target.absPath,
      ...(actionKind === 'file' && candidate.line !== undefined ? { line: candidate.line } : {}),
    });
  };
  return { lit: true,
    onLongPress: ctx.onLongPressPath ? () => { void activate(ctx.onLongPressPath!); } : undefined,
    onPress: () => { void activate(ctx.onOpenPath); },
  };
}
