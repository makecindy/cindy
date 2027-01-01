import { billingFamily } from '../billing.js';
import { cindyMediaFamily } from '../cindy-media.js';
import { cloudInstanceDirectoryFamily } from '../cloud-instance-directory.js';
import { companionCloudAssembly } from '../companion-cloud.js';
import { companionPackagesFamily } from '../companion-packages.js';
import { companionProfileFamily } from '../companion-profile.js';
import { learnAssembly } from '../learn.js';
import { localDbRecordsAssembly } from '../local-db-records.js';
import { makerAgentResourceSettingsFamily } from '../maker-agent-resource-settings.js';
import { mediaPlanAssembly } from '../media-plan.js';
import { ownerLocationResetAssembly } from '../owner-location-resets.js';
import { personalizationAssembly } from '../personalization.js';
import { profileFamily } from '../profile.js';
import { projectImportsAssembly } from '../project-imports.js';
import { savedSettingsFamily } from '../saved-settings.js';

export const families = [
  billingFamily,
  cindyMediaFamily,
  cloudInstanceDirectoryFamily,
  companionCloudAssembly,
  companionPackagesFamily,
  companionProfileFamily,
  learnAssembly,
  localDbRecordsAssembly,
  makerAgentResourceSettingsFamily,
  mediaPlanAssembly,
  ownerLocationResetAssembly,
  personalizationAssembly,
  profileFamily,
  projectImportsAssembly,
  savedSettingsFamily,
] as const;
