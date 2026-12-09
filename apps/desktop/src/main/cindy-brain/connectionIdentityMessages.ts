import {
  PLUGIN_IDENTITY_REJECTED_BY_PLUGIN,
  type ConnectionTokenError,
  type ConnectionTokenKind,
} from './connectionTokenProvider.js';

const ORGANIZATION_FAILURE = '暂时无法获取 Cindy 企业身份，请检查网络后重试';
const GENERIC_FAILURE = '暂时无法获取 Cindy 身份，请检查网络后重试';

const DENIAL_MESSAGES: Readonly<Record<string, string>> = {
  PLUGIN_NOT_LISTED: '此插件已下架，暂时不能使用 Cindy 身份',
  PLUGIN_IDENTITY_DEFAULT_INSTALL: '此插件被设为平台默认安装，不能使用 Cindy 身份',
  RELEASE_NOT_APPROVED: '已安装的插件版本未通过审核，不能使用 Cindy 身份；请更新插件后重试',
  AUDIENCE_MISMATCH: '插件的 Cindy 身份与当前安装不匹配，请重新安装此插件',
  HOST_NOT_DECLARED: '此插件没有声明向该服务地址提供 Cindy 身份，请更新插件后重试',
  ORG_NOT_ADOPTED: '企业没有添加此插件，企业身份下不能使用 Cindy 身份',
  MEMBER_NOT_IN_AUDIENCE: '企业没有把此插件添加给你，企业身份下不能使用 Cindy 身份',
  DEBUG_AUDIENCE_FORBIDDEN: '此插件 id 已被其他作者占用，调试身份只提供给插件作者本人',
  PERMISSION_DENIED: '当前会话没有使用 Cindy 身份的权限，请确认已登录本人账号且企业角色允许使用',
  MEMBERSHIP_DISABLED: '当前身份已停用，不能使用 Cindy 身份',
};

const UNAVAILABLE_MESSAGES: Readonly<Record<string, string>> = {
  PLUGIN_IDENTITY_DISABLED: 'Cindy 身份签发已暂停，请稍后再试',
};

const UNAUTHORIZED_MESSAGES: Readonly<Record<string, string>> = {
  [PLUGIN_IDENTITY_REJECTED_BY_PLUGIN]: '插件服务多次拒绝了你的 Cindy 身份，已暂停发送；请稍后重试，仍有问题请联系插件作者',
};

export function connectionTokenFailureMessage(
  kind: ConnectionTokenKind,
  error: unknown,
): string {
  if (kind === 'organization') return ORGANIZATION_FAILURE;
  const failure = error as Partial<ConnectionTokenError> | null;
  if (!failure || typeof failure !== 'object' || typeof failure.failure !== 'string') {
    return GENERIC_FAILURE;
  }
  const code = failure.code ?? '';
  switch (failure.failure) {
    case 'denied':
      return DENIAL_MESSAGES[code] ?? '当前不能为此插件提供 Cindy 身份';
    case 'unavailable':
      return UNAVAILABLE_MESSAGES[code] ?? 'Cindy 身份服务暂时不可用，请稍后重试';
    case 'rate-limited':
      return 'Cindy 身份请求过于频繁，请稍后重试';
    case 'unauthorized':
      return UNAUTHORIZED_MESSAGES[code] ?? 'Cindy 登录状态暂时无法确认，请稍后重试或重新登录';
    default:
      return GENERIC_FAILURE;
  }
}
