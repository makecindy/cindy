import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { homedir } from 'node:os';
import { SSH_ACCESS_CHANNEL, SSH_TUNNEL_CHANNEL } from '@cindy/device-link';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { probePinnedSshHost } from '@cindy/maker-remote-ssh/host-keys';
import { createSshTunnelForwarders } from '../../../desktop/src/main/ssh-access/sshTunnelForwarder.js';
import { probeSshBanner } from '../../../desktop/src/main/ssh-access/sshdProbe.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { hostPackagedReleaseIdentity } from '../runtime-layout.mjs';
import { createReleasedSshLaunchFence } from '../ssh/sshLaunchFenceCore.js';
import { createDeviceTunnelAuthorityCore } from '../ssh/deviceTunnelAuthorityCore.js';
import { createDeviceHostConfigCore } from '../ssh/deviceHostConfigCore.js';
import { createDeviceControllerLifecycleCore, type SshControllerSource } from '../ssh/deviceControllerLifecycleCore.js';
import { wireRemoteSsh } from './wiring/remote-ssh.js';
import type { Wave4SshServices } from './wiring/wave4-ssh.js';

const fence = createReleasedSshLaunchFence(hostPackagedReleaseIdentity);
function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Device SSH service unavailable');
}

type Location = Pick<SshControllerSource['ports']['directory'], 'homeDir' | 'captureLaunchFence' | 'accountInfo'>;

export function wireSshDeviceHosts(s: Wave4SshServices, location?: Location) {
  const ssh = wireRemoteSsh(s);
  return createDeviceControllerLifecycleCore(request => {
    const captured = s.captureSshController?.();

    const confirmations = s.targetedConfirmations;
    const lease = s.admission;
    if (!captured || !confirmations || !lease) return null;
    const { runtime } = ssh.sshManagement(request);
    const management = runtime.management ?? unavailable();
    const { link, invokeRemoteWorker } = captured;
    const home = location?.homeDir ?? homedir();
    const profile = s.profileDir;
    const database = getCurrentDbClientSnapshot() ?? unavailable();
    const check = () => {
      captured.current();
      if (getCurrentDbClientSnapshot() !== database || runtime !== s.hostSsh || management !== runtime.management || s.admission !== lease ||
          s.profileDir !== profile || s.targetedConfirmations !== confirmations) unavailable();
      runtime.pool.assertReplyIdentity();
    };
    return {
      check, link,
      ports: {
        directory: { profileDir: profile, homeDir: home, captureLaunchFence: location?.captureLaunchFence ?? fence, accountInfo: location?.accountInfo,
          captureWriteAdmission: () => captureHostTaskWriteAdmission(s.taskWriteAdmission, {
            owner: s.taskWriteAdmission.readOwnerStamp(),
          }),
        },
        admission: () => s.admission,
        holdGeneration: () => s.taskWriteAdmission.profileHoldGeneration(),
        captureDocument: confirmations.captureDocument,
      },
      create(current) {
        const pending = new Set<Promise<unknown>>();
        const directory = runtime.pool.directory;
        const log = s.hostLog;
        const controlDisabled = (id: string) => !link.peer(id) || captured.sshDeviceControlDisabled(id);
        const authorize = (id: string) => {
          current();
          management.assertCurrent();
          if (controlDisabled(id)) unavailable();
          const guard = link.guard(id);
          return () => {
            current();
            management.assertCurrent();
            guard();
            if (controlDisabled(id)) unavailable();
          };
        };
        async function invoke(id: string, channel: string, request: unknown, validate?: () => void) {
          const peer = authorize(id);
          const admit = () => { peer(); validate?.(); };
          admit();
          const work = invokeRemoteWorker(id, channel, [request], admit, true);
          pending.add(work);
          try {
            const reply = await work;
            admit();
            return reply;
          } finally { pending.delete(work); }
        }
        const authority = createDeviceTunnelAuthorityCore(authorize);
        const tunnels = authority.bind(createSshTunnelForwarders({
          invoke: (id, request) => invoke(id, SSH_TUNNEL_CHANNEL, request, () => authority.check(id)),
          onLinkClosed: (id, listener) => captured.onRemoteLinkClosed(peer => { if (peer === id) listener(); }),
          log,
        }));
        const config = createDeviceHostConfigCore(profile, home, {
          current,
          async pin(alias, fingerprint, validate) {
            await directory.pinDevice(alias, fingerprint, validate);
          },
          warn: message => log.warn(message),
          referenced(id) {
            current();
            if (!database.client.withMemberDatabase) unavailable();
            return database.client.withMemberDatabase(db => !!db.prepare(
              "SELECT 1 FROM sessions WHERE remote_host_id=? AND status != 'deleted' LIMIT 1").get(id));
          },
        });
        return {
          ...config, tunnels, log, controlDisabled,
          async afterHostPublished(validate) {
            validate();
            await management.withCaller(validate, () => management.reload());
            validate();
          },
          selfDeviceId: () => link.self() ?? null,
          peer: link.peer,
          onPeerChange: link.onPeerChange,
          capturePeer: authorize,
          assertWritePorts() { current(); management.assertCurrent(); },
          invoke: (id, request, validate) => invoke(id, SSH_ACCESS_CHANNEL, request, validate),
          generateKeyPair: generateOpenSshEd25519KeyPair,
          probeAddress: (host, port, fingerprint) => fingerprint
            ? probePinnedSshHost(host, port, fingerprint)
            : probeSshBanner(port, { host }),
          onChanged() {
            current();
            s.eventHub.publish({ type: 'plugin_push', channel: 'ssh-device-hosts:changed', payload: null,
              ownerStamp: s.taskWriteAdmission.readOwnerStamp() });
          },
          async drain() {
            tunnels.retain(() => false);
            await Promise.allSettled([...pending]);
          },
        };
      },
    };
  });
}
