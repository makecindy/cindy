import { describe, expect, it } from 'vitest';

import { FORGE_GUIDE } from '../../../shared/forgeGuide/forgeGuide.js';

describe('FORGE_GUIDE · Cindy Connection 凭证章节', () => {
  it('说明 oidc-token 的 Host 托管、注入限制和不可读边界', () => {
    for (const marker of [
      '"oidc-token"',
      'Cindy 企业身份断言',
      'Connection JWT',
      'Authorization: Bearer {value}',
      'setup.requires',
      'identities',
      '不允许 `*.example.com` 通配',
      'POST / PUT / PATCH / DELETE',
      '显式调用 `ghost_forge_install` 安装',
      '展示插件名、id 与精确请求',
      '个人身份与手动导入不签发',
      '临时例外，只对 root 实例生效',
      '不得借例外跳过',
      '市场账本损坏、schema 不认或该 ghostId 记录校验失败时 fail-closed',
    ]) {
      expect(FORGE_GUIDE).toContain(marker);
    }
    expect(FORGE_GUIDE).not.toContain('手输');
  });
});
