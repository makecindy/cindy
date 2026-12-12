import { wireAccountsCompanions, type AccountsCompanionsServices } from './accounts-companions.js';
import { wireAutomation, type AutomationServices } from './automation.js';
import { wireCatalogsCredentials, type CatalogsCredentialsServices } from './catalogs-credentials.js';
import { wireCore, type CoreServices } from './core.js';
import { wireDevicesOrca, type DevicesOrcaServices } from './devices-orca.js';
import { wireGroupChat, type GroupChatServices } from './group-chat.js';
import { wireImConnections, type ImConnectionsServices } from './im-connections.js';
import { wireIm, type ImServices } from './im.js';
import { wirePluginOperations, type PluginOperationsServices } from './plugin-operations.js';
import { wirePlugins, type PluginsServices } from './plugins.js';
import { wireProfileModels, type ProfileModelsServices } from './profile-models.js';
import { wireRemoteSsh, type RemoteSshServices } from './remote-ssh.js';
import { wireSessionRecords, type SessionRecordsServices } from './session-records.js';
import { wireSessions, type SessionsServices } from './sessions.js';
import { wireWorktrees, type WorktreesServices } from './worktrees.js';
import type { HostAssemblySources } from '../context.js';

type HostWiringServices =
  AutomationServices
  & CoreServices
  & GroupChatServices
  & ImServices
  & PluginsServices
  & ProfileModelsServices
  & RemoteSshServices
  & SessionsServices
  & WorktreesServices
  & AccountsCompanionsServices
  & CatalogsCredentialsServices
  & DevicesOrcaServices
  & ImConnectionsServices
  & PluginOperationsServices
  & SessionRecordsServices;

export function hostAssemblySources(ports: HostWiringServices): HostAssemblySources {
  return {
    ...wireGroupChat(ports),
    ...wireSessions(ports),
    ...wirePlugins(ports),
    ...wireWorktrees(ports),
    ...wireAutomation(ports),
    ...wireRemoteSsh(ports),
    ...wireIm(ports),
    ...wireProfileModels(ports),
    ...wireCore(ports),
    ...wireAccountsCompanions(ports),
    ...wireCatalogsCredentials(ports),
    ...wireDevicesOrca(ports),
    ...wireImConnections(ports),
    ...wirePluginOperations(ports),
    ...wireSessionRecords(ports),
  };
}
