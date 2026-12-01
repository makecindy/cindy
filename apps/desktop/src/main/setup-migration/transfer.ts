/**
 * Keys and SSH step of new-computer setup (docs/product-rules/new-device-setup-migration.md).
 *
 * Other computer (`handleSetupTransfer`): nothing is read or changed until a person there allows
 * the request; the prompt names the requesting computer, every key and server by this computer's
 * own names, and a six-digit code the new computer shows too. Keys are sealed for that request
 * only (ephemeral X25519 + HKDF-SHA256 + AES-256-GCM); SSH runs over the connections it already
 * has. The relay that routes the request remains a trust root, as for plugin sign-in.
 *
 * New computer (`requestSetupTransfer`): makes the request key, shows the code, opens the reply
 * and bounds it. Writing happens in `transferApply.ts`.
 */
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

/** The six digits both computers show for one request key. */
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

/** What the person on the other computer is asked to allow, in that computer's own names. */
export interface SetupTransferPrompt {
  requester: string;
  code: string;
  secrets: string[];
  ssh: { hosts: string[]; fingerprint: string | null } | null;
  skills?: string[];
}

export interface SetupTransferSourceDeps {
  /** Signed-in account scope; null while signed out or switching. */
  ownerKey(): string | null;
  /** Name of the asking computer on this account, or null when it is not one of them. */
  requesterName(controllerDeviceId: string): Promise<string | null>;
  /** Names of the items this computer actually has, for the prompt. */
  describeSecrets(request: SetupTransferSecretsRequest): Promise<string[]>;
  describeSshHosts(hosts: readonly string[]): Promise<string[]>;
  /** Names of requested local skills this computer actually has, for the prompt. */
  describeSkills?(names: readonly string[]): Promise<string[]>;
  /** Packs one approved local skill into a deterministic zip archive (<= 10 MiB). */
  packSkill?(name: string): Promise<{ buffer: Buffer; sha256: string }>;
  sshKeyFingerprint(publicKey: string): string | null;
  /** Resolves true only when a person allowed it; false on refusal or after `timeoutMs`. */
  confirm(prompt: SetupTransferPrompt, timeoutMs: number): Promise<boolean>;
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

/** Other computer: one request at a time, nothing before the person's answer. */
export function createSetupTransferSource(deps: SetupTransferSourceDeps) {
  let pending = false;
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
    try {
      const requester = await deps.requesterName(controllerDeviceId);
      if (!requester) throw transferError('SETUP_TRANSFER_DECLINED');
      const secrets = request.secrets ? await deps.describeSecrets(request.secrets) : [];
      const sshHosts = request.ssh ? await deps.describeSshHosts(request.ssh.hosts) : [];
      const skills =
        request.skills && request.skills.length > 0 && supportsSkills && deps.describeSkills
          ? await deps.describeSkills(request.skills)
          : [];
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
      );
      if (!allowed) throw transferError('SETUP_TRANSFER_DECLINED');
      // The account may have changed while the prompt was open.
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
      // Start the short-lived skill grant TTL only after reply() finishes (including slow SSH
      // authorization on the source computer), and leave no dangling grant if reply() fails or
      // the signed-in account switches while authorizing SSH.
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
  /** Downloads, decrypts and SHA-256-verifies one approved local skill zip archive. */
  fetchSkillArchive?(skillName: string): Promise<Buffer>;
  /** Best-effort cleanup of the source's short-lived skill transfer grant. */
  finishSkills?(): Promise<void>;
}

/** New computer: `onCode` runs before the other computer is asked, so the code is on screen first. */
export async function requestSetupTransfer(
  deps: SetupTransferClientDeps,
  input: {
    deviceId: string;
    secrets: SetupTransferSecretsRequest | null;
    ssh: SetupTransferSshRequest | null;
    skills?: string[] | null;
    onCode(code: string): void;
  },
): Promise<SetupTransferOutcome> {
  const failed = (error: unknown, fallback: string): never => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') throw transferError('SETUP_SOURCE_OUTDATED');
    if (typeof code === 'string' && /^(SETUP|SKILL|SSH)_[A-Z0-9_]+$/.test(code)) throw transferError(code);
    const message = error instanceof Error ? error.message : '';
    throw transferError(/\b(SETUP|SKILL|SSH)_[A-Z0-9_]+\b/.exec(message)?.[0] ?? fallback);
  };
  let caps: unknown;
  try {
    caps = await deps.invoke(input.deviceId, { action: 'caps' });
  } catch (error) {
    failed(error, 'SETUP_SOURCE_UNAVAILABLE');
  }
  const capsVersion = setupTransferCapsVersion(caps);
  if (capsVersion < SETUP_TRANSFER_VERSION) throw transferError('SETUP_SOURCE_OUTDATED');
  const wantedSkills = input.skills && input.skills.length > 0 ? input.skills : null;
  const sendSkills = wantedSkills && capsVersion >= SETUP_TRANSFER_SKILLS_VERSION ? wantedSkills : null;
  if (!input.secrets && !input.ssh && !sendSkills) {
    throw transferError('SETUP_SOURCE_OUTDATED');
  }
  const box = new SetupTransferBox();
  const requestId = deps.randomId();
  input.onCode(setupTransferConfirmCode(box.publicKey));
  let raw: unknown;
  try {
    raw = await deps.invoke(input.deviceId, {
      action: 'transfer',
      requestId,
      publicKey: box.publicKey,
      secrets: input.secrets,
      ssh: input.ssh,
      ...(sendSkills ? { skills: sendSkills } : {}),
    });
  } catch (error) {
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
