import { certificateGeneration, delegationPrincipalMatches, type Delegation, type DeviceCertificate, type DeviceView } from '@cindy/agent-net-protocol';

interface Directory {
  readonly devices: DeviceView[];
  readonly delegations?: Delegation[];
}

type Credential = DeviceCertificate | Delegation;

export function sameMemberAuthority(previous: DeviceCertificate, next: DeviceCertificate): boolean {
  return previous.signingKey === next.signingKey && previous.transportKey === next.transportKey
    && previous.role === next.role && certificateGeneration(previous) === certificateGeneration(next);
}

function sameAuthority(previous: Credential, next: Credential): boolean {
  if ('guestDeviceId' in previous) return 'guestDeviceId' in next && delegationPrincipalMatches(previous, next);
  return 'deviceId' in next && sameMemberAuthority(previous, next);
}

function replacesRemoved(removed: Credential, next: Credential): boolean {
  if (next.issuedAt <= removed.issuedAt || sameAuthority(removed, next)) return false;
  if ('guestDeviceId' in removed) return 'guestDeviceId' in next;
  return 'deviceId' in next && (certificateGeneration(removed) === undefined || certificateGeneration(next) !== undefined);
}

function snapshot(directory: Directory) {
  const credentials = new Map<string, Credential>();
  for (const { certificate } of directory.devices) credentials.set(certificate.deviceId, certificate);
  for (const grant of directory.delegations ?? []) credentials.set('guest:' + grant.id, grant);
  return credentials;
}

export class RelayHandoffDirectory {
  private previous?: Map<string, Credential>;
  private readonly removed = new Map<string, Credential>();

  begin(directory: Directory): void {
    this.previous = snapshot(directory);
  }

  end(): void {
    this.previous = undefined;
  }

  observePrevious(directory: Directory): boolean {
    if (!this.previous) return false;
    const next = snapshot(directory);
    let changed = false;
    for (const [id, prior] of this.previous) {
      const current = next.get(id);
      if (current && sameAuthority(prior, current)) continue;
      const removed = this.removed.get(id);
      if (!removed || prior.issuedAt >= removed.issuedAt) this.removed.set(id, prior);
      changed = true;
    }
    this.previous = next;
    return changed;
  }

  restrict(devices: DeviceView[], delegations?: Delegation[]): Directory {
    if (!this.removed.size) return { devices, delegations };
    const present = new Set<string>();
    const allowed = (id: string, credential: Credential) => {
      const removed = this.removed.get(id);
      if (!removed) return true;
      present.add(id);
      return replacesRemoved(removed, credential);
    };
    const result = {
      devices: devices.filter(({ certificate }) => allowed(certificate.deviceId, certificate)),
      delegations: delegations?.filter(grant => allowed('guest:' + grant.id, grant)),
    };
    if (!this.previous) for (const id of this.removed.keys()) {
      if (!present.has(id) && (delegations || !id.startsWith('guest:'))) this.removed.delete(id);
    }
    return result;
  }
}
