import type { publishImage } from '../../../desktop/src/main/cindy-media/publishImage.js';
import { publishImageWith, type PublishImagePorts } from '../../../desktop/src/main/cindy-media/publishImageCore.js';
import { isSensitiveFile } from './deviceFileBrowserCore.js';

type PublishImage = typeof publishImage;

export interface HostImageImportPorts extends PublishImagePorts {
  isGuestTurn(sessionId: string): boolean;
  captureWriter(): () => void;
}

const GUEST_REFUSED = '共享任务的访客只能导入任务工作目录里的图片';
const SENSITIVE_REFUSED = '这个位置保存着登录或系统资料，不能导入';

export function createHostImageImport(ports: HostImageImportPorts): PublishImage {
  return async (sourcePath, context, deps) => {
    let assertWriter: () => void;
    try {
      assertWriter = ports.captureWriter();
      assertWriter();
    } catch (error) {
      return { ok: false, errorCode: (error as { code?: string }).code ?? 'PERMISSION_DENIED',
        message: error instanceof Error ? error.message : '当前不能写入本机资料，请稍后重试' };
    }
    const writable = () => {
      try {
        assertWriter();
        return true;
      } catch {
        return false;
      }
    };
    return publishImageWith({
      ...ports,
      refuseSource: async file => await isSensitiveFile(file) ? SENSITIVE_REFUSED : null,
    }, sourcePath, context, {
      isCurrent: () => writable() && deps.isCurrent(),
      authorize: async file => {
        const guest = () => ports.isGuestTurn(context.sessionId);
        if (guest()) return { allowed: false, reason: GUEST_REFUSED };
        const grant = await deps.authorize(file);
        if (!grant.allowed) return grant;
        return guest() ? { allowed: false, reason: GUEST_REFUSED }
          : { ...grant, isCurrent: () => !guest() && grant.isCurrent?.() !== false };
      },
    });
  };
}
