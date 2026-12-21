import type { KeyObject } from 'node:crypto';
import type { ContributionDevicePublication, ContributionSessionPublication } from '../agent/wave4/plugin43/contributionExecutionCore.js';

interface ContributionOwners {
  sessionContribution(): ContributionSessionPublication | null;
  devicePublication(): ContributionDevicePublication | null;
}

let windowKey: () => KeyObject | undefined = () => undefined;
let owners: ContributionOwners | null = null;

export function shareHostWindowKey<T extends { read(): KeyObject | undefined }>(binding: T): T {
  windowKey = binding.read;
  return binding;
}

export function hostWindowKey(): KeyObject | undefined {
  return windowKey();
}

export function adoptContributionOwners<T extends ContributionOwners>(next: T): T {
  owners = next;
  return next;
}

export const liveSessionContribution = () => owners?.sessionContribution() ?? null;
export const liveDevicePublication = () => owners?.devicePublication() ?? null;
