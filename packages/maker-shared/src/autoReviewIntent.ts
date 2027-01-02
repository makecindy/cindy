export const AUTO_REVIEW_LEAD_REVOKED = Symbol("autoReviewLeadRevoked");

export interface OrcaLeadRevocation {
  readonly workerSessionId: string;
  readonly scope: string;
}

export type AutoReviewUserIntent =
  | string
  | {
      readonly earlierUserMessages: readonly string[];
      readonly currentUserMessage: string;
      readonly historyOmitted?: true;
      readonly currentUserReferences?: AutoReviewUserReferences;
      readonly [AUTO_REVIEW_LEAD_REVOKED]?: OrcaLeadRevocation;
    };

export interface AutoReviewUserReferences {
  readonly attachments?: { readonly images: number; readonly files: number };
  readonly quotedMessages?: readonly AutoReviewQuotedMessage[];
  readonly readOnlyAttachmentPaths?: readonly string[];
}

export interface AutoReviewQuotedMessage {
  readonly author: string;
  readonly text: string;
  readonly isBot?: true;
  readonly attachmentCount?: number;
}

export interface ProjectAutoReviewReferencesOptions {
  readonly allowAttachmentPaths?: boolean;
}

export function projectAutoReviewUserReferences(
  value: unknown,
  options?: ProjectAutoReviewReferencesOptions,
): AutoReviewUserReferences | undefined {
  return sharedProjection().projectReferences(value, options);
}

export function splitAutoReviewUserReferences(intent: AutoReviewUserIntent): {
  intent: AutoReviewUserIntent;
  references?: AutoReviewUserReferences;
} {
  return sharedProjection().splitReferences(intent);
}

export function withAutoReviewUserReferences(
  intent: AutoReviewUserIntent,
  references: unknown,
): AutoReviewUserIntent {
  return sharedProjection().withReferences(intent, references);
}

export function verifiedOwnerRequestText(receipt: unknown): string | undefined {
  return sharedProjection().verifiedOwnerRequestText(receipt);
}

let sharedProjectionInstance: ReturnType<typeof createAutoReviewIntentProjection> | undefined;
function sharedProjection(): ReturnType<typeof createAutoReviewIntentProjection> {
  return (sharedProjectionInstance ??= createAutoReviewIntentProjection());
}

export interface AutoReviewHistoryMessage {
  rowid?: number;
  inheritedFromLead?: true;
  clientId: string;
  role: string;
  content: unknown;
  createdAt?: number;
  agentMeta: Record<string, unknown> | null;
}

export function createAutoReviewIntentProjection() {
  const MAX_USER_INTENT_CHARS = 30_000;
  const OMITTED_USER_INTENT =
    "User message omitted because it exceeds the review budget; it cannot establish authorization.";

  function verifiedOwnerRequestText(receipt: unknown): string | undefined {
    if (!receipt || typeof receipt !== "object" || !("kind" in receipt) ||
      !["agent-request", "delegated-continuation"].includes(String(receipt.kind)) || !("request" in receipt)) return undefined;
    const source = receipt.request;
    if (!source || typeof source !== "object" ||
      !("sessionId" in source) || typeof source.sessionId !== "string" || !source.sessionId ||
      !("clientId" in source) || typeof source.clientId !== "string" || !source.clientId) return undefined;
    if ("plainBody" in source && source.plainBody === true) {
      return "delegatedText" in source && typeof source.delegatedText === "string" && source.delegatedText.trim()
        ? source.delegatedText : undefined;
    }
    return "ownerVerified" in source && source.ownerVerified === true &&
      "userText" in source && typeof source.userText === "string" && source.userText.trim()
      ? source.userText : undefined;
  }

  function compactCurrentUserIntent(
    text: string,
    maxChars = MAX_USER_INTENT_CHARS,
  ): string {
    const normalized = text.trim();
    if (normalized.length <= maxChars) return normalized;
    return OMITTED_USER_INTENT;
  }

  const MAX_REFERENCED_QUOTES = 3;
  const MAX_REFERENCED_AUTHOR_CHARS = 80;
  const MAX_REFERENCED_QUOTE_CHARS = 600;
  const MAX_REFERENCED_QUOTES_TOTAL_CHARS = 1_200;
  const MAX_REFERENCED_COUNT = 99;
  const MAX_READ_ONLY_ATTACHMENT_PATHS = 10;
  const MAX_READ_ONLY_ATTACHMENT_PATH_CHARS = 512;
  // eslint-disable-next-line no-control-regex
  const ATTACHMENT_PATH_CONTROL_RE = /[\u0000-\u001f\u007f]/;
  const ATTACHMENT_PATH_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
  const ATTACHMENT_PATH_SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
  const REFERENCE_TRUNCATED = "…[truncated]";

  function isManagedReadOnlyAttachmentPath(value: unknown): value is string {
    if (typeof value !== "string") return false;
    if (value.length === 0 || value.length > MAX_READ_ONLY_ATTACHMENT_PATH_CHARS) return false;
    if (ATTACHMENT_PATH_CONTROL_RE.test(value)) return false;
    const isPosix = value.startsWith("/");
    const isWin = ATTACHMENT_PATH_WINDOWS_DRIVE_RE.test(value);
    if (!isPosix && !isWin) return false;
    if (value.endsWith("/") || value.endsWith("\\")) return false;
    const body = isWin ? value.slice(3) : value.slice(1);
    if (!body) return false;
    const segments = body.split(/[\\/]/);
    if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false;
    const len = segments.length;
    if (
      len >= 3 &&
      segments[len - 3] === "cindy-media" &&
      segments[len - 2] === "blobs" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 1]!) &&
      segments[len - 1]!.includes(".")
    ) {
      return true;
    }
    if (
      len >= 4 &&
      segments[len - 4] === "cindy-media" &&
      segments[len - 3] === "blobs" &&
      /^[0-9a-f]{2}$/i.test(segments[len - 2]!) &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 1]!) &&
      segments[len - 1]!.includes(".")
    ) {
      return true;
    }
    if (
      len >= 4 &&
      segments[len - 4] === "im-attachments" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 3]!) &&
      segments[len - 2] === "staging"
    ) {
      return true;
    }
    if (
      len >= 5 &&
      segments[len - 5] === "im-attachments" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 4]!) &&
      segments[len - 3] === "sessions" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 2]!)
    ) {
      return true;
    }
    if (
      len >= 4 &&
      segments[len - 4] === "cc-agent" &&
      segments[len - 3] === "images" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 2]!) &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 1]!) &&
      !segments[len - 1]!.endsWith(".xdt-meta.json") &&
      !segments[len - 1]!.endsWith(".contents")
    ) {
      return true;
    }
    if (
      len >= 3 &&
      segments[len - 3] === "hook-attachments" &&
      ATTACHMENT_PATH_SAFE_SEGMENT_RE.test(segments[len - 2]!)
    ) {
      return true;
    }
    return false;
  }

  function boundedReferenceText(value: string, maxChars: number): string {
    const text = value.trim();
    return text.length <= maxChars
      ? text
      : `${text.slice(0, Math.max(0, maxChars - REFERENCE_TRUNCATED.length))}${REFERENCE_TRUNCATED}`;
  }

  function referenceCount(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.min(Math.floor(value), MAX_REFERENCED_COUNT)
      : 0;
  }

  function projectAutoReviewUserReferences(
    value: unknown,
    options?: ProjectAutoReviewReferencesOptions,
  ): AutoReviewUserReferences | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    const rawAttachments =
      input.attachments && typeof input.attachments === "object" && !Array.isArray(input.attachments)
        ? (input.attachments as Record<string, unknown>)
        : {};
    const images = referenceCount(rawAttachments.images);
    const files = referenceCount(rawAttachments.files);
    const quotedMessages: AutoReviewQuotedMessage[] = [];
    let remaining = MAX_REFERENCED_QUOTES_TOTAL_CHARS;
    const rawQuotes = Array.isArray(input.quotedMessages)
      ? input.quotedMessages.slice(-MAX_REFERENCED_QUOTES)
      : [];
    for (const raw of rawQuotes) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const quote = raw as Record<string, unknown>;
      if (typeof quote.text !== "string" || !quote.text.trim() || remaining <= REFERENCE_TRUNCATED.length) continue;
      const text = boundedReferenceText(quote.text, Math.min(MAX_REFERENCED_QUOTE_CHARS, remaining));
      remaining -= text.length;
      const attachmentCount = referenceCount(quote.attachmentCount);
      quotedMessages.push({
        author: boundedReferenceText(
          typeof quote.author === "string" ? quote.author : "",
          MAX_REFERENCED_AUTHOR_CHARS,
        ),
        text,
        ...(quote.isBot === true ? { isBot: true as const } : {}),
        ...(attachmentCount > 0 ? { attachmentCount } : {}),
      });
    }
    const readOnlyAttachmentPaths: string[] = [];
    if (options?.allowAttachmentPaths !== false && Array.isArray(input.readOnlyAttachmentPaths)) {
      const seenPaths = new Set<string>();
      for (const rawPath of input.readOnlyAttachmentPaths) {
        if (readOnlyAttachmentPaths.length >= MAX_READ_ONLY_ATTACHMENT_PATHS) break;
        if (!isManagedReadOnlyAttachmentPath(rawPath) || seenPaths.has(rawPath)) continue;
        seenPaths.add(rawPath);
        readOnlyAttachmentPaths.push(rawPath);
      }
    }
    if (
      images === 0 &&
      files === 0 &&
      quotedMessages.length === 0 &&
      readOnlyAttachmentPaths.length === 0
    ) {
      return undefined;
    }
    return {
      ...(images > 0 || files > 0 ? { attachments: { images, files } } : {}),
      ...(quotedMessages.length > 0 ? { quotedMessages } : {}),
      ...(readOnlyAttachmentPaths.length > 0 ? { readOnlyAttachmentPaths } : {}),
    };
  }

  function splitAutoReviewUserReferences(intent: AutoReviewUserIntent): {
    intent: AutoReviewUserIntent;
    references?: AutoReviewUserReferences;
  } {
    if (typeof intent === "string") return { intent };
    const { currentUserReferences, ...authored } = intent;
    const references = projectAutoReviewUserReferences(currentUserReferences);
    if (!references) return { intent: authored };
    return {
      intent:
        authored.earlierUserMessages.length === 0 && !authored.historyOmitted
          ? authored.currentUserMessage
          : authored,
      references,
    };
  }

  function withAutoReviewUserReferences(
    intent: AutoReviewUserIntent,
    references: unknown,
  ): AutoReviewUserIntent {
    const projected = projectAutoReviewUserReferences(references);
    if (!projected) return intent;
    return typeof intent === "string"
      ? { earlierUserMessages: [], currentUserMessage: intent, currentUserReferences: projected }
      : { ...intent, currentUserReferences: projected };
  }

  function normalizeAutoReviewUserIntent(
    intent: AutoReviewUserIntent,
  ): AutoReviewUserIntent {
    if (typeof intent === "string") return compactCurrentUserIntent(intent);
    const { currentUserReferences, ...authored } = intent;
    if (currentUserReferences === undefined) return normalizeAuthoredUserIntent(authored);
    const base =
      authored.earlierUserMessages.length === 0 && !authored.historyOmitted
        ? authored.currentUserMessage
        : authored;
    return withAutoReviewUserReferences(
      normalizeAuthoredUserIntent(base),
      currentUserReferences,
    );
  }

  function normalizeAuthoredUserIntent(
    intent: AutoReviewUserIntent,
  ): AutoReviewUserIntent {
    if (typeof intent === "string") return compactCurrentUserIntent(intent);
    const currentUserMessage = compactCurrentUserIntent(
      intent.currentUserMessage,
    );
    const candidate = {
      earlierUserMessages: [...intent.earlierUserMessages],
      currentUserMessage,
      ...(intent.historyOmitted ? { historyOmitted: true as const } : {}),
    };
    if (
      currentUserMessage !== OMITTED_USER_INTENT &&
      JSON.stringify(candidate).length <= MAX_USER_INTENT_CHARS
    )
      return candidate;
    const omitted = {
      earlierUserMessages: [] as string[],
      currentUserMessage,
      historyOmitted: true as const,
    };
    let size = JSON.stringify(omitted).length;
    if (currentUserMessage === OMITTED_USER_INTENT || size > MAX_USER_INTENT_CHARS)
      return { ...omitted, currentUserMessage: OMITTED_USER_INTENT };
    const kept: string[] = [];
    for (let index = intent.earlierUserMessages.length - 1; index >= 0; index--) {
      const added = JSON.stringify(intent.earlierUserMessages[index]).length + (kept.length > 0 ? 1 : 0);
      if (size + added > MAX_USER_INTENT_CHARS / 2) break;
      size += added;
      kept.push(intent.earlierUserMessages[index]!);
    }
    return { ...omitted, earlierUserMessages: kept.reverse() };
  }

  function appendAutoReviewUserIntent(
    previous: AutoReviewUserIntent | undefined,
    text: string,
    attachmentOnly = false,
  ): AutoReviewUserIntent {
    const latest = text.trim();
    if (
      previous !== undefined &&
      typeof previous !== "string" &&
      !previous.historyOmitted &&
      previous.earlierUserMessages.length === 0
    )
      previous = previous.currentUserMessage;
    if ((!latest && !attachmentOnly) || previous === undefined || previous === "")
      return compactCurrentUserIntent(latest);
    const earlierUserMessages =
      typeof previous === "string"
        ? [previous]
        : [...previous.earlierUserMessages, previous.currentUserMessage];
    return normalizeAutoReviewUserIntent({
      earlierUserMessages,
      currentUserMessage: latest,
      ...(typeof previous !== "string" && previous.historyOmitted
        ? { historyOmitted: true as const }
        : {}),
    });
  }
  function interactionAnswer(
    message: AutoReviewHistoryMessage,
  ): { text: string; acceptedAt: number; replyClientId?: string } | null {
    if (message.role !== "ask_user" && message.role !== "plan_review")
      return null;
    const value = message.agentMeta?.autoReviewUserText;
    if (!value || typeof value !== "object" || Array.isArray(value))
      return null;
    const answer = value as Record<string, unknown>;
    if (
      typeof answer.text !== "string" ||
      typeof answer.acceptedAt !== "number" ||
      !Number.isFinite(answer.acceptedAt)
    ) {
      return null;
    }
    const replyClientId =
      typeof answer.replyClientId === "string" && answer.replyClientId.length > 0
        ? answer.replyClientId
        : undefined;
    return replyClientId
      ? { text: answer.text, acceptedAt: answer.acceptedAt, replyClientId }
      : { text: answer.text, acceptedAt: answer.acceptedAt };
  }

  function isPendingInteraction(message: AutoReviewHistoryMessage): boolean {
    if (message.role !== "ask_user" && message.role !== "plan_review")
      return false;
    const value = message.agentMeta?.autoReviewUserText;
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).kind === "pending"
    ) {
      return true;
    }
    if (value !== undefined) return false;
    let content = message.content;
    if (typeof content === "string") {
      const trimmed = content.trimStart();
      if (!trimmed.startsWith("{")) return false;
      try {
        content = JSON.parse(content);
      } catch {
        return false;
      }
    }
    if (!content || typeof content !== "object" || Array.isArray(content))
      return false;
    const record = content as Record<string, unknown>;
    if (record.status !== "pending") return false;
    return message.role === "ask_user"
      ? record.answers === null || record.answers === undefined
      : record.feedback === null || record.feedback === undefined;
  }

  function pairedAsyncReplyTexts(
    history: readonly AutoReviewHistoryMessage[],
    current?: { clientId: string; text: string },
  ): Map<string, string> {
    const texts = new Map<string, string>();
    if (current?.clientId) texts.set(current.clientId, current.text);
    for (const message of history) {
      if (message.role !== "user" || !message.clientId) continue;
      if (isSharedGuest(message)) {
        texts.delete(message.clientId);
        continue;
      }
      const meta = message.agentMeta;
      if (
        typeof meta?.autoReviewUserText === "string" &&
        ["turn", "steer"].includes(String(meta?.delivery))
      ) {
        texts.set(message.clientId, meta.autoReviewUserText);
      }
    }
    return texts;
  }

  function isSupersededInteraction(
    message: AutoReviewHistoryMessage,
    pairedTexts: ReadonlyMap<string, string>,
  ): boolean {
    const answer = interactionAnswer(message);
    if (!answer?.replyClientId) return false;
    const replyText = pairedTexts.get(answer.replyClientId);
    if (replyText === undefined) return false;
    return !answer.text.trim() || replyText.trim().length > 0;
  }

  function readAutoReviewUserText(content: unknown, wireText?: string): string | null {
    if (typeof content === "string") {
      const raw = content;
      if (wireText !== undefined && raw === wireText) return raw;
      const trimmed = raw.trimStart();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        return wireText !== undefined && raw !== wireText ? null : raw;
      }
      try {
        content = JSON.parse(raw);
      } catch {
        return wireText !== undefined && raw !== wireText ? null : raw;
      }
    }
    if (!content || typeof content !== "object" || Array.isArray(content))
      return null;
    const value = content as Record<string, unknown>;
    if (typeof value.text !== "string") return null;
    if (
      value.quotesEncoded === true ||
      [
        "images",
        "files",
        "mentions",
        "sessionReferences",
        "agentReferences",
        "references",
      ].some((key) => Array.isArray(value[key]) && value[key].length > 0)
    )
      return null;
    if (wireText !== undefined && value.text !== wireText) return null;
    return value.text;
  }

  function isAttachmentOnlyContent(content: unknown): boolean {
    if (typeof content === "string") {
      if (!content.trimStart().startsWith("{")) return false;
      try {
        content = JSON.parse(content);
      } catch {
        return false;
      }
    }
    if (!content || typeof content !== "object" || Array.isArray(content))
      return false;
    const value = content as Record<string, unknown>;
    if (value.text !== undefined && (typeof value.text !== "string" || value.text.trim()))
      return false;
    return ["images", "files"].some((key) => {
      const attachments = value[key];
      return Array.isArray(attachments) && attachments.length > 0;
    });
  }

  function isUntrustedSource(source: object | null | undefined): boolean {
    const record = source as Record<string, unknown> | null | undefined;
    return isThirdPartyMeta(record) || Boolean(record?.peerInbox || record?.botTaskCoordination);
  }

  function isThirdPartyAttachment(message: AutoReviewHistoryMessage): boolean {
    const receipt = message.agentMeta?.autoReviewUserText;
    return (
      message.role === "user" &&
      isUntrustedSource(message.agentMeta) &&
      !(typeof receipt === "string" && message.content === receipt) &&
      readAutoReviewUserText(message.content) === null
    );
  }

  function isAttachmentOnlyMessage(message: AutoReviewHistoryMessage): boolean {
    const receipt = message.agentMeta?.autoReviewUserText;
    return (
      message.role === "user" &&
      !isUntrustedSource(message.agentMeta) &&
      typeof receipt === "string" &&
      !receipt.trim() &&
      ["turn", "steer"].includes(String(message.agentMeta?.delivery)) &&
      isAttachmentOnlyContent(message.content)
    );
  }

  function isSameHistoryRow(
    a: AutoReviewHistoryMessage,
    b: AutoReviewHistoryMessage | undefined,
  ): boolean {
    if (!b) return false;
    if (a === b) return true;
    if (typeof a.rowid === "number" && typeof b.rowid === "number") {
      return a.rowid === b.rowid;
    }
    return a.clientId === b.clientId;
  }

  function hasAmbiguousAnswer(
    entries: ReadonlyArray<{ message: AutoReviewHistoryMessage; at: number }>,
  ): boolean {
    const counts = new Map<number, number>();
    for (const entry of entries) {
      const answer = interactionAnswer(entry.message);
      if (answer !== null && answer.text.length === 0) continue;
      counts.set(entry.at, (counts.get(entry.at) ?? 0) + 1);
    }
    return entries.some((entry) => {
      const answer = interactionAnswer(entry.message);
      return answer !== null && answer.text.length > 0 && counts.get(entry.at)! > 1;
    });
  }

  function ambiguousAnswers(
    history: readonly AutoReviewHistoryMessage[],
    current?: { clientId: string; text: string },
  ): boolean {
    const paired = pairedAsyncReplyTexts(history, current);
    const active = history
      .filter((message) => !isSupersededInteraction(message, paired))
      .map((message, index) => ({
        message,
        at:
          interactionAnswer(message)?.acceptedAt ?? message.createdAt ?? index,
      }));
    return hasAmbiguousAnswer(active);
  }

  function hasSharedTaskAuthor(meta: Record<string, unknown> | null | undefined): boolean {
    return meta != null && Object.hasOwn(meta, "sharedTaskAuthor");
  }

  function isSharedGuest(message: AutoReviewHistoryMessage): boolean {
    return message.role === "user" && hasSharedTaskAuthor(message.agentMeta);
  }

  function isSynthetic(message: AutoReviewHistoryMessage): boolean {
    if (message.role !== "user" || isSharedGuest(message)) return false;
    const meta = message.agentMeta;
    const receipt = meta?.autoReviewUserText;
    return !!(meta?.autoResume || meta?.contextRebuild ||
      (receipt && typeof receipt === "object" && "kind" in receipt &&
        (receipt.kind === "scheduled-continuation" ||
          (receipt.kind === "delegated-continuation" && verifiedOwnerRequestText(receipt) === undefined))));
  }

  function findLastNonRestartTurnStart(
    history: readonly AutoReviewHistoryMessage[],
  ): AutoReviewHistoryMessage | undefined {
    const ordered = history
      .map((message, index) => ({ message, index, at: message.createdAt ?? index }))
      .sort((a, b) => a.at - b.at || a.index - b.index);
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const { message } = ordered[index]!;
      if (message.role !== "user") continue;
      const meta = message.agentMeta;
      if (meta?.delivery === "steer") continue;
      if (meta?.autoResume || meta?.contextRebuild) continue;
      const receipt = meta?.autoReviewUserText;
      if (
        receipt &&
        typeof receipt === "object" &&
        "kind" in receipt &&
        receipt.kind === "delegated-continuation" &&
        "interrupted" in receipt &&
        receipt.interrupted === true
      ) {
        continue;
      }
      return message;
    }
    return undefined;
  }

  function isThirdPartyMeta(meta: Record<string, unknown> | null | undefined): boolean {
    return Boolean(
      meta?.sourcePlugin ||
      hasSharedTaskAuthor(meta) ||
      meta?.feishuGuestScope ||
      meta?.channelGuestInput,
    );
  }

  function isScopedTurnStart(message: AutoReviewHistoryMessage): boolean {
    if (message.role !== "user") return false;
    const meta = message.agentMeta;
    if (isThirdPartyMeta(meta)) return true;
    const receipt = meta?.autoReviewUserText;
    if (!receipt || typeof receipt !== "object" || !("kind" in receipt)) return false;
    if (receipt.kind === "agent-request") return true;
    return receipt.kind === "delegated-continuation" && verifiedOwnerRequestText(receipt) !== undefined;
  }

  function restoreAutoReviewUserIntent(
    history: readonly AutoReviewHistoryMessage[],
    current?: { clientId: string; content: unknown; authoredText?: string; discardEarlier?: boolean },
    options?: {
      interruptedTurnContinuation?: boolean;
      latestTurnStart?: AutoReviewHistoryMessage;
      routineIntent?: string;
    },
  ): AutoReviewUserIntent {
    const interruptedTurn = options?.interruptedTurnContinuation === true;
    const resolvedTurnStart = interruptedTurn
      ? (options?.latestTurnStart ?? findLastNonRestartTurnStart(history))
      : undefined;
    const routineBoundary =
      interruptedTurn && options?.routineIntent !== undefined && resolvedTurnStart
        ? resolvedTurnStart
        : undefined;
    const scopedTurnStart =
      interruptedTurn && !routineBoundary && resolvedTurnStart && isScopedTurnStart(resolvedTurnStart)
        ? resolvedTurnStart
        : undefined;
    const activeBoundary = routineBoundary ?? scopedTurnStart;
    history = history.filter(
      (message) => !isSynthetic(message) || isSameHistoryRow(message, activeBoundary),
    );
    if (
      activeBoundary &&
      !history.some((message) => isSameHistoryRow(message, activeBoundary))
    ) {
      const boundaryAt = activeBoundary.createdAt;
      const boundaryRowid = activeBoundary.rowid;
      const insertAt =
        typeof boundaryAt === "number"
          ? history.findIndex((message) => {
              const messageAt = interactionAnswer(message)?.acceptedAt ?? message.createdAt;
              if (typeof messageAt !== "number") return false;
              if (messageAt > boundaryAt) return true;
              if (messageAt !== boundaryAt) return false;
              if (message.inheritedFromLead && !activeBoundary.inheritedFromLead) return false;
              if (typeof boundaryRowid === "number" && typeof message.rowid === "number") {
                return message.rowid > boundaryRowid;
              }
              return message.agentMeta?.delivery === "steer";
            })
          : -1;
      history =
        insertAt >= 0
          ? [...history.slice(0, insertAt), activeBoundary, ...history.slice(insertAt)]
          : [...history, activeBoundary];
    }
    let intent: AutoReviewUserIntent = "";
    let replayed = false;
    let omitted = false;
    const latest = current
      ? (current.authoredText ?? readAutoReviewUserText(current.content))
      : null;
    const currentPair =
      current?.clientId && latest !== null
        ? { clientId: current.clientId, text: latest }
        : undefined;
    const paired = pairedAsyncReplyTexts(history, currentPair);
    history = history.filter((message) => !isSupersededInteraction(message, paired));
    const ordered = history
      .map((message, index) => ({
        message,
        index,
        at:
          interactionAnswer(message)?.acceptedAt ?? message.createdAt ?? index,
      }))
      .sort((a, b) => a.at - b.at || a.index - b.index);
    const boundaryIndex = activeBoundary
      ? ordered.findIndex(({ message }) => isSameHistoryRow(message, activeBoundary))
      : -1;
    const effectiveStart =
      boundaryIndex >= 0
        ? ordered.findIndex((entry) => entry.at >= ordered[boundaryIndex]!.at)
        : 0;
    if (hasAmbiguousAnswer(effectiveStart > 0 ? ordered.slice(effectiveStart) : ordered)) {
      return "";
    }
    const startLoopIndex = boundaryIndex >= 0 ? boundaryIndex : 0;
    for (let index = startLoopIndex; index < ordered.length; index++) {
      const { message } = ordered[index]!;
      if (message.role === "ask_user" || message.role === "plan_review") {
        const answer = interactionAnswer(message);
        if (!answer) {
          if (isPendingInteraction(message)) continue;
          intent = "";
          continue;
        }
        if (answer.text)
          intent = appendAutoReviewUserIntent(intent, answer.text);
        continue;
      }
      if (message.role !== "user") continue;
      if (isSharedGuest(message)) {
        intent = "";
        if (current?.clientId && message.clientId === current.clientId) replayed = true;
        continue;
      }
      if (current && message.clientId === current.clientId) {
        const receipt = message.agentMeta?.autoReviewUserText;
        if ((typeof receipt === "string" ? receipt : verifiedOwnerRequestText(receipt)) !== latest) return "";
        replayed = true;
      }
      if (routineBoundary && index === boundaryIndex) {
        intent = options!.routineIntent!.trim() ? compactCurrentUserIntent(options!.routineIntent!) : "";
        omitted = false;
        continue;
      }
      const meta = message.agentMeta;
      const receipt = meta?.autoReviewUserText;
      const isAgentRequestReceipt =
        receipt !== null && typeof receipt === "object" && "kind" in receipt &&
        (receipt.kind === "agent-request" || receipt.kind === "delegated-continuation");
      const isAtScopedBoundary = Boolean(scopedTurnStart && index === boundaryIndex);
      const isThirdPartyTurn = interruptedTurn && isThirdPartyMeta(meta);
      if (isThirdPartyTurn) {
        if (isAtScopedBoundary) {
          intent = "";
          omitted = false;
        }
        continue;
      }
      const text = typeof receipt === "string" ? receipt
        : !isThirdPartyMeta(meta) ? verifiedOwnerRequestText(receipt) : undefined;
      if (typeof text === "string" && text.startsWith("[UI_ACTION_TRIGGER]"))
        omitted = true;
      if (
        typeof text !== "string" ||
        !["turn", "steer"].includes(String(meta?.delivery))
      ) {
        if (!isAgentRequestReceipt || isAtScopedBoundary) {
          intent = "";
          if (isAtScopedBoundary) omitted = false;
        }
        continue;
      }
      if (isAtScopedBoundary) {
        intent = "";
        omitted = false;
      }
      if (isThirdPartyAttachment(message)) intent = "";
      intent = appendAutoReviewUserIntent(intent, text, isAttachmentOnlyMessage(message));
    }
    if (replayed || !current) return withOmission(intent, omitted);
    if (current.discardEarlier) intent = "";
    return withOmission(
      latest !== null
        ? appendAutoReviewUserIntent(intent, latest, isAttachmentOnlyContent(current.content))
        : "",
      omitted,
    );
  }
  function reviewState(
    history: readonly AutoReviewHistoryMessage[],
    historyComplete = true,
  ): { intent: AutoReviewUserIntent; unverified: boolean } {
    history = history.filter((message) => !isSynthetic(message));
    const paired = pairedAsyncReplyTexts(history);
    history = history.filter((message) => !isSupersededInteraction(message, paired));
    let intent: AutoReviewUserIntent = "";
    let omitted = !historyComplete;
    const eventTime = (m: AutoReviewHistoryMessage): number => {
      const receipt = m.agentMeta?.autoReviewUserText;
      if (
        (m.role === "ask_user" || m.role === "plan_review") &&
        receipt &&
        typeof receipt === "object" &&
        "acceptedAt" in receipt &&
        typeof receipt.acceptedAt === "number" &&
        Number.isFinite(receipt.acceptedAt)
      ) {
        return receipt.acceptedAt;
      }
      return m.createdAt ?? 0;
    };
    const times = new Set<number>();
    for (const m of [...history].sort((a, b) => eventTime(a) - eventTime(b))) {
      if (isSharedGuest(m)) {
        intent = "";
        omitted = true;
        continue;
      }
      const receipt = m.agentMeta?.autoReviewUserText;
      const authored =
        typeof receipt === "string" ||
        verifiedOwnerRequestText(receipt) !== undefined ||
        (receipt &&
          typeof receipt === "object" &&
          "text" in receipt &&
          typeof receipt.text === "string" &&
          receipt.text.length > 0);
      if (authored) {
        const at = eventTime(m);
        if (!Number.isFinite(at) || at <= 0 || times.has(at)) omitted = true;
        times.add(at);
      }
      if (m.role === "ask_user" || m.role === "plan_review") {
        if (
          receipt &&
          typeof receipt === "object" &&
          "text" in receipt &&
          typeof receipt.text === "string" &&
          "acceptedAt" in receipt &&
          typeof receipt.acceptedAt === "number" &&
          Number.isFinite(receipt.acceptedAt)
        ) {
          if (receipt.text)
            intent = appendAutoReviewUserIntent(intent, receipt.text);
        } else if (!isPendingInteraction(m)) {
          omitted = true;
        }
      } else if (m.role === "user") {
        const relayed = !m.agentMeta?.sourcePlugin ? verifiedOwnerRequestText(receipt) : undefined;
        if (typeof receipt === "string" && receipt.startsWith("[UI_ACTION_TRIGGER]"))
          omitted = true;
        if (
          (typeof receipt === "string" || relayed !== undefined) &&
          ["turn", "steer"].includes(String(m.agentMeta?.delivery))
        ) {
          if (isThirdPartyAttachment(m)) intent = "";
          intent = appendAutoReviewUserIntent(
            intent,
            typeof receipt === "string" ? receipt : relayed!,
            isAttachmentOnlyMessage(m),
          );
        } else {
          omitted = true;
        }
      }
    }
    return { intent, unverified: omitted };
  }

  function withOmission(
    intent: AutoReviewUserIntent,
    omitted: boolean,
  ): AutoReviewUserIntent {
    if (!omitted) return intent;
    return typeof intent === "string"
      ? {
          earlierUserMessages: [],
          currentUserMessage: intent,
          historyOmitted: true,
        }
      : { ...intent, historyOmitted: true };
  }

  return {
    maxIntentChars: MAX_USER_INTENT_CHARS,
    compact: compactCurrentUserIntent,
    normalize: normalizeAutoReviewUserIntent,
    withReferences: withAutoReviewUserReferences,
    projectReferences: projectAutoReviewUserReferences,
    splitReferences: splitAutoReviewUserReferences,
    append: appendAutoReviewUserIntent,
    readText: readAutoReviewUserText,
    isAttachmentOnlyContent,
    isAttachmentOnlyMessage,
    isThirdPartyAttachment,
    isUntrustedSource,
    verifiedOwnerRequestText,
    restore: restoreAutoReviewUserIntent,
    ambiguousAnswers,
    isSharedGuest,
    isSynthetic,
    isScopedTurnStart,
    isThirdPartyMeta,
    findLatestTurnStart: findLastNonRestartTurnStart,
    reviewState,
    withOmission,
    review: (history: readonly AutoReviewHistoryMessage[], complete = true) => {
      const state = reviewState(history, complete);
      return withOmission(state.intent, state.unverified);
    },
  };
}
