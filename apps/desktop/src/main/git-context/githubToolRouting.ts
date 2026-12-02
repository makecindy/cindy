import type { InvokeResultPayload } from '@cindy/device-link';
import type { GithubReadMethod } from '@cindy/maker-shared';
import { GITHUB_MANAGE_PLUGIN_PRS_METHOD } from '../../shared/githubReadInvoke.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { requireString, throwIpcError } from '../utils/ipcValidate.js';
import { findGithubPrSessions, manageGithubPrs, readGithub } from './githubReadRuntime.js';

const MANAGE_PRS = 'manage_session_prs';
const FIND_PR_SESSIONS = 'find_pr_sessions';

interface GithubToolCaller {
  sessionId?: string;
  plugin?: { id: string; assertCurrent(): void };
}

interface GithubInvokePayload {
  method: string;
  args: Record<string, unknown>;
  pluginId?: string;
}

/** Route by explicit device or a qualified target. The caller task is only a management default. */
export async function callGithubHelper(
  method: string,
  args: Record<string, unknown>,
  caller: GithubToolCaller,
  ports: {
    deviceId: string;
    invokeRemote?(device: string, payload: GithubInvokePayload): Promise<InvokeResultPayload>;
  },
): Promise<Record<string, unknown>> {
  let device = typeof args.device === 'string' && args.device !== 'local' ? args.device : undefined;
  let sessionId: string | undefined;
  if (method === MANAGE_PRS) {
    const target = typeof args.session_id === 'string' ? args.session_id : caller.sessionId;
    if (!target) throw new Error('SESSION_REQUIRED');
    const parts = target.split('::');
    if (parts.length > 2 || parts.some(part => !part)) throw new Error('INVALID_SESSION');
    if (parts.length === 2) {
      if (device && device !== parts[0]) throw new Error('DEVICE_MISMATCH');
      device = parts[0];
    }
    sessionId = parts.at(-1);
  }

  const localArgs = sessionId ? { ...args, session_id: sessionId } : args;
  const { plugin } = caller;
  if (device && device !== ports.deviceId) {
    if (!ports.invokeRemote) throw new Error('REMOTE_GITHUB_UNAVAILABLE');
    // An older receiver must reject before touching the association table.
    const pluginWrite = plugin && method === MANAGE_PRS && args.action !== 'list';
    const remote = await ports.invokeRemote(device, pluginWrite
      ? { method: GITHUB_MANAGE_PLUGIN_PRS_METHOD, args: localArgs, pluginId: plugin.id }
      : { method, args: localArgs });
    if (!remote.ok) {
      const { error } = remote;
      const unsupported = error.message.startsWith('GITHUB_READ_UNSUPPORTED') || (
        (pluginWrite || method === FIND_PR_SESSIONS) && (error.code === 'CHANNEL_NOT_ALLOWED'
          || error.message === '[INVALID_PARAMS] Unknown GitHub read method'));
      return { ok: false, errorCode: unsupported ? 'GITHUB_READ_UNSUPPORTED' : 'REMOTE_GITHUB_UNAVAILABLE', error };
    }
    return remote.result as Record<string, unknown>;
  }

  if (sessionId) {
    const origin = plugin ? `plugin:${plugin.id}` : `agent:${caller.sessionId}`;
    return manageGithubPrs(sessionId, localArgs, origin, plugin?.assertCurrent);
  }
  if (method === FIND_PR_SESSIONS) return findGithubPrSessions(localArgs);
  return readGithub(method as GithubReadMethod, localArgs);
}

/** The actual transport supplies the source and target-owner guard, outside the request payload. */
export async function handleGithubReadInvoke(
  payload: unknown,
  source: 'local' | 'same-account' | 'scoped',
  assertOwnerCurrent: () => void,
  assertPluginLinkCurrent?: () => void,
): Promise<Record<string, unknown>> {
  if (source === 'scoped') throwIpcError('PERMISSION_DENIED', 'GitHub tools require the same Cindy account');
  const input = payload as { method?: unknown; args?: unknown; pluginId?: unknown };
  if (input?.method === MANAGE_PRS) {
    const args = input.args as Record<string, unknown>;
    return manageGithubPrs(requireString(args?.session_id, 'session_id'), args);
  }
  if (input?.method === GITHUB_MANAGE_PLUGIN_PRS_METHOD) {
    if (source !== 'same-account' || !assertPluginLinkCurrent)
      throwIpcError('PERMISSION_DENIED', 'Expected a same-account Host invocation');
    if (!isGhostInstanceId(input.pluginId)) throwIpcError('INVALID_PARAMS', 'Invalid plugin identity');
    const args = input.args as Record<string, unknown>;
    const assertCurrent = () => { assertPluginLinkCurrent(); assertOwnerCurrent(); };
    assertCurrent();
    return manageGithubPrs(requireString(args?.session_id, 'session_id'), args, `plugin:${input.pluginId}`, assertCurrent);
  }
  if (input?.method === FIND_PR_SESSIONS) {
    if (source !== 'same-account') throwIpcError('PERMISSION_DENIED', 'Expected a same-account Host invocation');
    assertOwnerCurrent();
    const result = await findGithubPrSessions(input.args, true);
    assertOwnerCurrent();
    return result;
  }
  if (input?.method !== 'get_pr_status' && input?.method !== 'get_pr_changes' && input?.method !== 'get_pr_details')
    throwIpcError('INVALID_PARAMS', 'Unknown GitHub read method');
  return readGithub(input.method, input.args);
}
