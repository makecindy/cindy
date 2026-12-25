import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { z } from 'zod';

import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type SetCurrentSessionTitleMode = 'explicit' | 'auto';
export type SetCurrentSessionTitleSkipReason = 'tagged' | 'user_customized' | 'not_active';

export type SetCurrentSessionTitleResult = ControlResult<
  {
    sessionId: string;
    title: string;
    skipped?: boolean;
    skipReason?: SetCurrentSessionTitleSkipReason;
  },
  'NOT_FOUND'
>;

export interface SetCurrentSessionTitleDeps {
  getSessionContext: () => LiziMcpSessionContext;
  setCurrentSessionTitle(params: {
    sessionId: string;
    title: string;
    mode?: SetCurrentSessionTitleMode;
  }): Promise<SetCurrentSessionTitleResult>;
}

const DESCRIPTION =
  `更改当前 ${BRAND_NAME} 对话/session 的标题。只作用于当前 MCP 调用绑定的 session,不能改其它会话。` +
  '用户明确要求改名时使用默认 mode="explicit"；流程自动改名（如 PR/MR 卡片发完自动改名）传 mode="auto"，' +
  '由宿主统一守门：任务已打标签、标题已由用户手动修改或非活跃时自动跳过而不覆盖。';

function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ');
}

export function registerSetCurrentSessionTitleTool(
  registry: XdtHelperToolRegistry,
  deps: SetCurrentSessionTitleDeps,
): void {
  registry.register({
    name: 'set_current_session_title',
    category: 'control',
    description: DESCRIPTION,
    inputShape: {
      title: z
        .string()
        .min(1)
        .max(120)
        .describe('新的当前对话标题。建议简短清晰,例如 "PR #263 首页用量面板缓存与展示"。'),
      mode: z
        .enum(['explicit', 'auto'])
        .optional()
        .describe(
          '改名模式：explicit（默认）表示用户显式要求改名；auto 表示流程自动改名，已打标签/用户已改名/非活跃任务将由宿主安全跳过。',
        ),
    },
    handler: async ({ title, mode }) => {
      const ctx = deps.getSessionContext();
      if (!ctx.sessionId && ctx.hostCaller?.kind === 'plugin') {
        return errorPayload('UNSUPPORTED_CAPABILITY', 'This tool only renames the calling task; plugins have none.');
      }
      if (!ctx.sessionId) {
        return errorPayload(
          'NO_SESSION_CONTEXT',
          `当前 MCP 调用没有绑定 ${BRAND_NAME} session,无法修改当前对话标题。`,
        );
      }

      const cleanTitle = normalizeTitle(title);
      if (!cleanTitle) {
        return errorPayload('INVALID_ARGS', 'title 不能是空白字符串。请传入一个非空标题。');
      }

      const result = await deps.setCurrentSessionTitle({
        sessionId: ctx.sessionId,
        title: cleanTitle,
        ...(mode !== undefined ? { mode } : {}),
      });

      if (!result.ok) {
        if (result.errorCode === 'HOST_NOT_READY') {
          return errorPayload(
            'HOST_NOT_READY',
            `${BRAND_NAME} 主进程会话服务尚未就绪。请告知用户稍等几秒后重试。`,
          );
        }
        return errorPayload(result.errorCode, result.message);
      }

      return okPayload({
        session_id: result.sessionId,
        title: result.title,
        ...(result.skipped
          ? {
              skipped: true,
              ...(result.skipReason ? { skip_reason: result.skipReason } : {}),
            }
          : {}),
      });
    },
  });
}
