import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import type { createOwnedSshRuntime } from '../../ssh/owned-runtime.js';
import { setupSshKeyGenerator, type SetupSshHostPorts } from './setupSshHostsCore.js';

type Assemble = typeof assembleSshDirectoryOperations;
type OperationPorts = Parameters<Assemble>[0];

export interface SetupTransferSshSources {
  pool: OperationPorts['pool'];
  management: Pick<ReturnType<typeof createOwnedSshRuntime>, 'list' | 'reload' | 'withCaller' | 'assertCurrent'>;
  directory: OperationPorts['directory'];
  lease: Parameters<Assemble>[1];
  noSessionReferences(id: string): void;
  operations: Assemble;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The SSH owner changed during setup');
}

export function hostSetupSshPorts(sources: SetupTransferSshSources, assertCurrent: () => void): SetupSshHostPorts {
  const { pool, management, directory } = sources;
  const current = () => { assertCurrent(); management.assertCurrent(); };
  const generate = setupSshKeyGenerator(directory.homeDir);

  function operations(check: () => void) {
    const guard = () => { current(); check(); };
    guard();
    const ports: OperationPorts = {
      pool,
      directory: {
        ...directory,
        captureWriteAdmission() {
          guard();
          const write = directory.captureWriteAdmission();
          return () => { guard(); write(); };
        },
      },
      assertSettingsIdentity() { guard(); pool.assertReplyIdentity(); },
      noSessionReferences(id) { guard(); sources.noSessionReferences(id); },
      async refreshAfterEdit(id, change, before, locked) {
        const validate = () => { guard(); locked(); };
        validate();
        if (pool.get(id) !== before) unavailable();
        const snapshot = await management.withCaller(validate, () => management.reload());
        validate();
        const host = snapshot.hosts.find(row => row.config.id === id);
        if (snapshot.diagnostic || (change === 'remove' ? !!host : !host)) unavailable();
        return host ?? null;
      },
      loadModel: unavailable,
      authorizedDirectory: () => false,
      selectedRoot: () => null,
      git: { findProjects: unavailable, isCurrentOwner: () => false },
      accessTarget: () => null,
      accessController: () => null,
    };
    const document = { source: 'local' as const, current() { guard(); return true; } };
    return sources.operations(ports, sources.lease)(document, new AbortController().signal, guard);
  }

  return {
    async hydrate() {
      current();
      await management.withCaller(current, () => management.list());
      current();
    },
    hosts: () => pool.directory.list(),
    trust: {
      async get(key) {
        current();
        const fingerprint = await pool.directory.trusted(key);
        current();
        return fingerprint;
      },
      async pin(key, fingerprint, expected, isCurrent) {
        if (expected !== null) throwIpcError('PRECONDITION_FAILED', 'Setup cannot replace a trusted SSH host key');
        return pool.directory.pinFirst(key, fingerprint, () => {
          current();
          if (isCurrent?.() === false) unavailable();
        });
      },
    },
    mutate: async (change, raw, check) => operations(check)[change](raw),
    async connect(id) {
      current();
      await pool.connectForCatalog(id);
      current();
    },
    async disconnect(id) {
      await pool.disconnect(id);
    },
    generateKey: check => generate(() => { current(); check(); }),
  };
}
