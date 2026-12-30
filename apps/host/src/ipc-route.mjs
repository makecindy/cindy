import path from 'node:path';
import { modelOperation } from './ipc/modelProgressCore.ts';
import { createHostDocumentRegistry, getHostDocumentLifetime } from './ipc/document-lifetime.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { isModelPageChannel, MODEL_CLIENT_VERSION_HEADER, MODEL_CONNECTION_HEADER, MODEL_SEQUENCE_HEADER } from '../../desktop/src/shared/officialModelPaging.js';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FOCUS_CHANNEL,
  HOST_IPC_FOCUS_HEADER,
  HOST_IPC_ENTRIES,
  HOST_IPC_PROTOCOL,
  HOST_IPC_REJECTION,
  PROFILE_UPDATE_CHANNEL,
  checkHostIpcArgs,
  checkHostIpcValue,
  createHostIpcDocumentPolicy,
  hostIpcAccessForArgs,
  isOwnerLocationChooser,
  hostIpcFingerprint,
  isHostIpcOwnerStamp,
  isHostIpcFocusTicket,
  readHostIpcFocusRequest,
} from '@cindy/maker-shared/host-ipc-registry';
import { HostIpcOwnerScopeChangedError, parseTypedError, typedErrorStatus } from './typed-error.mjs';
import { readGhostDisplayLocale, usesHostUiLocale } from '../../desktop/src/shared/ghostDisplayLocale.js';
import { getHostIpcReplyChecks } from './ipc-reply-checks.ts';
import { runHostRequest } from './agent/profile-hold.ts';

function matchesPickedProjectPath(channel, args, pickedPath) {
  if (typeof pickedPath !== 'string' || !pickedPath) return false;
  if (channel === 'skillhub:project-skills' || channel === 'ghosts:project-workdir-prefs') return pickedPath === args[0]?.directory;
  if (channel === 'maker:worker:project-context') return pickedPath === args[1];
  if (channel === 'maker:worker:create') {
    const opts = args[0] && typeof args[0] === 'object' ? args[0] : null;
    const requested = opts?.workingDir ?? opts?.projectPath;
    return typeof requested === 'string' && pickedPath === requested;
  }
  if (channel === 'maker:session:enable-orca') {
    const opts = args[1] && typeof args[1] === 'object' ? args[1] : null;
    const requested = opts?.workingDir ?? opts?.projectPath;
    return typeof requested === 'string' && pickedPath === requested;
  }
  if (channel === 'create-project-from-task:create') {
    const parentDir = args[0] && typeof args[0] === 'object' ? args[0].parentDir : undefined;
    if (typeof parentDir !== 'string' || !parentDir) return false;
    const a = path.normalize(pickedPath);
    const b = path.normalize(parentDir);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
  return false;
}

const reject = (status, code, message) => ({ status, body: { ok: false, error: { code, message } } });

function callerAudience(caller) {
  return typeof caller === 'string' && caller.startsWith('local-api:') ? 'local' : 'other';
}

const sameOwner = (a, b) => a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;

function handlerFailure(error, signal) {
  const typed = parseTypedError(error);
  if (typed) return { status: typedErrorStatus(typed.code) ?? 500, body: { ok: false, error: typed } };
  if (signal?.aborted) return reject(499, 'ABORTED', 'Request aborted');
  return reject(500, 'INTERNAL', 'Host handler failed');
}

/**
 * `captureReplyScope` is the registry from assembly/manifest.ts createHostReplyScopes: the scope a
 * family registered for the channel, captured on admission and checked with the owner right before
 * the reply is written (finalizeReply).
 *
 * @param {{
 *   instanceId?: string,
 *   deletionReplies?: boolean,
 *   bindings: Record<string, import('./ipc-bindings/index.js').HostIpcBinding>,
 *   unsupported?: readonly string[],
 *   nativeOnlyChannels?: readonly string[],
 *   entries?: readonly import('@cindy/maker-shared/host-ipc-registry').HostIpcEntry[],
 *   readOwnerStamp: () => { dataOwnerId: string | null, ownerGeneration: number },
 *   isOwnerBoundaryPending?: () => boolean,
 *   assertWritable?: () => void,
 *   silentChannels?: readonly string[],
 *   captureReplyScope?: (channel: string) => (() => boolean) | undefined,
 *   log?: (event: { channel: string, caller: string, outcome: string, ms: number, detail?: string }) => void,
 *   now?: () => number,
 * }} deps
 */
export function createHostIpcRoute(deps) {
  const entries = deps.entries ?? HOST_IPC_ENTRIES;
  const byChannel = new Map(entries.map(entry => [entry.channel, entry]));
  const documentPolicy = createHostIpcDocumentPolicy(entries);
  const unsupported = new Set(deps.unsupported ?? []);
  const nativeOnly = new Set(deps.nativeOnlyChannels ?? []);
  const silentChannels = new Set(deps.silentChannels ?? []);
  for (const entry of entries) {
    const bound = Object.prototype.hasOwnProperty.call(deps.bindings, entry.channel);
    if (bound === unsupported.has(entry.channel)) {
      throw new Error(`Host IPC entry ${entry.channel} must be bound or declared unsupported, not ${bound ? 'both' : 'neither'}`);
    }
  }
  for (const channel of [...Object.keys(deps.bindings), ...unsupported]) {
    if (!byChannel.has(channel)) throw new Error(`Host IPC binding ${channel} is not a registered entry`);
  }
  const hasBoundWrites = entries.some(entry => entry.access !== 'read' && !unsupported.has(entry.channel));
  if (hasBoundWrites && typeof deps.assertWritable !== 'function') {
    throw new Error('Host IPC route with write entries requires assertWritable');
  }
  const fingerprints = new Map(entries.map(entry => [entry.channel, hostIpcFingerprint(entry)]));
  const now = deps.now ?? Date.now;
  const deletionReplies = deps.deletionReplies === true;
  const documents = createHostDocumentRegistry(now);
  const handles = new WeakMap();
  const ownerStamp = () => (deps.isOwnerBoundaryPending?.() ? null : deps.readOwnerStamp());
  const ownerIsCurrent = expected => {
    const current = ownerStamp();
    return current !== null && sameOwner(expected, current);
  };

  async function admit({ channel, caller, headers, body, signal: callerSignal, trustedNativeClient, platformClient, onReplyFinished, assertCallerAuthorized, documentStream, deletionTransport }) {
    const audience = callerAudience(caller);
    if (audience !== 'local') return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Caller is not allowed');
    const instance = headers[HOST_INSTANCE_HEADER];
    if (typeof instance !== 'string' || !instance) {
      return reject(428, HOST_IPC_REJECTION.instanceRequired, 'Host instance header is required');
    }
    if (!deps.instanceId || instance !== deps.instanceId) {
      return reject(409, HOST_IPC_REJECTION.instanceChanged, 'Host instance changed');
    }
    if (channel === PROFILE_UPDATE_CHANNEL && !trustedNativeClient) {
      return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Caller is not allowed');
    }
    const documentId = headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
    const validDocument = typeof documentId === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(documentId);
    const scope = documentPolicy.documentScope(channel, Array.isArray(body?.args) ? body.args : undefined);
    const connected = scope === 'connection' ||
      (channel === DOCUMENT_LIFETIME_CONTROL && headers[MODEL_CONNECTION_HEADER] !== undefined);
    const stream = connected ? documentStream : undefined;
    if (connected && (!stream || stream.id !== headers[MODEL_CONNECTION_HEADER] || !assertCallerAuthorized))
      return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Live native window required');
    if (channel === DOCUMENT_LIFETIME_CONTROL) {
      if (trustedNativeClient !== true || !validDocument || !isHostIpcOwnerStamp(body?.owner) || !body.owner.dataOwnerId)
        return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Native window required');
      if (body.operation !== 'retire' && body.operation !== 'release' && !ownerIsCurrent(body.owner))
        return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
      try {
        const revokeOnly = deletionReplies && deletionTransport?.connected() &&
          (body.operation === 'retire' || body.operation === 'release') && !ownerIsCurrent(body.owner);
        if (!revokeOnly) assertCallerAuthorized?.();
        const result = documents.control({ instance, stream, document: documentId, owner: body.owner },
          body.operation, body.born, body.ticket, body.sent, revokeOnly, body.captureRetireProof);
        return { status: 200, body: { ok: true, result } };
      } catch (error) { return handlerFailure(error, callerSignal); }
    }
    const entry = byChannel.get(channel);
    if (!entry) return reject(404, HOST_IPC_REJECTION.channelUnknown, 'Channel is not registered');
    if (!entry.audience.includes(audience)) return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Caller is not allowed');
    if ((entry.nativeOnly || isOwnerLocationChooser(channel) || nativeOnly.has(channel)) && !trustedNativeClient) {
      return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Caller is not allowed');
    }
    if (unsupported.has(channel)) return reject(501, HOST_IPC_REJECTION.channelUnsupported, 'Channel is not served by this Host');
    if (headers[HOST_IPC_CONTRACT_HEADER] !== fingerprints.get(channel)) {
      return reject(409, HOST_IPC_REJECTION.contractMismatch, 'Channel contract differs on this Host');
    }
    if (!isHostIpcOwnerStamp(body?.owner)) return reject(400, 'INVALID_PARAMS', 'owner stamp is required');
    const ingress = ownerStamp();
    if (!ingress || !sameOwner(ingress, body.owner)) {
      return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
    }
    const problem = checkHostIpcArgs(entry, body.args);
    if (problem) return reject(400, 'INVALID_PARAMS', problem);
    const signal = callerSignal ?? new AbortController().signal;
    if (signal.aborted) return reject(499, 'ABORTED', 'Request aborted');
    const callerDocument = headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
    if (callerDocument !== undefined && (typeof callerDocument !== 'string' || !/^[0-9A-Za-z_-]{1,64}$/.test(callerDocument))) {
      return reject(400, 'INVALID_PARAMS', 'Invalid caller document');
    }
    const focusHeader = headers[HOST_IPC_FOCUS_HEADER];
    const focus = channel === HOST_IPC_FOCUS_CHANNEL && focusHeader !== undefined
      ? readHostIpcFocusRequest(focusHeader) : undefined;
    if (channel === HOST_IPC_FOCUS_CHANNEL && focusHeader !== undefined && (!focus || !callerDocument || !trustedNativeClient)) {
      return reject(400, 'INVALID_PARAMS', 'Invalid focus confirmation');
    }
    const clearsDocumentFocus = focus && !focus.ticket && body.args[0] === null;
    let checkReply;
    const paging = isModelPageChannel(channel) && trustedNativeClient
      ? { clientVersion: headers[MODEL_CLIENT_VERSION_HEADER], connection: headers[MODEL_CONNECTION_HEADER], sequence: Number(headers[MODEL_SEQUENCE_HEADER]) } : undefined;
    if (paging && (!callerDocument || typeof paging.clientVersion !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(paging.clientVersion)
      || typeof paging.connection !== 'string'
      || !Number.isSafeInteger(paging.sequence) || paging.sequence < 1)) return reject(400, 'INVALID_PARAMS', 'Invalid model page');
    const uiLocale = trustedNativeClient && (paging || usesHostUiLocale(channel))
      ? readGhostDisplayLocale(headers['accept-language']) : undefined;
    const requestReplyChecks = [];
    const ctx = Object.freeze({
      caller: audience,
      ...(trustedNativeClient === true && stream && validDocument && scope !== null
        ? { nativeHostInstance: deps.instanceId } : {}),
      ...(callerDocument !== undefined ? { callerDocument } : {}),
      ...(trustedNativeClient && callerDocument && matchesPickedProjectPath(channel, body.args, body.pickedProject?.path)
        && Array.isArray(body.pickedProject?.ancestors) && typeof body.pickedProject.canonical === 'string'
        ? { pickedProject: body.pickedProject } : {}),
      ...(trustedNativeClient === true && stream && validDocument &&
        (channel === 'appearance-settings:ensure-wallpaper-image' || channel === 'appearance-settings:ensure-wallpaper-video') &&
        typeof body.downloadId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(body.downloadId)
        ? { wallpaperDownloadId: body.downloadId } : {}),
      ...(trustedNativeClient && stream && validDocument && modelOperation(channel, body.downloadId)),
      ...(focus ? { focus } : {}),
      ...(paging ? { paging } : {}),
      ...(uiLocale !== undefined ? { uiLocale } : {}),
      owner: Object.freeze({ dataOwnerId: ingress.dataOwnerId, ownerGeneration: ingress.ownerGeneration }),
      signal,
      ...(trustedNativeClient && platformClient && { platformClient }),
      registerReplyCheck(check) { requestReplyChecks.push(check); },
      checkBeforeReply: check => { checkReply = check; },
      onReplyFinished,
      ...(connected ? { assertCallerAuthorized: () => { getHostDocumentLifetime(ctx); } }
        : assertCallerAuthorized ? { assertCallerAuthorized } : {}),
    });
    let result;
    let isReplyCurrent;
    let settlement;
    const confirm = deletionReplies && channel === 'auth:account-deletion:confirm';
    const ownerOrReceipt = () => confirm && result?.success === true
      ? !!settlement?.current(result) : ownerIsCurrent(ctx.owner);
    const replyScopeIsCurrent = () => {
      try {
        const replyChecks = getHostIpcReplyChecks(ctx);
        return ownerOrReceipt() && (!isReplyCurrent || isReplyCurrent())
          && requestReplyChecks.every(check => check())
          && (!replyChecks || [...replyChecks].every(check => check()));
      } catch {
        return false;
      }
    };
    try {
      assertCallerAuthorized?.();
      if (confirm && (entry.ipcKind === 'event' || !entry.nativeOnly || !stream || !deletionTransport || entry.access !== 'write' ||
          scope === null))
        return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Native window required');
      if (scope !== null) {
        if (trustedNativeClient !== true || !validDocument || !ingress.dataOwnerId)
          return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Native window required');
        const creates = channel === 'local-db:sessions:create:v2';
        const writable = creates || channel === 'maker:set-writable-dirs';
        const relocate = channel === 'local-db:session-import:relocate';
        settlement = documents.bind(ctx, { instance, stream, document: documentId, owner: ctx.owner }, body.documentTicket,
          () => {
            assertCallerAuthorized?.();
            return ownerIsCurrent(ctx.owner) && !signal.aborted;
          }, writable, creates ? [body.args[0].id, body.args[0].writableDirs] : body.args, body.writableSelections, confirm ? {
            ...deletionTransport,
            next: () => deps.instanceId === instance && ownerIsCurrent({ dataOwnerId: null,
              ownerGeneration: ctx.owner.ownerGeneration + 1 }) && deletionTransport.next(),
          } : undefined, relocate);
        documents.assertChannelAllowed(ctx, channel);
        if (stream) {
          const signal = getHostDocumentLifetime(ctx);
          let handle = handles.get(signal);
          if (!handle) {
            handle = stream.registerDocument(documentId);
            if (!handle) return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Document unavailable');
            handles.set(signal, handle);
            signal.addEventListener('abort', handle.retire, { once: true });
          }
          if (!handle.bindAuthenticatedRequest(ctx))
            return reject(403, HOST_IPC_REJECTION.audienceDenied, 'Document retired');
          ctx.registerReplyCheck(() => settlement?.current(result) || !getHostDocumentLifetime(ctx).aborted);
        }
      }
      if (!clearsDocumentFocus && hostIpcAccessForArgs(entry, body.args) !== 'read') deps.assertWritable();
      isReplyCurrent = deps.captureReplyScope?.(channel);
      result = await runHostRequest(() => deps.bindings[channel](body.args, ctx));
    } catch (error) {
      if (!signal.aborted && (!ownerIsCurrent(ctx.owner) || error instanceof HostIpcOwnerScopeChangedError)) {
        return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
      }
      return {
        ...handlerFailure(error, signal),
        ...(isReplyCurrent || checkReply ? { replyOwnerIsCurrent: () => ownerIsCurrent(ctx.owner) } : {}),
        ...(requestReplyChecks.length ? { replyScopeIsCurrent } : {}),
        checkReply,
      };
    }
    if (signal.aborted) return reject(499, 'ABORTED', 'Request aborted');
    if (!ownerOrReceipt()) {
      return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
    }
    const mismatch = focus && !focus.ticket && isHostIpcFocusTicket(result)
      ? undefined : checkHostIpcValue(entry.result, result, 'result');
    if (settlement && mismatch) return reject(500, 'INTERNAL', 'Invalid deletion reply');
    return {
      status: 200, body: { ok: true, result }, mismatch, checkReply,
      terminal: settlement?.current(result) ? settlement : undefined,
      replyScopeIsCurrent: isReplyCurrent || requestReplyChecks.length || getHostIpcReplyChecks(ctx)
        ? replyScopeIsCurrent : undefined,
      ...(checkReply ? { replyOwnerIsCurrent: ownerOrReceipt } : {}),
    };
  }

  return {
    documentPolicy, deletionReplies,
    authenticatedDocument(streamId, documentId, owner) {
      if (typeof streamId !== 'string' || !streamId || typeof documentId !== 'string' || !/^[0-9A-Za-z_-]{1,64}$/.test(documentId)
        || !isHostIpcOwnerStamp(owner) || !owner.dataOwnerId) return null;
      const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration };
      return documents.authenticated(streamId, documentId, stamp, () => ownerIsCurrent(stamp));
    },
    manifest() {
      const relocate = 'local-db:session-import:relocate';
      return {
        protocol: HOST_IPC_PROTOCOL,
        instanceId: deps.instanceId ?? '',
        ...(byChannel.has(HOST_IPC_FOCUS_CHANNEL) && !unsupported.has(HOST_IPC_FOCUS_CHANNEL)
          ? { focusConfirmation: true } : {}),
        ...(byChannel.has(relocate) && !unsupported.has(relocate) ? { relocationSelections: true } : {}),
        entries: entries
          .filter(entry => !unsupported.has(entry.channel) && entry.audience.includes('local'))
          .map(entry => ({ channel: entry.channel, fingerprint: fingerprints.get(entry.channel) })),
      };
    },
    async handle(request) {
      const started = now();
      const { mismatch, replyScopeIsCurrent, replyOwnerIsCurrent, checkReply, terminal, ...admitted } = await admit(request);
      const finalizeReply = (replyScopeIsCurrent || replyOwnerIsCurrent) && (check => {
        if (terminal && !terminal.current(admitted.body.result))
          return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
        if (request.ownerRuntimeIsCurrent?.() === false) {
          return reject(409, 'owner_runtime_unavailable', 'The Host account is not ready');
        }
        if ((replyOwnerIsCurrent && !replyOwnerIsCurrent()) || (replyScopeIsCurrent && !replyScopeIsCurrent())) {
          return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
        }
        try { check?.(); } catch (error) { return handlerFailure(error, request.signal); }
        return admitted;
      });
      let terminalCheck;
      const prepareReply = finalizeReply && (async () => {
        if (terminal && !terminal.current(admitted.body.result))
          return () => reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
        let check;
        try { check = await checkReply?.(); } catch (error) { check = () => { throw error; }; }
        return () => {
          const result = finalizeReply(check);
          if (terminal && (result !== admitted || !terminal.current(admitted.body.result))) {
            terminal.finish();
            return reject(409, HOST_IPC_REJECTION.ownerScopeChanged, 'Active account changed');
          }
          if (terminal) terminalCheck = check;
          return result;
        };
      });
      const response = prepareReply ? (await prepareReply())() : admitted;
      if (!silentChannels.has(request.channel)) deps.log?.({
        channel: byChannel.has(request.channel) ? request.channel : '(unregistered)',
        caller: callerAudience(request.caller),
        outcome: response.body.ok ? (mismatch ? 'result_mismatch' : 'ok') : response.body.error.code,
        ms: now() - started,
        ...(response.body.ok && mismatch ? { detail: mismatch } : {}),
      });
      if (terminal) {
        if (!response.body.ok) { terminal.finish(); return response; }
        return { ...response, prepareReply, consumeReply() {
          const valid = finalizeReply(terminalCheck) === admitted && terminal.current(admitted.body.result);
          terminal.consume();
          return valid;
        } };
      }
      return prepareReply && (response.body.ok || replyOwnerIsCurrent || (!admitted.body.ok && replyScopeIsCurrent))
        ? { ...response, prepareReply } : response;
    },
  };
}
