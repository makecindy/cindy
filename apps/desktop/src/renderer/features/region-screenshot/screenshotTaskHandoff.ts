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
  hasComposerVoiceDictation,
  plainTextToTiptapDoc,
  saveDraft,
  type ComposerDraft,
  clearComposerVoiceDictation,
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

function restoreAfterSend(
  previous: ComposerDraft,
  url: string | null,
  storageKey = NEW_MAKER_DRAFT_KEY,
  previousVoiceDictation = false,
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
      scope.save(previous, { voiceDictation: previousVoiceDictation });
      return;
    }
    scope.save(
      {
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
      },
      { voiceDictation: previousVoiceDictation },
    );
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

function attachScreenshot(
  request: RegionScreenshotComposeRequest,
  navigate: (path: string) => void,
  pathname: string,
): void {
  const attachment = screenshotAttachment(request);
  const explicitKey = request.target?.draftKey ?? null;
  const resolve = () => explicitKey ?? resolveVisibleComposerDraftKey() ?? NEW_MAKER_DRAFT_KEY;
  const deliver = (draftKey: string, mayNavigate: boolean) => {
    if (draftKey === NEW_MAKER_DRAFT_KEY) finishPendingRestore?.();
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
    flushDraft(storageKey);
    const existing = getDraft(storageKey);
    const existingVoiceDictation = hasComposerVoiceDictation(storageKey);
    const prompt = i18n.t('remoteDesktop.aiBar.handBackPrompt');
    clearComposerVoiceDictation(storageKey);
    saveDraft(storageKey, {
      text: plainTextToTiptapDoc(prompt),
      attachments: [],
    });
    navigate(targetPath);
    if (existing && draftHasContent(existing)) {
      restoreAfterSend(existing, null, storageKey, existingVoiceDictation);
    }
    requestComposerSubmit({ storageKey });
    return;
  }

  takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
  const attachment = screenshotAttachment(request);
  const existing = getDraft(NEW_MAKER_DRAFT_KEY);
  const existingVoiceDictation = hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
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
  clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: plainTextToTiptapDoc(prompt),
    attachments: [attachment],
  });
  navigate('/cc-agent/new');
  if (existing && draftHasContent(existing)) {
    restoreAfterSend(existing, request.url, NEW_MAKER_DRAFT_KEY, existingVoiceDictation);
  }
  requestComposerSubmit({ storageKey: NEW_MAKER_DRAFT_KEY, attachmentUrl: request.url });
}
