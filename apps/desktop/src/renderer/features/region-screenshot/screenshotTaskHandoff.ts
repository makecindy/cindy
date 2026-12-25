import {
  NEW_TASK_ROUTE,
  resolveGenericNewTaskNavigation,
  type NewTaskNavigate,
} from '@/features/cc-agent/lib/newTaskEntry';
import { isComposerDraftLocked, resolveVisibleComposerDraftKey } from './composerScreenshot';
import i18n from '@/i18n';
import { resolveScreenshotTranslationLanguage, screenshotTranslationLanguageName } from '../../../shared/screenshotTranslation';
import { cancelComposerSubmitRequest, requestComposerSubmit } from '@/lib/composerActionsBus';
import {
  getDataOwnerGeneration,
  isDataOwnerIdCurrent,
  isDataOwnerPushStampCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  captureDraftRecoveryScope,
  flushDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  tiptapDocHasContent,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import type { RegionScreenshotComposeRequest } from '../../../shared/regionScreenshot';

const ATTACH_LOCK_POLL_MS = 200;
const ATTACH_LOCK_WAIT_MS = 30_000;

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

function returnUnsentToDraft(draftKey: string, text: string, attachment: AttachedFile): () => void {
  const owner = getDataOwnerGeneration();
  const scope = captureDraftRecoveryScope(draftKey);
  return () => {
    if (isDataOwnerIdCurrent(owner)) flushDraft(draftKey);
    const current = scope.get();
    const written = tiptapDocHasContent(current?.text) ? current?.text?.content ?? [] : [];
    scope.save({
      ...current,
      text: { type: 'doc', content: [...written, ...(plainTextToTiptapDoc(text).content ?? [])] },
      attachments: [...(current?.attachments ?? []), attachment],
    });
  };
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
  navigate: NewTaskNavigate,
  pathname: string,
): void {
  const attachment = screenshotAttachment(request);
  const explicitKey = request.target?.draftKey ?? null;
  const resolveTarget = () => {
    const visibleKey = explicitKey ?? resolveVisibleComposerDraftKey();
    if (visibleKey) return { draftKey: visibleKey, fallbackNav: null };
    const fallbackNav = resolveGenericNewTaskNavigation(pathname);
    return { draftKey: fallbackNav.draftKey, fallbackNav };
  };
  const deliver = (
    resolved: { draftKey: string; fallbackNav: ReturnType<typeof resolveGenericNewTaskNavigation> | null },
    mayNavigate: boolean,
  ) => {
    const { draftKey, fallbackNav } = resolved;
    cancelComposerSubmitRequest(draftKey);
    appendScreenshotToDraft(draftKey, attachment);
    if (mayNavigate && !explicitKey && fallbackNav !== null && pathname !== NEW_TASK_ROUTE) {
      navigate(NEW_TASK_ROUTE, { state: fallbackNav.routeState });
    }
  };
  const first = resolveTarget();
  if (!isComposerDraftLocked(first.draftKey)) {
    deliver(first, true);
    return;
  }
  const startedAt = Date.now();
  let settled = false;
  const check = () => {
    if (!isDataOwnerPushStampCurrent(request.ownerStamp)) return;
    const resolved = resolveTarget();
    const waiting = Date.now() - startedAt < ATTACH_LOCK_WAIT_MS;
    if (waiting && isComposerDraftLocked(resolved.draftKey)) {
      settled = false;
      setTimeout(check, ATTACH_LOCK_POLL_MS);
      return;
    }
    if (waiting && !settled) {
      settled = true;
      setTimeout(check, ATTACH_LOCK_POLL_MS);
      return;
    }
    deliver(resolved, false);
  };
  setTimeout(check, ATTACH_LOCK_POLL_MS);
}

export function applyScreenshotComposeRequest(
  request: RegionScreenshotComposeRequest,
  navigate: NewTaskNavigate,
  pathname: string,
): void {
  if (!isDataOwnerPushStampCurrent(request.ownerStamp)) return;
  if (request.action === 'attach') {
    attachScreenshot(request, navigate, pathname);
    return;
  }
  const target = resolveGenericNewTaskNavigation(pathname);
  const draftKey = target.draftKey;
  cancelComposerSubmitRequest(draftKey);
  const attachment = screenshotAttachment(request);
  if (request.action === 'ask') {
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
    navigate(NEW_TASK_ROUTE, { state: target.routeState });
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
  navigate(NEW_TASK_ROUTE, { state: target.routeState });
  requestComposerSubmit({
    storageKey: draftKey,
    payload: { text: prompt, attachments: [attachment] },
    onUnsent: returnUnsentToDraft(draftKey, prompt, attachment),
  });
}
