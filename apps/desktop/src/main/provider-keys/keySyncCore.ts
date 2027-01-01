import type {
  ProviderKeySyncAction,
  ProviderKeySyncEntryState,
  ProviderKeySyncJoin,
  ProviderKeySyncJoinFailure,
  ProviderKeySyncView,
} from '../../shared/providerKeySyncView.js';
import { AccountPreferenceError, type AccountPreferences } from '../account-preferences/accountPreferencesCore.js';
import {
  createKeySyncNonce,
  createKeySyncVault,
  isNewerKeyStamp,
  keySyncApprovalCode,
  keySyncCommit,
  keySyncDocValue,
  keySyncVaultValue,
  KeySyncError,
  matchesKeySyncCommit,
  openKeySyncBox,
  parseKeySyncDoc,
  parseKeySyncHelloReply,
  parseKeySyncItems,
  parseKeySyncRequest,
  parseKeySyncVault,
  parseKeyStamps,
  parsePeers,
  PROVIDER_KEY_SYNC_KEY,
  PROVIDER_KEY_SYNC_PULL_BATCH,
  sealKeySyncBox,
  type KeySyncDoc,
  type KeySyncEntryState,
  type KeySyncItem,
  type KeySyncPeer,
  type KeySyncRequest,
  type KeySyncVault,
  type KeyStamp,
} from './keySyncDoc.js';
import { keySyncDigest, type KeySyncLocal } from './keySyncLocal.js';

export const KEY_SYNC_DEBOUNCE_MS = 1_000;
export const KEY_SYNC_RETRY_MS = 5_000;
export const KEY_SYNC_MAX_RETRY_MS = 10 * 60_000;
export const KEY_SYNC_APPROVAL_MS = 2 * 60_000;
export const KEY_SYNC_HELLO_MS = 30_000;
export const KEY_SYNC_TICKET_MS = 2 * 60_000;
const MAX_ROUNDS = 5;
const MAX_REPLY_CHARS = 900_000;

export interface KeySyncVaultStorage {
  available(): boolean;
  load(account: string): Promise<unknown>;
  save(account: string, value: unknown): Promise<void>;
}

export interface KeySyncPorts {
  preferences: AccountPreferences;
  vault: KeySyncVaultStorage;
  local: KeySyncLocal;
  running(): boolean;
  account(): string | null;
  deviceId(): string | null;
  isOnline(deviceId: string): boolean;
  canBeAsked(): boolean;
  invoke(deviceId: string, request: KeySyncRequest): Promise<unknown>;
  wanted(entryKey: string): 'yes' | 'chosen' | 'no' | 'unknown';
  newId(): string;
  now(): number;
  onChanged(): void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface KeySync {
  start(): void;
  stop(): void;
  changed(): void;
  resumed(): void;
  peerOnline(): void;
  notifyPreferenceChanged(key: string): void;
  view(): ProviderKeySyncView;
  canReceive(entryKey: string, deviceId: string): boolean;
  act(action: ProviderKeySyncAction, assertCurrent?: () => void): Promise<void>;
  serve(raw: unknown, peer: string): Promise<unknown>;
  sync(): Promise<void>;
}

interface Approval {
  id: string;
  peer: string;
  publicKey: string;
  commit: string;
  nonce: string;
  expiresAt: number;
  code?: string;
  settle?: (allow: boolean) => void;
}

interface Join {
  view: ProviderKeySyncJoin;
  source?: { deviceId: string; publicKey: string };
  vault?: KeySyncVault;
  peers?: Map<string, KeySyncPeer>;
}

interface Ticket {
  id: string;
  entries: Set<string>;
  expiresAt: number;
}

type BoxRequest = Extract<KeySyncRequest, { box: string }>;
type Outcome = 'done' | 'again' | 'later' | 'failed';

export function keySyncErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^KEY_SYNC_[A-Z_]{1,40}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  return /\bKEY_SYNC_[A-Z_]{1,40}\b/.exec(message)?.[0] ?? (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN');
}

const JOIN_FAILURES: Record<string, ProviderKeySyncJoinFailure> = {
  KEY_SYNC_DECLINED: 'declined',
  KEY_SYNC_INVALID: 'outdated',
  REMOTE_DISABLED: 'remote-off',
  CHANNEL_NOT_ALLOWED: 'outdated',
  UNSUPPORTED_CAPABILITY: 'outdated',
};

const NOT_OFFERED = new Set(['REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED', 'UNSUPPORTED_CAPABILITY', 'KEY_SYNC_INVALID']);

export function createKeySync(ports: KeySyncPorts): KeySync {
  let started = false;
  let epoch = 0;
  let account: string | null = null;
  let doc: KeySyncDoc | null = null;
  let vault: KeySyncVault | null = null;
  let vaultRead = false;
  let vaultUnread = false;
  let notified: string | null = null;
  let behind = true;
  let waiting = new Set<string>();
  let requested = new Set<string>();
  let refused = false;
  let given = new Map<string, KeySyncItem>();
  let tickets = new Map<string, Ticket>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDue = 0;
  let running: Promise<void> | null = null;
  let again = false;
  let failures = 0;
  let lastFailure: string | null = null;
  let join: Join | null = null;
  let approval: Approval | null = null;
  let vaultQueue: Promise<unknown> = Promise.resolve();

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function viewValue(): ProviderKeySyncView {
    return {
      known: doc !== null,
      enabled: doc?.on === true,
      secure: ports.vault.available(),
      approved: approvedHere(),
      members: [...(doc?.members ?? [])].filter(([, member]) => member.on).map(([deviceId]) => deviceId),
      entries: entryStates(),
      ...(join ? { join: join.view } : {}),
      ...(approval?.code ? { asking: { id: approval.id, deviceId: approval.peer, code: approval.code } } : {}),
    };
  }

  function notify(force = false): void {
    const signature = JSON.stringify([viewValue(), doc ? keySyncDocValue(doc) : null]);
    if (!force && signature === notified) return;
    notified = signature;
    ports.onChanged();
  }

  function adopt(): boolean {
    const next = started && ports.running() ? ports.account() : null;
    if (next === account) return account !== null;
    epoch += 1;
    account = next;
    doc = null;
    vault = null;
    vaultRead = false;
    vaultUnread = false;
    behind = true;
    waiting = new Set();
    requested = new Set();
    refused = false;
    given = new Map();
    tickets = new Map();
    running = null;
    again = false;
    failures = 0;
    lastFailure = null;
    join = null;
    approval?.settle?.(false);
    approval = null;
    clearTimer();
    if (account !== null) schedule(0);
    notify(true);
    return account !== null;
  }

  function current(at: number): boolean {
    adopt();
    return at === epoch;
  }

  function assertCurrent(at: number): void {
    if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
  }

  function schedule(delay: number): void {
    const due = performance.now() + delay;
    if (timer && timerDue <= due) return;
    clearTimer();
    const at = epoch;
    timerDue = due;
    timer = setTimeout(() => {
      timer = null;
      if (current(at)) void run();
    }, delay);
  }

  function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    clearTimer();
    const at = epoch;
    const task = (async () => {
      let outcome: Outcome = 'again';
      for (let round = 0; round < MAX_ROUNDS && (outcome === 'again' || again); round += 1) {
        again = false;
        outcome = await runOnce(at).catch((error: unknown): Outcome => {
          if (at !== epoch) return 'done';
          const code = keySyncErrorCode(error);
          if (code !== lastFailure) ports.log.warn('provider key sync failed', { code });
          lastFailure = code;
          return 'failed';
        });
        if (!current(at)) return;
        if (outcome !== 'done') behind = true;
        notify();
        if (outcome === 'failed' || (outcome === 'later' && !again)) break;
      }
      if (outcome === 'done' && !again) {
        failures = 0;
        lastFailure = null;
        return;
      }
      failures += 1;
      schedule(Math.min(KEY_SYNC_MAX_RETRY_MS, KEY_SYNC_RETRY_MS * 2 ** Math.min(failures - 1, 8)));
    })().finally(() => {
      if (running === task) running = null;
    });
    running = task;
    return task;
  }

  async function readDoc(at: number): Promise<KeySyncDoc> {
    const row = await ports.preferences.read(PROVIDER_KEY_SYNC_KEY, () => assertCurrent(at));
    assertCurrent(at);
    const parsed = parseKeySyncDoc(row.value);
    if (parsed.status !== 'ok') throw new KeySyncError('KEY_SYNC_NEWER_VERSION');
    doc = parsed.value;
    return doc;
  }

  async function changeDoc(at: number, change: (current: KeySyncDoc) => boolean, assertAllowed?: () => void): Promise<void> {
    let latest: KeySyncDoc | null = null;
    await ports.preferences.update(PROVIDER_KEY_SYNC_KEY, (raw) => {
      const parsed = parseKeySyncDoc(raw);
      if (parsed.status !== 'ok') throw new KeySyncError('KEY_SYNC_NEWER_VERSION');
      latest = parsed.value;
      return change(latest) ? keySyncDocValue(latest) : undefined;
    }, () => {
      assertCurrent(at);
      assertAllowed?.();
    });
    assertCurrent(at);
    if (latest) doc = latest;
    notify();
  }

  async function readVault(at: number): Promise<KeySyncVault | null> {
    if (vaultRead) return vault;
    if (!ports.vault.available()) return null;
    let loaded: KeySyncVault | null;
    try {
      loaded = parseKeySyncVault(await ports.vault.load(account!));
    } catch {
      assertCurrent(at);
      if (!vaultUnread) ports.log.warn('provider key sync identity could not be read');
      vaultUnread = true;
      return null;
    }
    assertCurrent(at);
    if (!vaultRead) {
      vault = loaded;
      vaultRead = true;
    }
    return vault;
  }

  function changeVault(at: number, change: (current: KeySyncVault | null) => KeySyncVault | null, mayReplaceUnreadable = false): Promise<void> {
    const task = vaultQueue.catch(() => undefined).then(async () => {
      assertCurrent(at);
      const before = await readVault(at);
      const next = change(before ? { ...before, peers: new Map(before.peers), entries: new Map(before.entries) } : null);
      if (!next) return;
      if (!before && vaultUnread && !vaultRead && !mayReplaceUnreadable) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
      await ports.vault.save(account!, keySyncVaultValue(next));
      assertCurrent(at);
      vault = next;
      vaultRead = true;
    });
    vaultQueue = task;
    return task;
  }

  const othersOn = (value: KeySyncDoc, self: string) => [...value.members].some(([deviceId, member]) => deviceId !== self && member.on);
  const memberOn = (deviceId: string) => doc?.members.get(deviceId)?.on === true;
  const approvedHere = () => {
    const self = ports.deviceId();
    return doc?.on === true && vault !== null && self !== null && memberOn(self);
  };

  function trustedPeers(): string[] {
    const self = ports.deviceId();
    return [...(vault?.peers.keys() ?? [])].filter((deviceId) => deviceId !== self && memberOn(deviceId) && ports.isOnline(deviceId));
  }

  function sharedPeers(self: string): Record<string, KeySyncPeer> {
    const peers: Record<string, KeySyncPeer> = {};
    for (const [deviceId, peer] of vault!.peers) if (memberOn(deviceId)) peers[deviceId] = peer;
    peers[self] = { publicKey: vault!.publicKey, at: doc!.members.get(self)!.at };
    return peers;
  }

  async function learnPeers(at: number, offered: ReadonlyMap<string, KeySyncPeer>): Promise<void> {
    const self = ports.deviceId();
    const fresh = [...offered].filter(([deviceId, peer]) => deviceId !== self && memberOn(deviceId)
      && peer.at > (vault?.peers.get(deviceId)?.at ?? 0));
    if (fresh.length === 0) return;
    await changeVault(at, (mine) => {
      if (!mine) return null;
      for (const [deviceId, peer] of fresh) {
        if (peer.at > (mine.peers.get(deviceId)?.at ?? 0)) mine.peers.set(deviceId, peer);
      }
      return mine;
    });
  }

  async function pull(at: number, peer: string, entryKeys: readonly string[]): Promise<KeySyncItem[]> {
    const self = ports.deviceId()!;
    const mine = vault!;
    const peerKey = mine.peers.get(peer)!.publicKey;
    const id = ports.newId();
    const raw = await ports.invoke(peer, {
      v: 1,
      action: 'pull',
      id,
      box: sealKeySyncBox({ entries: entryKeys }, {
        ownPrivateKey: mine.privateKey, peerPublicKey: peerKey, from: self, to: peer, id, kind: 'request',
      }),
    });
    assertCurrent(at);
    const reply = openKeySyncBox((raw as { box?: unknown } | null)?.box, {
      ownPrivateKey: mine.privateKey, peerPublicKey: peerKey, from: peer, to: self, id, kind: 'reply',
    });
    await learnPeers(at, parsePeers(reply.members));
    return parseKeySyncItems(reply.items, new Set(entryKeys));
  }

  async function localDigest(at: number, entryKey: string, secret: string): Promise<string | undefined> {
    const payload = (await ports.local.read())?.get(entryKey);
    assertCurrent(at);
    return payload && keySyncDigest(payload, secret);
  }

  async function runOnce(at: number): Promise<Outcome> {
    assertCurrent(at);
    const self = ports.deviceId();
    if (!self) return 'later';
    if (behind || !doc) await readDoc(at);
    behind = false;
    if (!doc!.on) return 'done';
    await readVault(at);
    if (!approvedHere()) return vaultUnread && !vaultRead ? 'later' : 'done';

    if ([...vault!.peers.keys()].some((deviceId) => !memberOn(deviceId))) {
      await changeVault(at, (mine) => {
        for (const deviceId of mine?.peers.keys() ?? []) if (!memberOn(deviceId)) mine!.peers.delete(deviceId);
        return mine;
      });
    }

    const local = await ports.local.read();
    assertCurrent(at);
    if (!local) return 'later';
    const listed = doc!;
    const alone = !othersOn(listed, self);
    const secret = vault!.privateKey;
    const entries = new Map(vault!.entries);
    const digests = new Map([...local].map(([entryKey, payload]) => [entryKey, keySyncDigest(payload, secret)]));
    const publish = new Map<string, KeySyncEntryState>();
    const compare = new Set<string>();
    const want = new Set<string>();
    let unsure = false;
    let raced = false;

    for (const [entryKey, payload] of local) {
      if (listed.excluded.has(entryKey)) continue;
      const known = entries.get(entryKey);
      const theirs = alone ? undefined : listed.entries.get(entryKey);
      const digest = digests.get(entryKey)!;
      const empty = Object.keys(payload.keys).length === 0;
      const share = () => {
        const after = Math.max(known?.at ?? 0, listed.entries.get(entryKey)?.at ?? 0);
        publish.set(entryKey, { at: Math.max(ports.now(), after + 1), by: self, digest });
      };
      if (theirs && requested.has(entryKey)) want.add(entryKey);
      else if (!known || known.gone) {
        if (theirs) (empty ? want : compare).add(entryKey);
        else if (!empty) share();
      } else if (known.digest !== digest) {
        if (empty) entries.set(entryKey, { ...known, digest, own: true });
        else if (!theirs || (!known.own && !isNewerKeyStamp(theirs, known))) share();
        else compare.add(entryKey);
      } else if (known.own) {
        if (!theirs && !empty) share();
      } else if (!listed.entries.has(entryKey)) publish.set(entryKey, known);
      else if (theirs && isNewerKeyStamp(theirs, known)) want.add(entryKey);
    }
    for (const entryKey of listed.entries.keys()) {
      if (alone || local.has(entryKey) || local.unreadable.has(entryKey) || listed.excluded.has(entryKey)) continue;
      const known = entries.get(entryKey);
      const use = ports.wanted(entryKey);
      if (use === 'unknown') unsure = true;
      else if (!known) {
        if (use !== 'no') want.add(entryKey);
      } else if (!known.gone) entries.set(entryKey, { ...known, gone: 'left' });
      else if (use === 'no' && known.gone === 'left') entries.set(entryKey, { ...known, gone: 'off' });
      else if (use === 'chosen' && known.gone === 'off') want.add(entryKey);
    }

    if (publish.size > 0) {
      const sent = new Map<string, KeySyncEntryState>();
      await changeDoc(at, (latest) => {
        sent.clear();
        for (const [entryKey, mine] of publish) {
          const theirs = latest.entries.get(entryKey);
          const seen = listed.entries.get(entryKey);
          if (latest.excluded.has(entryKey) || theirs?.at !== seen?.at || theirs?.by !== seen?.by) continue;
          latest.entries.set(entryKey, { at: mine.at, by: mine.by });
          sent.set(entryKey, mine);
        }
        return sent.size > 0;
      });
      for (const [entryKey, mine] of sent) entries.set(entryKey, mine);
      raced = sent.size < publish.size;
    }
    let saved = JSON.stringify([...vault!.entries]);
    const saveEntries = async () => {
      const next = JSON.stringify([...entries]);
      if (next === saved) return;
      await changeVault(at, (mine) => (mine ? { ...mine, entries: new Map(entries) } : null));
      saved = next;
    };
    await saveEntries();

    const pending = new Set([...want, ...compare]);
    waiting = new Set(pending);
    refused = false;
    notify();
    const receive = async (items: Iterable<KeySyncItem>) => {
      for (const item of items) {
        const theirs = listed.entries.get(item.entryKey);
        if (!theirs || !pending.has(item.entryKey) || isNewerKeyStamp(theirs, item)) continue;
        const before = digests.get(item.entryKey);
        if (compare.has(item.entryKey)) {
          entries.set(item.entryKey, {
            at: item.at, by: item.by, digest: before!, ...(before === keySyncDigest(item, secret) ? {} : { own: true as const }),
          });
          pending.delete(item.entryKey);
          continue;
        }
        if (await localDigest(at, item.entryKey, secret) !== before) {
          raced = true;
          given.set(item.entryKey, item);
          continue;
        }
        const applied = await ports.local.apply(item, () => assertCurrent(at)).catch((error: unknown) => {
          ports.log.warn('provider key could not be saved', { code: keySyncErrorCode(error) });
          return false;
        });
        assertCurrent(at);
        const digest = applied ? await localDigest(at, item.entryKey, secret) : undefined;
        if (!digest) {
          given.set(item.entryKey, item);
          continue;
        }
        entries.set(item.entryKey, { at: item.at, by: item.by, digest });
        digests.set(item.entryKey, digest);
        pending.delete(item.entryKey);
        requested.delete(item.entryKey);
        ports.log.info('provider key received from another computer');
      }
      await saveEntries();
    };
    if (given.size > 0) {
      const items = [...given.values()];
      given.clear();
      await receive(items);
    }
    const strangers = () => [...listed.members].some(([deviceId, member]) => deviceId !== self && member.on
      && (vault!.peers.get(deviceId)?.at ?? 0) < member.at);
    if (pending.size > 0 || strangers()) {
      const holders = new Set([...pending].map((entryKey) => listed.entries.get(entryKey)?.by));
      const asked = new Set<string>();
      for (;;) {
        const peer = trustedPeers().filter((deviceId) => !asked.has(deviceId))
          .sort((a, b) => Number(holders.has(b)) - Number(holders.has(a)))[0];
        if (!peer || (pending.size === 0 && !strangers())) break;
        asked.add(peer);
        const batches = pending.size === 0 ? [[]] : Array.from(
          { length: Math.ceil(pending.size / PROVIDER_KEY_SYNC_PULL_BATCH) },
          (_item, page) => [...pending].slice(page * PROVIDER_KEY_SYNC_PULL_BATCH, (page + 1) * PROVIDER_KEY_SYNC_PULL_BATCH),
        );
        for (const batch of batches) {
          let items: KeySyncItem[];
          try {
            items = await pull(at, peer, batch);
          } catch (error) {
            assertCurrent(at);
            const code = keySyncErrorCode(error);
            if (code === 'REMOTE_DISABLED') refused = true;
            ports.log.info('provider keys not read from another computer', { code });
            break;
          }
          await receive(items);
        }
      }
    }
    waiting = pending;
    const owed = !ports.canBeAsked() && await offerAll(at, self);
    if (raced) return 'again';
    return pending.size > 0 || unsure || strangers() || owed || local.unreadable.size > 0 ? 'later' : 'done';
  }

  async function prepared(assertAllowed?: () => void, needsVault = true): Promise<number> {
    if (!adopt()) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    if (needsVault && !ports.vault.available()) throw new KeySyncError('KEY_SYNC_NO_SECURE_STORAGE');
    const at = epoch;
    await readDoc(at);
    await readVault(at);
    assertAllowed?.();
    return at;
  }

  function refresh(): void {
    behind = true;
    notify();
    schedule(0);
  }

  async function setEnabled(enabled: boolean, assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed, enabled);
    const self = ports.deviceId();
    if (!self) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    if (enabled && !othersOn(doc!, self) && !vault) await changeVault(at, (mine) => mine ?? createKeySyncVault());
    await changeDoc(at, (latest) => {
      const enroll = enabled && !othersOn(latest, self) && vault !== null && latest.members.get(self)?.on !== true;
      if (enroll) latest.members.set(self, { on: true, at: Math.max(ports.now(), (latest.members.get(self)?.at ?? 0) + 1) });
      if (latest.on === enabled && !enroll) return false;
      latest.on = enabled;
      return true;
    }, assertAllowed);
    ports.log.info('provider key sync switch changed', { on: enabled });
    refresh();
  }

  async function startOver(assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed);
    const self = ports.deviceId();
    if (!self || !doc!.on || approvedHere()) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    await changeVault(at, () => createKeySyncVault(), true);
    await changeDoc(at, (latest) => {
      for (const [deviceId, member] of latest.members) {
        if (member.on) latest.members.set(deviceId, { on: false, at: Math.max(ports.now(), member.at + 1) });
      }
      latest.members.set(self, { on: true, at: Math.max(ports.now(), (latest.members.get(self)?.at ?? 0) + 1) });
      latest.entries.clear();
      return true;
    }, assertAllowed);
    join = null;
    ports.log.info('provider key sync started over from this computer');
    refresh();
  }

  function failJoin(mine: Join, reason: ProviderKeySyncJoinFailure): void {
    if (join !== mine) return;
    join = { view: { phase: 'failed', reason } };
    notify();
  }

  async function startJoin(assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed);
    const self = ports.deviceId();
    if (!self || !doc!.on) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    if (approvedHere()) return refresh();
    if (!othersOn(doc!, self)) return setEnabled(true, assertAllowed);
    const sources = [...doc!.members].filter(([deviceId, member]) => deviceId !== self && member.on && ports.isOnline(deviceId))
      .sort(([, a], [, b]) => a.at - b.at).map(([deviceId]) => deviceId);
    const mine: Join = { view: { phase: 'asking' } };
    join = mine;
    notify();
    if (sources.length === 0) return failJoin(mine, 'no-computer');
    void askToJoin(at, self, sources, mine).catch((error: unknown) => {
      if (at !== epoch) return;
      const code = keySyncErrorCode(error);
      ports.log.info('provider key approval did not finish', { code });
      failJoin(mine, JOIN_FAILURES[code] ?? 'unavailable');
    });
  }

  async function askToJoin(at: number, self: string, sources: readonly string[], mine: Join): Promise<void> {
    const identity = createKeySyncVault();
    const nonce = createKeySyncNonce();
    let failure: unknown = new KeySyncError('KEY_SYNC_UNAVAILABLE');
    for (const source of sources) {
      let hello: ReturnType<typeof parseKeySyncHelloReply>;
      try {
        hello = parseKeySyncHelloReply(await ports.invoke(source, {
          v: 1, action: 'hello', publicKey: identity.publicKey, commit: keySyncCommit(identity.publicKey, nonce),
        }));
      } catch (error) {
        failure = error;
        assertCurrent(at);
        if (join !== mine) return;
        continue;
      }
      assertCurrent(at);
      if (join !== mine) return;
      const code = keySyncApprovalCode(
        { deviceId: source, publicKey: hello.publicKey, nonce: hello.nonce },
        { deviceId: self, publicKey: identity.publicKey, nonce },
      );
      mine.source = { deviceId: source, publicKey: hello.publicKey };
      mine.vault = identity;
      mine.view = { phase: 'code', code, sourceDeviceId: source, confirmed: false, allowed: false };
      notify();
      const raw = await ports.invoke(source, { v: 1, action: 'reveal', id: hello.id, nonce });
      assertCurrent(at);
      if (join !== mine) return;
      const reply = openKeySyncBox((raw as { box?: unknown } | null)?.box, {
        ownPrivateKey: identity.privateKey, peerPublicKey: hello.publicKey, from: source, to: self, id: hello.id, kind: 'reply',
      });
      mine.peers = parsePeers(reply.members);
      const pinned = mine.peers.get(source);
      if (!pinned || pinned.publicKey !== hello.publicKey) throw new KeySyncError('KEY_SYNC_INVALID');
      if (mine.view.phase === 'code') mine.view = { ...mine.view, allowed: true };
      notify();
      await finishJoin(at, mine);
      return;
    }
    throw failure;
  }

  async function finishJoin(at: number, mine: Join): Promise<void> {
    if (join !== mine || mine.view.phase !== 'code' || !mine.view.confirmed || !mine.view.allowed || !mine.peers || !mine.vault) return;
    const { peers, vault: identity } = mine;
    const self = ports.deviceId();
    await readDoc(at);
    await changeVault(at, () => ({
      ...identity,
      peers: new Map([...peers].filter(([deviceId]) => deviceId !== self)),
      entries: new Map(),
    }), true);
    if (join === mine) join = null;
    ports.log.info('this computer was approved for provider key sync');
    refresh();
  }

  async function answerJoin(same: boolean, assertAllowed?: () => void): Promise<void> {
    const mine = join;
    if (!adopt() || !mine) return;
    const at = epoch;
    if (mine.view.phase !== 'code') {
      join = null;
      notify();
      return;
    }
    if (same) {
      mine.view = { ...mine.view, confirmed: true };
      notify();
      return finishJoin(at, mine);
    }
    failJoin(mine, 'mismatch');
    const self = ports.deviceId();
    if (self) await removeMember(self, assertAllowed);
  }

  async function removeMember(deviceId: string, assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed);
    await changeDoc(at, (latest) => {
      const member = latest.members.get(deviceId);
      latest.members.set(deviceId, { on: false, at: Math.max(ports.now(), (member?.at ?? 0) + 1) });
      return member?.on === true;
    }, assertAllowed);
    refresh();
  }

  async function setExcluded(entryKey: string, excluded: boolean, assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed);
    await changeDoc(at, (latest) => {
      if (latest.excluded.has(entryKey) === excluded) return false;
      if (excluded) latest.excluded.add(entryKey);
      else latest.excluded.delete(entryKey);
      return true;
    }, assertAllowed);
    refresh();
  }

  async function useSynced(entryKey: string, assertAllowed?: () => void): Promise<void> {
    const at = await prepared(assertAllowed);
    if (current(at) && vault?.entries.get(entryKey)?.own) requested.add(entryKey);
    refresh();
  }

  function expireApproval(): void {
    if (!approval || approval.expiresAt > ports.now()) return;
    approval.settle?.(false);
    approval = null;
    notify();
  }

  async function serveHello(at: number, peer: string, request: Extract<KeySyncRequest, { action: 'hello' }>): Promise<unknown> {
    expireApproval();
    if (approval && approval.peer !== peer) throw new KeySyncError('KEY_SYNC_BUSY');
    approval?.settle?.(false);
    const mine: Approval = {
      id: ports.newId(), peer, publicKey: request.publicKey, commit: request.commit, nonce: createKeySyncNonce(),
      expiresAt: ports.now() + KEY_SYNC_HELLO_MS,
    };
    assertCurrent(at);
    approval = mine;
    return { id: mine.id, publicKey: vault!.publicKey, nonce: mine.nonce };
  }

  async function serveReveal(at: number, self: string, peer: string, request: Extract<KeySyncRequest, { action: 'reveal' }>): Promise<unknown> {
    expireApproval();
    const mine = approval;
    if (!mine || mine.peer !== peer || mine.id !== request.id || mine.settle
      || !matchesKeySyncCommit(mine.commit, mine.publicKey, request.nonce)) throw new KeySyncError('KEY_SYNC_INVALID');
    mine.code = keySyncApprovalCode(
      { deviceId: self, publicKey: vault!.publicKey, nonce: mine.nonce },
      { deviceId: peer, publicKey: mine.publicKey, nonce: request.nonce },
    );
    mine.expiresAt = ports.now() + KEY_SYNC_APPROVAL_MS;
    const allowed = await new Promise<boolean>((resolve) => {
      const limit = setTimeout(() => mine.settle?.(false), KEY_SYNC_APPROVAL_MS);
      mine.settle = (allow) => {
        clearTimeout(limit);
        mine.settle = () => undefined;
        resolve(allow);
      };
      notify();
    });
    if (approval === mine) approval = null;
    notify();
    assertCurrent(at);
    if (!allowed) throw new KeySyncError('KEY_SYNC_DECLINED');
    await readDoc(at);
    if (!approvedHere()) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    let approvedAt = 0;
    await changeDoc(at, (latest) => {
      if (!latest.on || latest.members.get(self)?.on !== true) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
      approvedAt = Math.max(ports.now(), (latest.members.get(peer)?.at ?? 0) + 1);
      latest.members.set(peer, { on: true, at: approvedAt });
      return true;
    });
    await changeVault(at, (before) => {
      before?.peers.set(peer, { publicKey: mine.publicKey, at: approvedAt });
      return before;
    });
    ports.log.info('another computer was approved for provider key sync');
    return {
      box: sealKeySyncBox({ members: sharedPeers(self) }, {
        ownPrivateKey: vault!.privateKey, peerPublicKey: mine.publicKey, from: self, to: peer, id: mine.id, kind: 'reply',
      }),
    };
  }

  function giveable(entryKey: string): KeySyncEntryState | null {
    const known = vault!.entries.get(entryKey);
    return known && !known.own && !known.gone && !doc!.excluded.has(entryKey) ? known : null;
  }

  async function collect(at: number, wanted: ReadonlySet<unknown>): Promise<KeySyncItem[]> {
    const local = wanted.size > 0 ? await ports.local.read() : null;
    assertCurrent(at);
    const items: KeySyncItem[] = [];
    let size = 0;
    for (const [entryKey, payload] of local ?? []) {
      const known = wanted.has(entryKey) ? giveable(entryKey) : null;
      if (!known || Object.keys(payload.keys).length === 0 || keySyncDigest(payload, vault!.privateKey) !== known.digest) continue;
      const item = { entryKey, at: known.at, by: known.by, config: payload.config, keys: payload.keys };
      size += JSON.stringify(item).length;
      if (items.length > 0 && size > MAX_REPLY_CHARS) break;
      items.push(item);
    }
    return items;
  }

  async function offerAll(at: number, self: string): Promise<boolean> {
    const stamps = new Map<string, KeyStamp>();
    for (const entryKey of doc!.entries.keys()) {
      const known = giveable(entryKey);
      if (known) stamps.set(entryKey, { at: known.at, by: known.by });
    }
    if (stamps.size === 0) return false;
    let owed = false;
    for (const peer of trustedPeers()) {
      try {
        await offerTo(at, self, peer, stamps);
      } catch (error) {
        assertCurrent(at);
        const code = keySyncErrorCode(error);
        if (!NOT_OFFERED.has(code)) owed = true;
        ports.log.info('provider keys not offered to another computer', { code });
      }
    }
    return owed;
  }

  async function offerTo(at: number, self: string, peer: string, stamps: ReadonlyMap<string, KeyStamp>): Promise<void> {
    const keys = { ownPrivateKey: vault!.privateKey, peerPublicKey: vault!.peers.get(peer)!.publicKey };
    const ask = async (action: 'offer' | 'give', value: unknown) => {
      const id = ports.newId();
      const raw = await ports.invoke(peer, { v: 1, action, id, box: sealKeySyncBox(value, { ...keys, from: self, to: peer, id, kind: action }) });
      assertCurrent(at);
      return openKeySyncBox((raw as { box?: unknown } | null)?.box, { ...keys, from: peer, to: self, id, kind: `${action}-reply` });
    };
    const reply = await ask('offer', { entries: Object.fromEntries(stamps), members: sharedPeers(self) });
    await learnPeers(at, parsePeers(reply.members));
    let left = (Array.isArray(reply.entries) ? reply.entries : []).filter((entryKey) => stamps.has(entryKey));
    while (left.length > 0 && memberOn(peer)) {
      const batch = new Set(left.slice(0, PROVIDER_KEY_SYNC_PULL_BATCH));
      const items = await collect(at, batch);
      if (items.length > 0) await ask('give', { ticket: reply.ticket, items });
      const sent = new Set(items.map((item) => item.entryKey));
      left = left.filter((entryKey) => (items.length > 0 ? !sent.has(entryKey) : !batch.has(entryKey)));
    }
  }

  function peerRoute(peer: string, id: string) {
    const pinned = vault!.peers.get(peer);
    const member = doc!.members.get(peer);
    if (!member?.on) throw new KeySyncError('KEY_SYNC_NOT_APPROVED');
    if (!pinned || pinned.at < member.at) {
      refresh();
      throw new KeySyncError('KEY_SYNC_UNKNOWN_COMPUTER');
    }
    return { ownPrivateKey: vault!.privateKey, peerPublicKey: pinned.publicKey, id };
  }

  async function servePull(at: number, self: string, peer: string, request: BoxRequest): Promise<unknown> {
    const route = peerRoute(peer, request.id);
    const asked = openKeySyncBox(request.box, { ...route, from: peer, to: self, kind: 'request' });
    const items = await collect(at, new Set((Array.isArray(asked.entries) ? asked.entries : []).slice(0, PROVIDER_KEY_SYNC_PULL_BATCH)));
    return { box: sealKeySyncBox({ members: sharedPeers(self), items }, { ...route, from: self, to: peer, kind: 'reply' }) };
  }

  async function serveOffer(at: number, self: string, peer: string, request: BoxRequest): Promise<unknown> {
    const route = peerRoute(peer, request.id);
    const offer = openKeySyncBox(request.box, { ...route, from: peer, to: self, kind: 'offer' });
    await learnPeers(at, parsePeers(offer.members));
    const local = await ports.local.read();
    assertCurrent(at);
    if (!local) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
    const wanted = [...parseKeyStamps(offer.entries)].filter(([entryKey, stamp]) => {
      const theirs = doc!.entries.get(entryKey);
      if (!theirs || doc!.excluded.has(entryKey) || isNewerKeyStamp(theirs, stamp)) return false;
      const known = vault!.entries.get(entryKey);
      if (local.unreadable.has(entryKey)) return false;
      const payload = local.get(entryKey);
      if (!payload) return ports.wanted(entryKey) === 'chosen' || (!known && ports.wanted(entryKey) === 'yes');
      return requested.has(entryKey) || !known || known.gone !== undefined
        || known.digest !== keySyncDigest(payload, vault!.privateKey) || (!known.own && isNewerKeyStamp(theirs, known));
    }).map(([entryKey]) => entryKey);
    const ticket: Ticket = { id: ports.newId(), entries: new Set(wanted), expiresAt: ports.now() + KEY_SYNC_TICKET_MS };
    tickets.set(peer, ticket);
    return {
      box: sealKeySyncBox({ entries: wanted, ticket: ticket.id, members: sharedPeers(self) }, {
        ...route, from: self, to: peer, kind: 'offer-reply',
      }),
    };
  }

  async function serveGive(self: string, peer: string, request: BoxRequest): Promise<unknown> {
    const route = peerRoute(peer, request.id);
    const value = openKeySyncBox(request.box, { ...route, from: peer, to: self, kind: 'give' });
    const ticket = tickets.get(peer);
    if (!ticket || ticket.id !== value.ticket || ticket.expiresAt <= ports.now()) throw new KeySyncError('KEY_SYNC_EXPIRED');
    for (const item of parseKeySyncItems(value.items, ticket.entries)) {
      const held = given.get(item.entryKey);
      if (!held || isNewerKeyStamp(item, held)) given.set(item.entryKey, item);
    }
    void run();
    return { box: sealKeySyncBox({ ok: true }, { ...route, from: self, to: peer, kind: 'give-reply' }) };
  }

  function entryStates(): Record<string, ProviderKeySyncEntryState> {
    const states: Record<string, ProviderKeySyncEntryState> = {};
    if (!doc?.on) return states;
    for (const entryKey of doc.entries.keys()) {
      if (waiting.has(entryKey)) states[entryKey] = refused && !ports.canBeAsked() ? 'remote-off' : 'waiting';
      const known = vault?.entries.get(entryKey);
      if (known && !known.gone && !waiting.has(entryKey)) states[entryKey] = known.own ? 'own' : 'synced';
    }
    for (const [entryKey, known] of vault?.entries ?? []) if (known.own && !known.gone) states[entryKey] = 'own';
    for (const entryKey of doc.excluded) states[entryKey] = 'excluded';
    return states;
  }

  return {
    start() {
      if (started) return;
      started = true;
      adopt();
    },
    stop() {
      started = false;
      adopt();
    },
    changed() {
      if (adopt()) schedule(KEY_SYNC_DEBOUNCE_MS);
    },
    resumed() {
      if (!adopt()) return;
      behind = true;
      failures = 0;
      schedule(0);
    },
    peerOnline() {
      if (!adopt() || (failures === 0 && ports.canBeAsked())) return;
      failures = 0;
      schedule(KEY_SYNC_DEBOUNCE_MS);
    },
    notifyPreferenceChanged(key) {
      if (key !== PROVIDER_KEY_SYNC_KEY || !adopt()) return;
      behind = true;
      schedule(KEY_SYNC_DEBOUNCE_MS);
    },
    view() {
      adopt();
      expireApproval();
      return viewValue();
    },
    canReceive(entryKey, deviceId) {
      if (!adopt() || !doc?.on || !memberOn(deviceId) || doc.excluded.has(entryKey) || !doc.entries.has(entryKey)) return false;
      if (!othersOn(doc, deviceId)) return false;
      return deviceId !== ports.deviceId() || approvedHere();
    },
    async act(action, assertAllowed) {
      switch (action.type) {
        case 'set-enabled': return setEnabled(action.enabled, assertAllowed);
        case 'join': return startJoin(assertAllowed);
        case 'start-over': return startOver(assertAllowed);
        case 'join-answer': return answerJoin(action.same, assertAllowed);
        case 'answer':
          expireApproval();
          if (approval?.id === action.id && approval.code) approval.settle?.(action.allow);
          return;
        case 'remove-member': return removeMember(action.deviceId, assertAllowed);
        case 'set-excluded': return setExcluded(action.entryKey, action.excluded, assertAllowed);
        case 'use-synced': return useSynced(action.entryKey, assertAllowed);
      }
    },
    async serve(raw, peer) {
      const request = parseKeySyncRequest(raw);
      const self = ports.deviceId();
      if (!adopt() || !self || peer === self) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
      const at = epoch;
      await readDoc(at);
      await readVault(at);
      if (!approvedHere()) throw new KeySyncError('KEY_SYNC_UNAVAILABLE');
      if (request.action === 'hello') return serveHello(at, peer, request);
      if (request.action === 'reveal') return serveReveal(at, self, peer, request);
      if (request.action === 'offer') return serveOffer(at, self, peer, request);
      if (request.action === 'give') return serveGive(self, peer, request);
      return servePull(at, self, peer, request);
    },
    async sync() {
      if (!adopt()) return;
      behind = true;
      await run();
    },
  };
}
