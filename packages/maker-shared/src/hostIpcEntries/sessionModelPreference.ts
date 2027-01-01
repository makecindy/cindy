import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true } as const;
export const SESSION_MODEL_PREFERENCE_IPC = [{
  channel: 'maker:set-session-model-pref', contractVersion: 1, audience: ['local'], nativeOnly: true,
  access: 'write', awaitsAcceptedWork: true, sender: 'trusted-app-renderer',
  params: [{ type: 'object', properties: {
    sessionId: id, providerId: id, model: id, agent: { type: 'string', enum: ['claude-code', 'codex', 'pi'] },
    effort: { type: 'string', optional: true }, fast: { type: 'oneOf', optional: true,
      variants: [{ type: 'boolean' }, { type: 'string', enum: ['ultrafast'] }] },
  } }],
  result: { type: 'void' },
}] as const satisfies readonly HostIpcEntry[];
