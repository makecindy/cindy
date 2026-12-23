import { previewAgentEndpoint } from './sshAuthentication.js';
import type { AuthFailureDetail } from './types.js';

interface SensitiveSshConfig {
  identityFile?: string;
  sshAuthentication?: {
    identityAgent?: string;
    configuredIdentityFiles?: string[];
  };
  proxyJump?: readonly SensitiveSshConfig[];
}

interface Replacement {
  value: string;
  replacement: '<identity-agent>' | '<identity-file>';
}

export function redactSshSensitiveText(
  config: SensitiveSshConfig,
  text: string,
): string {
  const replacements = credentialReplacements(config);
  let redacted = text;
  for (const { value, replacement } of replacements) {
    redacted = redacted.split(value).join(replacement);
  }
  return redacted;
}

export function redactAuthFailureDetail(
  config: SensitiveSshConfig,
  detail: AuthFailureDetail,
): AuthFailureDetail {
  const redact = (value: string): string => redactSshSensitiveText(config, value);
  return {
    ...detail,
    identities: detail.identities.map(redact),
    ...(detail.command !== undefined ? { command: redact(detail.command) } : {}),
    ...(detail.cause !== undefined ? { cause: redact(detail.cause) } : {}),
  };
}

function credentialReplacements(
  config: SensitiveSshConfig,
): Replacement[] {
  const byValue = new Map<string, Replacement['replacement']>();
  const add = (value: string | undefined, replacement: Replacement['replacement']): void => {
    if (!value || value.trim() === '') return;
    if (replacement === '<identity-agent>' && value === 'none') return;
    const previous = byValue.get(value);
    if (previous === undefined || replacement === '<identity-agent>') {
      byValue.set(value, replacement);
    }
  };

  const configs: SensitiveSshConfig[] = [config];
  for (let index = 0; index < configs.length; index += 1) {
    configs.push(...(configs[index]!.proxyJump ?? []));
  }
  for (const entry of configs) {
    add(entry.identityFile, '<identity-file>');
    for (const value of entry.sshAuthentication?.configuredIdentityFiles ?? []) {
      add(value, '<identity-file>');
    }

    const identityAgent = entry.sshAuthentication?.identityAgent;
    add(identityAgent, '<identity-agent>');
    add(previewAgentEndpoint(identityAgent).endpoint, '<identity-agent>');
  }

  return Array.from(byValue, ([value, replacement]) => ({ value, replacement }))
    .sort((left, right) => {
      const byLength = right.value.length - left.value.length;
      if (byLength !== 0) return byLength;
      return Number(right.replacement === '<identity-agent>')
        - Number(left.replacement === '<identity-agent>');
    });
}
