// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GhostManifest } from '../../../../shared/ghost';
import enCommon from '../../../i18n/locales/en/common.json';
import zhCNCommon from '../../../i18n/locales/zh-CN/common.json';
import zhTWCommon from '../../../i18n/locales/zh-TW/common.json';
import { showsPluginIdentityUse } from '../lib/pluginIdentityUse';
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

describe('showsPluginIdentityUse', () => {
  const manifest = manifestWith(['b.x.test', 'a.x.test']);

  it('is false when the plugin does not declare a Cindy identity', () => {
    expect(showsPluginIdentityUse(manifestWith(null), 'public', 'personal')).toBe(false);
    expect(showsPluginIdentityUse(undefined, 'public', 'personal')).toBe(false);
  });

  it('is true for a public plugin under a personal identity', () => {
    expect(showsPluginIdentityUse(manifest, 'public', 'personal')).toBe(true);
  });

  it.each(['public', 'organization', 'local', 'custom', undefined] as const)(
    'shows nothing under an enterprise identity, as on main (%s)',
    (origin) => {
      expect(showsPluginIdentityUse(manifest, origin, 'org')).toBe(false);
    },
  );

  it.each(['personal', null] as const)('leaves organization plugins as they were before public identity (%s)', (membershipKind) => {
    expect(showsPluginIdentityUse(manifest, 'organization', membershipKind)).toBe(false);
  });

  it.each(['local', 'custom', undefined] as const)('shows nothing for a %s plugin, which never receives a public identity', (origin) => {
    for (const membershipKind of ['personal', null] as const) {
      expect(showsPluginIdentityUse(manifest, origin, membershipKind)).toBe(false);
    }
  });

  it.each([null, undefined] as const)('shows nothing for a signed-out user (%s)', (membershipKind) => {
    expect(showsPluginIdentityUse(manifest, 'public', membershipKind)).toBe(false);
  });
});

describe('PluginIdentityUseRow', () => {
  it('renders nothing without a Cindy identity declaration', () => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(null)} origin="public" />);
    expect(view.container.textContent).toBe('');
  });

  it('shows only the personal identity text without listing receiving hosts', () => {
    auth.user = { membershipKind: 'personal' };
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['b.x.test', 'a.x.test'])} origin="public" />);
    expect(screen.getByText('settings.ghosts.perm.identityUsePersonal')).toBeTruthy();
    expect(view.container.textContent).not.toMatch(/x\.test/);
  });

  it('renders nothing for a public plugin when signed out', () => {
    auth.user = null;
    const view = render(<PluginIdentityUseRow manifest={manifestWith(['a.x.test'])} origin="public" />);
    expect(view.container.textContent).toBe('');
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
    const lines = [perm.networkSecretPublicIdentity, perm.networkSecretIdentity,
      perm.identityUseTitle, perm.identityUsePersonal,
      forge.debugTitle, forge.debugDescription, forge.debugHostsLabel, forge.debugConfirm, forge.debugCancel];
    for (const line of lines) {
      expect(line).not.toMatch(/身份|令牌|自測|信箱/);
    }
  });
});
