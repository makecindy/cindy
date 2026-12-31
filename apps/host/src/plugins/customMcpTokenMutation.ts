export interface HostMcpTokenCredentials {
  read(key: string): string | null;
  write?(key: string, value: string, assertCommit?: () => void): void;
  remove?(key: string, assertCommit?: () => void): void;
  readCiphertext?(key: string): string | null;
  writeCiphertext?(key: string, ciphertext: string, assertCommit?: () => void): void;
}

export interface CustomMcpTokenMutationDeps {
  credentials: HostMcpTokenCredentials;
  assertCurrent(): void;
  assertWritable?(): void;
  onFailure(operation: 'write' | 'remove', stage: string, reason: string): void;
}

type Snapshot =
  | { restorable: true; raw?: string | null; plain?: string | null }
  | { restorable: false };

function readSnapshot(
  deps: CustomMcpTokenMutationDeps,
  operation: 'write' | 'remove',
  key: string,
): Snapshot {
  if (deps.credentials.readCiphertext) {
    try {
      return { restorable: true, raw: deps.credentials.readCiphertext(key) };
    } catch {
      deps.onFailure(operation, 'snapshot', 'read_failed');
      return { restorable: false };
    }
  }
  try {
    return { restorable: true, plain: deps.credentials.read(key) };
  } catch {
    deps.onFailure(operation, 'snapshot', 'read_failed');
    return { restorable: false };
  }
}

function restoreSnapshot(
  deps: CustomMcpTokenMutationDeps,
  key: string,
  snapshot: Extract<Snapshot, { restorable: true }>,
): void {
  const assertCommit = () => deps.assertCurrent();
  if (snapshot.raw !== undefined) {
    if (snapshot.raw === null) {
      if (!deps.credentials.remove) throw new Error('MCP credential remove unavailable');
      deps.credentials.remove(key, assertCommit);
    } else {
      if (!deps.credentials.writeCiphertext) throw new Error('MCP credential raw write unavailable');
      deps.credentials.writeCiphertext(key, snapshot.raw, assertCommit);
    }
    return;
  }
  if (snapshot.plain === undefined) return;
  if (snapshot.plain === null) {
    if (!deps.credentials.remove) throw new Error('MCP credential remove unavailable');
    deps.credentials.remove(key, assertCommit);
    return;
  }
  if (!deps.credentials.write) throw new Error('MCP credential write unavailable');
  deps.credentials.write(key, snapshot.plain, assertCommit);
}

export function writeCustomMcpToken(
  deps: CustomMcpTokenMutationDeps,
  key: string,
  token: string,
): (() => boolean) | null {
  if (!deps.credentials.write) {
    deps.onFailure('write', 'store', 'unavailable');
    return null;
  }
  let snapshot: Snapshot;
  try {
    deps.assertCurrent();
    deps.assertWritable?.();
    snapshot = readSnapshot(deps, 'write', key);
  } catch {
    deps.onFailure('write', 'store', 'write_failed');
    return null;
  }
  if (!snapshot.restorable) return null;
  let writeAttempted = false;
  try {
    deps.assertCurrent();
    deps.assertWritable?.();
    writeAttempted = true;
    deps.credentials.write(key, token.trim(), () => deps.assertCurrent());
  } catch {
    deps.onFailure('write', 'store', 'write_failed');
    if (!writeAttempted) return null;
    try {
      deps.assertCurrent();
      deps.assertWritable?.();
      restoreSnapshot(deps, key, snapshot);
    } catch {
      deps.onFailure('write', 'rollback', 'rollback_failed');
      throw new Error('MCP_TOKEN_RESTORE_FAILED');
    }
    return null;
  }
  return () => {
    try {
      deps.assertCurrent();
      deps.assertWritable?.();
      restoreSnapshot(deps, key, snapshot);
      return true;
    } catch {
      deps.onFailure('write', 'rollback', 'rollback_failed');
      return false;
    }
  };
}

export function removeCustomMcpToken(
  deps: CustomMcpTokenMutationDeps,
  key: string,
): (() => boolean) | null {
  if (!deps.credentials.remove) {
    deps.onFailure('remove', 'store', 'unavailable');
    return null;
  }
  let snapshot: Snapshot;
  try {
    deps.assertCurrent();
    deps.assertWritable?.();
    snapshot = readSnapshot(deps, 'remove', key);
  } catch {
    deps.onFailure('remove', 'store', 'remove_failed');
    return null;
  }
  if (!snapshot.restorable) return null;
  try {
    deps.assertCurrent();
    deps.assertWritable?.();
    deps.credentials.remove(key, () => deps.assertCurrent());
  } catch {
    deps.onFailure('remove', 'store', 'remove_failed');
    return null;
  }
  return () => {
    try {
      deps.assertCurrent();
      deps.assertWritable?.();
      restoreSnapshot(deps, key, snapshot);
      return true;
    } catch {
      deps.onFailure('remove', 'rollback', 'rollback_failed');
      return false;
    }
  };
}
