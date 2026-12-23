import { describe, expect, it } from 'vitest';

import { PiAgent } from '../index.js';
import type { AgentDeps } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

function buildAgent(): PiAgent {
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({ authenticated: true, identity: 't', authSource: 'api-key' as const }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({}),
    },
    runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
    binaryPath: '/nonexistent/pi',
    logger: noopLogger,
    capabilityAdditions: { availableModels: [] },
  };
  return new PiAgent(deps);
}

describe('PiAgent capabilities contract', () => {
  it('declares permission modes strict→wide with ask first (unattended clamp safety)', () => {
    const ids = buildAgent().capabilities.permissionModes.map((m) => m.id);
    expect(ids).toEqual(['ask', 'auto', 'bypassPermissions']);
    expect(ids[0]).toBe('ask');
    expect(ids[ids.length - 1]).toBe('bypassPermissions');
  });

  it('every permission mode ships an English fallback label + description', () => {
    for (const m of buildAgent().capabilities.permissionModes) {
      expect(m.displayName && m.displayName.length > 0).toBe(true);
      expect(m.description && m.description.length > 0).toBe(true);
      expect(/[一-鿿]/.test(`${m.displayName}${m.description}`)).toBe(false);
    }
  });

  it('declares Fast support so supported ChatGPT models can expose the toggle', () => {
    expect(buildAgent().capabilities.hasFastMode).toBe(true);
  });

  it('supports host turn policies in ask/auto but rejects Full Access', () => {
    expect(buildAgent().capabilities.turnPermissionPolicy).toEqual({
      supported: { supported: true },
      unsupportedPermissionModes: ['bypassPermissions'],
    });
  });

  it('exposes Pi native minimal thinking', () => {
    expect(buildAgent().capabilities.effortLevels.map((level) => level.id)).toContain('minimal');
  });

  it('exposes attachments, precise rewind, Extra Dirs, and compaction memory', () => {
    const capabilities = buildAgent().capabilities;
    expect(capabilities.multimodal.file.supported).toBe(true);
    expect(capabilities.rewind.supported).toBe(true);
    expect(capabilities.extraDirs.supported).toBe(true);
    expect(capabilities.memory.supported.supported).toBe(true);
    expect(capabilities.memory.resettable).toBe(true);
    expect(capabilities.memory.setEnabledMidSession?.supported).toBe(false);
  });
});
