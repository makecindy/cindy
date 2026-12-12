import { recycleManagedWorktree } from './managedRecycle.js';
import {
  assertPrecreatedSessionNotCancelled,
  sealPrecreatedSessionCancellation,
  withPrecreatedSessionOperationLock,
} from './precreatedCancellation.js';
import { configureWorktreeManagerPorts, type WorktreeManagerPorts } from './WorktreeManagerPorts.js';

const ports: WorktreeManagerPorts = {
  assertPrecreatedSessionNotCancelled: (...args) => assertPrecreatedSessionNotCancelled(...args),
  sealPrecreatedSessionCancellation: (...args) => sealPrecreatedSessionCancellation(...args),
  withPrecreatedSessionOperationLock: (...args) => withPrecreatedSessionOperationLock(...args),
  recycleManagedWorktree: (...args) => recycleManagedWorktree(...args),
};

configureWorktreeManagerPorts(ports);
