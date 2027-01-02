import { ownerBindingRevision } from './storage.js';
import { firstAllowed } from './ownerGuard.js';
import { withFeishuReplyAuthorization } from './restHttp.js';
import {
  sendCardRaw,
  isDefiniteCreateRejection,
  patchCardRaw,
  uploadImage,
  sendFile,
  sendText,
  claimPatchableOpener,
  advanceRoundAnchor,
  claimRoundAnchor,
  removedQuestionFallback,
  recallMessage,
  getAccountEpoch,
  rearmAnchorToTrigger,
  resolveGroupTopicReplyAnchor,
  type ReplyPin,
} from './outbound.js';
import { decodeLaneUserId } from './codec.js';
import {
  buildMarkdownCardV2,
  buildReplyCardV2,
  cardRequestBytes,
  FEISHU_CARD_REQUEST_MAX_BYTES,
} from './cards.js';
import {
  FEISHU_MARKDOWN_MAX_TABLES,
  countMarkdownTables,
  cutMarkdownPrefix,
  splitMarkdownForCards,
} from './cardSplit.js';
import { resolveFeishuMediaUrl } from './mediaCache.js';
import { bindScope, getHost, getLog, getScope } from './moduleScope.js';
import { messages as transportMessages } from './messages.js';
import { createSingleFlightFlusher, type SingleFlightFlusher } from '../streamingFlush.js';
import type {
  StreamingFinalizeOptions,
  StreamingPlanSnapshot,
  StreamingProcessRecord,
  StreamingReplaceOptions,
  StreamingTextHandle,
} from '../types.js';
import {
  stripXdtForStreaming,
  classifyXdtOnly,
  transformXdtRefs,
  collectXdtFileLinks,
  collectXdtImageUrls,
} from '../xdtRefs.js';
import { hasTrailingSharedBotSignature } from '../sharedBotAttribution.js';

export { FEISHU_CARD_REQUEST_MAX_BYTES };

const PATCH_THROTTLE_MS = 1500;
const EXTRA_IMAGES_PER_CARD = 50;

function fitsOneCard(card: unknown, markdown: string): boolean {
  return (
    cardRequestBytes(card) <= FEISHU_CARD_REQUEST_MAX_BYTES &&
    countMarkdownTables(markdown) <= FEISHU_MARKDOWN_MAX_TABLES
  );
}

function planSnapshotKey(plan: StreamingPlanSnapshot | null): string {
  return plan && plan.items.length > 0 ? JSON.stringify(plan) : '';
}

type DisplayedReply = { body: string; planKey: string } | 'unknown' | undefined;

function compareDisplayedReply(
  displayed: DisplayedReply,
  body: string,
  planKey: string,
  singleTextCard: boolean,
): 'confirmed' | 'unknown' | undefined {
  if (displayed === 'unknown') return 'unknown';
  if (!singleTextCard || !displayed || displayed.body !== body) return;
  if (displayed.planKey === planKey && (body || planKey)) return 'confirmed';
  if (body) return 'unknown';
}

function fitIntermediateCard(
  text: string,
  footerNote?: string,
  plan?: StreamingPlanSnapshot | null,
  onComplete?: () => void,
): unknown {
  const effectiveFooter = footerNote && !hasTrailingSharedBotSignature(text) ? footerNote : undefined;
  const activePlan = plan && plan.items.length > 0 ? plan : null;
  const cardOf = (markdown: string, snapshot?: StreamingPlanSnapshot | null): unknown =>
    buildMarkdownCardV2(markdown, effectiveFooter, snapshot);
  const full = cardOf(text, activePlan);
  if (fitsOneCard(full, text)) {
    onComplete?.();
    return full;
  }
  const suffix = transportMessages.streaming.replyContinues;
  const cut = cutMarkdownPrefix(text, (chunk) =>
    fitsOneCard(cardOf(`${chunk}${suffix}`, activePlan), chunk),
  );
  if (cut) return cardOf(`${cut.chunk}${suffix}`, activePlan);
  if (activePlan) {
    const planOnly = cardOf(suffix.trim(), activePlan);
    if (fitsOneCard(planOnly, suffix.trim())) return planOnly;
    const cutWithoutPlan = cutMarkdownPrefix(text, (chunk) =>
      fitsOneCard(cardOf(`${chunk}${suffix}`), chunk),
    );
    return cardOf(cutWithoutPlan ? `${cutWithoutPlan.chunk}${suffix}` : suffix.trim());
  }
  return cardOf(suffix.trim());
}

interface FinalPart {
  text: string;
  extras: readonly string[];
}

function buildFinalCardsAttempt(
  text: string,
  imageMap: Map<string, string> | null,
  extraImageKeys: readonly string[],
  process: StreamingProcessRecord | undefined,
  effectiveFooter: string | undefined,
  expandedPlan: StreamingPlanSnapshot | undefined,
): { cards: unknown[]; overflowed: boolean } {
  const cardOf = (part: FinalPart, first: boolean, partNote?: string, cardFooter?: string): unknown =>
    buildReplyCardV2({
      text: part.text,
      imageMap,
      appendImageKeys: part.extras,
      ...(first && process ? { process } : {}),
      ...(first && !process && expandedPlan ? { plan: expandedPlan } : {}),
      ...(partNote ? { partNote } : {}),
      ...(cardFooter ? { footerNote: cardFooter } : {}),
    });
  const whole = cardOf({ text, extras: extraImageKeys }, true, undefined, effectiveFooter);
  if (fitsOneCard(whole, text)) return { cards: [whole], overflowed: false };

  const reserve = transportMessages.streaming.partNote(98, 99);
  const parts: FinalPart[] = text.trim()
    ? splitMarkdownForCards(text, (chunk, index) =>
        fitsOneCard(cardOf({ text: chunk, extras: [] }, index === 0, reserve, effectiveFooter), chunk),
      ).map((chunk) => ({ text: chunk, extras: [] }))
    : [];

  let pending = [...extraImageKeys];
  const last = parts[parts.length - 1];
  if (last && pending.length > 0 && pending.length <= EXTRA_IMAGES_PER_CARD) {
    const withImages: FinalPart = { text: last.text, extras: pending };
    if (fitsOneCard(cardOf(withImages, parts.length === 1, reserve, effectiveFooter), last.text)) {
      parts[parts.length - 1] = withImages;
      pending = [];
    }
  }
  while (pending.length > 0) {
    let take = Math.min(pending.length, EXTRA_IMAGES_PER_CARD);
    while (
      take > 1 &&
      !fitsOneCard(
        cardOf({ text: '', extras: pending.slice(0, take) }, parts.length === 0, reserve, effectiveFooter),
        '',
      )
    ) {
      take = Math.floor(take / 2);
    }
    parts.push({ text: '', extras: pending.slice(0, take) });
    pending = pending.slice(take);
  }

  const total = parts.length;
  if (total === 0) {
    return {
      cards: [buildMarkdownCardV2(transportMessages.streaming.deliveryFailed, effectiveFooter)],
      overflowed: true,
    };
  }
  let overflowed = false;
  const cards = parts.map((part, index) => {
    const isLast = index === total - 1;
    const card = cardOf(
      part,
      index === 0,
      total > 1 ? transportMessages.streaming.partNote(index + 1, total) : undefined,
      isLast ? effectiveFooter : undefined,
    );
    if (cardRequestBytes(card) <= FEISHU_CARD_REQUEST_MAX_BYTES) return card;
    overflowed = true;
    return buildMarkdownCardV2(
      transportMessages.streaming.deliveryFailed,
      isLast ? effectiveFooter : undefined,
    );
  });
  return { cards, overflowed };
}

function buildFinalCards(
  text: string,
  imageMap: Map<string, string> | null,
  extraImageKeys: readonly string[],
  process: StreamingProcessRecord | undefined,
  footerNote?: string,
  expandedPlan?: StreamingPlanSnapshot,
): unknown[] {
  const effectiveFooter = footerNote && !hasTrailingSharedBotSignature(text) ? footerNote : undefined;
  const primary = buildFinalCardsAttempt(
    text,
    imageMap,
    extraImageKeys,
    process,
    effectiveFooter,
    expandedPlan,
  );
  if (!primary.overflowed) return primary.cards;
  if (process?.plan && process.lines.length > 0) {
    const withoutPlan = buildFinalCardsAttempt(
      text,
      imageMap,
      extraImageKeys,
      { title: process.title, lines: process.lines },
      effectiveFooter,
      undefined,
    );
    if (!withoutPlan.overflowed) return withoutPlan.cards;
  }
  if ((process || expandedPlan) && (text.trim().length > 0 || extraImageKeys.length > 0)) {
    const withoutHeader = buildFinalCardsAttempt(
      text,
      imageMap,
      extraImageKeys,
      undefined,
      effectiveFooter,
      undefined,
    );
    if (!withoutHeader.overflowed) return withoutHeader.cards;
  }
  return primary.cards;
}

export interface FeishuStreamingDeps {
  isCurrent(): boolean;
  createCard(card: unknown): Promise<string>;
  updateCard(messageId: string, card: unknown): Promise<void>;
  putFinalHead(messageId: string | null, card: unknown, displayed?: 'confirmed' | 'unknown'): Promise<string>;
  sendFinalPart(index: number, card: unknown): Promise<void>;
  recallEmpty(messageId: string): Promise<void>;
  sendNotice(text: string): Promise<void>;
  media?: {
    resolveImagePath(url: string): string;
    uploadImage(absPath: string): ReturnType<typeof uploadImage>;
    sendFile(absPath: string, name: string | undefined): Promise<boolean | void>;
  };
  log: { debug(message: string): void; warn(message: string): void; error(message: string): void };
  footerNote?: string;
  bind?<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
  resultOnly?: boolean;
}

export interface FeishuTurnCarrier {
  replace(markdown: string, options?: StreamingReplaceOptions): void;
  finalize(finalText: string, options?: StreamingFinalizeOptions): Promise<boolean>;
  close(): void;
}

class FeishuStreamingTextHandle implements StreamingTextHandle {
  private messageIdValue: string | null;
  get messageId(): string {
    return this.messageIdValue ?? '';
  }
  private readonly initialPlaceholder: string;
  private buffer: string;
  private flushed: string;
  private displayedReply: DisplayedReply;
  private progressBody: string | undefined;
  private plan: StreamingPlanSnapshot | null = null;
  private flushedPlanKey = '';
  private finalized = false;
  private extraImageAbsPaths: string[] = [];
  private process: StreamingProcessRecord | undefined;
  private finalPlan: StreamingPlanSnapshot | undefined;
  private readonly suppressIntermediate: boolean;
  private readonly flusher: SingleFlightFlusher;

  constructor(
    private readonly deps: FeishuStreamingDeps,
    messageId: string | null,
    initial: string,
    progress: 'normal' | 'deferred' = 'normal',
  ) {
    this.suppressIntermediate = deps.resultOnly === true || progress === 'deferred';
    this.messageIdValue = messageId;
    this.initialPlaceholder = initial.trim() || transportMessages.streaming.randomThinking();
    this.buffer = '';
    this.flushed = initial;
    if (deps.bind) {
      this.doFinalize = deps.bind(this.doFinalize.bind(this));
    }
    this.flusher = createSingleFlightFlusher({
      throttleMs: PATCH_THROTTLE_MS,
      unrefTimer: true,
      bind: deps.bind,
      isActive: () => !this.finalized && this.deps.isCurrent(),
      hasChanges: () =>
        this.buffer !== this.flushed || planSnapshotKey(this.plan) !== this.flushedPlanKey,
      run: () => this.flushIntermediate(),
    });
  }

  append(delta: string): void {
    if (this.finalized || this.suppressIntermediate) return;
    this.progressBody = undefined;
    this.buffer += delta;
    this.flusher.markDirty();
  }

  replace(fullText: string, options?: StreamingReplaceOptions): void {
    if (this.finalized || this.suppressIntermediate) return;
    this.buffer = fullText;
    this.progressBody = options?.progressBody;
    this.plan = options?.plan ?? null;
    this.flusher.markDirty();
  }

  async finalize(finalText: string, options?: StreamingFinalizeOptions): Promise<void> {
    await this.finalizeDelivered(finalText, options);
  }

  async finalizeDelivered(finalText: string, options?: StreamingFinalizeOptions): Promise<boolean> {
    if (this.finalized) return false;
    this.finalized = true;
    if (!this.deps.resultOnly) {
      this.process = options?.process;
      this.finalPlan = options?.plan;
    }
    const draining = this.flusher.drain();
    if (draining) await draining;
    this.buffer = finalText;
    return this.doFinalize();
  }

  close(): void {
    this.finalized = true;
    this.flusher.cancel();
  }

  addExtraImageAbsPath(absPath: string): void {
    if (this.finalized) return;
    if (!absPath) return;
    if (this.extraImageAbsPaths.includes(absPath)) return;
    this.extraImageAbsPaths.push(absPath);
  }

  private async flushIntermediate(): Promise<void> {
    const planSnapshot = this.plan;
    const planKey = planSnapshotKey(planSnapshot);
    const klass = classifyXdtOnly(this.buffer);
    let text: string;
    if (klass === 'image-only') text = transportMessages.streaming.preparingImage;
    else if (klass === 'file-only') text = transportMessages.streaming.preparingFile;
    else text = stripXdtForStreaming(this.buffer);
    if (!text.trim() && !planKey) {
      if (this.messageIdValue === null || !this.flushedPlanKey) return;
      text = this.initialPlaceholder;
    }
    const snapshot = this.buffer;
    let rendered: DisplayedReply;
    try {
      const card = fitIntermediateCard(text, this.deps.footerNote, planSnapshot, () => {
        const body = this.progressBody;
        rendered = { body: body !== undefined && text.endsWith(body) ? body.trim() : text.trim(), planKey };
      });
      if (this.messageIdValue === null) this.messageIdValue = await this.deps.createCard(card);
      else await this.deps.updateCard(this.messageIdValue, card);
      this.displayedReply = rendered;
      this.flushed = snapshot;
      this.flushedPlanKey = planKey;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failure = patchFailure(err);
      if (failure === 'removed') this.displayedReply = undefined;
      else if (failure === 'unknown') this.displayedReply = 'unknown';
      this.deps.log.warn(
        `[feishu/streamingText] intermediate patch failed (will retry): ${msg}`,
      );
    }
  }

  private async doFinalize(): Promise<boolean> {
    const { deps } = this;
    const log = deps.log;
    const text = this.buffer;
    if (!deps.isCurrent()) return false;
    const terminalPlan = this.process ? this.process.plan : this.finalPlan;
    const terminalPlanKey = planSnapshotKey(terminalPlan ?? null);
    const hasStructuredPlan = terminalPlanKey !== '';
    if (!text.trim() && this.extraImageAbsPaths.length === 0 && !hasStructuredPlan) {
      if (this.messageIdValue !== null) await deps.recallEmpty(this.messageIdValue);
      return true;
    }
    const media = deps.media;

    const imageUrls = media ? collectXdtImageUrls(text) : [];
    const imageMap = new Map<string, string>();
    const bodyImageAbsPaths = new Set<string>();
    const fileImages = new Set<string>();
    const fileImageUrls = new Set<string>();
    const uploadPreview = async (absPath: string, url?: string): Promise<string | null> => {
      if (!media) return null;
      const result = await media.uploadImage(absPath);
      if (!result || typeof result === 'string') return result;
      fileImages.add(absPath);
      if (url) fileImageUrls.add(url);
      return null;
    };
    if (media && imageUrls.length > 0) {
      log.debug(`[feishu/streamingText] uploading ${imageUrls.length} xdt-image(s)`);
      const results = await Promise.all(
        imageUrls.map(async (url) => {
          let absPath: string;
          try {
            absPath = media.resolveImagePath(url);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(
              `[feishu/streamingText] resolve managed image failed for ${url}: ${msg}`,
            );
            return null;
          }
          bodyImageAbsPaths.add(absPath);
          try {
            const key = await uploadPreview(absPath, url);
            return key ? ([url, key] as const) : null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`[feishu/streamingText] uploadImage ${absPath} failed: ${msg}`);
            return null;
          }
        }),
      );
      for (const r of results) {
        if (r) imageMap.set(r[0], r[1]);
      }
    }

    const extrasToUpload = media
      ? this.extraImageAbsPaths.filter((p) => !bodyImageAbsPaths.has(p))
      : [];
    if (extrasToUpload.length > 0) {
      log.debug(
        `[feishu/streamingText] uploading ${extrasToUpload.length} extra image(s) from tool_result`,
      );
    }
    if (!deps.isCurrent()) return false;
    const extraImageKeys: string[] = [];
    if (media) {
      const uploaded = await Promise.all(
        extrasToUpload.map(async (absPath) => {
          try {
            return await uploadPreview(absPath);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`[feishu/streamingText] uploadImage extra ${absPath} failed: ${msg}`);
            return null;
          }
        }),
      );
      for (const key of uploaded) if (key) extraImageKeys.push(key);
    }
    if (!deps.isCurrent()) return false;

    const fileLinks = media ? collectXdtFileLinks(text) : [];
    for (const link of fileLinks) fileImages.delete(link.absPath);
    for (const absPath of fileImages) fileLinks.push({ absPath, alt: '' });
    let fileFailed = false;
    if (media && fileLinks.length > 0) {
      log.debug(`[feishu/streamingText] sending ${fileLinks.length} xdt-file(s)`);
      const sent = await Promise.all(
        fileLinks.map(async (link) => {
          try {
            return await media.sendFile(link.absPath, link.alt || undefined);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(
              `[feishu/streamingText] sendFile ${link.absPath} failed: ${msg}`,
            );
            return false;
          }
        }),
      );
      fileFailed = sent.includes(false);
    }

    if (!deps.isCurrent()) return false;

    let cardText = media ? transformXdtRefs(text, {
      file: () => '',
      image: ref => fileImageUrls.has(ref.url) ? '' : text.slice(ref.start, ref.end),
    }) : text;
    if (fileFailed) cardText = [cardText.trimEnd(), transportMessages.streaming.deliveryFailed].filter(Boolean).join('\n\n');
    const cardTextTrimmed = cardText.trim();

    const hasAnyImage = imageUrls.length > fileImageUrls.size || extraImageKeys.length > 0;
    const fileOnly = cardTextTrimmed.length === 0 && !hasAnyImage && fileLinks.length > 0;
    let cards: unknown[];
    let answered = true;
    if (fileOnly) {
      cards = buildFinalCards(
        transportMessages.streaming.fileSentDone(fileLinks.length),
        null,
        [],
        this.process,
        deps.footerNote,
        this.finalPlan,
      );
    } else if (hasAnyImage) {
      cards = buildFinalCards(
        cardText,
        imageMap,
        extraImageKeys,
        this.process,
        deps.footerNote,
        this.finalPlan,
      );
    } else if (cardTextTrimmed.length > 0 || hasStructuredPlan) {
      cards = buildFinalCards(
        cardText,
        null,
        [],
        this.process,
        deps.footerNote,
        this.finalPlan,
      );
    } else {
      cards = [buildMarkdownCardV2(transportMessages.streaming.deliveryFailed, deps.footerNote)];
      answered = false;
    }
    try {
      const displayed = compareDisplayedReply(
        this.displayedReply, cardTextTrimmed, terminalPlanKey, cards.length === 1 && !hasAnyImage,
      );
      this.messageIdValue = displayed
        ? await deps.putFinalHead(this.messageIdValue, cards[0], displayed)
        : await deps.putFinalHead(this.messageIdValue, cards[0]);
      this.flushed = this.buffer;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`[feishu/streamingText] final delivery failed: ${msg}`);
      if (!deps.isCurrent()) return false;
      try {
        await deps.sendNotice(transportMessages.streaming.deliveryFailed);
      } catch (textErr) {
        const textMsg = textErr instanceof Error ? textErr.message : String(textErr);
        log.error(`[feishu/streamingText] fallback text failed: ${textMsg}`);
      }
      return false;
    }
    return (await this.sendFollowingCards(cards.slice(1))) && answered;
  }

  private async sendFollowingCards(cards: readonly unknown[]): Promise<boolean> {
    const { deps } = this;
    for (const [offset, card] of cards.entries()) {
      if (!deps.isCurrent()) return false;
      try {
        await deps.sendFinalPart(offset + 1, card);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.log.warn(`[feishu/streamingText] following card send failed: ${msg}`);
        if (!deps.isCurrent()) return false;
        try {
          await deps.sendNotice(transportMessages.streaming.continuationFailed);
        } catch (textErr) {
          const textMsg = textErr instanceof Error ? textErr.message : String(textErr);
          deps.log.error(`[feishu/streamingText] continuation notice failed: ${textMsg}`);
        }
        return false;
      }
    }
    return true;
  }
}

function patchFailure(error: unknown): 'removed' | 'rejected' | 'unknown' {
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'FEISHU_PATCH_TARGET_REMOVED') return 'removed';
    if (error.code === 'FEISHU_PATCH_REJECTED') return 'rejected';
  }
  return 'unknown';
}

type ResultOnlyFallbackStage = 'putFinalHead' | 'sendFinalPart' | 'sendNotice' | 'sendFile';

function controlledRemovedQuestionCode(err: unknown): 230011 | 230110 | 'unknown' {
  if (!err || typeof err !== 'object') return 'unknown';
  const direct = (err as { code?: unknown }).code;
  const nested = (err as { response?: { data?: { code?: unknown } } }).response?.data?.code;
  const code = typeof direct === 'number' ? direct : typeof nested === 'number' ? nested : undefined;
  return code === 230011 || code === 230110 ? code : 'unknown';
}

function fileRejectionError(result: { ok: boolean; reason?: string; messageId?: string }): { code: number } | undefined {
  if (result.ok || result.messageId || !result.reason) return undefined;
  const match = /^SEND_REJECTED:([1-9][0-9]*)$/.exec(result.reason);
  return match ? { code: Number(match[1]) } : undefined;
}

function personalDeps(
  openId: string,
  opts: { threadTs?: string; assertCurrent?: () => void; verifyDirectReply?: () => Promise<boolean> } | undefined,
  claimedOpener: boolean,
  resultOnly = false,
  pin: ReplyPin | null = null,
  roundPin?: ReplyPin,
): FeishuStreamingDeps {
  const accountEpoch = getAccountEpoch();
  const ownerReply = !opts?.threadTs && !decodeLaneUserId(openId) && openId === firstAllowed();
  const revision = ownerReply ? ownerBindingRevision() : undefined;
  const scope = getScope();
  const log = getLog();
  const isCurrent = (): boolean => {
    if (getAccountEpoch() !== accountEpoch ||
        (ownerReply && (firstAllowed() !== openId || ownerBindingRevision() !== revision))) return false;
    try { opts?.assertCurrent?.(); return true; } catch { return false; }
  };
  const verify = opts?.verifyDirectReply;
  const check = verify || ownerReply ? async () => {
    if (!isCurrent() || (verify && !await verify()) || !isCurrent()) throw new Error('CARD_ROUTE_CHANGED');
  } : undefined;
  const guarded = check ? { ...opts, assertCurrent: check } : opts;
  const stay = { ...guarded, advanceRound: false };
  const createAt = roundPin ? { ...guarded, replyTo: roundPin } : guarded;
  let activePin = resultOnly ? pin : null;
  let loggedRemovedQuestionFallback = false;
  const answerAt = () => ({
    pin: activePin,
    opts: activePin ? { ...stay, replyTo: activePin } : stay,
  });
  const fallbackAnswerAt = (
    stage: ResultOnlyFallbackStage,
    attemptedPin: ReplyPin | null,
    err: unknown,
  ) => {
    if (!resultOnly || claimedOpener || !attemptedPin || !isCurrent()) return undefined;
    const fallback = removedQuestionFallback(openId, attemptedPin, err);
    if (!fallback) return undefined;
    activePin = fallback;
    if (!loggedRemovedQuestionFallback) {
      loggedRemovedQuestionFallback = true;
      log.warn(
        `[feishu/streamingText] result-only removed-question fallback stage=${stage} code=${controlledRemovedQuestionCode(err)}`,
      );
    }
    return { ...stay, replyTo: fallback };
  };
  const withRemovedQuestionFallback = async <T>(
    stage: ResultOnlyFallbackStage,
    send: (sendOpts: typeof stay & { replyTo?: ReplyPin }) => Promise<T>,
  ): Promise<T> => {
    const attempted = answerAt();
    try {
      return await send(attempted.opts);
    } catch (err) {
      const retry = fallbackAnswerAt(stage, attempted.pin, err);
      if (!retry) throw err;
      return send(retry);
    }
  };
  const rebuildAt = roundPin ? { ...stay, replyTo: roundPin } : stay;
  return {
    resultOnly,
    isCurrent,
    createCard: async (card) => (await withFeishuReplyAuthorization(check, () => sendCardRaw(openId, card, createAt))).messageId,
    updateCard: async (messageId, card) => {
      if (check) await check();
      return patchCardRaw(messageId, card);
    },
    async putFinalHead(messageId, card, displayed) {
      if (resultOnly) {
        let sentId: string;
        try {
          sentId = (await withRemovedQuestionFallback('putFinalHead', (sendOpts) => sendCardRaw(openId, card, sendOpts))).messageId;
        } catch (err) {
          if (messageId === null || !isCurrent()) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`[feishu/streamingText] result-only send failed, answering on the opener: ${msg}`);
          await patchCardRaw(messageId, card);
          return messageId;
        }
        if (messageId !== null && isCurrent()) {
          await patchCardRaw(messageId, buildMarkdownCardV2(transportMessages.streaming.answerBelow)).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`[feishu/streamingText] result-only opener wrap-up failed: ${msg}`);
          });
        }
        return sentId;
      }
      if (messageId !== null) {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (check) await check();
          try {
            await patchCardRaw(messageId, card);
            return messageId;
          } catch (err) {
            if (!isCurrent()) throw err;
            const failure = patchFailure(err);
            if (failure === 'removed') break;
            if (attempt > 0) throw err;
            if (!roundPin && failure === 'unknown') continue;
            if (displayed === 'unknown') throw err;
            if (displayed === 'confirmed') return messageId;
            break;
          }
        }
      }
      try {
        return (await sendCardRaw(openId, card, rebuildAt)).messageId;
      } catch (err) {
        if (!roundPin || !isCurrent()) throw err;
        const fallback = removedQuestionFallback(openId, roundPin, err);
        if (!fallback) throw err;
        return (await sendCardRaw(openId, card, { ...stay, replyTo: fallback })).messageId;
      }
    },
    async sendFinalPart(_index, card) {
      if (check) await check();
      await withRemovedQuestionFallback('sendFinalPart', (sendOpts) => sendCardRaw(openId, card, sendOpts));
    },
    async recallEmpty(messageId) {
      await recallMessage(messageId);
      if (claimedOpener && isCurrent()) rearmAnchorToTrigger(openId, messageId);
    },
    async sendNotice(text) {
      if (check) await check();
      if (!resultOnly) {
        await sendText(openId, text, guarded);
        return;
      }
      await withRemovedQuestionFallback('sendNotice', (sendOpts) => sendText(openId, text, sendOpts));
    },
    media: {
      resolveImagePath: (url) =>
        getHost().media?.resolveMediaUrl(url) ??
        resolveFeishuMediaUrl(url, getHost().paths.feishuMediaDir).absPath,
      uploadImage: async (absPath) => {
        if (check) await check();
        return uploadImage(absPath);
      },
      async sendFile(absPath, name) {
        if (!resultOnly) {
          return (await sendFile(openId, absPath, name, guarded)).ok;
        }
        const attempted = answerAt();
        let result: Awaited<ReturnType<typeof sendFile>>;
        try {
          result = await sendFile(openId, absPath, name, attempted.opts);
        } catch (err) {
          const retry = fallbackAnswerAt('sendFile', attempted.pin, err);
          if (!retry) throw err;
          return (await sendFile(openId, absPath, name, retry)).ok;
        }
        if (result.ok) return true;
        const rejection = fileRejectionError(result);
        const retry = rejection ? fallbackAnswerAt('sendFile', attempted.pin, rejection) : undefined;
        if (!retry) return false;
        return (await sendFile(openId, absPath, name, retry)).ok;
      },
    },
    log,
    bind: (fn) => bindScope(scope, (...args) => withFeishuReplyAuthorization(check, () => fn(...args))),
  };
}

export async function start(
  openId: string,
  initial: string = transportMessages.streaming.randomThinking(),
  opts?: { threadTs?: string; turn?: string; verifyDirectReply?: () => Promise<boolean>; verifyGroupTopic?: () => void; readTopicBindingCreatedAt?: () => Promise<number | undefined> },
  delivery?: { resultOnly?: boolean },
): Promise<StreamingTextHandle> {
  const assertCurrent = opts?.verifyGroupTopic;
  const lane = assertCurrent ? decodeLaneUserId(openId) : null;
  let target: { threadTs?: string; assertCurrent?: () => void; verifyDirectReply?: () => Promise<boolean> } | undefined = opts;
  if (lane?.threadId) {
    const accountEpoch = getAccountEpoch();
    const anchor = await resolveGroupTopicReplyAnchor(openId, assertCurrent, opts?.readTopicBindingCreatedAt);
    if (getAccountEpoch() !== accountEpoch) throw new Error('CARD_ROUTE_CHANGED');
    if (!anchor) throw new Error('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
    target = { threadTs: `feishu-topic:${anchor}:${lane.threadId}:${lane.chatId}`, assertCurrent };
  }
  const claimed = target?.threadTs || opts?.verifyDirectReply ? null : claimPatchableOpener(openId);
  const resultOnly = delivery?.resultOnly === true;
  if (claimed) {
    const openerDeps = personalDeps(openId, target, true, resultOnly, { messageId: claimed, replyInThread: false });
    return new FeishuStreamingTextHandle(openerDeps, claimed, initial);
  }
  const round = target?.threadTs?.startsWith('feishu-topic:') ? undefined : claimRoundAnchor(openId, opts?.turn);
  if (resultOnly) {
    const pin = lane?.threadId || opts?.verifyDirectReply ? null : round ?? advanceRoundAnchor(openId);
    return new FeishuStreamingTextHandle(personalDeps(openId, target, false, true, pin), null, '');
  }
  const deps = personalDeps(openId, target, false, false, null, round);
  const guardedDirect = target?.verifyDirectReply && !target.threadTs && !decodeLaneUserId(openId) && openId === firstAllowed();
  try {
    const messageId = await deps.createCard(buildMarkdownCardV2(initial));
    return new FeishuStreamingTextHandle(deps, messageId, initial);
  } catch (error) {
    if (!guardedDirect || !deps.isCurrent() || !isDefiniteCreateRejection(error)) throw error;
    return new FeishuStreamingTextHandle(deps, null, '', 'deferred');
  }
}

export function startFeishuTurnCarrier(deps: FeishuStreamingDeps): FeishuTurnCarrier {
  const handle = new FeishuStreamingTextHandle(deps, null, '');
  return {
    replace: (markdown, options) => handle.replace(markdown, options),
    finalize: (finalText, options) => handle.finalizeDelivered(finalText, options),
    close: () => handle.close(),
  };
}

export async function patchMarkdown(messageId: string, markdown: string): Promise<void> {
  if (!markdown.trim()) {
    await recallMessage(messageId);
    return;
  }
  await patchCardRaw(messageId, buildMarkdownCardV2(markdown));
}
