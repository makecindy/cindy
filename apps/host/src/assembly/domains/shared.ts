import { billingFamily } from '../billing.js';
import { companionCloudAssembly } from '../companion-cloud.js';
import { companionProfileFamily } from '../companion-profile.js';
import { learnAssembly } from '../learn.js';
import { localDbRecordsAssembly } from '../local-db-records.js';
import { makerAgentResourceSettingsFamily } from '../maker-agent-resource-settings.js';
import { mediaPlanAssembly } from '../media-plan.js';
import { ownerLocationResetAssembly } from '../owner-location-resets.js';
import { personalizationAssembly } from '../personalization.js';
import { profileFamily } from '../profile.js';

export const families = [
  billingFamily,
  companionCloudAssembly,
  companionProfileFamily,
  learnAssembly,
  localDbRecordsAssembly,
  makerAgentResourceSettingsFamily,
  mediaPlanAssembly,
  ownerLocationResetAssembly,
  personalizationAssembly,
  profileFamily,
] as const;
