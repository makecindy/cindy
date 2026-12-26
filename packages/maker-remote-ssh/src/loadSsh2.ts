function importSsh2() {
  return import('ssh2');
}

let pending: ReturnType<typeof importSsh2> | undefined;

export function loadSsh2() {
  pending ??= importSsh2().catch(error => {
    pending = undefined;
    throw error;
  });
  return pending;
}
