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
    expect(pluginIdentityUse(manifestWith(null), 'public', 'personal')).toBeNull();
    expect(pluginIdentityUse(undefined, 'public', 'personal')).toBeNull();
  });

  it('lists sorted receiving hosts', () => {
    expect(pluginIdentityUse(manifest, 'public', 'personal')?.hosts).toEqual(['a.x.test', 'b.x.test']);
  });

  it('is provided automatically under a personal identity for public plugins', () => {
    expect(pluginIdentityUse(manifest, 'public', 'personal')?.authorization).toBe('personal');
  });

  it.each(['public', 'organization', 'local', 'custom', undefined] as const)(
    'shows nothing under an enterprise identity, as on main (%s)',
    (origin) => {
      expect(pluginIdentityUse(manifest, origin, 'org')).toBeNull();
    },
  );

  it.each(['personal', null] as const)('leaves organization plugins as they were before public identity (%s)', (membershipKind) => {
    expect(pluginIdentityUse(manifest, 'organization', membershipKind)).toBeNull();
  });

  it.each(['local', 'custom', undefined] as const)('shows nothing for a %s plugin, which never receives a public identity', (origin) => {
    for (const membershipKind of ['personal', null] as const) {
      expect(pluginIdentityUse(manifest, origin, membershipKind)).toBeNull();
    }
  });

  it('lists the hosts without stating an authorization for a signed-out user', () => {
    expect(pluginIdentityUse(manifest, 'public', null)).toEqual({ hosts: ['a.x.test', 'b.x.test'], authorization: null });
  });
});

describe('PluginIdentityUseRow', () => {
  it('renders nothing without a Cindy identity declaration', () => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(null)} origin="public" />);
    expect(view.container.textContent).toBe('');
  });

  it('shows the hosts and the personal authorization text', () => {
    auth.user = { membershipKind: 'personal' };
    render(<PluginIdentityUseRow manifest={manifestWith(['b.x.test', 'a.x.test'])} origin="public" />);
    expect(screen.getByText('settings.ghosts.perm.identityUseHosts|a.x.test, b.x.test')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.perm.identityUsePersonal')).toBeTruthy();
  });

  it.each(['public', 'organization'] as const)('renders nothing under an enterprise identity (%s plugin)', (origin) => {
    auth.user = { membershipKind: 'org', orgName: 'Acme', orgSlug: 'acme' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin={origin} />);
    expect(view.container.textContent).toBe('');
  });

  it.each(['local', 'custom'] as const)('renders nothing for a %s plugin under a personal identity', (origin) => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin={origin} />);
    expect(view.container.textContent).toBe('');
  });

  it('renders nothing for an organization plugin under a personal identity', () => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin="organization" />);
    expect(view.container.textContent).toBe('');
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
      perm.identityUseTitle, perm.identityUsePersonal,
      forge.debugTitle, forge.debugDescription, forge.debugHostsLabel, forge.debugConfirm, forge.debugCancel];
    for (const line of lines) {
      expect(line).not.toMatch(/身份|令牌|自測|信箱/);
    }
  });
});
