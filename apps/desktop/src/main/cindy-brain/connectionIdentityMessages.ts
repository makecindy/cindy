import type { ConnectionAudienceRejection } from './connectionAudienceResolver.js';
import type { ConnectionTokenError, ConnectionTokenKind } from './connectionTokenProvider.js';

const ORGANIZATION_FAILURE = '暂时无法获取 Cindy 企业身份，请检查网络后重试';
const GENERIC_FAILURE = '暂时无法获取 Cindy 身份，请检查网络后重试';

const DENIAL_MESSAGES: Readonly<Record<string, string>> = {
  PLUGIN_NOT_LISTED: '此插件已下架，暂时不能使用 Cindy 身份',
  PLUGIN_IDENTITY_DEFAULT_INSTALL: '此插件被设为平台默认安装，不能使用 Cindy 身份',
  RELEASE_NOT_APPROVED: '已安装的插件版本未通过审核，不能使用 Cindy 身份；请更新插件后重试',
  AUDIENCE_MISMATCH: '插件的 Cindy 身份与当前安装不匹配，请重新安装此插件',
  HOST_NOT_DECLARED: '该服务地址不在此插件审核通过版本声明的 Cindy 身份接收域名内，请更新插件后重试',
  ORG_NOT_ADOPTED: '企业没有添加此插件，企业身份下不能使用 Cindy 身份',
  MEMBER_NOT_IN_AUDIENCE: '企业没有把此插件添加给你，企业身份下不能使用 Cindy 身份',
  DEBUG_AUDIENCE_FORBIDDEN: '此插件 id 的调试身份不对当前账号开放，请换一个插件 id 调试',
  PERMISSION_DENIED: '当前会话没有使用 Cindy 身份的权限，请确认已登录本人账号且企业角色允许使用',
  MEMBERSHIP_DISABLED: '当前身份已停用，不能使用 Cindy 身份',
};

const UNAVAILABLE_MESSAGES: Readonly<Record<string, string>> = {
  PLUGIN_IDENTITY_DISABLED: 'Cindy 身份签发已暂停，请稍后再试',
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
      return 'Cindy 登录状态暂时无法确认，请稍后重试或重新登录';
    default:
      return GENERIC_FAILURE;
  }
}

const REJECTION_MESSAGES: Readonly<Record<ConnectionAudienceRejection, string>> = {
  'signed-out': '请先登录 Cindy，再使用此插件的 Cindy 身份',
  organization: '当前 Cindy 企业身份不可用于此插件，请确认已登录正确的企业账号',
  'not-from-market': '此插件不是从 Cindy 插件市场安装的，不能使用 Cindy 身份',
  'package-mismatch': '已安装的插件文件与插件市场审核的版本不一致，不能使用 Cindy 身份；请从插件市场重新安装',
  'reinstall-required': '此插件的安装记录缺少版本信息，请从插件市场更新或重新安装后再使用 Cindy 身份',
  'declaration-invalid': '此插件的 Cindy 身份声明无效，请联系插件作者',
  'debug-personal-only': '调试身份只在个人身份下提供，请切换到个人身份后重试',
  'debug-not-confirmed': '这个开发副本安装时没有确认使用调试身份；如需调试身份，请重新安装并手输插件 id 确认',
  unavailable: '暂时无法确认此插件能否使用 Cindy 身份，请稍后重试',
};

export function connectionAudienceRejectionMessage(rejection: ConnectionAudienceRejection | null | undefined): string {
  return rejection ? REJECTION_MESSAGES[rejection] : '当前 Cindy 身份不可用于此插件';
}
