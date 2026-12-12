import { wireAutomation, type AutomationServices } from './automation.js';
import { wireCore, type CoreServices } from './core.js';
import { wireGroupChat, type GroupChatServices } from './group-chat.js';
import { wireIm, type ImServices } from './im.js';
import { wirePlugins, type PluginsServices } from './plugins.js';
import { wireProfileModels, type ProfileModelsServices } from './profile-models.js';
import { wireRemoteSsh, type RemoteSshServices } from './remote-ssh.js';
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
  & WorktreesServices;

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
  };
}
