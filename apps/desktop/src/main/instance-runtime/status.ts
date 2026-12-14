import fs from "node:fs";
import path from "node:path";
import type { InstanceConfig } from "./config.js";
import type { PluginOauthPublicIdentity } from '@cindy/device-link';
import { AUTH_RECOVERY_CAPABILITIES } from "./auth-recovery.js";

const STATUS_POLL_INTERVAL_MS = 5_000;
const STATUS_HEARTBEAT_WRITE_INTERVAL_MS = 30_000;
const TEMP_WRITE_FLAGS =
  fs.constants.O_WRONLY
  | fs.constants.O_CREAT
  | fs.constants.O_EXCL
  | (fs.constants.O_NOFOLLOW ?? 0);

export type InstanceReadiness = Record<
  "auth" | "database" | "binaries" | "maker" | "deviceLink",
  boolean
>;

export function buildInstanceStatus(
  config: Pick<InstanceConfig, "deviceId">,
  readiness: InstanceReadiness,
  now: number,
  stopping = false,
  oauthIdentity?: PluginOauthPublicIdentity,
  authRecovery?: { version: 1; state: 'login-required' | 'ready' | 'pending' },
) {
  const ready = Object.values(readiness).every(Boolean);
  return {
    version: 1,
    instanceId: config.deviceId,
    phase: stopping ? "stopping" : ready ? "ready" : "starting",
    heartbeatAtMs: now,
    ...(authRecovery ? { authRecovery, authRecoveryCapabilities: [...AUTH_RECOVERY_CAPABILITIES] } : {}),
    ...(ready && !stopping && oauthIdentity ? {oauthIdentity} : {}),
    readiness: Object.fromEntries(
      Object.entries(readiness).map(([component, passed]) => [
        component,
        passed ? "ready" : "not-ready",
      ]),
    ),
    idle: {
      maySuspend: false,
      blockers: ["activity-unknown"],
      lastBusyAtMs: now,
      nextWakeAtMs: null,
    },
  };
}

export function startInstanceStatus(
  config: InstanceConfig,
  read: () => InstanceReadiness,
  onFailure: () => void,
  readOauthIdentity: () => PluginOauthPublicIdentity | undefined | Promise<PluginOauthPublicIdentity | undefined> = () => undefined,
  readAuthRecovery: () => { version: 1; state: 'login-required' | 'ready' | 'pending' } | undefined = () => undefined,
): () => void {
  let epoch = 0;
  let inflight = false;
  let dirReady = false;
  let lastWrittenSignature: string | null = null;
  let lastWrittenAtMs = 0;
  const statusDir = path.dirname(config.statusFile);
  const periodicTemp = `${config.statusFile}.${process.pid}.tmp`;
  const stoppingTemp = `${config.statusFile}.${process.pid}.stopping.tmp`;

  const writeAtomicSync = (tempPath: string, payload: string): void => {
    let fd: number | null = null;
    try {
      if (!dirReady) {
        fs.mkdirSync(statusDir, { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      fs.rmSync(tempPath, { force: true });
      fd = fs.openSync(tempPath, TEMP_WRITE_FLAGS, 0o600);
      fs.writeFileSync(fd, payload, "utf8");
      const handle = fd;
      fd = null;
      fs.closeSync(handle);
      fs.renameSync(tempPath, config.statusFile);
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          void 0;
        }
      }
      fs.rmSync(tempPath, { force: true });
    }
  };

  const writeStoppingSync = (): void => {
    ++epoch;
    try {
      const payload = JSON.stringify(
        buildInstanceStatus(config, read(), Date.now(), true, undefined, readAuthRecovery()),
      );
      writeAtomicSync(stoppingTemp, payload);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") dirReady = false;
      onFailure();
    }
  };

  const write = async (): Promise<void> => {
    if (inflight) return;
    inflight = true;
    const generation = ++epoch;
    try {
      const oauthIdentity = await readOauthIdentity();
      if (generation !== epoch) return;
      const now = Date.now();
      const readiness = read();
      const authRecovery = readAuthRecovery();
      const signature = JSON.stringify(
        buildInstanceStatus(config, readiness, 0, false, oauthIdentity, authRecovery),
      );
      if (
        signature === lastWrittenSignature
        && now >= lastWrittenAtMs
        && now - lastWrittenAtMs < STATUS_HEARTBEAT_WRITE_INTERVAL_MS
      ) {
        return;
      }
      const payload = JSON.stringify(
        buildInstanceStatus(config, readiness, now, false, oauthIdentity, authRecovery),
      );
      writeAtomicSync(periodicTemp, payload);
      lastWrittenSignature = signature;
      lastWrittenAtMs = now;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") dirReady = false;
      onFailure();
    } finally {
      if (generation === epoch) inflight = false;
    }
  };

  void write();
  const timer = setInterval(() => { void write(); }, STATUS_POLL_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    writeStoppingSync();
  };
}
