import { BILLING_IPC } from '../hostIpcEntries/billing.js';
import { CINDY_MEDIA_IPC } from '../hostIpcEntries/cindyMedia.js';
import { CLOUD_INSTANCE_DIRECTORY_IPC } from '../hostIpcEntries/cloudInstanceDirectory.js';
import { COMPANION_CLOUD_IPC } from '../hostIpcEntries/companionCloud.js';
import { COMPANION_PACKAGES_IPC } from '../hostIpcEntries/companionPackages.js';
import { COMPANION_PROFILE_IPC } from '../hostIpcEntries/companionProfile.js';
import { DATABASE_SIZE_WARNING_IPC } from '../hostIpcEntries/databaseSizeWarning.js';
import { LEARN_IPC } from '../hostIpcEntries/learn.js';
import { LOCAL_DB_RECORDS_IPC } from '../hostIpcEntries/localDbRecords.js';
import { MAKER_AGENT_RESOURCE_SETTINGS_IPC } from '../hostIpcEntries/makerAgentResourceSettings.js';
import { MAKER_CORE_SETTINGS_IPC } from '../hostIpcEntries/makerCoreSettings.js';
import { MAKER_MEMORY_IPC } from '../hostIpcEntries/makerMemory.js';
import { MAKER_MEMORY_ENTRIES_IPC } from '../hostIpcEntries/makerMemoryEntries.js';
import { MAKER_MEMORY_SETTINGS_IPC } from '../hostIpcEntries/makerMemorySettings.js';
import { MAKER_USAGE_IPC } from '../hostIpcEntries/makerUsage.js';
import { MEDIA_PLAN_IPC } from '../hostIpcEntries/mediaPlan.js';
import { OWNER_LOCATION_READS_IPC } from '../hostIpcEntries/ownerLocationReads.js';
import { OWNER_LOCATION_RESETS_IPC } from '../hostIpcEntries/ownerLocationResets.js';
import { PERSONALIZATION_IPC } from '../hostIpcEntries/personalization.js';
import { PROFILE_IPC } from '../hostIpcEntries/profile.js';
import { PROJECT_IMPORTS_IPC } from '../hostIpcEntries/projectImports.js';
import { SAVED_SETTINGS_IPC } from '../hostIpcEntries/savedSettings.js';

export const families = {
  'billing': BILLING_IPC,
  'cindy-media': CINDY_MEDIA_IPC,
  'cloud-instance-directory': CLOUD_INSTANCE_DIRECTORY_IPC,
  'companion-cloud': COMPANION_CLOUD_IPC,
  'companion-packages': COMPANION_PACKAGES_IPC,
  'companion-profile': COMPANION_PROFILE_IPC,
  'database-size-warning': DATABASE_SIZE_WARNING_IPC,
  'learn': LEARN_IPC,
  'local-db-records': LOCAL_DB_RECORDS_IPC,
  'maker-agent-resource-settings': MAKER_AGENT_RESOURCE_SETTINGS_IPC,
  'maker-core-settings': MAKER_CORE_SETTINGS_IPC,
  'maker-memory': MAKER_MEMORY_IPC,
  'maker-memory-entries': MAKER_MEMORY_ENTRIES_IPC,
  'maker-memory-settings': MAKER_MEMORY_SETTINGS_IPC,
  'maker-usage': MAKER_USAGE_IPC,
  'media-plan': MEDIA_PLAN_IPC,
  'owner-location-reads': OWNER_LOCATION_READS_IPC,
  'owner-location-resets': OWNER_LOCATION_RESETS_IPC,
  'personalization': PERSONALIZATION_IPC,
  'profile': PROFILE_IPC,
  'project-imports': PROJECT_IMPORTS_IPC,
  'saved-settings': SAVED_SETTINGS_IPC,
};
