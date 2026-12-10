// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhostManifest } from '../../../../shared/ghost';
import enCommon from '../../../i18n/locales/en/common.json';
import zhCNCommon from '../../../i18n/locales/zh-CN/common.json';
import zhTWCommon from '../../../i18n/locales/zh-TW/common.json';
import { pluginIdentityUse } from '../lib/pluginIdentityUse';
import { PluginIdentityUseRow } from '../PluginIdentityUseRow';

const auth = vi.hoisted(() => ({ user: null as unknown }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args ? `${key}|${Object.values(args).join('|')}` : key,
  }),
}));

afterEach(cleanup);

function manifestWith(hosts: string[] | null): Pick<GhostManifest, 'network'> {
  return {
    network: {
      hosts: hosts ?? ['api.x.test'],
      secrets: hosts
        ? [{ key: 'id', label: 'Cindy Identity', source: 'oidc-token',
            inject: { header: 'Authorization', format: 'Bearer {value}', hosts } }]
        : [{ key: 'token', label: 'Token', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    },
  } as Pick<GhostManifest, 'network'>;
}

describe('pluginIdentityUse', () => {
  const manifest = manifestWith(['b.x.test', 'a.x.test']);

  it('returns null when the plugin does not declare a Cindy identity', () => {
    expect(pluginIdentityUse(manifestWith(null), 'public', false, 'personal')).toBeNull();
    expect(pluginIdentityUse(undefined, 'public', false, 'personal')).toBeNull();
  });

  it('lists sorted receiving hosts', () => {
    expect(pluginIdentityUse(manifest, 'public', false, 'personal')?.hosts).toEqual(['a.x.test', 'b.x.test']);
  });

  it('is provided automatically under a personal identity for public plugins', () => {
    expect(pluginIdentityUse(manifest, 'public', false, 'personal')?.authorization).toBe('personal');
  });

  it('follows the organization adoption of a public plugin under an enterprise identity', () => {
    expect(pluginIdentityUse(manifest, 'public', true, 'org')?.authorization).toBe('organization-adopted');
    expect(pluginIdentityUse(manifest, 'public', false, 'org')?.authorization).toBe('organization-not-adopted');
  });

  it.each(['personal', 'org', null] as const)('leaves organization plugins as they were before public identity (%s)', (membershipKind) => {
    expect(pluginIdentityUse(manifest, 'organization', false, membershipKind)).toBeNull();
    expect(pluginIdentityUse(manifest, 'organization', true, membershipKind)).toBeNull();
  });

  it('shows nothing for non-public plugins under an enterprise identity', () => {
    expect(pluginIdentityUse(manifest, 'local', false, 'org')).toBeNull();
    expect(pluginIdentityUse(manifest, 'custom', false, 'org')).toBeNull();
    expect(pluginIdentityUse(manifest, undefined, false, 'org')).toBeNull();
  });

  it('states no authorization for local or custom plugins and signed-out users', () => {
    expect(pluginIdentityUse(manifest, 'local', false, 'personal')?.authorization).toBeNull();
    expect(pluginIdentityUse(manifest, 'custom', false, 'personal')?.authorization).toBeNull();
    expect(pluginIdentityUse(manifest, 'public', false, null)?.authorization).toBeNull();
  });
});

describe('PluginIdentityUseRow', () => {
  it('renders nothing without a Cindy identity declaration', () => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(null)} origin="public" organizationAdopted={false} />);
    expect(view.container.textContent).toBe('');
  });

  it('shows the hosts and the personal authorization text', () => {
    auth.user = { membershipKind: 'personal' };
    render(<PluginIdentityUseRow manifest={manifestWith(['b.x.test', 'a.x.test'])} origin="public" organizationAdopted={false} />);
    expect(screen.getByText('settings.ghosts.perm.identityUseHosts|a.x.test, b.x.test')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.perm.identityUsePersonal')).toBeTruthy();
  });

  it('names the current organization when it added the plugin', () => {
    auth.user = { membershipKind: 'org', orgName: 'Acme', orgSlug: 'acme' };
    render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin="public" organizationAdopted />);
    expect(screen.getByText('settings.ghosts.perm.identityUseOrganizationAdopted|Acme')).toBeTruthy();
  });

  it.each(['personal', 'org'] as const)('renders nothing for an organization plugin (%s identity)', (membershipKind) => {
    auth.user = { membershipKind, orgName: 'Acme', orgSlug: 'acme' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin="organization" organizationAdopted={false} />);
    expect(view.container.textContent).toBe('');
  });

  it('says identity is not provided when the organization did not add the plugin', () => {
    auth.user = { membershipKind: 'org', orgName: 'Acme', orgSlug: 'acme' };
    render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin="public" organizationAdopted={false} />);
    expect(screen.getByText('settings.ghosts.perm.identityUseOrganizationNotAdopted')).toBeTruthy();
  });
});

describe('Cindy identity privacy wording', () => {
  it.each([
    ['zh-CN', zhCNCommon.settings.ghosts.perm, /不含邮箱、手机号等联系方式/, /个人信息/],
    ['zh-TW', zhTWCommon.settings.ghosts.perm, /不含電子郵件、手機號碼等聯絡方式/, /個人資訊/],
    ['en', enCommon.settings.ghosts.perm, /contact details such as your email or phone number/, /personal information/],
  ])('%s says only contact details are left out, not all personal information', (_locale, perm, contact, personal) => {
    for (const line of [perm.identityUsePersonal, perm.networkSecretPublicIdentity]) {
      expect(line).toMatch(contact);
      expect(line).not.toMatch(personal);
    }
  });
});

describe('zh-TW Cindy identity wording', () => {
  it('uses 身分, 權杖 and 測試 wording consistently in the identity strings', () => {
    const perm = zhTWCommon.settings.ghosts.perm;
    const forge = zhTWCommon.settings.ghosts.forgeOidcInstallConfirm;
    const lines = [perm.networkSecretPublicIdentity, perm.networkSecretOrganizationIdentityHosts, perm.networkSecretIdentityHosts,
      perm.identityUseTitle, perm.identityUsePersonal, perm.identityUseOrganizationNotAdopted,
      forge.debugTitle, forge.debugDescription, forge.debugHostsLabel, forge.debugConfirm, forge.debugCancel];
    for (const line of lines) {
      expect(line).not.toMatch(/身份|令牌|自測|信箱/);
    }
  });
});
