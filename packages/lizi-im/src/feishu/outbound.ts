
import { mediaDisplayName, mp4Metadata, readMovieMetadata } from '../media.js';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { FileDeliveryLedger, UnknownTopicReceipts, type FileDeliveryPayload, type FileDeliveryReceipt } from './fileDeliveryLedger.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { open as openFile, type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as Lark from '@larksuiteoapi/node-sdk';
import { getFeishuSdk } from './sdk.js';

import { getHost, getLog, getScope, scopeSlot } from './moduleScope.js';
import { createFeishuRestHttp, createFeishuTenantRest, hasRedactedMessageReceipt, missingFeishuPermissions } from './restHttp.js';
import {
  buildInteractiveCardV1,
  buildMarkdownCardV2,
  cardRequestBytes,
  FEISHU_CARD_REQUEST_MAX_BYTES,
} from './cards.js';
import { COMPLETE_COMMAND_FILENAME, completeCommandSpec } from '../verbatim.js';
import { decodeLaneUserId, isFeishuMessageId, isFeishuTopicId } from './codec.js';
import * as ownerGuard from './ownerGuard.js';
import { audioVideoMimeOf } from '../inboundKind.js';
import { parseIncoming } from './incomingContent.js';
import type { AttachmentRef } from './incomingContent.js';
import { messages as transportMessages } from './messages.js';
import {
  completeLegacyTopicLookup, initializeTopicRoots, legacyTopicLookupBinding, readTopicAnchor, rememberTopicRoot,
} from './storage.js';
import type {
  IMMessageEvent,
  InteractiveCardSpec,
  SendFileResult,
} from '../types.js';
import type { BotCredentials } from './internal-types.js';

const FEISHU_FILE_SIZE_LIMIT = 30 * 1024 * 1024;
const FEISHU_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const HANDLE_PATH_HELPER_TIMEOUT_MS = 15_000;
const HANDLE_PATH_HELPER_MAX_BYTES = 256 * 1024;

const WINDOWS_HANDLE_PATH_SCRIPT = String.raw`
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class CindyHandlePath {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern uint GetFinalPathNameByHandle(IntPtr handle, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll")]
  public static extern IntPtr GetStdHandle(int kind);
}
'@
$handle = [CindyHandlePath]::GetStdHandle(-10)
$path = New-Object System.Text.StringBuilder 32768
$length = [CindyHandlePath]::GetFinalPathNameByHandle($handle, $path, $path.Capacity, 0)
if ($length -eq 0 -or $length -ge $path.Capacity) { exit 1 }
[Console]::Out.Write($path.ToString())
`;
const WINDOWS_HANDLE_PATH_COMMAND = Buffer.from(
  WINDOWS_HANDLE_PATH_SCRIPT,
  'utf16le',
).toString('base64');

const WINDOWS_HANDLE_CONTAINMENT_SCRIPT = String.raw`
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CindyHandleContainment {
  private const uint FILE_READ_ATTRIBUTES = 0x00000080;
  private const uint SYNCHRONIZE = 0x00100000;
  private const uint FILE_SHARE_ALL = 0x00000007;
  private const uint FILE_SHARE_READ_WRITE = 0x00000003;
  private const uint FILE_OPEN = 0x00000001;
  private const uint FILE_DIRECTORY_FILE = 0x00000001;
  private const uint FILE_NON_DIRECTORY_FILE = 0x00000040;
  private const uint FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;
  private const uint FILE_OPEN_REPARSE_POINT = 0x00200000;
  private const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;

  [StructLayout(LayoutKind.Sequential)]
  private struct UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct OBJECT_ATTRIBUTES {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct IO_STATUS_BLOCK {
    public IntPtr Status;
    public IntPtr Information;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct FILE_ATTRIBUTE_TAG_INFO {
    public uint FileAttributes;
    public uint ReparseTag;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct BY_HANDLE_FILE_INFORMATION {
    public uint FileAttributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }

  [DllImport("kernel32.dll")]
  private static extern IntPtr GetStdHandle(int kind);

  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool GetFileInformationByHandle(
    IntPtr handle,
    out BY_HANDLE_FILE_INFORMATION info
  );

  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool GetFileInformationByHandleEx(
    IntPtr handle,
    int infoClass,
    out FILE_ATTRIBUTE_TAG_INFO info,
    uint size
  );

  [DllImport("ntdll.dll")]
  private static extern int NtCreateFile(
    out SafeFileHandle fileHandle,
    uint desiredAccess,
    ref OBJECT_ATTRIBUTES objectAttributes,
    out IO_STATUS_BLOCK ioStatusBlock,
    IntPtr allocationSize,
    uint fileAttributes,
    uint shareAccess,
    uint createDisposition,
    uint createOptions,
    IntPtr eaBuffer,
    uint eaLength
  );

  private static SafeFileHandle OpenRelative(IntPtr root, string name, bool directory) {
    IntPtr nameBuffer = IntPtr.Zero;
    IntPtr unicodePointer = IntPtr.Zero;
    try {
      nameBuffer = Marshal.StringToHGlobalUni(name);
      var unicode = new UNICODE_STRING {
        Length = checked((ushort)(name.Length * 2)),
        MaximumLength = checked((ushort)((name.Length + 1) * 2)),
        Buffer = nameBuffer
      };
      unicodePointer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
      Marshal.StructureToPtr(unicode, unicodePointer, false);
      var attributes = new OBJECT_ATTRIBUTES {
        Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)),
        RootDirectory = root,
        ObjectName = unicodePointer,
        Attributes = 0,
        SecurityDescriptor = IntPtr.Zero,
        SecurityQualityOfService = IntPtr.Zero
      };
      IO_STATUS_BLOCK statusBlock;
      SafeFileHandle opened;
      uint options = FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT |
        (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
      int status = NtCreateFile(
        out opened,
        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
        ref attributes,
        out statusBlock,
        IntPtr.Zero,
        0,
        directory ? FILE_SHARE_READ_WRITE : FILE_SHARE_ALL,
        FILE_OPEN,
        options,
        IntPtr.Zero,
        0
      );
      if (status < 0 || opened == null || opened.IsInvalid) {
        if (opened != null) opened.Dispose();
        return null;
      }
      FILE_ATTRIBUTE_TAG_INFO tag;
      if (!GetFileInformationByHandleEx(
          opened.DangerousGetHandle(),
          9,
          out tag,
          (uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO))) ||
          (tag.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
        opened.Dispose();
        return null;
      }
      return opened;
    } catch {
      return null;
    } finally {
      if (unicodePointer != IntPtr.Zero) Marshal.FreeHGlobal(unicodePointer);
      if (nameBuffer != IntPtr.Zero) Marshal.FreeHGlobal(nameBuffer);
    }
  }

  private static bool SameFile(IntPtr left, IntPtr right) {
    BY_HANDLE_FILE_INFORMATION a;
    BY_HANDLE_FILE_INFORMATION b;
    if (!GetFileInformationByHandle(left, out a) || !GetFileInformationByHandle(right, out b)) {
      return false;
    }
    if (a.FileIndexHigh == 0 && a.FileIndexLow == 0) return false;
    if (b.FileIndexHigh == 0 && b.FileIndexLow == 0) return false;
    return a.VolumeSerialNumber == b.VolumeSerialNumber &&
      a.FileIndexHigh == b.FileIndexHigh &&
      a.FileIndexLow == b.FileIndexLow;
  }

  public static bool Check(string[] segments) {
    if (segments == null || segments.Length == 0) return false;
    IntPtr root = GetStdHandle(-10);
    IntPtr source = GetStdHandle(-12);
    if (root == IntPtr.Zero || root == new IntPtr(-1) ||
        source == IntPtr.Zero || source == new IntPtr(-1)) return false;

    var opened = new List<SafeFileHandle>();
    try {
      IntPtr parent = root;
      for (int i = 0; i < segments.Length; i++) {
        string segment = segments[i];
        if (String.IsNullOrEmpty(segment) || segment == "." || segment == ".." ||
            segment.IndexOf('\0') >= 0 || segment.IndexOf('\\') >= 0 ||
            segment.IndexOf('/') >= 0 || segment.IndexOf(':') >= 0) return false;
        SafeFileHandle next = OpenRelative(parent, segment, i < segments.Length - 1);
        if (next == null) return false;
        opened.Add(next);
        parent = next.DangerousGetHandle();
      }
      return opened.Count > 0 && SameFile(opened[opened.Count - 1].DangerousGetHandle(), source);
    } finally {
      for (int i = opened.Count - 1; i >= 0; i--) opened[i].Dispose();
    }
  }
}
'@
try {
  $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CINDY_HANDLE_SEGMENTS))
  $segments = @((ConvertFrom-Json -InputObject $json))
  if ([CindyHandleContainment]::Check([string[]]$segments)) {
    [Console]::Out.Write('1')
    exit 0
  }
} catch {}
exit 1
`;
const WINDOWS_HANDLE_CONTAINMENT_COMMAND = Buffer.from(
  WINDOWS_HANDLE_CONTAINMENT_SCRIPT,
  'utf16le',
).toString('base64');

const DARWIN_HANDLE_CONTAINMENT_SCRIPT = String.raw`
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_NONBLOCK O_DIRECTORY O_NOFOLLOW :mode);

use constant SYS_openat => 463;

sub fail_closed { exit 1; }

my @segments = @ARGV;
fail_closed() unless @segments;
for my $segment (@segments) {
  fail_closed() if !defined($segment) || $segment eq '' || $segment eq '.' ||
    $segment eq '..' || index($segment, '/') >= 0 || index($segment, "\0") >= 0;
}

my @source = stat(STDERR);
fail_closed() unless @source && S_ISREG($source[2]) && $source[1] != 0;
my $parent = fileno(STDIN);
fail_closed() unless defined $parent && $parent >= 0;

my @opened;
for (my $index = 0; $index < @segments; $index += 1) {
  my $directory = $index < @segments - 1;
  my $flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  $flags |= O_DIRECTORY if $directory;
  my $fd = syscall(SYS_openat, $parent, $segments[$index], $flags, 0);
  fail_closed() if !defined($fd) || $fd < 0;
  open(my $handle, '<&=', $fd) or fail_closed();
  push @opened, $handle;
  my @opened_stat = stat($handle);
  fail_closed() unless @opened_stat;
  if ($directory) {
    fail_closed() unless S_ISDIR($opened_stat[2]);
    $parent = $fd;
  } else {
    fail_closed() unless S_ISREG($opened_stat[2]) && $opened_stat[1] != 0 &&
      $opened_stat[0] == $source[0] && $opened_stat[1] == $source[1];
  }
}

print STDOUT '1';
`;

const out_SLOT = Symbol('feishu.out');
interface CardOwner {
  account: string | null;
  retired: boolean;
}
function createOutState() {
  return {
    client: null as Lark.Client | null,
    creds: null as BotCredentials | null,
    lastBoundCreds: null as BotCredentials | null,
    accountEpoch: 0,
    laneAnchors: new Map<string, LaneAnchorState>(),
    roundAnchors: new Map<string, RoundAnchor>(),
    legacyTopicLookups: new Set<string>(),
    threadReplyUnsupported: new Set<string>(),
    patchableOpeners: new Map<string, string>(),
    openerTriggers: new Map<string, string>(),
    deferredOpenerConsumes: [] as DeferredOpenerConsume[],
    evictedOpeners: [] as string[],
    openThreadByTrigger: new Map< string, { ts: number; promise: Promise<OpenThreadOutcome> } >(),
    questionRespondents: new Map<string, CardOwner & { respondent: string; closed: boolean }>(),
    cardLanes: new Map<string, CardOwner & { ts: number; lane: string }>(),
  };
}
const S = () => scopeSlot(out_SLOT, createOutState);

function sameBoundAccount(next: BotCredentials): boolean {
  const bound = S().lastBoundCreds;
  return bound !== null && bound.appId === next.appId && bound.service === next.service;
}

function accountKey(creds: BotCredentials | null): string | null {
  return creds ? `${creds.service}:${creds.appId}` : null;
}

function belongsToLiveAccount(card: CardOwner): boolean {
  return !card.retired && card.account === accountKey(S().creds);
}

function retireCards(keepAccount?: string | null): void {
  for (const card of [...S().cardLanes.values(), ...S().questionRespondents.values()]) {
    if (card.account !== keepAccount) card.retired = true;
  }
}

export function retireOtherAccountCards(): void {
  retireCards(accountKey(S().lastBoundCreds));
}

function clearAccountScopedOutboundState(): void {
  S().laneAnchors.clear();
  S().roundAnchors.clear();
  S().patchableOpeners.clear();
  S().openerTriggers.clear();
  S().threadReplyUnsupported.clear();
  clearDeferredOpenerConsumes();
  S().accountEpoch += 1;
}

export function forgetBoundAccount(): void {
  clearAccountScopedOutboundState();
  S().lastBoundCreds = null;
  retireCards();
}

export function getAccountEpoch(): number {
  return S().accountEpoch;
}

export function bindClient(c: BotCredentials): void {
  const sdk = getFeishuSdk();
  if (!sdk) throw new Error('[feishu/outbound] SDK not loaded');
  if (!sameBoundAccount(c)) clearAccountScopedOutboundState();
  S().lastBoundCreds = c;
  S().creds = c;
  const scope = getScope();
  const redact = scope.redactRestErrors;
  const createHttp = () => createFeishuRestHttp(
    sdk.defaultHttpInstance as unknown as Lark.HttpInstance,
    { redactRestErrors: redact, requestGuard: scope.requestGuard },
  );
  const rest = createFeishuTenantRest(sdk, createHttp, async () => {
    if (S().client !== client) return undefined;
    const token = await client.tokenManager.getTenantAccessToken({});
    return S().client === client ? token : undefined;
  });
  const client = new sdk.Client({
    ...rest,
    appId: c.appId,
    appSecret: c.appSecret,
    domain: c.service === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu,
    ...(redact && { logger: getLog() }),
  });
  S().client = client;
  if (scope.scheduledTopicUpgrade) initializeTopicRoots();
}

export function unbindClient(opts: { keepQuestions?: boolean } = {}): void {
  S().client = null;
  S().creds = null;
  if (!opts.keepQuestions) S().questionRespondents.clear();
}

interface LaneAnchorState {
  queue: string[];
  held: string | null;
  heldOpenerTrigger?: string;
  quotedHeld: boolean;
  inThreadReply: boolean;
}


export function pushReplyAnchor(laneUserId: string, messageId: string, topicRootId?: string): void {
  const state = S().laneAnchors.get(laneUserId) ?? {
    queue: [],
    held: null,
    quotedHeld: false,
    inThreadReply: false,
  };
  state.queue.push(messageId);
  S().laneAnchors.set(laneUserId, state);
  if (topicRootId) rememberTopicRoot(laneUserId, topicRootId);
}

export function pushPatchableOpener(
  laneUserId: string,
  messageId: string,
  triggerMessageId?: string,
): void {
  S().patchableOpeners.set(laneUserId, messageId);
  if (triggerMessageId) S().openerTriggers.set(laneUserId, triggerMessageId);
  else S().openerTriggers.delete(laneUserId);
}

export function claimPatchableOpener(laneUserId: string): string | null {
  const openerId = S().patchableOpeners.get(laneUserId);
  if (!openerId) return null;
  S().patchableOpeners.delete(laneUserId);
  const state = S().laneAnchors.get(laneUserId) ?? {
    queue: [],
    held: null,
    quotedHeld: false,
    inThreadReply: false,
  };
  if (state.queue[0] === openerId) state.queue.shift();
  state.held = openerId;
  state.heldOpenerTrigger = S().openerTriggers.get(laneUserId);
  S().openerTriggers.delete(laneUserId);
  state.quotedHeld = true;
  state.inThreadReply = false;
  S().laneAnchors.set(laneUserId, state);
  return openerId;
}

export type DeferredOpenerConsume = (
  | { userId: string; openerId: string; markdown: string }
  | { userId: string; openerId: string; spec: InteractiveCardSpec }
) & { epoch: number };

const MAX_DEFERRED_OPENER_CONSUMES = 50;

function clearDeferredOpenerConsumes(): void {
  S().deferredOpenerConsumes.length = 0;
  S().evictedOpeners.length = 0;
}

export function deferOpenerConsume(
  entry: { userId: string; openerId: string } & (
    | { markdown: string }
    | { spec: InteractiveCardSpec }
  ),
): void {
  S().deferredOpenerConsumes.push({ ...entry, epoch: S().accountEpoch });
  while (S().deferredOpenerConsumes.length > MAX_DEFERRED_OPENER_CONSUMES) {
    const evicted = S().deferredOpenerConsumes.shift();
    if (evicted) {
      S().evictedOpeners.push(evicted.openerId);
    }
  }
}

export function drainEvictedOpeners(): string[] {
  return S().evictedOpeners.splice(0, S().evictedOpeners.length);
}

export function drainDeferredOpenerConsumes(): DeferredOpenerConsume[] {
  return S().deferredOpenerConsumes.splice(0, S().deferredOpenerConsumes.length);
}

export function takeMatchingDeferredOpenerConsume(
  userId: string,
  kind: 'markdown' | 'spec',
): DeferredOpenerConsume | undefined {
  for (let i = S().deferredOpenerConsumes.length - 1; i >= 0; i--) {
    const entry = S().deferredOpenerConsumes[i]!;
    if (entry.userId !== userId) continue;
    if (kind === 'markdown' && !('markdown' in entry)) continue;
    if (kind === 'spec' && !('spec' in entry)) continue;
    S().deferredOpenerConsumes.splice(i, 1);
    return entry;
  }
  return undefined;
}

export function takeDeferredOpenerConsumeById(openerId: string): DeferredOpenerConsume | undefined {
  const index = S().deferredOpenerConsumes.findIndex((entry) => entry.openerId === openerId);
  if (index < 0) return undefined;
  return S().deferredOpenerConsumes.splice(index, 1)[0];
}

export function getOpenerTrigger(laneUserId: string): string | undefined {
  return S().openerTriggers.get(laneUserId);
}

export function rearmAnchorToTrigger(laneUserId: string, expectedOpenerId: string): boolean {
  const state = S().laneAnchors.get(laneUserId);
  if (!state || state.held !== expectedOpenerId) return false;
  const triggerId = state.heldOpenerTrigger;
  if (!triggerId) return false;
  delete state.heldOpenerTrigger;
  state.held = triggerId;
  state.quotedHeld = true;
  state.inThreadReply = true;
  S().laneAnchors.set(laneUserId, state);
  return true;
}

export type ReplyPin =
  | { messageId: string; replyInThread: boolean }
  | { chatId: string }
  | { topicBefore: number };

type SendTarget =
  | { kind: 'open_id'; id: string }
  | { kind: 'chat_id'; id: string }
  | { kind: 'reply'; messageId: string; replyInThread?: boolean; requireThread?: boolean; receiptContent?: string; expectedThread?: { chatId: string; threadId: string } };

function replyTarget(messageId: string, wantInThread: boolean, requireThread = false): SendTarget {
  const inThread = wantInThread === true && (requireThread || threadReplyAllowed(messageId));
  return inThread
    ? { kind: 'reply', messageId, replyInThread: true, requireThread }
    : { kind: 'reply', messageId, requireThread };
}

function markThreadReplyUnsupported(messageId: string): void {
  const pin = pinnedAccount.getStore();
  if (pin && pin.epoch !== S().accountEpoch) return;
  S().threadReplyUnsupported.add(messageId);
}

function threadReplyAllowed(messageId: string): boolean {
  return !S().threadReplyUnsupported.has(messageId);
}

const directRootPattern = /^feishu-root:(om_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/;

function resolveSendTarget(userId: string, opts?: { advanceRound?: boolean; threadTs?: string; replyTo?: ReplyPin }): SendTarget | null {
  const rootScope = userId.startsWith('feishu-root:') ? userId : opts?.threadTs;
  if (rootScope?.startsWith('feishu-root:')) {
    const root = directRootPattern.exec(rootScope);
    if (!root || (rootScope !== userId && userId !== ownerGuard.firstAllowed())) {
      throw new Error('Invalid Feishu direct topic');
    }
    return replyTarget(root[1]!, true, true);
  }
  if (userId.startsWith('feishu-topic:')) {
    return resolveSendTarget('', { ...opts, threadTs: userId });
  }
  const lane = decodeLaneUserId(userId);
  if (opts?.threadTs?.startsWith('feishu-topic:')) {
    const match = /^feishu-topic:(om_[A-Za-z0-9_-]+):(omt_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/.exec(opts.threadTs);
    if (!match || (lane && (lane.threadId !== match[2] || lane.chatId !== match[3]))) {
      throw new Error('Invalid Feishu topic scope');
    }
    return { kind: 'reply', messageId: match[1]!, replyInThread: true, requireThread: true,
      expectedThread: { threadId: match[2]!, chatId: match[3]! } };
  }
  if (!lane && opts?.threadTs) {
    if (!opts.threadTs.startsWith('om_')) throw new Error('Invalid Feishu reply message id');
    return replyTarget(opts.threadTs, true);
  }
  if (!lane) return { kind: 'open_id', id: userId };
  if (opts?.replyTo) {
    if ('topicBefore' in opts.replyTo) return null;
    return 'chatId' in opts.replyTo
      ? { kind: 'chat_id', id: opts.replyTo.chatId }
      : replyTarget(opts.replyTo.messageId, opts.replyTo.replyInThread, Boolean(lane.threadId));
  }

  const state = S().laneAnchors.get(userId) ?? {
    queue: [],
    held: null,
    quotedHeld: false,
    inThreadReply: false,
  };
  S().laneAnchors.set(userId, state);
  if ((opts?.advanceRound || !state.held) && state.queue.length > 0) {
    state.held = state.queue.shift() ?? null;
    delete state.heldOpenerTrigger;
    state.quotedHeld = false;
    state.inThreadReply = false;
  }

  if (lane.threadId) {
    return state.held
      ? replyTarget(state.held, state.inThreadReply, true)
      : null;
  }
  if (state.held && !state.quotedHeld) {
    state.quotedHeld = true;
    return { kind: 'reply', messageId: state.held };
  }
  return { kind: 'chat_id', id: lane.chatId };
}

export function advanceRoundAnchor(userId: string): ReplyPin | null {
  const lane = decodeLaneUserId(userId);
  if (!lane) return null;
  const state = S().laneAnchors.get(userId) ?? {
    queue: [],
    held: null,
    quotedHeld: false,
    inThreadReply: false,
  };
  S().laneAnchors.set(userId, state);
  if (state.queue.length === 0) {
    if (lane.threadId) {
      return state.held ? { messageId: state.held, replyInThread: state.inThreadReply } : { topicBefore: Date.now() };
    }
    if (state.held && !state.quotedHeld) {
      state.quotedHeld = true;
      return { messageId: state.held, replyInThread: false };
    }
    return { chatId: lane.chatId };
  }
  state.held = state.queue.shift() ?? null;
  delete state.heldOpenerTrigger;
  state.quotedHeld = state.held !== null && !lane.threadId;
  state.inThreadReply = false;
  return state.held ? { messageId: state.held, replyInThread: false } : null;
}

interface RoundAnchor {
  userId: string;
  messageId: string | null;
  epoch: number;
  claimed: boolean;
}

const MAX_ROUND_ANCHORS = 256;

function dropQueuedAnchor(state: LaneAnchorState, messageId: string): boolean {
  const index = state.queue.indexOf(messageId);
  if (index < 0) return false;
  state.queue.splice(index, 1);
  return true;
}

export function beginRoundAnchor(userId: string, sourceMessageId?: string): string {
  const token = `feishu-turn:${randomUUID()}`;
  const lane = decodeLaneUserId(userId);
  const queued = sourceMessageId !== undefined && lane !== null && !lane.threadId &&
    (S().laneAnchors.get(userId)?.queue.includes(sourceMessageId) ?? false);
  const rounds = S().roundAnchors;
  rounds.set(token, { userId, messageId: queued ? sourceMessageId : null, epoch: S().accountEpoch, claimed: false });
  while (rounds.size > MAX_ROUND_ANCHORS) {
    const oldest = rounds.keys().next().value;
    if (oldest === undefined) break;
    rounds.delete(oldest);
  }
  return token;
}

export function claimRoundAnchor(userId: string, token: string | undefined): ReplyPin | undefined {
  if (token === undefined) return undefined;
  const lane = decodeLaneUserId(userId);
  if (!lane || lane.threadId) return undefined;
  const round = S().roundAnchors.get(token);
  if (!round || round.userId !== userId || round.epoch !== S().accountEpoch || !round.messageId || round.claimed) {
    return { chatId: lane.chatId };
  }
  round.claimed = true;
  const state = S().laneAnchors.get(userId) ?? {
    queue: [],
    held: null,
    quotedHeld: false,
    inThreadReply: false,
  };
  dropQueuedAnchor(state, round.messageId);
  state.held = round.messageId;
  delete state.heldOpenerTrigger;
  state.quotedHeld = true;
  state.inThreadReply = false;
  S().laneAnchors.set(userId, state);
  return { messageId: round.messageId, replyInThread: false };
}

export function endRoundAnchor(token: string): void {
  const round = S().roundAnchors.get(token);
  if (!round?.messageId || round.epoch !== S().accountEpoch) return;
  const state = S().laneAnchors.get(round.userId);
  if (!state || !dropQueuedAnchor(state, round.messageId) || state.held !== null) return;
  state.held = round.messageId;
  delete state.heldOpenerTrigger;
  state.quotedHeld = true;
  state.inThreadReply = false;
}

const REPLY_IN_THREAD_UNSUPPORTED_CODE = 230072;

async function resolveExplicitReplyTarget(
  userId: string,
  messageId: string,
  opts?: { threadTs?: string },
): Promise<SendTarget> {
  const lane = decodeLaneUserId(userId);
  if (userId.startsWith('feishu-root:') || opts?.threadTs?.startsWith('feishu-root:')) {
    return requireSendTarget(userId, opts);
  }
  const topic = userId.startsWith('feishu-topic:') || opts?.threadTs?.startsWith('feishu-topic:')
    ? resolveSendTarget(userId, opts) : undefined;
  const expectedThread = lane?.threadId
    ? { chatId: lane.chatId, threadId: lane.threadId }
    : topic?.kind === 'reply' ? topic.expectedThread : undefined;
  if (!expectedThread) return { kind: 'reply', messageId };

  const res = await ensureClient().im.v1.message.get({ path: { message_id: messageId } });
  ensureClient();
  const message = res.data?.items?.find(item => item.message_id === messageId && !item.deleted);
  if ((res.code && res.code !== 0) || message?.chat_id !== expectedThread.chatId ||
      message.thread_id !== expectedThread.threadId) {
    throw new Error('[feishu/outbound] reply message does not belong to the requested topic');
  }
  return { kind: 'reply', messageId, replyInThread: true, requireThread: true, expectedThread };
}

function responseBusinessCode(res: { code?: number }): number | undefined {
  return typeof res.code === 'number' ? res.code : undefined;
}

function thrownBusinessCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'number') return direct;
  const nested = (err as { response?: { data?: { code?: unknown } } }).response?.data?.code;
  return typeof nested === 'number' ? nested : undefined;
}

class UnsentMessageReceipt extends Error {
  constructor() { super('[feishu/outbound] receipt preparation failed before message POST'); }
}

class RejectedMessagePost extends Error {
  constructor(readonly code: number, message = '[feishu/outbound] message rejected: ' + code) { super(message); }
}

const FEISHU_MESSAGE_RECALLED_CODE = 230011;
const FEISHU_MESSAGE_DELETED_CODE = 230110;

export function isDefiniteCreateRejection(error: unknown): boolean {
  const definitive = (code: unknown) => typeof code === 'number' && Number.isSafeInteger(code) && code > 0;
  if (error instanceof RejectedMessagePost) return definitive(error.code);
  const response = (error as {
    response?: { status?: unknown; data?: { code?: unknown; hasMessageId?: boolean; data?: { message_id?: unknown } } };
  } | null)?.response;
  if (!response || response.data?.hasMessageId || response.data?.data?.message_id) return false;
  return (response.status === 400 && definitive(response.data?.code)) ||
    (response.status === 401 && response.data?.code === 99991663);
}

function rejectedMessagePost(err: unknown): RejectedMessagePost | undefined {
  const code = thrownBusinessCode(err);
  if (code === FEISHU_MESSAGE_RECALLED_CODE || code === FEISHU_MESSAGE_DELETED_CODE) {
    const status = (err as { response?: { status?: number } } | null)?.response?.status;
    if ((status !== undefined && status !== 400) || hasRedactedMessageReceipt(err)) return undefined;
  }
  const data = err as { data?: { message_id?: string }; response?: { data?: { data?: { message_id?: string } } } } | null;
  return code && !data?.data?.message_id && !data?.response?.data?.data?.message_id
    ? new RejectedMessagePost(code) : undefined;
}

class UnverifiedMessageReceipt extends Error {
  constructor(readonly messageId: string) {
    super('[feishu/outbound] topic delivery requires reconciliation; do not resend automatically');
  }
}

function topicReceiptKeys(target: Extract<SendTarget, { kind: 'reply' }>, kind: string, content: string, uuid?: string) {
  const msgType = kind === 'media' ? 'file' : kind;
  const topicKey = target.expectedThread ? target.messageId + ':' + target.expectedThread.threadId + ':' + target.expectedThread.chatId : undefined;
  const digest = createHash('sha256').update(JSON.stringify([msgType, target.receiptContent ?? content, uuid])).digest('hex');
  const contentDigest = createHash('sha256').update(JSON.stringify([msgType, content, uuid])).digest('hex');
  const legacyDigest = createHash('sha256').update(JSON.stringify([msgType, content])).digest('hex');
  const legacyKey = topicKey ? createHash('sha256').update(JSON.stringify([replyFileIdentity(), topicKey])).digest('hex') : undefined;
  const receiptKey = legacyKey ? createHash('sha256').update(JSON.stringify([legacyKey, digest])).digest('hex') : undefined;
  const contentReceiptKey = legacyKey ? createHash('sha256').update(JSON.stringify([legacyKey, contentDigest])).digest('hex') : undefined;
  return { topicKey, digest, contentDigest, contentReceiptKey, legacyDigest, legacyKey, receiptKey };
}

function reconcileTopicReceipt(
  target: Extract<SendTarget, { kind: 'reply' }>,
  keys: ReturnType<typeof topicReceiptKeys>,
  assertCurrent?: () => void | Promise<void>,
): Promise<{ messageId: string } | undefined> | undefined {
  if (!target.expectedThread || !keys.receiptKey || !keys.legacyKey) return;
  const receiptKey = keys.receiptKey;
  const legacyKey = keys.legacyKey;
  const receipts = unknownTopicReceipts();
  const legacy = receipts.get(legacyKey);
  const contentReceiptKey = keys.contentReceiptKey;
  const previousContent = contentReceiptKey && contentReceiptKey !== receiptKey
    ? receipts.get(contentReceiptKey) : undefined;
  const previous = previousContent ?? receipts.get(receiptKey) ?? (legacy?.digest === keys.legacyDigest ? legacy : undefined);
  if (!previous) return;
  const expectedThread = target.expectedThread;
  return (async () => {
    if (!previous.messageId) throw new UnverifiedMessageReceipt('');
    try {
      const read = await ensureClient().im.v1.message.get({ path: { message_id: previous.messageId } });
      ensureClient();
      const message = read.data?.items?.find(item => item.message_id === previous.messageId && !item.deleted);
      if ((read.code && read.code !== 0) || message?.chat_id !== expectedThread.chatId ||
          message.thread_id !== expectedThread.threadId) throw new UnverifiedMessageReceipt(previous.messageId);
      const validation = assertCurrent?.();
      if (validation) await validation;
      ensureClient();
      receipts.remove(previous.key, receiptKey);
      if (previous.digest === keys.digest || previous.digest === keys.contentDigest || previous.digest === keys.legacyDigest)
        return { messageId: previous.messageId };
    } catch {
      ensureClient();
      throw new UnverifiedMessageReceipt(previous.messageId);
    }
  })();
}

async function createMessage(
  target: SendTarget,
  msgType: string,
  content: string,
  uuid?: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<{ messageId: string; chatId?: string }> {
  const post = async <T>(request: (client: Lark.Client) => Promise<T>): Promise<T> => {
    try {
      const validation = assertCurrent?.();
      if (validation) await validation;
    } catch {
      throw new UnsentMessageReceipt();
    }
    return request(ensureClient());
  };
  if (target.kind === 'reply') {
    ensureClient();
    const sendReply = (inThread: boolean) => post((client) =>
      client.im.v1.message.reply({
        path: { message_id: target.messageId },
        data: {
          content,
          msg_type: msgType,
          ...(inThread ? { reply_in_thread: true } : {}),
        },
      }),
    );
    const keys = topicReceiptKeys(target, msgType, content, uuid);
    const { topicKey, digest, receiptKey } = keys;
    const topicReceipts = topicKey ? unknownTopicReceipts() : undefined;
    if (topicReceipts && receiptKey && target.expectedThread) {
      try {
        const reconciliation = reconcileTopicReceipt(target, keys, assertCurrent);
        if (reconciliation) {
          const previous = await reconciliation;
          if (previous) return previous;
        }
        topicReceipts.put({ key: receiptKey, digest });
      } catch (err) {
        if (err instanceof UnverifiedMessageReceipt) throw err;
        throw new UnsentMessageReceipt();
      }
    }
    const inThread = target.replyInThread === true;
    let res: { code?: number; data?: { message_id?: string; thread_id?: string; chat_id?: string } };
    let retriedWithoutThread = false;
    try {
      res = await sendReply(inThread);
    } catch (err) {
      if (topicKey && (err instanceof UnsentMessageReceipt || rejectedMessagePost(err))) {
        ensureClient();
        topicReceipts!.remove(receiptKey!);
      }
      if (target.requireThread || !inThread || thrownBusinessCode(err) !== REPLY_IN_THREAD_UNSUPPORTED_CODE) throw err;
      getLog().warn('[feishu/outbound] reply_in_thread rejected (230072); retrying as a normal reply');
      markThreadReplyUnsupported(target.messageId);
      retriedWithoutThread = true;
      res = await sendReply(false);
    }
    if (
      !target.requireThread &&
      !retriedWithoutThread &&
      inThread &&
      responseBusinessCode(res) === REPLY_IN_THREAD_UNSUPPORTED_CODE &&
      !res.data?.message_id
    ) {
      getLog().warn('[feishu/outbound] reply_in_thread rejected (230072); retrying as a normal reply');
      markThreadReplyUnsupported(target.messageId);
      res = await sendReply(false);
    }
    if (res.code && res.code !== 0) {
      if (topicKey && !res.data?.message_id) {
        ensureClient();
        topicReceipts!.remove(receiptKey!);
      }
      if (!res.data?.message_id) throw new RejectedMessagePost(res.code);
      throw new UnverifiedMessageReceipt(res.data.message_id);
    }
    const id = res.data?.message_id ?? '';
    if (!id) throw new Error('[feishu/outbound] reply: no message_id in response');
    if (target.expectedThread) {
      try {
        ensureClient();
        topicReceipts!.put({ key: receiptKey!, digest, messageId: id });
        let location = res.data;
        if (!location?.thread_id || !location.chat_id) {
          const read = await ensureClient().im.v1.message.get({ path: { message_id: id } });
          ensureClient();
          if (read.code && read.code !== 0) throw new UnverifiedMessageReceipt(id);
          location = read.data?.items?.find(item => item.message_id === id && !item.deleted);
        }
        if (location?.thread_id !== target.expectedThread.threadId || location.chat_id !== target.expectedThread.chatId)
          throw new UnverifiedMessageReceipt(id);
        ensureClient();
        topicReceipts!.remove(receiptKey!);
      } catch { throw new UnverifiedMessageReceipt(id); }
    }
    return { messageId: id };
  }
  const res = await post((client) => client.im.v1.message.create({
    params: { receive_id_type: target.kind },
    data: { receive_id: target.id, msg_type: msgType, content, ...(uuid ? { uuid } : {}) },
  }));
  if (res.code && res.code !== 0) {
    if ('hasMessageId' in res && res.hasMessageId) throw new Error('FEISHU_CREATE_UNCONFIRMED');
    if (!res.data?.message_id) throw new RejectedMessagePost(res.code, '[feishu/outbound] create: no message_id in response');
    throw new UnverifiedMessageReceipt(res.data.message_id);
  }
  const id = res.data?.message_id ?? '';
  if (!id) throw new Error('[feishu/outbound] create: no message_id in response');
  return { messageId: id, chatId: res.data?.chat_id };
}

export async function sendNotification(userId: string, markdown: string): Promise<{ messageId: string; chatId?: string }> {
  return createMessage({ kind: 'open_id', id: userId }, 'interactive', JSON.stringify(buildInteractiveCardV1({ body: markdown, buttons: [] })));
}

function isRemovedMessageCode(code: number | undefined): boolean {
  return code === FEISHU_MESSAGE_RECALLED_CODE || code === FEISHU_MESSAGE_DELETED_CODE;
}

export function removedQuestionFallback(userId: string, pin: ReplyPin, error: unknown): ReplyPin | undefined {
  if (!('messageId' in pin) || pin.replyInThread) return;
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if ((status !== undefined && status !== 400) || hasRedactedMessageReceipt(error)) return;
  const code = rejectedMessagePost(error)?.code;
  if (!isRemovedMessageCode(code)) return;
  const lane = decodeLaneUserId(userId);
  if (lane && !lane.threadId) return { chatId: lane.chatId };
}

interface GroupTopicMessage {
  message_id?: string;
  chat_id?: string;
  thread_id?: string;
  root_id?: string;
  deleted?: boolean;
}

export async function resolveGroupTopicReplyAnchor(
  userId: string, assertCurrent?: () => void | Promise<void>,
  readBindingCreatedAt?: () => Promise<number | undefined>,
): Promise<string | undefined> {
  const lane = decodeLaneUserId(userId);
  if (!lane || !isFeishuTopicId(lane.threadId)) return;
  const anchor = readTopicAnchor(userId);
  if (anchor === null || (!anchor && !readBindingCreatedAt)) return;
  const client = ensureClient();
  const epoch = S().accountEpoch;
  const current = async () => {
    if (client !== S().client || epoch !== S().accountEpoch) throw new Error('CARD_ROUTE_CHANGED');
    await assertCurrent?.();
    if (client !== S().client || epoch !== S().accountEpoch) throw new Error('CARD_ROUTE_CHANGED');
  };
  await current();
  if (!anchor) {
    const createdAt = await readBindingCreatedAt?.();
    await current();
    if (createdAt === undefined) return;
    const binding = legacyTopicLookupBinding(userId, createdAt);
    if (!binding) return;
    const key = JSON.stringify([binding, userId]);
    const lookups = S().legacyTopicLookups;
    if (lookups.has(key)) return;
    lookups.add(key);
    try {
      const signal = AbortSignal.timeout(3000);
      const request = {
        method: 'GET', url: 'open-apis/im/v1/messages',
        params: { container_id_type: 'thread', container_id: lane.threadId, page_size: 1 },
        signal, retryHistoryToken: false,
      };
      const result = await client.request<{
        code?: number; data?: { items?: GroupTopicMessage[]; has_more?: boolean };
      }>(request).catch((error: unknown) => ({ code: thrownBusinessCode(error), data: undefined }));
      await current();
      if (signal.aborted) return;
      if (result?.code === FEISHU_MESSAGE_DELETED_CODE) {
        completeLegacyTopicLookup(userId, binding);
        return;
      }
      if (result?.code !== 0) return;
      const item = result.data?.items?.[0];
      if (!item) {
        if (result.data?.has_more === false) completeLegacyTopicLookup(userId, binding);
        return;
      }
      if (item.chat_id !== lane.chatId || item.thread_id !== lane.threadId || !isFeishuMessageId(item.message_id)) return;
      if (item.deleted) {
        if (item.root_id === item.message_id || result.data?.has_more === false) completeLegacyTopicLookup(userId, binding);
        return;
      }
      if (completeLegacyTopicLookup(userId, binding, item.message_id)) return item.message_id;
    } finally {
      lookups.delete(key);
    }
    return;
  }
  const signal = AbortSignal.timeout(3000);
  const res = await client.request<{ code?: number; data?: { items?: GroupTopicMessage[] } }>({
    method: 'GET', url: 'open-apis/im/v1/messages/' + encodeURIComponent(anchor.id), signal,
  }).catch(() => undefined);
  await current();
  if (signal.aborted || res?.code !== 0) return;
  const item = res.data?.items?.[0];
  if (item && !item.deleted && item.message_id === anchor.id && item.chat_id === lane.chatId &&
    item.thread_id === lane.threadId && (!anchor.isRoot || !item.root_id || item.root_id === anchor.id)) return anchor.id;
}

async function requireSendTarget(userId: string, opts?: { advanceRound?: boolean; threadTs?: string; replyTo?: ReplyPin }): Promise<SendTarget> {
  let target = resolveSendTarget(userId, opts);
  const lane = decodeLaneUserId(userId);
  if (!target && lane?.threadId) {
    const epoch = S().accountEpoch;
    const pin = opts?.replyTo;
    const cutoff = pin && 'topicBefore' in pin ? pin.topicBefore : undefined;
    let pageToken: string | undefined;
    let anchorId: string | undefined;
    do {
      const res = await ensureClient().im.v1.message.list({
        params: { container_id_type: 'thread', container_id: lane.threadId,
          sort_type: 'ByCreateTimeDesc', page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) },
      });
      if (epoch !== S().accountEpoch) throw new Error('Feishu account replaced during anchor recovery');
      ensureClient();
      if (res.code !== 0) throw new Error(`Feishu topic anchor lookup failed: ${res.code}`);
      anchorId = res.data?.items?.find((item) =>
        !item.deleted && item.message_id?.startsWith('om_') &&
        item.thread_id === lane.threadId && item.chat_id === lane.chatId &&
        (cutoff === undefined || Number(item.create_time) <= cutoff))?.message_id;
      if (cutoff === undefined) break;
      if (anchorId) return replyTarget(anchorId, false, true);
      const next = res.data?.page_token;
      if (!res.data?.has_more || !next || next === pageToken) {
        throw new Error(`[feishu/outbound] no reply anchor for topic lane ...${userId.slice(-8)} — message dropped`);
      }
      pageToken = next;
    } while (pageToken);
    target = resolveSendTarget(userId, opts);
    if (!target && anchorId) {
      pushReplyAnchor(userId, anchorId);
      target = resolveSendTarget(userId, opts);
    }
  }
  if (!target) {
    throw new Error(
      `[feishu/outbound] no reply anchor for topic lane ...${userId.slice(-8)} — message dropped`,
    );
  }
  return target;
}

async function withSendTarget<T>(
  userId: string,
  opts: { advanceRound?: boolean; threadTs?: string; replyTo?: ReplyPin } | undefined,
  send: (target: SendTarget) => Promise<T>,
): Promise<T> {
  return runWithPinnedAccount({ client: ensureClient(), epoch: S().accountEpoch }, async () => {
    const target = await requireSendTarget(userId, opts);
    ensureClient();
    return send(target);
  });
}

export function getBoundClient(): Lark.Client | null {
  return S().client;
}

export function getBoundCreds(): BotCredentials | null {
  return S().creds;
}

export function getBoundQuestionAccountKey(): string | undefined {
  const { client, creds } = S();
  return client && creds?.appId ? accountKey(creds) ?? undefined : undefined;
}

interface PinnedAccount {
  client: Lark.Client;
  epoch: number;
}

const pinnedAccount = new AsyncLocalStorage<PinnedAccount>();

export function runWithPinnedAccount<T>(
  pin: PinnedAccount,
  fn: () => Promise<T> | T,
): Promise<T> | T {
  return pinnedAccount.run(pin, fn);
}

export function isPinnedAccountCurrent(): boolean {
  const pin = pinnedAccount.getStore();
  if (!pin) return true;
  return pin.epoch === S().accountEpoch;
}

function ensureClient(): Lark.Client {
  getScope().requestGuard?.assertCurrent();
  const pin = pinnedAccount.getStore();
  if (pin) {
    if (pin.epoch !== S().accountEpoch) {
      throw new Error(
        '[feishu/outbound] pinned Feishu account was replaced — send aborted',
      );
    }
    return pin.client;
  }
  const client = S().client;
  if (!client)
    throw new Error('[feishu/outbound] Lark.Client not bound — feishu connection not established');
  return client;
}

export async function sendText(
  userId: string,
  text: string,
  opts?: { threadTs?: string; advanceRound?: boolean; replyTo?: ReplyPin; assertCurrent?: () => void | Promise<void> },
): Promise<{ messageId: string }> {
  return withSendTarget(userId, opts, (target) => createMessage(target, 'text', JSON.stringify({ text }), undefined, opts?.assertCurrent));
}

export interface FeishuProactiveTextOptions {
  plain: boolean;
  replyToMessageId?: string;
  assertCurrent: () => void;
}

export async function sendProactiveText(
  userId: string,
  text: string,
  opts: FeishuProactiveTextOptions,
): Promise<{ messageId: string }> {
  opts.assertCurrent();
  const msgType = opts.plain ? 'text' : 'interactive';
  const content = JSON.stringify(opts.plain ? { text } : buildMarkdownCardV2(text));
  const send = (target: SendTarget) => createMessage(target, msgType, content, undefined, opts.assertCurrent);
  const replyToMessageId = opts.replyToMessageId;
  if (replyToMessageId) {
    return runWithPinnedAccount({ client: ensureClient(), epoch: S().accountEpoch }, async () =>
      send(await resolveExplicitReplyTarget(userId, replyToMessageId)),
    );
  }
  return withSendTarget(userId, undefined, async (target) => {
    const result = await send(target);
    if (!opts.plain && isPinnedAccountCurrent()) registerCardLane(userId, result.messageId);
    return result;
  });
}

export function sendDirectText(userId: string, text: string): Promise<{ messageId: string }> {
  return createMessage({ kind: 'open_id', id: userId }, 'text', JSON.stringify({ text }));
}

export async function replyText(
  replyToMessageId: string,
  text: string,
): Promise<{ messageId: string }> {
  return createMessage(
    { kind: 'reply', messageId: replyToMessageId },
    'text',
    JSON.stringify({ text }),
  );
}

export type OpenThreadOutcome =
  | { kind: 'opened'; messageId: string; threadId: string }
  | { kind: 'degraded' }
  | { kind: 'orphaned'; openerMessageId: string }
  | { kind: 'unconfirmed' };

const OPEN_THREAD_DEDUP_TTL_MS = 10 * 60_000;
const OPEN_THREAD_DEDUP_MAX_ENTRIES = 200;
const OPEN_THREAD_UNCERTAIN_RETRIES = 2;

function pruneOpenThreadDedup(): void {
  const now = Date.now();
  for (const [triggerId, entry] of S().openThreadByTrigger) {
    if (now - entry.ts > OPEN_THREAD_DEDUP_TTL_MS) S().openThreadByTrigger.delete(triggerId);
  }
  while (S().openThreadByTrigger.size > OPEN_THREAD_DEDUP_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [triggerId, entry] of S().openThreadByTrigger) {
      if (entry.ts < oldestTs) {
        oldestTs = entry.ts;
        oldestKey = triggerId;
      }
    }
    if (oldestKey === undefined) break;
    S().openThreadByTrigger.delete(oldestKey);
  }
}

export function openThread(replyToMessageId: string): Promise<OpenThreadOutcome> {
  const now = Date.now();
  const cached = S().openThreadByTrigger.get(replyToMessageId);
  if (cached && now - cached.ts <= OPEN_THREAD_DEDUP_TTL_MS) return cached.promise;

  const promise = doOpenThread(replyToMessageId).then((outcome) => {
    if (outcome.kind === 'unconfirmed') S().openThreadByTrigger.delete(replyToMessageId);
    return outcome;
  });
  S().openThreadByTrigger.set(replyToMessageId, { ts: now, promise });
  pruneOpenThreadDedup();
  return promise;
}

export function evictOpenThreadOutcome(replyToMessageId: string): void {
  S().openThreadByTrigger.delete(replyToMessageId);
}

function feishuBusinessRejectReason(res: { code?: number; msg?: string }): string | null {
  if (res.code === undefined || res.code === 0) return null;
  return res.msg ? `${res.msg} (code=${res.code})` : `code=${res.code}`;
}

export async function recallOwnMessageWith(
  c: Lark.Client,
  messageId: string,
): Promise<boolean> {
  const log = getLog();
  try {
    const res = await c.im.v1.message.delete({ path: { message_id: messageId } });
    const rejected = feishuBusinessRejectReason(res);
    if (rejected) {
      log.warn(`[feishu/outbound] recallOwnMessage rejected: ${rejected}`);
      return false;
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] recallOwnMessage failed: ${msg}`);
    return false;
  }
}

export async function recallOwnMessage(messageId: string): Promise<boolean> {
  return recallOwnMessageWith(ensureClient(), messageId);
}

function isUncertainOpenThreadError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const hay = `${name} ${code} ${msg}`.toLowerCase();
  return /timeout|timed?\s*out|etimedout|econnreset|econnrefused|econnaborted|enotfound|eai_again|epipe|socket hang up|network|fetch failed|aborted|und_err/.test(
    hay,
  );
}

async function replyOpenThread(
  c: Lark.Client,
  replyToMessageId: string,
): Promise<{ messageId: string; threadId: string } | 'degraded' | 'unconfirmed'> {
  const log = getLog();
  const maxAttempts = 1 + OPEN_THREAD_UNCERTAIN_RETRIES;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await c.im.v1.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          content: JSON.stringify(buildMarkdownCardV2(transportMessages.streaming.randomThinking())),
          msg_type: 'interactive',
          reply_in_thread: true,
          uuid: replyToMessageId,
        },
      });
      const messageId = res.data?.message_id ?? '';
      const threadId = res.data?.thread_id ?? '';
      if (!messageId) {
        log.warn(
          '[feishu/outbound] openThread: no message_id in response — nothing provably sent',
        );
        return 'degraded';
      }
      return { messageId, threadId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const uncertain = isUncertainOpenThreadError(err);
      if (uncertain && attempt < maxAttempts) {
        log.warn(
          `[feishu/outbound] openThread reply uncertain (retry ${attempt}/${OPEN_THREAD_UNCERTAIN_RETRIES} with same uuid): ${msg}`,
        );
        continue;
      }
      if (uncertain) {
        log.warn(
          `[feishu/outbound] openThread reply unconfirmed after ${maxAttempts} attempts — not degrading: ${msg}`,
        );
        return 'unconfirmed';
      }
      log.warn(`[feishu/outbound] openThread failed (fallback to group lane): ${msg}`);
      return 'degraded';
    }
  }
  return 'unconfirmed';
}

async function doOpenThread(replyToMessageId: string): Promise<OpenThreadOutcome> {
  const log = getLog();
  let c: Lark.Client;
  try {
    c = ensureClient();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] openThread failed (fallback to group lane): ${msg}`);
    return { kind: 'degraded' };
  }
  const replied = await replyOpenThread(c, replyToMessageId);
  if (replied === 'degraded') return { kind: 'degraded' };
  if (replied === 'unconfirmed') return { kind: 'unconfirmed' };
  const { messageId, threadId } = replied;
  if (threadId) return { kind: 'opened', messageId, threadId };
  const recovered = await tryFetchMessageThreadId(c, messageId);
  if (recovered) return { kind: 'opened', messageId, threadId: recovered };
  try {
    const del = await c.im.v1.message.delete({
      path: { message_id: messageId },
    });
    if (del.code !== undefined && del.code !== 0) {
      log.error(
        `[feishu/outbound] openThread: opener recall rejected (code=${del.code}) — opener orphaned: ${del.msg ?? ''}`,
      );
      return { kind: 'orphaned', openerMessageId: messageId };
    }
    log.warn(
      '[feishu/outbound] openThread: thread_id unrecoverable — opener recalled, fallback to group lane',
    );
    return { kind: 'degraded' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(
      `[feishu/outbound] openThread: thread_id unrecoverable and opener recall failed — opener orphaned: ${msg}`,
    );
    return { kind: 'orphaned', openerMessageId: messageId };
  }
}

async function tryFetchMessageThreadId(c: Lark.Client, messageId: string): Promise<string> {
  const log = getLog();
  try {
    const res = await c.im.v1.message.get({ path: { message_id: messageId } });
    return res.data?.items?.[0]?.thread_id ?? '';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] openThread: thread_id recovery via message.get failed: ${msg}`);
    return '';
  }
}

export async function addReaction(messageId: string, emojiType: string): Promise<string | null> {
  const log = getLog();
  try {
    const res = await ensureClient().im.v1.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    return (res as { data?: { reaction_id?: string } }).data?.reaction_id ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] addReaction failed (non-fatal): ${msg}`);
    return null;
  }
}

export async function removeReaction(messageId: string, reactionId: string): Promise<void> {
  try {
    const response = await ensureClient().im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
    const rejected = feishuBusinessRejectReason(response);
    if (rejected) throw new Error(`removeReaction failed: ${rejected}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLog().warn(`[feishu/outbound] removeReaction failed (non-fatal): ${msg}`);
    throw err;
  }
}

const CARD_LANE_TTL_MS = 31 * 24 * 60 * 60 * 1000;
const CARD_LANE_MAX_ENTRIES = 512;

function pruneCardLanes(): void {
  const now = Date.now();
  for (const [messageId, entry] of S().cardLanes) {
    if (now - entry.ts > CARD_LANE_TTL_MS) S().cardLanes.delete(messageId);
  }
  while (S().cardLanes.size > CARD_LANE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [messageId, entry] of S().cardLanes) {
      if (entry.ts < oldestTs) {
        oldestTs = entry.ts;
        oldestKey = messageId;
      }
    }
    if (oldestKey === undefined) break;
    S().cardLanes.delete(oldestKey);
  }
}

export function registerQuestion(messageId: string, respondent: string): void {
  S().questionRespondents.set(messageId, { respondent, closed: false, account: accountKey(S().lastBoundCreds), retired: false });
  while (S().questionRespondents.size > 512) S().questionRespondents.delete(S().questionRespondents.keys().next().value!);
}
export function canAnswerQuestion(messageId: string, respondent: string): boolean {
  const row = S().questionRespondents.get(messageId);
  return !!row && belongsToLiveAccount(row) && row.respondent === respondent && !row.closed;
}
export function closeQuestion(messageId: string): void {
  const row = S().questionRespondents.get(messageId);
  if (row) row.closed = true;
}
export function registerCardLane(userId: string, messageId: string): void {
  if (!decodeLaneUserId(userId) && !directRootPattern.test(userId)) return;
  S().cardLanes.set(messageId, { ts: Date.now(), lane: userId, account: accountKey(S().lastBoundCreds), retired: false });
  pruneCardLanes();
}

export function isRetiredCardLane(messageId: string): boolean {
  pruneCardLanes();
  const entry = S().cardLanes.get(messageId);
  return !!entry && !belongsToLiveAccount(entry);
}

export function resolveCardLane(messageId: string, chatId: string): string | null {
  pruneCardLanes();
  const entry = S().cardLanes.get(messageId);
  if (!entry || !belongsToLiveAccount(entry)) return null;
  const root = directRootPattern.exec(entry.lane);
  if (root) return root[2] === chatId ? entry.lane : null;
  const lane = decodeLaneUserId(entry.lane);
  if (!lane || lane.chatId !== chatId) return null;
  return entry.lane;
}

export function routesOwnerDmCard(userId: string): boolean {
  return Boolean(ownerGuard.firstAllowed() && decodeLaneUserId(userId));
}

async function sendCardWithCompleteCommand(
  target: SendTarget,
  spec: InteractiveCardSpec,
  assertCurrent: () => void,
): Promise<{ messageId: string }> {
  let cardTarget = target;
  if (spec.verbatim && spec.verbatim.full !== spec.verbatim.text) {
    const messageId = await sendCompleteCommand(target, spec, spec.verbatim.full, assertCurrent);
    cardTarget = target.kind === 'reply'
      ? { ...target, messageId, replyInThread: target.replyInThread && (target.requireThread || threadReplyAllowed(target.messageId)) }
      : replyTarget(messageId, false);
  }
  return createMessage(cardTarget, 'interactive', JSON.stringify(buildInteractiveCardV1(spec)), undefined, assertCurrent);
}

async function sendCompleteCommand(
  target: SendTarget,
  spec: InteractiveCardSpec,
  full: string,
  assertCurrent: () => void,
): Promise<string> {
  const card = buildInteractiveCardV1(completeCommandSpec(spec, full));
  if (cardRequestBytes(card) <= FEISHU_CARD_REQUEST_MAX_BYTES) {
    return (await createMessage(target, 'interactive', JSON.stringify(card), undefined, assertCurrent)).messageId;
  }
  const bytes = Buffer.from(full, 'utf8');
  const sent = await sendFileSourceToTarget(ensureClient(), target, {
    absPath: COMPLETE_COMMAND_FILENAME, size: bytes.length, createReadStream: () => bytes, assertCurrent,
  }, undefined, undefined, true);
  if (!sent.ok || !sent.messageId) {
    throw new Error(`[feishu/outbound] complete command not sent: ${sent.reason ?? 'NO_MESSAGE_ID'}`);
  }
  return sent.messageId;
}

export async function sendInteractive(
  userId: string,
  spec: InteractiveCardSpec,
  opts?: { deliverToOwnerDm?: boolean; ownerDmNote?: string; threadTs?: string },
): Promise<{ messageId: string }> {
  const owner = ownerGuard.firstAllowed();
  const assertCurrent = () => {
    if (ownerGuard.firstAllowed() !== owner) throw new Error('[feishu/outbound] owner changed — send aborted');
  };
  if (opts?.deliverToOwnerDm && decodeLaneUserId(userId)) {
    if (!owner) throw new Error('[feishu/outbound] owner DM delivery requires a bound owner');
    const dmSpec: InteractiveCardSpec = opts.ownerDmNote
      ? { ...spec, body: `${opts.ownerDmNote}\n\n${spec.body}` }
      : spec;
    return runWithPinnedAccount({ client: ensureClient(), epoch: S().accountEpoch }, () =>
      sendCardWithCompleteCommand({ kind: 'open_id', id: owner }, dmSpec, assertCurrent));
  }
  const epoch = S().accountEpoch;
  const result = await withSendTarget(userId, opts, (target) =>
    sendCardWithCompleteCommand(target, spec, assertCurrent));
  if (epoch === S().accountEpoch) {
    registerCardLane(opts?.threadTs?.startsWith('feishu-root:') ? opts.threadTs : userId, result.messageId);
  }
  return result;
}

export async function updateInteractive(
  messageId: string,
  spec: InteractiveCardSpec,
): Promise<void> {
  const card = buildInteractiveCardV1(spec);
  const res = await ensureClient().im.v1.message.patch({
    path: { message_id: messageId },
    data: { content: JSON.stringify(card) },
  });
  const rejected = feishuBusinessRejectReason(res);
  if (rejected) {
    throw new Error(`updateInteractive rejected: ${rejected}`);
  }
}

export async function patchCardRaw(messageId: string, cardJson: unknown): Promise<void> {
  const rejected = (code: number) => Object.assign(new Error('patchCardRaw rejected: ' + code), {
    code: isRemovedMessageCode(code) ? 'FEISHU_PATCH_TARGET_REMOVED' : 'FEISHU_PATCH_REJECTED',
  });
  const definitive = (code: unknown): code is number => typeof code === 'number' && Number.isSafeInteger(code) && code > 0;
  const res = await ensureClient().im.v1.message.patch({
    path: { message_id: messageId },
    data: { content: JSON.stringify(cardJson) },
  }).catch((error: unknown) => {
    const response = (error as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
    if (response?.status === 400 && definitive(response.data?.code)) throw rejected(response.data.code);
    throw error;
  });
  if (definitive(res.code)) throw rejected(res.code);
  if (res.code !== 0 && res.code !== undefined) throw new Error('FEISHU_PATCH_UNCONFIRMED');
}

export async function sendCardRaw(
  userId: string,
  cardJson: unknown,
  opts?: { threadTs?: string; advanceRound?: boolean; replyTo?: ReplyPin; assertCurrent?: () => void | Promise<void> },
): Promise<{ messageId: string }> {
  return withSendTarget(userId, { advanceRound: true, ...opts }, (target) => createMessage(
    target,
    'interactive',
    JSON.stringify(cardJson),
    undefined,
    opts?.assertCurrent,
  ));
}

export async function sendCardToChat(
  chatId: string,
  cardJson: unknown,
  uuid: string,
): Promise<{ messageId: string }> {
  return createMessage(
    { kind: 'chat_id', id: chatId },
    'interactive',
    JSON.stringify(cardJson),
    uuid,
  );
}

const FEISHU_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

function isFeishuImageExt(absPath: string): boolean {
  return FEISHU_IMAGE_EXTS.has(path.extname(absPath).toLowerCase());
}

function inferFeishuFileType(
  absPath: string,
): 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.opus') return 'opus';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.pdf') return 'pdf';
  if (['.doc', '.docx'].includes(ext)) return 'doc';
  if (['.xls', '.xlsx'].includes(ext)) return 'xls';
  if (['.ppt', '.pptx'].includes(ext)) return 'ppt';
  return 'stream';
}

export interface ReusableFeishuFileMessage {
  msgType: 'file' | 'image' | 'media';
  content: string;
}

export interface FeishuUploadedFileSource {
  realPath: string;
  dev: string;
  ino: string;
  ancestors: ReadonlyArray<{ dev: string; ino: string }>;
}

export interface FeishuSendFileResult extends SendFileResult {
  reusableMessage?: ReusableFeishuFileMessage;
  uploadedSource?: FeishuUploadedFileSource;
}

const replyFileLedgerSlot = Symbol('reply-file-ledger');

function unknownTopicReceipts(): UnknownTopicReceipts {
  const secrets = getHost().secrets;
  const key = getScope().secretKeyPrefix + 'feishu_unknown_topic_receipts_v1';
  return new UnknownTopicReceipts({
    read: () => {
      const result = secrets.readResult?.(key);
      if (!result || result.kind === 'error') throw new Error('DELIVERY_STORAGE_UNAVAILABLE');
      return result.kind === 'missing' ? null : result.value;
    },
    write: value => { if (!secrets.write(key, value)) throw new Error('DELIVERY_STORAGE_FAILED'); },
  });
}

function replyFileIdentity(): string {
  return JSON.stringify([getBoundCreds()?.appId, getBoundCreds()?.service, ownerGuard.firstAllowed()]);
}
function replyFileStorageAuthority(): () => void {
  const epoch = S().accountEpoch;
  const owner = ownerGuard.firstAllowed();
  return () => {
    if (S().accountEpoch !== epoch || ownerGuard.firstAllowed() !== owner)
      throw new Error('DELIVERY_AUTHORIZATION_CHANGED');
  };
}
function replyFileLedger(): FileDeliveryLedger {
  return scopeSlot(replyFileLedgerSlot, () => {
    const secrets = getHost().secrets;
    const storageKey = getScope().secretKeyPrefix + 'feishu_reply_file_deliveries_v1';
    const receiptKey = (key: string) => storageKey + '_sent_' + createHash('sha256').update(key).digest('hex');
    return new FileDeliveryLedger({
      readReceipt: key => {
        const result = secrets.readResult?.(receiptKey(key));
        if (!result || result.kind === 'error') throw new Error('DELIVERY_STORAGE_UNAVAILABLE');
        if (result.kind === 'missing') return null;
        const value = JSON.parse(result.value);
        if (value?.version !== 1 || value.key !== key || typeof value.messageId !== 'string' || !value.messageId)
          throw new Error('DELIVERY_STORAGE_INVALID');
        return value.messageId;
      },
      writeReceipt: (key, messageId) => {
        if (!secrets.write(receiptKey(key), JSON.stringify({ version: 1, key, messageId })))
          throw new Error('DELIVERY_STORAGE_FAILED');
      },
      read: () => {
        const result = secrets.readResult?.(storageKey);
        if (!result || result.kind === 'error') throw new Error('DELIVERY_STORAGE_UNAVAILABLE');
        return result.kind === 'missing' ? null : result.value;
      },
      write: value => { if (!secrets.write(storageKey, value)) throw new Error('DELIVERY_STORAGE_FAILED'); },
    });
  });
}

async function verifyReplyFileReceipt(laneUserId: string, messageId: string): Promise<boolean> {
  const lane = decodeLaneUserId(laneUserId);
  const topic = /^feishu-topic:(om_[A-Za-z0-9_-]+):(omt_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/.exec(laneUserId);
  const root = directRootPattern.exec(laneUserId);
  if (!lane && !topic && !root) return false;
  const chatId = lane?.chatId ?? root?.[2] ?? topic![3]!;
  const threadId = lane?.threadId ?? topic?.[2];
  const res = await ensureClient().im.v1.message.get({ path: { message_id: messageId } });
  ensureClient();
  if (res.code && res.code !== 0) return false;
  const message = res.data?.items?.find(item => item.message_id === messageId && !item.deleted);
  return !!message && message.chat_id === chatId &&
    (root ? !!message.thread_id && message.root_id === root[1] :
      threadId ? message.thread_id === threadId : !message.thread_id) &&
    (message.msg_type === 'file' || message.msg_type === 'image' || message.msg_type === 'media');
}

async function confirmReplyFileReceipt(lane: string, receipt: FileDeliveryReceipt, assertCurrent: () => void): Promise<FileDeliveryReceipt> {
  if (!receipt.ok || !receipt.messageId) return receipt;
  if (!decodeLaneUserId(lane) && !lane.startsWith('feishu-topic:') && !directRootPattern.test(lane)) return receipt;
  let verified = false;
  try { assertCurrent(); verified = await verifyReplyFileReceipt(lane, receipt.messageId); assertCurrent(); } catch { verified = false; }
  return verified ? receipt : { ok: false, reason: 'DELIVERY_UNKNOWN', messageId: receipt.messageId };
}

export async function recoverReplyFiles(authorize: (payload: FileDeliveryPayload) => Promise<boolean>): Promise<boolean> {
  const client = ensureClient();
  const epoch = S().accountEpoch;
  const identity = replyFileIdentity();
  const assertCurrent = () => {
    if (S().client !== client || ensureClient() !== client || S().accountEpoch !== epoch || replyFileIdentity() !== identity)
      throw new Error('DELIVERY_AUTHORIZATION_CHANGED');
  };
  const ledger = replyFileLedger();
  const assertStorageCurrent = replyFileStorageAuthority();
  let pending = false;
  for (const entry of await ledger.recoveryEntries()) {
    assertCurrent();
    try {
      const payload = entry.payload!;
      if (!payload || payload.identity !== replyFileIdentity() || !await authorize(payload)) continue;
      assertCurrent();
      if (entry.state === 'uncertain') {
        if (!entry.messageId) continue;
        const reconciled = await ledger.reconcile(entry.key, assertCurrent, async candidate => {
          const verified = await verifyReplyFileReceipt(payload.lane, candidate.messageId!);
          return verified && await authorize(payload);
        });
        const topic = /^feishu-topic:(om_[A-Za-z0-9_-]+):(omt_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/.exec(payload.lane);
        if (reconciled.ok && reconciled.messageId && topic) {
          unknownTopicReceipts().removeVerifiedMessage(reconciled.messageId);
        }
        continue;
      }
      if (typeof payload.base64 !== 'string' || payload.base64.length > 42 * 1024 * 1024 ||
          typeof payload.createdAt !== 'number' || Date.now() - payload.createdAt > 24 * 60 * 60 * 1000) continue;
      const bytes = Buffer.from(payload.base64, 'base64');
      if (createHash('sha256').update(bytes).digest('hex') !== payload.digest) {
        getLog().warn('Feishu attachment snapshot invalid; receipt retained');
        continue;
      }
      const receipt = await withSendTarget(payload.lane, undefined, async target => {
        return ledger.deliver(entry.key, assertCurrent, async () => {
          if (!await authorize(payload)) return { ok: false, reason: 'PERMISSION_DENIED' };
          const result = await sendFileSourceToTarget(client, target, {
            absPath: payload.filePath, size: bytes.length, createReadStream: () => bytes,
            assertCurrent: async () => { assertCurrent(); if (!await authorize(payload)) throw new Error('DELIVERY_AUTHORIZATION_CHANGED'); },
          }, payload.name, entry.key.slice(0, 32));
          if (!result.ok) return result;
          const confirmed = await confirmReplyFileReceipt(payload.lane, result, assertCurrent);
          if (!await authorize(payload)) return { ok: false, reason: 'DELIVERY_UNKNOWN', messageId: result.messageId };
          return confirmed;
        }, undefined, assertStorageCurrent);
      });
      if (!receipt.ok) { getLog().warn('Feishu attachment delivery pending: ' + receipt.reason); pending ||= receipt.reason === 'UPLOAD_FAIL'; }
    } catch {
      assertCurrent();
      getLog().warn('Feishu attachment recovery deferred; receipt retained');
      pending ||= entry.state === 'pending';
    }
  }
  assertCurrent();
  return pending;
}

export async function sendReplyFile(
  userId: string, absPath: string, root: string, deliveryNamespace: string,
  displayName: string | undefined, isActive: () => boolean, expectedCanonicalRoot?: string,
): Promise<FileDeliveryReceipt> {
  if (!path.isAbsolute(absPath) || !path.isAbsolute(root)) return { ok: false, reason: 'PERMISSION_DENIED' };
  return withSendTarget(userId, undefined, async target => {
    const client = ensureClient();
    const owner = ownerGuard.firstAllowed();
    const assertStorageCurrent = replyFileStorageAuthority();
    const assertCurrent = () => {
      assertStorageCurrent();
      ensureClient();
      if (S().client !== client || !isActive() || ownerGuard.firstAllowed() !== owner) throw new Error('NO_ACTIVE_FEISHU_SCOPE');
    };
    assertCurrent();
    const [realRoot, realFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(absPath)]);
    if (expectedCanonicalRoot && realRoot !== expectedCanonicalRoot) return { ok: false, reason: 'PERMISSION_DENIED' };
    const relative = path.relative(realRoot, realFile);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      return { ok: false, reason: 'PERMISSION_DENIED' };
    }
    const directory = await openFile(realRoot, 'r');
    try {
      const rootStat = await directory.stat({ bigint: true });
      if (await attestedRealPath(directory.fd, { dev: String(rootStat.dev), ino: String(rootStat.ino) }) !== realRoot) {
        return { ok: false, reason: 'PERMISSION_DENIED' };
      }
      const file = await openFile(realFile, 'r');
      try {
        if (!await attestOpenFileWithinDirectory(file.fd, directory.fd, relative.split(path.sep))) {
          return { ok: false, reason: 'PERMISSION_DENIED' };
        }
        const stat = await file.stat({ bigint: true });
        if (stat.nlink !== 1n) return { ok: false, reason: 'PERMISSION_DENIED' };
        if (!stat.isFile() || !stat.size || stat.size > FEISHU_FILE_SIZE_LIMIT) return { ok: false, reason: 'TOO_LARGE' };
        const bytes = Buffer.alloc(Number(stat.size));
        let read = 0;
        while (read < bytes.length) {
          const part = await file.read(bytes, read, bytes.length - read, read);
          if (!part.bytesRead) return { ok: false, reason: 'UPLOAD_FAIL' };
          read += part.bytesRead;
        }
        assertCurrent();
        const name = displayName || path.basename(realFile);
        const key = createHash('sha256').update(JSON.stringify([
          getBoundCreds()?.appId, getBoundCreds()?.service, owner, userId, deliveryNamespace, realRoot, realFile, name,
        ])).update(bytes).digest('hex');
        const ledger = replyFileLedger();
        return ledger.deliver(key, assertCurrent, async () => {
          assertCurrent();
          const result = await sendFileSourceToTarget(client, target, {
            absPath: realFile, size: bytes.length, createReadStream: () => bytes, assertCurrent,
          }, name, key.slice(0, 32));
          return confirmReplyFileReceipt(userId, result, assertCurrent);
        }, { sessionId: deliveryNamespace, lane: userId, root: realRoot, name, filePath: realFile,
          identity: replyFileIdentity(), digest: createHash('sha256').update(bytes).digest('hex'),
          base64: bytes.toString('base64'), createdAt: Date.now() }, assertStorageCurrent);
      } finally { await file.close(); }
    } finally { await directory.close(); }
  });
}

export async function sendFile(
  userId: string,
  absPath: string,
  displayName?: string,
  opts?: {
    threadTs?: string; advanceRound?: boolean; replyTo?: ReplyPin; replyToMessageId?: string; asDocument?: boolean; assertCurrent?: () => void | Promise<void>;
    expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
  },
): Promise<FeishuSendFileResult> {
  try {
    const send = (target: SendTarget) =>
      sendFileToTarget(target, absPath, displayName, opts?.asDocument === true, opts?.assertCurrent, opts?.expectedFileIdentity);
    const replyToMessageId = opts?.replyToMessageId;
    if (replyToMessageId) {
      return await runWithPinnedAccount({ client: ensureClient(), epoch: S().accountEpoch }, async () =>
        send(await resolveExplicitReplyTarget(userId, replyToMessageId, opts)),
      );
    }
    return await withSendTarget(userId, opts, send);
  } catch {
    getLog().error('[feishu/outbound] sendFile: target or delivery unavailable');
    return { ok: false, reason: 'SEND_FAIL' };
  }
}

export async function sendFileToChat(
  chatId: string,
  message: ReusableFeishuFileMessage,
  uuid: string,
): Promise<SendFileResult> {
  try {
    const res = await createMessage(
      { kind: 'chat_id', id: chatId },
      message.msgType,
      message.content,
      uuid,
    );
    return { ok: true, messageId: res.messageId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLog().error(`[feishu/outbound] sendFileToChat SEND_FAIL: ${msg}`);
    return { ok: false, reason: 'SEND_FAIL' };
  }
}

interface OutboundFileSource {
  absPath: string;
  size: number;
  createReadStream(): fs.ReadStream | Buffer;
  handle?: FileHandle;
  assertCurrent?(): void | Promise<void>;
}

function isSyntheticFdPath(resolved: string): boolean {
  const normalized = resolved.replaceAll('\\', '/');
  return /(?:^|\/)(?:proc\/self\/fd|dev\/fd)\/\d+$/.test(normalized);
}

function realPathIfInode(
  candidate: string,
  identity: { dev: string; ino: string },
): string | null {
  try {
    const realPath = fs.realpathSync.native(candidate);
    if (isSyntheticFdPath(realPath)) return null;
    const leaf = fs.statSync(realPath, { bigint: true });
    if (String(leaf.dev) === identity.dev && String(leaf.ino) === identity.ino) return realPath;
  } catch {
  }
  return null;
}

function runHandlePathHelper(
  command: string,
  args: readonly string[],
  stdin: number | 'ignore',
  stderr: number | 'ignore' = 'ignore',
  env?: NodeJS.ProcessEnv,
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: [stdin, 'pipe', stderr],
        windowsHide: true,
        ...(env ? { env } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const chunks: Buffer[] = [];
    let total = 0;
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += next.length;
      if (total > HANDLE_PATH_HELPER_MAX_BYTES) {
        child.stdout?.destroy();
        child.kill();
        finish(null);
        return;
      }
      chunks.push(next);
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code === 0 ? Buffer.concat(chunks) : null));

    const timer = setTimeout(() => {
      child.stdout?.destroy();
      child.kill();
      finish(null);
    }, HANDLE_PATH_HELPER_TIMEOUT_MS);
    timer.unref?.();
  });
}

function windowsPowerShellPath(): string | null {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot || !path.win32.isAbsolute(systemRoot)) return null;
  const executable = path.win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  try {
    return fs.statSync(executable).isFile() ? executable : null;
  } catch {
    return null;
  }
}

function normalizeWindowsHandlePath(raw: string): string | null {
  const value = raw.replace(/^\uFEFF/, '');
  if (!value || /[\0\r\n]/.test(value)) return null;
  const extendedPrefix = '\\\\?\\';
  if (!value.startsWith(extendedPrefix)) return null;
  const unprefixed = value.slice(extendedPrefix.length);
  if (unprefixed.startsWith('UNC\\')) return `\\\\${unprefixed.slice(4)}`;
  return /^[A-Za-z]:\\/.test(unprefixed) ? unprefixed : null;
}

type WindowsNativeHandle = number | bigint;
type WindowsForeignType = string | object;
type WindowsNativeCall = (...args: unknown[]) => WindowsNativeHandle;

interface WindowsNativeLibrary {
  func(signature: string): WindowsNativeCall;
  func(name: string, result: WindowsForeignType, params: WindowsForeignType[]): WindowsNativeCall;
}

interface WindowsKoffiBinding {
  load(name: string | null): WindowsNativeLibrary;
  struct(fields: Record<string, WindowsForeignType>): object;
  pointer(type: WindowsForeignType): object;
  sizeof(type: WindowsForeignType): number;
}

interface WindowsHandleApi {
  objectAttributesSize: number;
  handleSize: number;
  getOsfhandle: WindowsNativeCall;
  getFinalPathNameByHandleW: WindowsNativeCall;
  getFileInformationByHandle: WindowsNativeCall;
  getFileInformationByHandleEx: WindowsNativeCall;
  closeHandle: WindowsNativeCall;
  ntCreateFile: WindowsNativeCall;
}

const WIN32_FILE_READ_ATTRIBUTES = 0x00000080;
const WIN32_SYNCHRONIZE = 0x00100000;
const WIN32_FILE_SHARE_ALL = 0x00000007;
const WIN32_FILE_SHARE_READ_WRITE = 0x00000003;
const WIN32_FILE_OPEN = 0x00000001;
const WIN32_FILE_DIRECTORY_FILE = 0x00000001;
const WIN32_FILE_NON_DIRECTORY_FILE = 0x00000040;
const WIN32_FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020;
const WIN32_FILE_OPEN_REPARSE_POINT = 0x00200000;
const WIN32_FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
const WIN32_FILE_ATTRIBUTE_TAG_INFO_CLASS = 9;
const WIN32_FINAL_PATH_CAPACITY = 32_768;

function loadWindowsHandleApi(): WindowsHandleApi | null {
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const ffi = createRequire(filename)('koffi') as WindowsKoffiBinding;
    const currentProcess = ffi.load(null);
    const kernel32 = ffi.load('kernel32.dll');
    const ntdll = ffi.load('ntdll.dll');
    const unicodeString = ffi.struct({
      Length: 'uint16_t',
      MaximumLength: 'uint16_t',
      Buffer: 'str16',
    });
    const objectAttributes = ffi.struct({
      Length: 'uint32_t',
      RootDirectory: 'intptr_t',
      ObjectName: ffi.pointer(unicodeString),
      Attributes: 'uint32_t',
      SecurityDescriptor: 'void *',
      SecurityQualityOfService: 'void *',
    });
    return {
      objectAttributesSize: ffi.sizeof(objectAttributes),
      handleSize: ffi.sizeof('intptr_t'),
      getOsfhandle: currentProcess.func('intptr_t uv_get_osfhandle(int)'),
      getFinalPathNameByHandleW: kernel32.func(
        'uint32_t GetFinalPathNameByHandleW(intptr_t, void *, uint32_t, uint32_t)',
      ),
      getFileInformationByHandle: kernel32.func(
        'int GetFileInformationByHandle(intptr_t, void *)',
      ),
      getFileInformationByHandleEx: kernel32.func(
        'int GetFileInformationByHandleEx(intptr_t, int32_t, void *, uint32_t)',
      ),
      closeHandle: kernel32.func('int CloseHandle(intptr_t)'),
      ntCreateFile: ntdll.func('NtCreateFile', 'int32_t', [
        'void *',
        'uint32_t',
        ffi.pointer(objectAttributes),
        'void *',
        'void *',
        'uint32_t',
        'uint32_t',
        'uint32_t',
        'uint32_t',
        'void *',
        'uint32_t',
      ]),
    };
  } catch {
    return null;
  }
}

let windowsHandleApiLoader: () => WindowsHandleApi | null = loadWindowsHandleApi;
let cachedWindowsHandleApi: WindowsHandleApi | null | undefined;

function getWindowsHandleApi(): WindowsHandleApi | null {
  if (cachedWindowsHandleApi === undefined) {
    cachedWindowsHandleApi = windowsHandleApiLoader();
  }
  return cachedWindowsHandleApi;
}

export function setWindowsHandleLoaderForTest(
  loader: (() => WindowsHandleApi | null) | null,
): void {
  windowsHandleApiLoader = loader ?? loadWindowsHandleApi;
  cachedWindowsHandleApi = undefined;
}

function isInvalidWindowsHandle(handle: WindowsNativeHandle): boolean {
  const value = BigInt(handle);
  return value === 0n || value === -1n || value === 0xffffffffffffffffn;
}

function readWindowsHandle(buffer: Buffer, handleSize: number): bigint {
  return handleSize === 8 ? buffer.readBigInt64LE(0) : BigInt(buffer.readInt32LE(0));
}

function windowsHandlePathNative(api: WindowsHandleApi, fd: number): string | null {
  if (!Number.isInteger(fd) || fd < 0) return null;
  try {
    const handle = api.getOsfhandle(fd);
    if (isInvalidWindowsHandle(handle)) return null;
    const buffer = Buffer.alloc(WIN32_FINAL_PATH_CAPACITY * 2);
    const length = Number(
      api.getFinalPathNameByHandleW(handle, buffer, WIN32_FINAL_PATH_CAPACITY, 0),
    );
    if (length === 0 || length >= WIN32_FINAL_PATH_CAPACITY) return null;
    return normalizeWindowsHandlePath(buffer.toString('utf16le', 0, length * 2));
  } catch {
    return null;
  }
}

function openWindowsRelativeHandle(
  api: WindowsHandleApi,
  parent: WindowsNativeHandle,
  segment: string,
  directory: boolean,
): bigint | null {
  const byteLength = Buffer.byteLength(segment, 'utf16le');
  if (byteLength === 0 || byteLength + 2 > 0xffff) return null;
  const output = Buffer.alloc(api.handleSize);
  const ioStatus = Buffer.alloc(api.handleSize * 2);
  const attributes = {
    Length: api.objectAttributesSize,
    RootDirectory: parent,
    ObjectName: {
      Length: byteLength,
      MaximumLength: byteLength + 2,
      Buffer: segment,
    },
    Attributes: 0,
    SecurityDescriptor: null,
    SecurityQualityOfService: null,
  };
  const options =
    WIN32_FILE_SYNCHRONOUS_IO_NONALERT |
    WIN32_FILE_OPEN_REPARSE_POINT |
    (directory ? WIN32_FILE_DIRECTORY_FILE : WIN32_FILE_NON_DIRECTORY_FILE);
  const status = Number(
    api.ntCreateFile(
      output,
      WIN32_FILE_READ_ATTRIBUTES | WIN32_SYNCHRONIZE,
      attributes,
      ioStatus,
      null,
      0,
      directory ? WIN32_FILE_SHARE_READ_WRITE : WIN32_FILE_SHARE_ALL,
      WIN32_FILE_OPEN,
      options,
      null,
      0,
    ),
  );
  const opened = readWindowsHandle(output, api.handleSize);
  if (status < 0 || isInvalidWindowsHandle(opened)) {
    if (!isInvalidWindowsHandle(opened)) api.closeHandle(opened);
    return null;
  }
  const tag = Buffer.alloc(8);
  const hasTag = Number(
    api.getFileInformationByHandleEx(opened, WIN32_FILE_ATTRIBUTE_TAG_INFO_CLASS, tag, tag.length),
  );
  if (!hasTag || (tag.readUInt32LE(0) & WIN32_FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    api.closeHandle(opened);
    return null;
  }
  return opened;
}

function sameWindowsHandleFile(
  api: WindowsHandleApi,
  left: WindowsNativeHandle,
  right: WindowsNativeHandle,
): boolean {
  const leftInfo = Buffer.alloc(52);
  const rightInfo = Buffer.alloc(52);
  if (
    !Number(api.getFileInformationByHandle(left, leftInfo)) ||
    !Number(api.getFileInformationByHandle(right, rightInfo))
  ) {
    return false;
  }
  const leftIndexHigh = leftInfo.readUInt32LE(44);
  const leftIndexLow = leftInfo.readUInt32LE(48);
  const rightIndexHigh = rightInfo.readUInt32LE(44);
  const rightIndexLow = rightInfo.readUInt32LE(48);
  if ((leftIndexHigh === 0 && leftIndexLow === 0) || (rightIndexHigh === 0 && rightIndexLow === 0)) {
    return false;
  }
  return (
    leftInfo.readUInt32LE(28) === rightInfo.readUInt32LE(28) &&
    leftIndexHigh === rightIndexHigh &&
    leftIndexLow === rightIndexLow
  );
}

function windowsHandleContainmentNative(
  api: WindowsHandleApi,
  sourceFd: number,
  rootFd: number,
  segments: readonly string[],
): boolean {
  if (!Number.isInteger(sourceFd) || sourceFd < 0 || !Number.isInteger(rootFd) || rootFd < 0) {
    return false;
  }
  const opened: bigint[] = [];
  try {
    const root = api.getOsfhandle(rootFd);
    const source = api.getOsfhandle(sourceFd);
    if (isInvalidWindowsHandle(root) || isInvalidWindowsHandle(source)) return false;
    let parent: WindowsNativeHandle = root;
    for (let index = 0; index < segments.length; index += 1) {
      const next = openWindowsRelativeHandle(
        api,
        parent,
        segments[index]!,
        index < segments.length - 1,
      );
      if (next === null) return false;
      opened.push(next);
      parent = next;
    }
    return opened.length > 0 && sameWindowsHandleFile(api, opened[opened.length - 1]!, source);
  } catch {
    return false;
  } finally {
    for (let index = opened.length - 1; index >= 0; index -= 1) {
      try {
        api.closeHandle(opened[index]!);
      } catch {
      }
    }
  }
}

async function windowsHandlePath(fd: number): Promise<string | null> {
  const nativeApi = getWindowsHandleApi();
  if (nativeApi) {
    return windowsHandlePathNative(nativeApi, fd);
  }
  const powershell = windowsPowerShellPath();
  if (!powershell) return null;
  const output = await runHandlePathHelper(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_HANDLE_PATH_COMMAND],
    fd,
  );
  return output ? normalizeWindowsHandlePath(output.toString('utf8')) : null;
}

function decodeLsofFileName(raw: string): string {
  if (!raw.includes('\\')) return raw;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw.startsWith('\\x', i) && /^[0-9a-fA-F]{2}/.test(raw.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 4;
      continue;
    }
    const code = raw.charCodeAt(i);
    if (code > 255) {
      bytes.push(...Buffer.from(raw[i]!, 'utf8'));
    } else {
      bytes.push(code);
    }
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

async function darwinHandlePath(fd: number): Promise<string | null> {
  const output = await runHandlePathHelper(
    '/usr/sbin/lsof',
    ['-w', '-a', '-p', String(process.pid), '-d', String(fd), '-F0n'],
    'ignore',
    'ignore',
    { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
  );
  if (!output) return null;
  for (const rawField of output.toString('utf8').split('\0')) {
    const field = rawField.startsWith('\n') ? rawField.slice(1) : rawField;
    if (field.startsWith('n') && field.length > 1) {
      return decodeLsofFileName(field.slice(1));
    }
  }
  return null;
}

export async function attestedRealPath(
  fd: number,
  identity: { dev: string; ino: string },
): Promise<string> {
  const candidate =
    process.platform === 'linux'
      ? `/proc/self/fd/${fd}`
      : process.platform === 'darwin'
        ? await darwinHandlePath(fd)
        : process.platform === 'win32'
          ? await windowsHandlePath(fd)
          : null;
  return candidate ? (realPathIfInode(candidate, identity) ?? '') : '';
}

function validContainmentSegments(segments: readonly string[]): boolean {
  if (segments.length === 0) return false;
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      segment !== '.' &&
      segment !== '..' &&
      !segment.includes('\0') &&
      !segment.includes('/'),
  );
}

function sameOpenFile(leftFd: number, rightFd: number): boolean {
  try {
    const left = fs.fstatSync(leftFd, { bigint: true });
    const right = fs.fstatSync(rightFd, { bigint: true });
    if (!left.isFile() || !right.isFile() || left.ino === 0n || right.ino === 0n) return false;
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function linuxHandleContainment(
  sourceFd: number,
  rootFd: number,
  segments: readonly string[],
): boolean {
  if (!fs.constants.O_NOFOLLOW || !validContainmentSegments(segments)) return false;
  const opened: number[] = [];
  let parentFd = rootFd;
  try {
    for (let index = 0; index < segments.length; index += 1) {
      const directory = index < segments.length - 1;
      let flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
      if (fs.constants.O_NONBLOCK) flags |= fs.constants.O_NONBLOCK;
      if (directory && fs.constants.O_DIRECTORY) flags |= fs.constants.O_DIRECTORY;
      const fd = fs.openSync(`/proc/self/fd/${parentFd}/${segments[index]}`, flags);
      opened.push(fd);
      const stat = fs.fstatSync(fd, { bigint: true });
      if (directory) {
        if (!stat.isDirectory()) return false;
        parentFd = fd;
      } else if (!sameOpenFile(fd, sourceFd)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    for (const fd of opened.reverse()) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}

function validWindowsContainmentSegments(segments: readonly string[]): boolean {
  return (
    validContainmentSegments(segments) &&
    segments.every((segment) => !segment.includes('\\') && !segment.includes(':'))
  );
}

async function windowsHandleContainment(
  sourceFd: number,
  rootFd: number,
  segments: readonly string[],
): Promise<boolean> {
  if (!validWindowsContainmentSegments(segments)) {
    return false;
  }
  const nativeApi = getWindowsHandleApi();
  if (nativeApi) {
    return windowsHandleContainmentNative(nativeApi, sourceFd, rootFd, segments);
  }
  const powershell = windowsPowerShellPath();
  if (!powershell) return false;
  const encodedSegments = Buffer.from(JSON.stringify(segments), 'utf8').toString('base64');
  const output = await runHandlePathHelper(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      WINDOWS_HANDLE_CONTAINMENT_COMMAND,
    ],
    rootFd,
    sourceFd,
    { ...process.env, CINDY_HANDLE_SEGMENTS: encodedSegments },
  );
  return output?.toString('utf8') === '1';
}

async function darwinHandleContainment(
  sourceFd: number,
  rootFd: number,
  segments: readonly string[],
): Promise<boolean> {
  if (!validContainmentSegments(segments)) return false;
  const output = await runHandlePathHelper(
    '/usr/bin/perl',
    ['-e', DARWIN_HANDLE_CONTAINMENT_SCRIPT, '--', ...segments],
    rootFd,
    sourceFd,
    {},
  );
  return output?.toString('utf8') === '1';
}

export async function attestOpenFileWithinDirectory(
  sourceFd: number,
  rootFd: number,
  segments: readonly string[],
): Promise<boolean> {
  if (process.platform === 'linux') {
    return linuxHandleContainment(sourceFd, rootFd, segments);
  }
  if (process.platform === 'darwin') {
    return darwinHandleContainment(sourceFd, rootFd, segments);
  }
  if (process.platform === 'win32') {
    return windowsHandleContainment(sourceFd, rootFd, segments);
  }
  return false;
}

async function sendFileToTarget(
  target: SendTarget,
  absPath: string,
  displayName?: string,
  asDocument = false,
  assertCurrent?: () => void | Promise<void>,
  expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint },
): Promise<FeishuSendFileResult> {
  const c = ensureClient();

  let handle: FileHandle;
  try {
    handle = await openFile(absPath, 'r');
  } catch {
    return { ok: false, reason: 'NOT_FOUND' };
  }

  try {
    const stat = await handle.stat({ bigint: true });
    const identity = { dev: String(stat.dev), ino: String(stat.ino) };
    const realPath = await attestedRealPath(handle.fd, identity);
    if (expectedFileIdentity && (stat.dev !== expectedFileIdentity.dev || stat.ino !== expectedFileIdentity.ino ||
        fs.realpathSync(absPath) !== expectedFileIdentity.realPath)) return { ok: false, reason: 'FILE_ACCESS_DENIED' };
    await assertCurrent?.();
    ensureClient();
    let bytes: Buffer | undefined;
    if (target.kind === 'reply' && target.expectedThread) {
      if (!stat.size) return { ok: false, reason: 'EMPTY' };
      if (!stat.isFile() || stat.size > FEISHU_FILE_SIZE_LIMIT) return { ok: false, reason: 'TOO_LARGE' };
      bytes = Buffer.alloc(Number(stat.size));
      let read = 0;
      while (read < bytes.length) {
        const part = await handle.read(bytes, read, bytes.length - read, read);
        if (!part.bytesRead) return { ok: false, reason: 'UPLOAD_FAIL' };
        read += part.bytesRead;
      }
      await assertCurrent?.();
      ensureClient();
      const msgType = !asDocument && isFeishuImageExt(absPath) && bytes.length <= FEISHU_IMAGE_MAX_BYTES
        ? 'image' : !asDocument && inferFeishuFileType(absPath) === 'mp4' ? 'media' : 'file';
      target = { ...target, receiptContent: JSON.stringify([
        'attachment', displayName || path.basename(absPath), inferFeishuFileType(absPath),
        createHash('sha256').update(bytes).digest('hex'),
      ]) };
      const previous = await reconcileTopicReceipt(target, topicReceiptKeys(target, msgType, '', undefined), assertCurrent);
      await assertCurrent?.();
      ensureClient();
      if (previous) return { ok: true, messageId: previous.messageId };
    }
    const result = await sendFileSourceToTarget(
      c,
      target,
      {
        absPath,
        size: Number(stat.size),
        handle,
        createReadStream: () => bytes ?? handle.createReadStream({ autoClose: false }),
        ...(assertCurrent ? { assertCurrent } : {}),
      },
      displayName,
      undefined,
      asDocument,
    );
    if (result.ok) {
      result.uploadedSource = {
        realPath,
        ...identity,
        ancestors: [],
      };
    }
    return result;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function sendFileSourceToTarget(
  c: Lark.Client,
  target: SendTarget,
  source: OutboundFileSource,
  displayName?: string,
  uuid?: string,
  asDocument = false,
): Promise<FeishuSendFileResult> {
  const log = getLog();
  const baseName = path.basename(source.absPath);
  const showName = displayName?.length ? displayName : baseName;

  if (source.size === 0) return { ok: false, reason: 'EMPTY' };
  if (source.size > FEISHU_FILE_SIZE_LIMIT) return { ok: false, reason: 'TOO_LARGE' };

  if (!asDocument && isFeishuImageExt(source.absPath) && source.size <= FEISHU_IMAGE_MAX_BYTES) {
    return sendImageMessage(c, target, source.createReadStream, uuid, source.assertCurrent);
  }

  let fileKey: string;
  const fileType = inferFeishuFileType(source.absPath);
  const msgType = !asDocument && fileType === 'mp4' ? 'media' : 'file';
  try {
    const file = source.createReadStream();
    let duration: number | undefined;
    if (msgType === 'media') {
      const metadata = Buffer.isBuffer(file) ? mp4Metadata(file)
        : source.handle ? await readMovieMetadata(source.handle, source.size) : undefined;
      duration = metadata?.durationMs;
      await source.assertCurrent?.();
    }
    const res = await c.im.file.create({
      data: {
        file_type: fileType,
        file_name: mediaDisplayName(source.absPath, showName),
        ...(duration ? { duration } : {}),
        file,
      },
    });
    const key = (res as { file_key?: string } | null)?.file_key;
    if (!key) return { ok: false, reason: 'UPLOAD_FAIL' };
    fileKey = key;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/outbound] sendFile UPLOAD_FAIL: ${msg}`);
    return { ok: false, reason: 'UPLOAD_FAIL' };
  }

  try {
    const content = JSON.stringify({ file_key: fileKey });
    const res = await createMessage(target, msgType, content, uuid, source.assertCurrent);
    return {
      ok: true,
      messageId: res.messageId,
      reusableMessage: { msgType, content },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/outbound] sendFile SEND_FAIL: ${msg}`);
    const rejected = rejectedMessagePost(err);
    return { ok: false, reason: err instanceof UnsentMessageReceipt ? 'UPLOAD_FAIL' : rejected ? `SEND_REJECTED:${rejected.code}` : 'SEND_FAIL', ...(err instanceof UnverifiedMessageReceipt ? { messageId: err.messageId } : {}) };
  }
}

export async function uploadImage(absPath: string): Promise<string | { asFile: true } | null> {
  const log = getLog();
  try {
    if (!fs.existsSync(absPath)) {
      log.warn(`[feishu/outbound] uploadImage NOT_FOUND ${absPath}`);
      return null;
    }
    const stat = fs.statSync(absPath);
    if (stat.isFile() && isFeishuImageExt(absPath) && stat.size > FEISHU_IMAGE_MAX_BYTES && stat.size <= FEISHU_FILE_SIZE_LIMIT) {
      return { asFile: true };
    }
    if (stat.size === 0 || stat.size > FEISHU_IMAGE_MAX_BYTES) {
      log.warn(`[feishu/outbound] uploadImage size ineligible ${stat.size} for ${absPath}`);
      return null;
    }
    const res = await ensureClient().im.v1.image.create({
      data: {
        image_type: 'message',
        image: fs.createReadStream(absPath),
      },
    });
    const key = (res as { image_key?: string }).image_key;
    return key ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] uploadImage failed: ${msg}`);
    return null;
  }
}

export interface ResolvedReplyMessage {
  replyContext: NonNullable<IMMessageEvent['replyContext']>;
  attachments?: AttachmentRef[];
}

function renderReplyMessageText(
  parsed: ReturnType<typeof parseIncoming>,
): string {
  const parts: string[] = [];
  if (parsed.text) parts.push(parsed.text);
  for (const attachment of parsed.attachments) {
    parts.push(attachment.kind === 'image' ? '[图片]' : `[文件: ${attachment.fileName}]`);
  }
  for (const unsupported of parsed.unsupported) parts.push(`[${unsupported.label}]`);
  return parts.join('\n').trim();
}

function replaceFetchedMentions(
  text: string,
  mentions: Array<{ key: string; name?: unknown }> | undefined,
): string {
  let out = text;
  for (const mention of mentions ?? []) {
    if (!mention.key) continue;
    const rawName = typeof mention.name === 'string' ? mention.name : '';
    const name = rawName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 64);
    out = out.split(mention.key).join(`@${name || 'user'}`);
  }
  return out;
}

type FeishuMessageItem = {
  message_id?: string;
  upper_message_id?: string;
  chat_id?: string;
  thread_id?: string;
  deleted?: boolean;
  msg_type?: string;
  create_time?: string;
  body?: { content?: string };
  sender?: { sender_name?: string; sender_type?: string };
  mentions?: Array<{ key: string; name?: unknown }>;
};

async function fetchNestedMergeForwardChildren(
  items: FeishuMessageItem[],
  parentId: string,
  readBudget: { remaining: number },
  fetchItems: (id: string) => Promise<FeishuMessageItem[]>,
): Promise<FeishuMessageItem[]> {
  if (readBudget.remaining <= 0) return [];
  try {
    readBudget.remaining--;
    const extra = await fetchItems(parentId);
    for (const child of extra) {
      if (!items.some((known) => known.message_id === child.message_id)) items.push(child);
    }
    return items.filter((child) => child.upper_message_id === parentId);
  } catch {
    return [];
  }
}

export async function resolveReplyMessage(
  messageId: string,
  expectedChatId: string,
  isCurrent?: () => boolean,
): Promise<ResolvedReplyMessage | null> {
  const c = S().client;
  if (!c) return null;
  return resolveReplyWithClient(c, messageId, expectedChatId, { remaining: 21, isCurrent });
}

export async function resolveTopicVideo(
  messageId: string,
  chatId: string,
  threadId: string,
): Promise<ResolvedReplyMessage | null> {
  const { client, accountEpoch } = S();
  if (!client || !isFeishuMessageId(messageId) || !isFeishuTopicId(threadId)) return null;
  const reply = await resolveReplyWithClient(client, messageId, chatId, { remaining: 1 }, threadId);
  if (S().accountEpoch !== accountEpoch || S().client !== client) return null;
  return reply;
}

async function resolveReplyWithClient(
  c: Lark.Client,
  messageId: string,
  expectedChatId: string,
  readBudget: { remaining: number; isCurrent?: () => boolean },
  videoThreadId?: string,
): Promise<ResolvedReplyMessage | null> {
  const log = getLog();
  try {
    if (readBudget.remaining <= 0) return null;
    readBudget.remaining--;
    const res = await c.im.v1.message.get({
      params: { user_id_type: 'open_id', with_sender_name: true },
      path: { message_id: messageId },
    });
    const rejected = feishuBusinessRejectReason(res);
    if (rejected) {
      log.warn(`[feishu/outbound] reply context fetch rejected: ${rejected}`);
      return null;
    }
    const items: FeishuMessageItem[] = [...(res.data?.items ?? [])];
    const root = items.find((item) => item.message_id === messageId);
    if (!root || !root.message_id || root.deleted || root.chat_id !== expectedChatId) return null;
    if (videoThreadId && (root.thread_id !== videoThreadId ||
      (root.msg_type !== 'media' && root.msg_type !== 'file'))) return null;
    const rootMessageId = root.message_id;
    const authorOf = (item: FeishuMessageItem): string =>
      (item.sender?.sender_name || (item.sender?.sender_type === 'app' ? 'bot' : 'user'))
        .replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 64);
    const attachments: AttachmentRef[] = [];
    const visited = new Set<string>();
    const render = async (item: FeishuMessageItem): Promise<string> => {
      if (readBudget.isCurrent?.() === false || !item.message_id || item.deleted || visited.has(item.message_id)) return '';
      visited.add(item.message_id);
      if (item.msg_type === 'merge_forward') {
        let children = items.filter((child) => child.upper_message_id === item.message_id);
        if (!children.length && item !== root) {
          children = await fetchNestedMergeForwardChildren(items, item.message_id, readBudget, async (id) => {
            const nested = await c.im.v1.message.get({
              params: { user_id_type: 'open_id', with_sender_name: true },
              path: { message_id: id },
            });
            return feishuBusinessRejectReason(nested) ? [] : (nested.data?.items ?? []);
          });
        }
        const lines: string[] = [];
        for (const child of children) {
          const text = await render(child);
          if (text) lines.push(`[${authorOf(child)}] ${text}`);
        }
        return lines.length ? `[合并转发消息]\n${lines.join('\n')}`
          : readBudget.remaining <= 0 ? '[合并转发消息：读取预算已用完]' : '[合并转发消息：未能读取子消息]';
      }
      const parsed = parseIncoming(item.msg_type ?? '', item.body?.content ?? '');
      attachments.push(...parsed.attachments.map((ref) => ({ ...ref, messageId: rootMessageId })));
      return replaceFetchedMentions(renderReplyMessageText(parsed), item.mentions);
    };
    const text = await render(root);
    if (videoThreadId) {
      const ref = attachments[0];
      if (ref?.kind !== 'file' || (!ref.video && !audioVideoMimeOf(undefined, ref.fileName)?.startsWith('video/'))) return null;
      ref.video = true;
    }
    if (!text) return null;
    return {
      replyContext: {
        messageId: rootMessageId,
        ...(root.create_time ? { sentAt: Number(root.create_time) } : {}),
        author: authorOf(root),
        text,
        ...(root.sender?.sender_type === 'app' ? { isBot: true } : {}),
      },
      ...(attachments.length ? { attachments } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] reply context fetch failed (degraded): ${msg}`);
    return null;
  }
}

export interface RecentChatMessage {
  messageId: string;
  threadId: string;
  senderName: string;
  senderOpenId: string;
  senderIsBot: boolean;
  text: string;
  attachments: AttachmentRef[];
  createTimeMs: number;
}

export interface ChatHistoryPage {
  messages: RecentChatMessage[];
  nextPageToken: string | null;
}

export async function fetchChatHistoryPage(args: {
  chatId: string;
  threadId?: string;
  pageToken?: string;
  pageSize?: number;
  excludeMessageId?: string;
  mergeForwardReadBudget?: { remaining: number };
}): Promise<ChatHistoryPage> {
  const c = S().client;
  if (!c) throw new Error('feishu client not bound');
  const res = await c.im.v1.message.list({
    params: {
      container_id_type: args.threadId ? 'thread' : 'chat',
      container_id: args.threadId ?? args.chatId,
      sort_type: 'ByCreateTimeDesc',
      page_size: Math.min(Math.max(args.pageSize ?? 50, 1), 50),
      with_sender_name: true,
      ...(args.pageToken ? { page_token: args.pageToken } : {}),
    },
  });
  if (res.code !== 0) {
    throw new Error(`im.message.list failed: code=${res.code} msg=${res.msg ?? 'unknown'}`);
  }
  const items = res.data?.items ?? [];
  const out: RecentChatMessage[] = [];
  const readBudget = args.mergeForwardReadBudget ?? { remaining: 20 };
  for (const item of items) {
    if (!item.message_id || item.deleted) continue;
    if (item.message_id === args.excludeMessageId || (item.thread_id ?? '') !== (args.threadId ?? '')) continue;
    const msgType = item.msg_type ?? '';
    const rawContent = item.body?.content ?? '';
    let text = '';
    let attachments: AttachmentRef[] = [];
    if (msgType === 'merge_forward') {
      const exhausted = readBudget.remaining <= 0;
      const resolved = exhausted ? null : await resolveReplyWithClient(c, item.message_id, args.chatId, readBudget);
      text = resolved?.replyContext.text ?? (exhausted ? '[合并转发消息：读取预算已用完]' : '[合并转发消息：读取失败]');
      attachments = resolved?.attachments ?? [];
    } else if (
      msgType === 'text' ||
      msgType === 'post' ||
      msgType === 'image' ||
      msgType === 'file' ||
      msgType === 'media' ||
      msgType === 'interactive' ||
      msgType === 'card'
    ) {
      const parsed = parseIncoming(msgType, rawContent);
      text = parsed.text;
      attachments = parsed.attachments;
    } else {
      continue;
    }
    if (!text && attachments.length === 0) continue;
    out.push({
      messageId: item.message_id,
      threadId: item.thread_id ?? '',
      senderName: item.sender?.sender_name ?? '',
      senderOpenId: item.sender?.id_type === 'open_id' ? (item.sender?.id ?? '') : '',
      senderIsBot: item.sender?.sender_type === 'app',
      text,
      attachments,
      createTimeMs: Number(item.create_time ?? 0),
    });
  }
  out.reverse();
  const hasMore = res.data?.has_more === true;
  const nextToken = res.data?.page_token;
  return {
    messages: out,
    nextPageToken: hasMore && nextToken ? nextToken : null,
  };
}

export async function getChatName(chatId: string): Promise<string | null> {
  const log = getLog();
  const c = S().client;
  if (!c) return null;
  try {
    const res = await c.im.v1.chat.get({ path: { chat_id: chatId } });
    if (res.code !== 0) {
      log.warn(`[feishu/outbound] chat.get failed: code=${res.code} msg=${res.msg ?? 'unknown'}`);
      return null;
    }
    return res.data?.name ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[feishu/outbound] chat.get failed: ${msg}`);
    return null;
  }
}


export class FeishuApiError extends Error {
  readonly code: number | undefined;
  readonly httpStatus: number | undefined;
  readonly apiMsg: string;
  readonly missingPermissions: readonly string[];
  permissionApp?: Pick<BotCredentials, 'service' | 'appId'>;
  constructor(args: { code?: number; httpStatus?: number; msg: string; missingPermissions?: readonly string[] }) {
    super(`feishu api ${args.httpStatus ?? ''} code=${args.code ?? '?'} ${args.msg}`.replace(/\s+/g, ' ').trim());
    this.name = 'FeishuApiError';
    this.code = args.code;
    this.httpStatus = args.httpStatus;
    this.apiMsg = args.msg;
    this.missingPermissions = args.code === 99991672 ? args.missingPermissions ?? [] : [];
  }
}

function toFeishuApiError(err: unknown): FeishuApiError {
  if (err instanceof FeishuApiError) return err;
  const r = (err as { response?: { status?: number; data?: { code?: number; msg?: string } } })?.response;
  if (r && (typeof r.status === 'number' || r.data)) {
    return new FeishuApiError({
      code: typeof r.data?.code === 'number' ? r.data.code : undefined,
      missingPermissions: missingFeishuPermissions(r.data),
      httpStatus: typeof r.status === 'number' ? r.status : undefined,
      msg: r.data?.code === 99991672 ? 'Feishu permission denied' : r.data?.msg ?? (err instanceof Error ? err.message : String(err)),
    });
  }
  return new FeishuApiError({ msg: err instanceof Error ? err.message : String(err) });
}

const BINARY_CALL_API_ERROR =
  'Binary or corrupted media response is not supported by call_api; use cindy_group_history.get_images or dedicated media tools instead.';

// eslint-disable-next-line no-control-regex
const BINARY_MEDIA_TEXT_RE = /[\uFFFD\x00-\x08\x0E-\x1F]/;

function rejectBinaryApiResponse(res: unknown): Record<string, unknown> {
  if (res === null || res === undefined || res === '') return {};
  if (Buffer.isBuffer(res) || ArrayBuffer.isView(res) || res instanceof ArrayBuffer) {
    throw new FeishuApiError({ httpStatus: 200, msg: BINARY_CALL_API_ERROR });
  }
  if (typeof res === 'string' && BINARY_MEDIA_TEXT_RE.test(res)) {
    throw new FeishuApiError({ httpStatus: 200, msg: BINARY_CALL_API_ERROR });
  }
  return res as Record<string, unknown>;
}

function unwrapApiResponse<T extends { code?: number; msg?: string }>(res: T): T {
  if (typeof res?.code === 'number' && res.code !== 0) {
    throw new FeishuApiError({ code: res.code, httpStatus: 200, msg: res.code === 99991672 ? 'Feishu permission denied' : res.msg ?? 'rejected',
      missingPermissions: missingFeishuPermissions(res) });
  }
  return res;
}

export type FeishuApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function callApi(args: {
  method: FeishuApiMethod;
  path: string;
  params?: Record<string, unknown>;
  data?: unknown;
}): Promise<Record<string, unknown>> {
  const c = ensureClient();
  const url = args.path.startsWith('/') ? args.path.slice(1) : args.path;
  try {
    const res = await c.request<unknown>({
      method: args.method,
      url,
      ...(args.params ? { params: args.params } : {}),
      ...(args.data !== undefined ? { data: args.data } : {}),
    });
    const checked = rejectBinaryApiResponse(res);
    return unwrapApiResponse(checked as { code?: number; msg?: string }) as Record<string, unknown>;
  } catch (err) {
    const failure = toFeishuApiError(err);
    const creds = S().creds;
    if (failure.missingPermissions.length && S().client === c && creds) {
      failure.permissionApp = { service: creds.service, appId: creds.appId };
    }
    throw failure;
  }
}

export async function getChatInfo(chatId: string): Promise<Record<string, unknown>> {
  const res = await callApi({ method: 'GET', path: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}` });
  return (res.data as Record<string, unknown> | undefined) ?? {};
}

export interface FeishuChatMembersPage {
  items: Array<{ memberId: string; name: string }>;
  memberTotal: number | null;
  nextPageToken: string | null;
}

export async function listChatMembers(
  chatId: string,
  opts?: { pageToken?: string; pageSize?: number },
): Promise<FeishuChatMembersPage> {
  const res = await callApi({
    method: 'GET',
    path: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`,
    params: {
      member_id_type: 'open_id',
      page_size: String(Math.min(Math.max(opts?.pageSize ?? 100, 1), 100)),
      ...(opts?.pageToken ? { page_token: opts.pageToken } : {}),
    },
  });
  const data = (res.data ?? {}) as {
    items?: Array<{ member_id?: string; name?: string }>;
    member_total?: number;
    has_more?: boolean;
    page_token?: string;
  };
  return {
    items: (data.items ?? [])
      .filter((m) => typeof m.member_id === 'string')
      .map((m) => ({ memberId: m.member_id as string, name: m.name ?? '' })),
    memberTotal: typeof data.member_total === 'number' ? data.member_total : null,
    nextPageToken: data.has_more && data.page_token ? data.page_token : null,
  };
}

export async function getMessage(messageId: string): Promise<Record<string, unknown> | null> {
  const res = await callApi({ method: 'GET', path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}` });
  const items = (res.data as { items?: Array<Record<string, unknown>> } | undefined)?.items;
  return items?.find((item) => item.message_id === messageId) ?? items?.[0] ?? null;
}

export async function resolveHistoryMessageAttachments(
  messageId: string,
  expectedChatId: string,
  expectedThreadId: string,
  opts?: {
    filter?: (ref: AttachmentRef) => boolean;
    maxCount?: number;
  },
): Promise<AttachmentRef[]> {
  const match = opts?.filter ?? (() => true);
  const maxCount = opts?.maxCount ?? Infinity;
  if (maxCount <= 0) return [];
  const epoch = S().accountEpoch;
  const res = await callApi({ method: 'GET', path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}` });
  if (S().accountEpoch !== epoch) return [];
  const rawItems = (res.data as { items?: Array<Record<string, unknown>> } | undefined)?.items ?? [];
  const items: FeishuMessageItem[] = [...(rawItems as FeishuMessageItem[])];
  const root =
    items.find((item) => item.message_id === messageId) ??
    (items[0] && items[0].message_id === undefined ? items[0] : undefined);
  if (
    !root ||
    root.deleted === true ||
    root.chat_id !== expectedChatId ||
    (root.thread_id ?? '') !== expectedThreadId
  ) {
    return [];
  }
  const rootMessageId = typeof root.message_id === 'string' && root.message_id ? root.message_id : messageId;
  if (root.msg_type !== 'merge_forward') {
    const content = root.body?.content;
    if (typeof root.msg_type !== 'string' || typeof content !== 'string') return [];
    const matched: AttachmentRef[] = [];
    for (const ref of parseIncoming(root.msg_type, content).attachments) {
      if (matched.length >= maxCount) break;
      if (!match(ref)) continue;
      matched.push({ ...ref, messageId: rootMessageId });
    }
    return matched;
  }
  const readBudget = { remaining: 20 };
  const attachments: AttachmentRef[] = [];
  const visited = new Set<string>();
  const collect = async (item: FeishuMessageItem): Promise<void> => {
    const itemId = item.message_id ?? (item === root ? rootMessageId : undefined);
    if (attachments.length >= maxCount || !itemId || item.deleted || visited.has(itemId) || S().accountEpoch !== epoch) return;
    visited.add(itemId);
    if (item.msg_type === 'merge_forward') {
      let children = items.filter((child) => child.upper_message_id === itemId);
      if (!children.length && item !== root && attachments.length < maxCount && S().accountEpoch === epoch) {
        children = await fetchNestedMergeForwardChildren(items, itemId, readBudget, async (id) => {
          if (attachments.length >= maxCount || S().accountEpoch !== epoch) return [];
          const nested = await callApi({
            method: 'GET',
            path: `/open-apis/im/v1/messages/${encodeURIComponent(id)}`,
          });
          return S().accountEpoch === epoch
            ? (((nested.data as { items?: Array<Record<string, unknown>> } | undefined)?.items ??
                []) as FeishuMessageItem[])
            : [];
        });
      }
      for (const child of children) {
        if (attachments.length >= maxCount) break;
        await collect(child);
      }
      return;
    }
    const content = item.body?.content;
    if (typeof item.msg_type !== 'string' || typeof content !== 'string') return;
    const parsed = parseIncoming(item.msg_type, content);
    for (const ref of parsed.attachments) {
      if (attachments.length >= maxCount) break;
      if (!match(ref)) continue;
      attachments.push({ ...ref, messageId: rootMessageId });
    }
  };
  await collect(root);
  return S().accountEpoch === epoch ? attachments : [];
}

export async function pinMessage(messageId: string): Promise<void> {
  await callApi({ method: 'POST', path: '/open-apis/im/v1/pins', data: { message_id: messageId } });
}

export async function unpinMessage(messageId: string): Promise<void> {
  await callApi({ method: 'DELETE', path: `/open-apis/im/v1/pins/${encodeURIComponent(messageId)}` });
}

export async function addReactionStrict(messageId: string, emojiType: string): Promise<string> {
  const res = await callApi({
    method: 'POST',
    path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
    data: { reaction_type: { emoji_type: emojiType } },
  });
  const data = (res.data ?? {}) as { reaction_id?: string };
  if (typeof data.reaction_id !== 'string' || !data.reaction_id) {
    throw new FeishuApiError({ msg: 'missing reaction_id in response' });
  }
  return data.reaction_id;
}

export async function recallMessage(messageId: string): Promise<void> {
  await callApi({ method: 'DELETE', path: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}` });
}

export async function replyMarkdownText(
  replyToMessageId: string,
  markdown: string,
): Promise<{ messageId: string }> {
  return createMessage(
    { kind: 'reply', messageId: replyToMessageId },
    'interactive',
    JSON.stringify(buildMarkdownCardV2(markdown)),
  );
}

async function sendImageMessage(
  c: Lark.Client,
  target: SendTarget,
  createReadStream: () => fs.ReadStream | Buffer,
  uuid?: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<FeishuSendFileResult> {
  const log = getLog();
  let posting = false;
  try {
    const upRes = await c.im.v1.image.create({
      data: {
        image_type: 'message',
        image: createReadStream(),
      },
    });
    const imageKey = (upRes as { image_key?: string }).image_key;
    if (!imageKey) return { ok: false, reason: 'UPLOAD_FAIL' };

    const content = JSON.stringify({ image_key: imageKey });
    posting = true;
    const res = await createMessage(target, 'image', content, uuid, assertCurrent);
    return {
      ok: true,
      messageId: res.messageId,
      reusableMessage: { msgType: 'image', content },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`[feishu/outbound] sendImageMessage failed: ${msg}`);
    const rejected = rejectedMessagePost(err);
    return { ok: false, reason: err instanceof UnsentMessageReceipt ? 'UPLOAD_FAIL' : rejected ? `SEND_REJECTED:${rejected.code}` : posting ? 'SEND_FAIL' : 'UPLOAD_FAIL', ...(err instanceof UnverifiedMessageReceipt ? { messageId: err.messageId } : {}) };
  }
}
