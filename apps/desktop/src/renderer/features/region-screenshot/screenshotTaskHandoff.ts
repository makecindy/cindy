/**
 * 截图交给主窗口 (主窗口侧)。
 *
 * main 已把截图按粘贴图片同一条草稿链路入仓, 这里只写草稿:
 * - 「添加到输入框」: 截图追加到输入框草稿, 不改文字也不发送。从输入框「+」发起的
 *   截图回到发起的那个输入框; 从全局快捷键发起时添加到主窗口此刻可见的输入框 (按它
 *   实际使用的草稿键, 含排队消息编辑与伙伴任务页), 没有可见的输入框就添加到新任务
 *   输入框; 目标输入框正在发送 / 交接 (编辑器锁定) 时等锁解除后重新选目标再追加, 不写进
 *   即将被发送流程清空的草稿;
 * - 「问 Cindy」: 截图追加到新任务草稿, 保留已有文字与附件, 用户自己写问题再发;
 * - 「翻译 / 解释 / 提取文字」: 一键出结果 —— 截图 + 预设提示词作为新任务直接发出
 *   (用户点的就是这个动作, 不再叠确认)。发送走输入框的普通发送路径
 *   (requestComposerSubmit), 模型、权限、建任务逻辑都不绕过。用户原来的新任务
 *   草稿先存下, 发送完成后放回去; 迟迟没发出时把它与截图草稿合并, 不丢内容。
 *
 * 发出的消息仍是本机用户亲手触发的输入, 不加消息来源标签 (见
 * docs/product-rules/message-source.md)。
 */

import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { isComposerDraftLocked, resolveVisibleComposerDraftKey } from './composerScreenshot';
import i18n from '@/i18n';
import { resolveScreenshotTranslationLanguage, screenshotTranslationLanguageName } from '../../../shared/screenshotTranslation';
import { requestComposerSubmit, takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  draftHasContent,
  captureDraftRecoveryScope,
  flushDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  type ComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import type { RegionScreenshotComposeRequest } from '../../../shared/regionScreenshot';

const RESTORE_POLL_MS = 500;
const RESTORE_WAIT_MS = 30_000;
const ATTACH_LOCK_POLL_MS = 200;
const ATTACH_LOCK_WAIT_MS = 30_000;
let finishPendingRestore: (() => void) | null = null;

function screenshotAttachment(request: RegionScreenshotComposeRequest): AttachedFile {
  return {
    id: crypto.randomUUID(),
    name: request.filename,
    // 与剪贴板粘贴的 `clipboard://paste-*` 同型: 图片附件以 url 为准, path 只标识来源。
    path: `clipboard://screenshot-${request.id}`,
    ext: '.png',
    size: request.bytes,
    category: 'image',
    mimeType: 'image/png',
    url: request.url,
    originalName: request.filename,
  };
}

const hasAttachment = (draft: ComposerDraft | undefined, url: string) =>
  !!draft?.attachments.some((file) => file.url === url);

/** 发送完成 (草稿里不再有这张截图) 后放回用户原来的草稿; 一直没发出则合并两份。 */
function restoreAfterSend(
  previous: ComposerDraft,
  url: string | null,
  storageKey = NEW_MAKER_DRAFT_KEY,
): void {
  const startedAt = Date.now();
  const owner = getDataOwnerGeneration();
  const scope = captureDraftRecoveryScope(storageKey);
  let timer: ReturnType<typeof setTimeout>;
  const restore = () => {
    clearTimeout(timer);
    if (finishPendingRestore === restore) finishPendingRestore = null;
    if (isDataOwnerIdCurrent(owner)) takeComposerSubmitRequest(storageKey);
    const current = scope.get();
    if (!draftHasContent(current)) {
      scope.save(previous);
      return;
    }
    scope.save({
      ...previous,
      text: {
        type: 'doc',
        content: [...(previous.text?.content ?? []), ...(current?.text?.content ?? [])],
      },
      attachments: [
        ...new Map(
          [...previous.attachments, ...(current?.attachments ?? [])].map((file) => [
            file.url ?? file.path,
            file,
          ]),
        ).values(),
      ],
      quotes: [...(previous.quotes ?? []), ...(current?.quotes ?? [])],
      browserComments: [...(previous.browserComments ?? []), ...(current?.browserComments ?? [])],
    });
  };
  finishPendingRestore = restore;
  const check = () => {
    if (!isDataOwnerIdCurrent(owner)) {
      restore();
      return;
    }
    const current = getDraft(storageKey);
    if (url ? !hasAttachment(current, url) : !draftHasContent(current)) {
      restore();
      return;
    }
    if (Date.now() - startedAt < RESTORE_WAIT_MS) {
      timer = setTimeout(check, RESTORE_POLL_MS);
      return;
    }
    restore();
  };
  timer = setTimeout(check, RESTORE_POLL_MS);
}

function resolveRemoteTargetDraftKey(
  request: RegionScreenshotComposeRequest,
  currentPathname?: string,
): { storageKey: string; targetPath: string } {
  if (request.targetSessionId && request.targetSessionId.trim()) {
    const id = request.targetSessionId.trim();
    return { storageKey: id, targetPath: `/cc-agent/${encodeURIComponent(id)}` };
  }
  const match = currentPathname?.match(/^\/cc-agent\/([^/?#]+)/);
  const routeSessionId = match?.[1] ? decodeURIComponent(match[1]) : null;
  if (routeSessionId && routeSessionId !== 'new') {
    return {
      storageKey: routeSessionId,
      targetPath: `/cc-agent/${encodeURIComponent(routeSessionId)}`,
    };
  }
  return { storageKey: NEW_MAKER_DRAFT_KEY, targetPath: '/cc-agent/new' };
}

/** 追加到草稿末尾, 保留文字、引用与已有附件; 先落盘输入框里还没保存的按键。 */
function appendScreenshotToDraft(draftKey: string, attachment: AttachedFile): void {
  flushDraft(draftKey);
  const existing = getDraft(draftKey);
  saveDraft(
    draftKey,
    {
      ...existing,
      text: existing?.text ?? null,
      attachments: [...(existing?.attachments ?? []), attachment],
      quotes: existing?.quotes ?? [],
      browserComments: existing?.browserComments ?? [],
      focusAtEnd: true,
    },
    { preserveRemoteOptimisticRecovery: true },
  );
}

/**
 * 「添加到输入框」。目标: 发起截图的输入框 > 此刻可见的输入框 > 新任务输入框。
 * 目标正处在发送 / 交接锁定中 (如新任务首条消息正在建任务, 交接完会清空草稿) 时先等锁
 * 解除, 再多等一拍让交接后的页面登记好输入框, 然后重新选目标追加 —— 通常就是刚建好的
 * 任务输入框。等过之后不再切路由: 用户已经去了别处, 找不到可见输入框就留在新任务草稿里。
 */
function attachScreenshot(
  request: RegionScreenshotComposeRequest,
  navigate: (path: string) => void,
  pathname: string,
): void {
  const attachment = screenshotAttachment(request);
  const explicitKey = request.target?.draftKey ?? null;
  const resolve = () => explicitKey ?? resolveVisibleComposerDraftKey() ?? NEW_MAKER_DRAFT_KEY;
  const deliver = (draftKey: string, mayNavigate: boolean) => {
    // 新任务草稿可能正被上一次「翻译」等保管着, 先放回原稿再追加。
    if (draftKey === NEW_MAKER_DRAFT_KEY) finishPendingRestore?.();
    // 上一次「翻译 / 解释 / 提取文字」可能还在等发送 (等模型就绪或输入锁): 只要旧截图仍在
    // 草稿里, 它会把整份草稿连同这张截图一起发出。「添加到输入框」不发送, 先取消它。
    takeComposerSubmitRequest(draftKey);
    appendScreenshotToDraft(draftKey, attachment);
    if (mayNavigate && !explicitKey && draftKey === NEW_MAKER_DRAFT_KEY && pathname !== '/cc-agent/new') {
      navigate('/cc-agent/new');
    }
  };
  const first = resolve();
  if (!isComposerDraftLocked(first)) {
    deliver(first, true);
    return;
  }
  const startedAt = Date.now();
  let settled = false;
  const check = () => {
    if (!isDataOwnerPushStampCurrent(request.ownerStamp)) return;
    const draftKey = resolve();
    const waiting = Date.now() - startedAt < ATTACH_LOCK_WAIT_MS;
    if (waiting && isComposerDraftLocked(draftKey)) {
      settled = false;
      setTimeout(check, ATTACH_LOCK_POLL_MS);
      return;
    }
    if (waiting && !settled) {
      settled = true;
      setTimeout(check, ATTACH_LOCK_POLL_MS);
      return;
    }
    deliver(draftKey, false);
  };
  setTimeout(check, ATTACH_LOCK_POLL_MS);
}

export function applyScreenshotComposeRequest(
  request: RegionScreenshotComposeRequest,
  navigate: (path: string) => void,
  pathname = '',
): void {
  if (!isDataOwnerPushStampCurrent(request.ownerStamp)) return;
  if (request.action === 'attach') {
    attachScreenshot(request, navigate, pathname);
    return;
  }
  // 先收回上一轮保管的草稿，再开始下一轮；旧 timer 不能把原稿遗失或覆盖新稿。
  finishPendingRestore?.();

  if (request.action === 'remote-frame') {
    const { storageKey, targetPath } = resolveRemoteTargetDraftKey(request, pathname);
    takeComposerSubmitRequest(storageKey);
    const attachment = screenshotAttachment(request);
    appendScreenshotToDraft(storageKey, attachment);
    navigate(targetPath);
    return;
  }

  if (request.action === 'remote-hand-back') {
    const { storageKey, targetPath } = resolveRemoteTargetDraftKey(request, pathname);
    takeComposerSubmitRequest(storageKey);
    const existing = getDraft(storageKey);
    const prompt = i18n.t('remoteDesktop.aiBar.handBackPrompt');
    saveDraft(storageKey, {
      text: plainTextToTiptapDoc(prompt),
      attachments: [],
    });
    navigate(targetPath);
    requestComposerSubmit({ storageKey });
    if (existing && draftHasContent(existing)) restoreAfterSend(existing, null, storageKey);
    return;
  }

  takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
  const attachment = screenshotAttachment(request);
  const existing = getDraft(NEW_MAKER_DRAFT_KEY);
  if (request.action === 'ask') {
    saveDraft(
      NEW_MAKER_DRAFT_KEY,
      {
        text: existing?.text ?? null,
        attachments: [...(existing?.attachments ?? []), attachment],
        quotes: existing?.quotes ?? [],
        browserComments: existing?.browserComments ?? [],
        focusAtEnd: true,
      },
      { preserveRemoteOptimisticRecovery: true },
    );
    navigate('/cc-agent/new');
    return;
  }
  const prompt = request.action === 'translate'
    ? i18n.t('regionScreenshot.prompt.translate', {
      language: screenshotTranslationLanguageName(
        resolveScreenshotTranslationLanguage(request.translationLanguage, i18n.resolvedLanguage || i18n.language),
        i18n.resolvedLanguage || i18n.language,
      ),
    })
    : i18n.t(`regionScreenshot.prompt.${request.action}`);
  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: plainTextToTiptapDoc(prompt),
    attachments: [attachment],
  });
  navigate('/cc-agent/new');
  requestComposerSubmit({ storageKey: NEW_MAKER_DRAFT_KEY, attachmentUrl: request.url });
  if (existing && draftHasContent(existing)) restoreAfterSend(existing, request.url);
}
