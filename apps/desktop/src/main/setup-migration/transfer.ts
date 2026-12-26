import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

import {
  SETUP_TRANSFER_CONFIRM_MS,
  SETUP_TRANSFER_LIMITS,
  SETUP_TRANSFER_SKILL_CHUNK_BYTES,
  SETUP_TRANSFER_SKILL_MAX_BYTES,
  SETUP_TRANSFER_SKILLS_VERSION,
  SETUP_TRANSFER_VERSION,
  parseSetupSecretBundle,
  parseSetupTransferReply,
  parseSetupTransferRequest,
  parseSetupTransferSkillChunkPayload,
  parseSetupTransferSkillChunkReply,
  setupTransferCapsVersion,
  type SetupSecretBundle,
  type SetupTransferCaps,
  type SetupTransferReply,
  type SetupTransferRequest,
  type SetupTransferSecretsRequest,
  type SetupTransferSkillChunkPayload,
  type SetupTransferSkillChunkReply,
  type SetupTransferSkillResult,
  type SetupTransferSshRequest,
  type SetupTransferSshResult,
} from '@cindy/device-link';

const INFO = 'cindy-setup-transfer-v1';
const SKILL_GRANT_TTL_MS = 5 * 60_000;
const SETUP_TRANSFER_CANCEL_SETTLE_MS = 1_500;

export function setupTransferConfirmCode(publicKey: string): string {
  const digest = createHash('sha256').update(`${INFO}:${publicKey}`).digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export class SetupTransferBox {
  private readonly privateKey: KeyObject;
  readonly publicKey: string;

  constructor() {
    const pair = generateKeyPairSync('x25519');
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  }

  private key(peer: string, requestId: string, purpose: 'secrets' | 'skill' = 'secrets'): Buffer {
    const key = createPublicKey({ key: Buffer.from(peer, 'base64url'), type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'x25519') throw new Error('SETUP_TRANSFER_INVALID');
    const shared = diffieHellman({ privateKey: this.privateKey, publicKey: key });
    try {
      return Buffer.from(hkdfSync('sha256', shared, requestId, `${INFO}:${purpose}`, 32));
    } finally {
      shared.fill(0);
    }
  }

  private sealWith(
    peer: string,
    requestId: string,
    purpose: 'secrets' | 'skill',
    aad: string,
    value: unknown,
  ): string {
    const key = this.key(peer, requestId, purpose);
    const iv = randomBytes(12);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(aad));
      const body = Buffer.from(JSON.stringify(value));
      const sealed = Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url');
      body.fill(0);
      if (sealed.length > SETUP_TRANSFER_LIMITS.sealedBytes) throw new Error('SETUP_TRANSFER_TOO_LARGE');
      return sealed;
    } finally {
      key.fill(0);
    }
  }

  private openWith(
    peer: string,
    requestId: string,
    purpose: 'secrets' | 'skill',
    aad: string,
    sealed: string,
  ): unknown {
    try {
      const data = Buffer.from(sealed, 'base64url');
      if (data.length < 29) throw new Error('short');
      const key = this.key(peer, requestId, purpose);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
        decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(data.subarray(-16));
        const body = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
        try {
          return JSON.parse(body.toString('utf8'));
        } finally {
          body.fill(0);
        }
      } finally {
        key.fill(0);
      }
    } catch {
      throw new Error('SETUP_TRANSFER_INVALID');
    }
  }

  seal(peer: string, requestId: string, value: unknown): string {
    return this.sealWith(peer, requestId, 'secrets', `${INFO}:${requestId}`, value);
  }

  open(peer: string, requestId: string, sealed: string): unknown {
    return this.openWith(peer, requestId, 'secrets', `${INFO}:${requestId}`, sealed);
  }

  sealSkillChunk(
    peer: string,
    requestId: string,
    skillName: string,
    chunkIndex: number,
    value: SetupTransferSkillChunkPayload,
  ): string {
    return this.sealWith(peer, requestId, 'skill', `${INFO}:skill:${requestId}:${skillName}:${chunkIndex}`, value);
  }

  openSkillChunk(
    peer: string,
    requestId: string,
    skillName: string,
    chunkIndex: number,
    sealed: string,
  ): unknown {
    return this.openWith(peer, requestId, 'skill', `${INFO}:skill:${requestId}:${skillName}:${chunkIndex}`, sealed);
  }
}

export interface SetupTransferPrompt {
  requester: string;
  code: string;
  secrets: string[];
  ssh: { hosts: string[]; fingerprint: string | null } | null;
  skills?: string[];
}

export interface SetupTransferSourceDeps {
  ownerKey(): string | null;
  requesterName(controllerDeviceId: string): Promise<string | null>;
  describeSecrets(request: SetupTransferSecretsRequest): Promise<string[]>;
  describeSshHosts(hosts: readonly string[]): Promise<string[]>;
  describeSkills?(names: readonly string[]): Promise<string[]>;
  packSkill?(name: string): Promise<{ buffer: Buffer; sha256: string }>;
  sshKeyFingerprint(publicKey: string): string | null;
  confirm(prompt: SetupTransferPrompt, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  collectSecrets(request: SetupTransferSecretsRequest): Promise<SetupSecretBundle>;
  authorizeSsh(request: SetupTransferSshRequest): Promise<SetupTransferSshResult[]>;
  now?(): number;
}

interface ActiveSkillGrant {
  requestId: string;
  owner: string;
  controllerDeviceId: string;
  requesterPublicKey: string;
  approvedSkills: Set<string>;
  expiresAt: number;
  cachedSkill: {
    name: string;
    buffer: Buffer;
    sha256: string;
    totalChunks: number;
  } | null;
}

function transferError(code: string): Error {
  return new Error(code);
}

const SETUP_TRANSFER_DECLINED_REPLY = '[SETUP_TRANSFER_DECLINED] setup transfer unavailable';
const declinedTransfers = new WeakSet<Error>();
const cancelledTransfers = new WeakSet<Error>();
const confirmedCancelledTransfers = new WeakSet<Error>();

export function isSetupTransferDeclined(error: unknown): boolean {
  return error instanceof Error && declinedTransfers.has(error);
}

export function isSetupTransferCancelled(error: unknown): boolean {
  return error instanceof Error && cancelledTransfers.has(error);
}

export function isSetupTransferCancelledConfirmed(error: unknown): boolean {
  return error instanceof Error && confirmedCancelledTransfers.has(error);
}

export function createSetupTransferCancelledError(confirmed = false): Error {
  const error = transferError('SETUP_TRANSFER_CANCELLED');
  cancelledTransfers.add(error);
  if (confirmed) confirmedCancelledTransfers.add(error);
  return error;
}

function isDeclinedTransferReply(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'IPC_ERROR' &&
    error.message === SETUP_TRANSFER_DECLINED_REPLY
  );
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export function createSetupTransferSource(deps: SetupTransferSourceDeps) {
  let pending = false;
  let activeConfirm: {
    requestId: string;
    owner: string;
    controllerDeviceId: string;
    controller: AbortController;
  } | null = null;
  let activeGrant: ActiveSkillGrant | null = null;
  const now = () => deps.now?.() ?? Date.now();
  const supportsSkills = Boolean(deps.describeSkills && deps.packSkill);

  const clearGrant = () => {
    activeGrant = null;
  };

  return async function handleSetupTransfer(
    raw: unknown,
    controllerDeviceId: string | null,
  ): Promise<SetupTransferCaps | SetupTransferReply | SetupTransferSkillChunkReply | { ok: true }> {
    const request = parseSetupTransferRequest(raw);
    if (request.action === 'caps') {
      return { setupTransfer: supportsSkills ? SETUP_TRANSFER_SKILLS_VERSION : SETUP_TRANSFER_VERSION };
    }
    const owner = deps.ownerKey();
    if (!owner || !controllerDeviceId) {
      clearGrant();
      throw transferError('SETUP_SOURCE_UNAVAILABLE');
    }

    if (request.action === 'cancel') {
      if (
        activeConfirm &&
        activeConfirm.requestId === request.requestId &&
        activeConfirm.owner === owner &&
        activeConfirm.controllerDeviceId === controllerDeviceId
      ) {
        activeConfirm.controller.abort();
      }
      return { ok: true };
    }

    if (request.action === 'skill-done') {
      if (
        activeGrant &&
        activeGrant.requestId === request.requestId &&
        activeGrant.controllerDeviceId === controllerDeviceId
      ) {
        clearGrant();
      }
      return { ok: true };
    }

    if (request.action === 'skill-chunk') {
      if (pending) throw transferError('SETUP_TRANSFER_BUSY');
      if (!supportsSkills || !deps.packSkill) throw transferError('SETUP_SOURCE_OUTDATED');
      const grant = activeGrant;
      if (!grant || grant.expiresAt <= now()) {
        clearGrant();
        throw transferError('SETUP_TRANSFER_DECLINED');
      }
      if (grant.owner !== owner) {
        clearGrant();
        throw transferError('SETUP_SOURCE_UNAVAILABLE');
      }
      if (
        grant.requestId !== request.requestId ||
        grant.controllerDeviceId !== controllerDeviceId ||
        !grant.approvedSkills.has(request.skillName)
      ) {
        throw transferError('SETUP_TRANSFER_DECLINED');
      }
      pending = true;
      try {
        let cached = grant.cachedSkill;
        if (!cached || cached.name !== request.skillName) {
          let packed: { buffer: Buffer; sha256: string };
          try {
            packed = await deps.packSkill(request.skillName);
          } catch (error) {
            grant.approvedSkills.delete(request.skillName);
            const code = (error as { code?: unknown } | null)?.code;
            throw transferError(
              typeof code === 'string' && /^(?:SETUP|SKILL)_[A-Z0-9_]{1,56}$/.test(code) ? code : 'SKILL_TRANSFER_FAILED',
            );
          }
          if (deps.ownerKey() !== owner) {
            clearGrant();
            throw transferError('SETUP_SOURCE_UNAVAILABLE');
          }
          if (packed.buffer.byteLength === 0) {
            grant.approvedSkills.delete(request.skillName);
            throw transferError('SKILL_INVALID');
          }
          if (packed.buffer.byteLength > SETUP_TRANSFER_SKILL_MAX_BYTES) {
            grant.approvedSkills.delete(request.skillName);
            throw transferError('SKILL_TOO_LARGE');
          }
          const totalChunks = Math.ceil(packed.buffer.byteLength / SETUP_TRANSFER_SKILL_CHUNK_BYTES);
          if (totalChunks > SETUP_TRANSFER_LIMITS.skillChunks) {
            grant.approvedSkills.delete(request.skillName);
            throw transferError('SKILL_TOO_LARGE');
          }
          cached = {
            name: request.skillName,
            buffer: packed.buffer,
            sha256: packed.sha256,
            totalChunks,
          };
          grant.cachedSkill = cached;
        }
        if (request.chunkIndex >= cached.totalChunks) throw transferError('SETUP_TRANSFER_INVALID');
        const start = request.chunkIndex * SETUP_TRANSFER_SKILL_CHUNK_BYTES;
        const end = Math.min(start + SETUP_TRANSFER_SKILL_CHUNK_BYTES, cached.buffer.byteLength);
        const slice = cached.buffer.subarray(start, end);
        const box = new SetupTransferBox();
        const sealed = box.sealSkillChunk(grant.requesterPublicKey, grant.requestId, cached.name, request.chunkIndex, {
          skillName: cached.name,
          chunkIndex: request.chunkIndex,
          totalChunks: cached.totalChunks,
          totalBytes: cached.buffer.byteLength,
          sha256: cached.sha256,
          dataBase64: slice.toString('base64'),
        });
        if (request.chunkIndex === cached.totalChunks - 1) {
          grant.cachedSkill = null;
          grant.approvedSkills.delete(cached.name);
          if (grant.approvedSkills.size === 0) clearGrant();
        }
        return { publicKey: box.publicKey, sealed };
      } finally {
        pending = false;
      }
    }

    if (pending) throw transferError('SETUP_TRANSFER_BUSY');
    pending = true;
    const confirmController = new AbortController();
    activeConfirm = {
      requestId: request.requestId,
      owner,
      controllerDeviceId,
      controller: confirmController,
    };
    try {
      const requester = await deps.requesterName(controllerDeviceId);
      if (!requester || confirmController.signal.aborted) throw transferError('SETUP_TRANSFER_DECLINED');
      const secrets = request.secrets ? await deps.describeSecrets(request.secrets) : [];
      const sshHosts = request.ssh ? await deps.describeSshHosts(request.ssh.hosts) : [];
      const skills =
        request.skills && request.skills.length > 0 && supportsSkills && deps.describeSkills
          ? await deps.describeSkills(request.skills)
          : [];
      if (confirmController.signal.aborted) throw transferError('SETUP_TRANSFER_DECLINED');
      if (secrets.length === 0 && sshHosts.length === 0 && skills.length === 0) {
        return {
          publicKey: null,
          sealed: null,
          ssh: request.ssh ? [] : null,
          ...(request.skills
            ? {
                skills: request.skills.map((name) => ({
                  name,
                  outcome: 'failed' as const,
                  code: supportsSkills ? 'SKILL_NOT_FOUND' : 'SETUP_SOURCE_OUTDATED',
                })),
              }
            : {}),
        };
      }
      const allowed = await deps.confirm(
        {
          requester,
          code: setupTransferConfirmCode(request.publicKey),
          secrets,
          ssh: sshHosts.length > 0 && request.ssh
            ? { hosts: sshHosts, fingerprint: deps.sshKeyFingerprint(request.ssh.publicKey) }
            : null,
          ...(skills.length > 0 ? { skills } : {}),
        },
        SETUP_TRANSFER_CONFIRM_MS,
        confirmController.signal,
      );
      if (activeConfirm?.controller === confirmController) activeConfirm = null;
      if (!allowed || confirmController.signal.aborted) throw transferError('SETUP_TRANSFER_DECLINED');
      if (deps.ownerKey() !== owner) throw transferError('SETUP_SOURCE_UNAVAILABLE');
      clearGrant();
      const skillResults = request.skills
        ? request.skills.map(
            (name): SetupTransferSkillResult =>
              skills.includes(name)
                ? { name, outcome: 'approved' }
                : { name, outcome: 'failed', code: 'SKILL_NOT_FOUND' },
          )
        : undefined;
      const transferReply = await reply(request, deps, skillResults);
      if (deps.ownerKey() !== owner) throw transferError('SETUP_SOURCE_UNAVAILABLE');
      if (skills.length > 0) {
        activeGrant = {
          requestId: request.requestId,
          owner,
          controllerDeviceId,
          requesterPublicKey: request.publicKey,
          approvedSkills: new Set(skills),
          expiresAt: now() + SKILL_GRANT_TTL_MS,
          cachedSkill: null,
        };
      }
      return transferReply;
    } finally {
      if (activeConfirm?.controller === confirmController) activeConfirm = null;
      pending = false;
    }
  };
}

async function reply(
  request: Extract<SetupTransferRequest, { action: 'transfer' }>,
  deps: SetupTransferSourceDeps,
  skills?: SetupTransferSkillResult[],
): Promise<SetupTransferReply> {
  let publicKey: string | null = null;
  let sealed: string | null = null;
  if (request.secrets) {
    const box = new SetupTransferBox();
    publicKey = box.publicKey;
    sealed = box.seal(request.publicKey, request.requestId, await deps.collectSecrets(request.secrets));
  }
  const ssh = request.ssh ? await deps.authorizeSsh(request.ssh) : null;
  return { publicKey, sealed, ssh, ...(skills !== undefined ? { skills } : {}) };
}

export interface SetupTransferClientDeps {
  invoke(deviceId: string, request: SetupTransferRequest): Promise<unknown>;
  randomId(): string;
}

export interface SetupTransferOutcome {
  secrets: SetupSecretBundle | null;
  ssh: SetupTransferSshResult[] | null;
  skills?: SetupTransferSkillResult[] | null;
  fetchSkillArchive?(skillName: string): Promise<Buffer>;
  finishSkills?(): Promise<void>;
}

export async function requestSetupTransfer(
  deps: SetupTransferClientDeps,
  input: {
    deviceId: string;
    secrets: SetupTransferSecretsRequest | null;
    ssh: SetupTransferSshRequest | null;
    skills?: string[] | null;
    onCode(code: string): void;
    signal?: AbortSignal;
  },
): Promise<SetupTransferOutcome> {
  if (input.signal?.aborted) throw createSetupTransferCancelledError(true);
  const failed = (error: unknown, fallback: string): never => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') throw transferError('SETUP_SOURCE_OUTDATED');
    if (typeof code === 'string' && /^(SETUP|SKILL|SSH)_[A-Z0-9_]+$/.test(code)) throw transferError(code);
    const message = error instanceof Error ? error.message : '';
    throw transferError(/\b(SETUP|SKILL|SSH)_[A-Z0-9_]+\b/.exec(message)?.[0] ?? fallback);
  };
  let caps: unknown;
  try {
    const settled = await awaitWithAbort(deps.invoke(input.deviceId, { action: 'caps' }), input.signal);
    if (settled.aborted) throw createSetupTransferCancelledError(true);
    caps = settled.value;
  } catch (error) {
    if (isSetupTransferCancelled(error)) throw error;
    failed(error, 'SETUP_SOURCE_UNAVAILABLE');
  }
  const capsVersion = setupTransferCapsVersion(caps);
  if (capsVersion < SETUP_TRANSFER_VERSION) throw transferError('SETUP_SOURCE_OUTDATED');
  const wantedSkills = input.skills && input.skills.length > 0 ? input.skills : null;
  const sendSkills = wantedSkills && capsVersion >= SETUP_TRANSFER_SKILLS_VERSION ? wantedSkills : null;
  if (!input.secrets && !input.ssh && !sendSkills) {
    throw transferError('SETUP_SOURCE_OUTDATED');
  }
  if (input.signal?.aborted) throw createSetupTransferCancelledError(true);
  const box = new SetupTransferBox();
  const requestId = deps.randomId();
  input.onCode(setupTransferConfirmCode(box.publicKey));
  if (input.signal?.aborted) throw createSetupTransferCancelledError(true);
  let raw: unknown;
  try {
    const transferPromise = deps.invoke(input.deviceId, {
      action: 'transfer',
      requestId,
      publicKey: box.publicKey,
      secrets: input.secrets,
      ssh: input.ssh,
      ...(sendSkills ? { skills: sendSkills } : {}),
    });
    const settled = await awaitWithAbort(transferPromise, input.signal);
    if (settled.aborted) {
      void transferPromise.then(
        () => {
          if (sendSkills) {
            void deps.invoke(input.deviceId, { action: 'skill-done', requestId }).catch(() => {});
          }
        },
        () => {},
      );
      let cancelAccepted = false;
      try {
        const cancelResult = await withTimeout(
          deps.invoke(input.deviceId, { action: 'cancel', requestId }),
          SETUP_TRANSFER_CANCEL_SETTLE_MS,
        );
        cancelAccepted = !cancelResult.timedOut;
      } catch {
        cancelAccepted = false;
      }
      let confirmedBySource = false;
      if (cancelAccepted) {
        const confirmed = await withTimeout(
          transferPromise.then(
            () => false,
            (error) => isDeclinedTransferReply(error),
          ),
          SETUP_TRANSFER_CANCEL_SETTLE_MS,
        );
        confirmedBySource = !confirmed.timedOut && confirmed.value === true;
      }
      throw createSetupTransferCancelledError(confirmedBySource);
    }
    raw = settled.value;
  } catch (error) {
    if (isSetupTransferCancelled(error)) throw error;
    if (isDeclinedTransferReply(error)) {
      const declined = transferError('SETUP_TRANSFER_DECLINED');
      declinedTransfers.add(declined);
      throw declined;
    }
    failed(error, 'SETUP_SOURCE_UNAVAILABLE');
  }
  const transferReply = parseSetupTransferReply(raw);
  const secrets =
    input.secrets && transferReply.publicKey && transferReply.sealed
      ? parseSetupSecretBundle(box.open(transferReply.publicKey, requestId, transferReply.sealed))
      : null;
  const skills = wantedSkills
    ? sendSkills
      ? (transferReply.skills ?? [])
      : wantedSkills.map((name) => ({ name, outcome: 'failed' as const, code: 'SETUP_SOURCE_OUTDATED' }))
    : undefined;

  const fetchSkillArchive = sendSkills
    ? async (skillName: string): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        let totalChunks = 1;
        let expectedTotalBytes = 0;
        let expectedSha256 = '';
        let receivedBytes = 0;
        for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
          let rawChunk: unknown;
          try {
            rawChunk = await deps.invoke(input.deviceId, {
              action: 'skill-chunk',
              requestId,
              skillName,
              chunkIndex,
            });
          } catch (error) {
            failed(error, 'SKILL_TRANSFER_FAILED');
          }
          const chunkReply = parseSetupTransferSkillChunkReply(rawChunk);
          const payload = parseSetupTransferSkillChunkPayload(
            box.openSkillChunk(chunkReply.publicKey, requestId, skillName, chunkIndex, chunkReply.sealed),
          );
          if (payload.skillName !== skillName || payload.chunkIndex !== chunkIndex) {
            throw transferError('SETUP_TRANSFER_INVALID');
          }
          if (chunkIndex === 0) {
            totalChunks = payload.totalChunks;
            expectedTotalBytes = payload.totalBytes;
            expectedSha256 = payload.sha256;
          } else if (
            payload.totalChunks !== totalChunks ||
            payload.totalBytes !== expectedTotalBytes ||
            payload.sha256 !== expectedSha256
          ) {
            throw transferError('SETUP_TRANSFER_INVALID');
          }
          const bytes = Buffer.from(payload.dataBase64, 'base64');
          receivedBytes += bytes.byteLength;
          if (receivedBytes > expectedTotalBytes || receivedBytes > SETUP_TRANSFER_SKILL_MAX_BYTES) {
            throw transferError('SETUP_TRANSFER_INVALID');
          }
          chunks.push(bytes);
        }
        const archive = Buffer.concat(chunks);
        if (archive.byteLength !== expectedTotalBytes) throw transferError('SETUP_TRANSFER_INVALID');
        const actualSha = createHash('sha256').update(archive).digest('hex');
        if (actualSha !== expectedSha256) throw transferError('SETUP_TRANSFER_INVALID');
        return archive;
      }
    : undefined;

  const finishSkills = sendSkills
    ? async (): Promise<void> => {
        await deps.invoke(input.deviceId, { action: 'skill-done', requestId }).catch(() => {});
      }
    : undefined;

  return {
    secrets,
    ssh: input.ssh ? (transferReply.ssh ?? []) : null,
    ...(skills !== undefined ? { skills } : {}),
    ...(fetchSkillArchive ? { fetchSkillArchive } : {}),
    ...(finishSkills ? { finishSkills } : {}),
  };
}
