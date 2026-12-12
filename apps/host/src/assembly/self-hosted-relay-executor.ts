import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  dispatchRelayCommand, runRelayCommand, createRelayActions, type RelayOperations, type RelayCheck, type RelayCommand, type RelayResult,
} from '../../../desktop/src/main/device-link/relayCommandExecutorCore.js';
import type { createCredentialStore } from '../credentials/store.mjs';
import type { createHostSshPool } from '../ssh/pool.js';

type CredentialStore = Pick<Awaited<ReturnType<typeof createCredentialStore>>, 'relayRecord'>;
type Pool = ReturnType<typeof createHostSshPool>;
type Host = NonNullable<ReturnType<Pool['get']>>;
type Execute = Host['exec'];

interface DocumentScope {
  owner: string;
  ownerGeneration: number;
  document: string;
  documentGeneration: number;
}

interface RelayTarget {
  relayId: string;
  revision: string;
  member?: string;
  memberKey?: string;
  requestId?: string;
  verified?: boolean;
  sshHostId?: string;
}

interface CredentialAccess {
  store: CredentialStore;
  assertCompatibleWriter(owner: string): void;
}

interface Effects {
  assertCurrent: RelayCheck;
  sign<T>(sign: () => T): T;
  send<T>(send: (beforeSend: RelayCheck) => Promise<T>): Promise<T>;
  readCredential(): string;
  removeCredential(): void;
  updateCredential(update: (previous: string) => string): void;
  publish(publish: () => void): void;
  ssh: Execute;
}

type Deploy = Extract<RelayCommand, { type: 'deploy' | 'upgrade-deployment' | 'uninstall-deployment' }>;

export interface RelayExecutorPorts {
  remote(): boolean;
  document(): DocumentScope | null;
  captureAdmission(): RelayCheck;
  profileDir: string;
  credentials(): CredentialAccess | null;
  target(command: RelayCommand): RelayTarget | null;
  pool(): Pool | null;
  operations(effects: Effects): RelayOperations;
  changed(): void;
  deployments?: {
    inspect(command: Deploy, effects: Effects): Promise<'needed' | 'satisfied' | 'unknown'>;
    snapshot(): RelayResult;
    start(command: Deploy, reconcile: () => Promise<void>, effects: Effects): RelayResult;
    apply(command: Deploy, effects: Effects): Promise<void>;
  };
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function storageUnavailable(): never {
  throwIpcError('CREDENTIAL_STORAGE_UNAVAILABLE', 'The original relay credential writer is unavailable');
}

function captureDocument(ports: RelayExecutorPorts) {
  const doc = ports.document();
  if (!doc?.owner || !doc.document || !Number.isSafeInteger(doc.ownerGeneration) || !Number.isSafeInteger(doc.documentGeneration)) unavailable('Original local relay settings document required');
  const { owner, ownerGeneration, document, documentGeneration } = doc;
  const checkAdmission = ports.captureAdmission();
  const check = () => {
    checkAdmission();
    const now = ports.document();
    if (now?.owner !== owner || now.ownerGeneration !== ownerGeneration || now.document !== document ||
        now.documentGeneration !== documentGeneration) unavailable('Relay settings document or account changed');
  };
  check();
  return { owner, check };
}

function deployment(command: RelayCommand): command is Deploy {
  return command.type === 'deploy' || command.type === 'upgrade-deployment' || command.type === 'uninstall-deployment';
}

function needsTarget(command: RelayCommand) {
  return command.type !== 'state' && command.type !== 'refresh-account-relays' &&
    command.type !== 'self-app-update' && command.type !== 'dismiss-deploy-job';
}

function captureTarget(ports: RelayExecutorPorts, command: RelayCommand) {
  const target = ports.target(command);
  if (!target) {
    if (needsTarget(command)) unavailable('Original relay target required');
    return null;
  }
  const original = { ...target };
  if (!original.relayId || !original.revision ||
      ('relayId' in command && command.relayId !== original.relayId) ||
      ('sshHostId' in command && command.sshHostId !== original.sshHostId) ||
      (command.type === 'decide' && (original.requestId !== command.requestId || !original.memberKey || !original.member ||
        (command.approve && original.verified !== true))) ||
      ('deviceId' in command && original.member !== command.deviceId) ||
      (command.type === 'revoke-tenant' && original.member !== command.tenantId) ||
      (command.type === 'join-account-relay' && original.member !== command.ownerDeviceId)) unavailable('Relay operation target changed');
  return {
    original,
    check() {
      const now = ports.target(command);
      if (now?.relayId !== original.relayId || now.revision !== original.revision || now.member !== original.member ||
          now.verified !== original.verified || now.memberKey !== original.memberKey || now.requestId !== original.requestId || now.sshHostId !== original.sshHostId)
        unavailable('Relay request, member or deployment was replaced');
    },
  };
}

async function captureCredentials(ports: RelayExecutorPorts, owner: string, relayId: string | undefined, check: RelayCheck) {
  check();
  const access = ports.credentials() ?? storageUnavailable();
  const assertWriter = () => {
    check();
    if (ports.credentials() !== access) storageUnavailable();
    access.assertCompatibleWriter(owner);
    check();
  };
  assertWriter();
  const record = relayId ? await access.store.relayRecord(owner, relayId, assertWriter, ports.profileDir) : undefined;
  if (record && record.path !== ownerScopedPath(ports.profileDir, owner, 'device-link-relay', 'secrets', relayId + '.enc')) storageUnavailable();
  function currentRecord() {
    assertWriter();
    if (!record) storageUnavailable();
    return record;
  }
  return { assertWriter, currentRecord };
}

async function captureSsh(ports: RelayExecutorPorts, id: string, check: RelayCheck): Promise<Execute> {
  check();
  const pool = ports.pool();
  const host = pool?.get(id);
  if (!pool || !host || host.getStatus() !== 'ready') unavailable('Original connected SSH pool and host required');
  const authority = pool.captureAdmission();
  const configured = await pool.captureActionTarget(host.config);
  check();
  authority();
  const key = await host.captureReadyHostKey();
  const beforeSend = () => {
    check();
    authority();
    pool.assertReplyIdentity();
    configured();
    key.assertCurrent();
    if (ports.pool() !== pool || pool.get(id) !== host || host.getStatus() !== 'ready')
      unavailable('Original SSH host or pool changed');
  };
  beforeSend();
  return async (command, options) => {
    beforeSend();
    const result = await host.exec(command, {
      ...options,
      beforeDispatch() { options?.beforeDispatch?.(); beforeSend(); },
      beforeInput() { options?.beforeInput?.(); beforeSend(); },
    });
    beforeSend();
    return result;
  };
}

export function createSelfHostedRelayExecutor(ports: RelayExecutorPorts) {
  const jobs = new Map<string, symbol>();
  return (raw: unknown) => {
    let original: ReturnType<typeof captureDocument>;
    let currentTarget: RelayCheck = () => {};
    return runRelayCommand(raw, {
      remote: ports.remote,
      capture() {
        original = captureDocument(ports);
        return () => { original.check(); currentTarget(); };
      },
      changed: ports.changed,
      async execute(command, check) {
        const target = captureTarget(ports, command);
        if (target) currentTarget = target.check;
        const sshRequired = deployment(command) || command.type === 'check-server';
        if (sshRequired && !target?.original.sshHostId) unavailable('Original SSH deployment target required');
        const storage = await captureCredentials(ports, original.owner, target?.original.relayId, check);
        let checkJob: RelayCheck = () => {};
        const beforeEffect = () => { checkJob(); storage.assertWriter(); };
        const ssh = sshRequired ? await captureSsh(ports, target!.original.sshHostId!, beforeEffect) : null;
        const effects: Effects = {
          assertCurrent: beforeEffect,
          sign(sign) { beforeEffect(); return sign(); },
          async send(send) { beforeEffect(); const result = await send(beforeEffect); beforeEffect(); return result; },
          readCredential() { beforeEffect(); return storage.currentRecord().read(); },
          removeCredential() { beforeEffect(); storage.currentRecord().remove(); },
          updateCredential(update) {
            beforeEffect();
            const record = storage.currentRecord();
            record.write(update(record.read()));
          },
          publish(publish) { beforeEffect(); publish(); },
          ssh(script, options) { beforeEffect(); if (!ssh) unavailable('SSH is unavailable for this action'); return ssh(script, options); },
        };
        beforeEffect();
        if (!deployment(command)) return dispatchRelayCommand(createRelayActions(ports.operations(effects)), command);
        const deploy = ports.deployments;
        if (!deploy) unavailable('Verified relay deployment executor required');
        const key = JSON.stringify([original.owner, target!.original.sshHostId]);
        if (jobs.has(key)) return { ...deploy.snapshot(), error: 'BUSY' };
        const generation = Symbol();
        jobs.set(key, generation);
        checkJob = () => { if (jobs.get(key) !== generation) unavailable('Relay deployment retired'); };
        const retire = () => { if (jobs.get(key) === generation) jobs.delete(key); };
        let started = false;
        const reconcile = async () => {
          if (started) unavailable('Deployment job already started');
          started = true;
          try {
            beforeEffect();
            const actual = await deploy.inspect(command, effects);
            beforeEffect();
            if (actual === 'needed') await deploy.apply(command, effects);
            else if (actual !== 'satisfied') unavailable('Cannot verify remote deployment state');
          } finally { retire(); }
        };
        try { return deploy.start(command, reconcile, effects); } catch (error) { retire(); throw error; }
      },
    });
  };
}
