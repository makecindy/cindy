import { useEffect, useRef, useState } from 'react';
import { randomUUID } from 'expo-crypto';
import { parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';
import { resolveChatInviteShare } from './chatInviteShare';
import { parseChatInviteLink } from './chatInviteIntent';
import { useChatClient } from './useChatServer';
import type { MobileChatInvitePreview } from './chatServerClient';

export interface ChatInviteSheetProps {
  visible: boolean;
  link?: string;
  hasOtherInvitation?: boolean;
  retainTargetWhenHidden?: boolean;
  onTargetChange?(link?: string): void;
  onClose(): void;
  onJoined(groupId: string): void;
}
type Phase = 'input' | 'reading' | 'preview' | 'joining' | 'error';
type Failure = 'format' | 'invalid' | 'expired' | 'forbidden' | 'org_required' | 'banned' | 'join_disabled' | 'approval_required' | 'auth' | 'network' | 'uncertain';
type State = { owner: string; phase: Phase; preview?: MobileChatInvitePreview; error?: Failure };
function failure(error: unknown): Failure {
  const code = (error as { code?: string })?.code ?? (error instanceof Error ? error.message : '');
  if (code === 'INVALID_INVITATION_LINK') return 'format';
  if (code === 'ORG_MEMBERSHIP_REQUIRED') return 'org_required';
  if (code === 'MEMBER_BANNED') return 'banned';
  if (code === 'JOIN_DISABLED') return 'join_disabled';
  if (code === 'JOIN_APPROVAL_REQUIRED') return 'approval_required';
  if (['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE', 'INVALID_INPUT', 'INVITATION_EXHAUSTED'].includes(code)) return 'invalid';
  if (['FORBIDDEN', 'ROLE_REQUIRED', 'OWNER_REQUIRED', 'ACTOR_NOT_OWNED', 'IDENTITY_DOMAIN_MISMATCH'].includes(code)) return 'forbidden';
  if (['AUTH_REQUIRED', 'OWNER_CHANGED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(code)) return 'auth';
  return 'network';
}
const inviteHasExpired = (value: MobileChatInvitePreview, now = Date.now()) => typeof value.expiresAt === 'string' && Date.parse(value.expiresAt) <= now;

export function useChatInvite(props: ChatInviteSheetProps) {
  const api = useChatClient();
  const [input, setInput] = useState('');
  const [note, setNote] = useState('');
  const [state, setState] = useState<State>({ owner: api.owner, phase: 'input' });
  const target = useRef('');
  const request = useRef<{ controller: AbortController; accept: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const operation = useRef<{ owner: string; token: string; id: string } | null>(null);
  const receipt = useRef<{ owner: string; groupId: string } | null>(null);
  const epoch = useRef(0);
  const closedNotified = useRef(!props.visible);
  const active = useRef({ owner: api.owner, visible: props.visible });
  active.current = { owner: api.owner, visible: props.visible };
  const callbacks = useRef(props); callbacks.current = props;
  const interactive = () => active.current.visible && active.current.owner === api.owner && api.current();
  const cancelRequest = () => {
    epoch.current++;
    if (request.current) { clearTimeout(request.current.timer); request.current.controller.abort(); request.current = null; }
  };
  const run = async (accept: boolean) => {
    if (request.current || !interactive()) return;
    if (!api.enabled) { setState({ owner: api.owner, phase: 'error', error: 'auth' }); return; }
    const address = parseGroupPublicAddress(target.current);
    let token = address ? `cindy://public-group/${address}` : parseChatInvitationToken(target.current);
    const shareId = address ? null : parseChatInvitationShareId(target.current);
    if (!token && !shareId) { setState({ owner: api.owner, phase: 'error', error: 'format' }); return; }
    if (!accept) callbacks.current.onTargetChange?.(address ? token! : shareId ? target.current : `cindy://chat-invite/${token}`);
    if (accept && state.phase === 'preview' && state.owner === api.owner && state.preview?.joined && api.current()) {
      receipt.current = { owner: api.owner, groupId: state.preview.groupId };
      callbacks.current.onClose();
      return;
    }
    if (accept && (!state.preview || state.owner !== api.owner || (state.error !== 'uncertain' && inviteHasExpired(state.preview)))) {
      setState({ owner: api.owner, phase: 'error', error: 'expired' }); return;
    }
    const id = ++epoch.current;
    const controller = new AbortController();
    let timedOut = false;
    let rejectTimeout: (error: Error) => void = () => {};
    const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject; });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); rejectTimeout(new Error('INVITE_TIMEOUT')); }, accept ? 30_000 : 15_000);
    request.current = { controller, timer, accept };
    const current = () => epoch.current === id && interactive();
    setState(old => ({ owner: api.owner, phase: accept ? 'joining' : 'reading', ...(accept ? { preview: old.preview } : {}) }));
    try {
      if (!token) {
        token = await Promise.race([resolveChatInviteShare(shareId!, controller.signal), timeout]);
        if (!current()) return;
        target.current = `cindy://chat-invite/${token}`;
        callbacks.current.onTargetChange?.(target.current);
      }
      let groupId: string | undefined;
      if (accept) {
        if (operation.current?.owner !== api.owner || operation.current.token !== token) operation.current = { owner: api.owner, token, id: randomUUID() };
        const requiresApproval = state.preview?.requiresApproval === true;
        const accepted = await Promise.race([
          api.client.acceptInvite(
            token,
            operation.current.id,
            controller.signal,
            requiresApproval ? { mode: 'request', ...(note.trim() ? { note: note.trim() } : {}) } : undefined,
          ),
          timeout,
        ]);
        if (!current()) return;
        if (accepted.status === 'pending') {
          setState(old => ({
            owner: api.owner,
            phase: 'preview',
            preview: old.preview ? {
              ...old.preview,
              pendingRequest: {
                id: accepted.requestId ?? operation.current!.id,
                status: 'pending',
                note: note.trim() || null,
                createdAt: new Date().toISOString(),
                expiresAt: accepted.expiresAt ?? null,
              },
            } : old.preview,
          }));
          return;
        }
        groupId = accepted.groupId;
      } else {
        const preview = await Promise.race([api.client.previewInvite(token, controller.signal), timeout]);
        if (!current()) return;
        if (!preview.joined && inviteHasExpired(preview)) setState({ owner: api.owner, phase: 'error', error: 'expired' });
        else setState({ owner: api.owner, phase: 'preview', preview });
      }
      if (groupId && current()) {
        receipt.current = { owner: api.owner, groupId };
        callbacks.current.onClose();
      }
    } catch (error) {
      if (current()) {
        const kind = timedOut ? 'network' : failure(error);
        setState(old => ({ owner: api.owner, phase: 'error',
          error: accept && kind === 'network' ? 'uncertain' : kind,
          ...(accept && kind === 'network' ? { preview: old.preview } : {}) }));
      }
    } finally {
      clearTimeout(timer);
      if (epoch.current === id) request.current = null;
    }
  };
  const withdraw = async () => {
    if (request.current || !interactive() || !state.preview?.pendingRequest) return;
    if (!api.enabled) { setState({ owner: api.owner, phase: 'error', error: 'auth' }); return; }
    const id = ++epoch.current;
    const controller = new AbortController();
    let timedOut = false;
    let rejectTimeout: (error: Error) => void = () => {};
    const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject; });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); rejectTimeout(new Error('INVITE_TIMEOUT')); }, 15_000);
    request.current = { controller, timer, accept: true };
    const current = () => epoch.current === id && interactive();
    setState(old => ({ owner: api.owner, phase: 'joining', preview: old.preview }));
    try {
      await Promise.race([api.client.withdrawJoinRequest(state.preview.groupId, randomUUID(), controller.signal), timeout]);
      if (!current()) return;
      operation.current = null;
      setState(old => ({ owner: api.owner, phase: 'preview', preview: old.preview ? { ...old.preview, pendingRequest: null } : old.preview }));
    } catch (error) {
      if (current()) {
        setState(old => ({ owner: api.owner, phase: 'error', error: timedOut ? 'network' : failure(error), preview: old.preview }));
      }
    } finally {
      clearTimeout(timer);
      if (epoch.current === id) request.current = null;
    }
  };
  useEffect(() => {
    cancelRequest();
    if (receipt.current?.owner !== api.owner || props.visible) receipt.current = null;
    operation.current = null;
    if (!props.visible) { if (!props.retainTargetWhenHidden) { target.current = ''; setNote(''); } return; }
    closedNotified.current = false;
    if (props.link !== undefined) target.current = props.link;
    if (!target.current) setInput('');
    setNote('');
    setState({ owner: api.owner, phase: 'input' });
    if (target.current) void run(false);
    return cancelRequest;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.owner, props.visible, props.link, props.retainTargetWhenHidden]);
  const shown = state.owner === api.owner ? state : { owner: api.owner, phase: 'reading' as const };
  useEffect(() => {
    if (shown.phase !== 'preview' || shown.preview?.joined || !shown.preview?.expiresAt) return;
    const remaining = Date.parse(shown.preview.expiresAt) - Date.now();
    if (remaining > 2_147_483_647) return;
    const timer = setTimeout(() => setState({ owner: api.owner, phase: 'error', error: 'expired' }), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [api.owner, shown.phase, shown.preview]);
  return {
    ...shown, input, note, manual: props.link === undefined,
    setInput: (value: string) => { if (interactive() && !request.current?.accept) setInput(value); },
    setNote: (value: string) => { if (interactive() && !request.current?.accept) setNote(value); },
    read: () => { if (!interactive() || request.current || !input.trim()) return; target.current = parseChatInviteLink(input.trim()) ?? input; operation.current = null; void run(false); },
    retry: () => { void run(shown.error === 'uncertain'); },
    accept: () => { void run(true); },
    withdraw: () => { void withdraw(); },
    edit: () => { if (!interactive() || request.current?.accept) return; cancelRequest(); target.current = ''; operation.current = null; setNote('');
      callbacks.current.onTargetChange?.(); setState({ owner: api.owner, phase: 'input' }); },
    close: () => { if (!interactive() || request.current?.accept) return; cancelRequest(); receipt.current = null; callbacks.current.onClose(); },
    closed: () => {
      if (!api.current() || active.current.owner !== api.owner || active.current.visible || closedNotified.current) return;
      closedNotified.current = true;
      const joined = receipt.current; receipt.current = null;
      if (joined && joined.owner === api.owner && api.current()) callbacks.current.onJoined(joined.groupId);
    },
  };
}
