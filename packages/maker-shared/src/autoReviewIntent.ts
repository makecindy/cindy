export type AutoReviewUserIntent =
  | string
  | {
      readonly earlierUserMessages: readonly string[];
      readonly currentUserMessage: string;
      /** Omitted history may contain standing restrictions; never silently treat it as unrestricted. */
      readonly historyOmitted?: true;
      /**
       * Host-stamped content the current message explicitly points at. Belongs to
       * `currentUserMessage` only: appending a newer message drops it.
       */
      readonly currentUserReferences?: AutoReviewUserReferences;
    };

/**
 * What the current channel message points at, captured by the Host from channel
 * adapter / Hook source facts (never from wire-reported fields): its attachments
 * and the message(s) it replies to or quotes. Quoted text is third-party data —
 * it can show what "this" refers to, but it is not user-authored and never grants.
 */
export interface AutoReviewUserReferences {
  /** Everything delivered with this message, including attachments a channel merged in from the quote. */
  readonly attachments?: { readonly images: number; readonly files: number };
  readonly quotedMessages?: readonly AutoReviewQuotedMessage[];
  /**
   * Exact Host-delivered managed attachment file paths for this turn only (never
   * directory roots, never accepted from remote wire, never persisted across turns).
   */
  readonly readOnlyAttachmentPaths?: readonly string[];
}

export interface AutoReviewQuotedMessage {
  readonly author: string;
  readonly text: string;
  readonly isBot?: true;
  /** How many of `attachments` came from this quoted message; absent when the channel cannot tell. */
  readonly attachmentCount?: number;
}

export interface ProjectAutoReviewReferencesOptions {
  /** Set false when decoding untrusted/remote wire payloads so peers cannot inject local paths. */
  readonly allowAttachmentPaths?: boolean;
}

/**
 * The single projection for review references. Channels map their Host-owned
 * reply/attachment facts into this shape; anything malformed is dropped and all
 * text is bounded independently of the user-intent budget. Returns undefined
 * when nothing is referenced, so unreferenced messages keep their exact intent.
 */
export function projectAutoReviewUserReferences(
  value: unknown,
  options?: ProjectAutoReviewReferencesOptions,
): AutoReviewUserReferences | undefined {
  return sharedProjection().projectReferences(value, options);
}

/**
 * Separate references from user-authored intent before showing either to a
 * reviewer: references must never be presented as text the user wrote.
 */
export function splitAutoReviewUserReferences(intent: AutoReviewUserIntent): {
  intent: AutoReviewUserIntent;
  references?: AutoReviewUserReferences;
} {
  return sharedProjection().splitReferences(intent);
}

/** Read only a host-owned receipt, never model text or a wire-supplied approval. */
export function verifiedOwnerRequestText(receipt: unknown): string | undefined {
  return sharedProjection().verifiedOwnerRequestText(receipt);
}

let sharedProjectionInstance: ReturnType<typeof createAutoReviewIntentProjection> | undefined;
function sharedProjection(): ReturnType<typeof createAutoReviewIntentProjection> {
  return (sharedProjectionInstance ??= createAutoReviewIntentProjection());
}

export interface AutoReviewHistoryMessage {
  clientId: string;
  role: string;
  content: unknown;
  createdAt?: number;
  agentMeta: Record<string, unknown> | null;
}

/** Dependency-free factory shared by harnesses and both database worker transports. */
export function createAutoReviewIntentProjection() {
  // Large enough for long requests and delegations; the action itself may be far larger.
  const MAX_USER_INTENT_CHARS = 30_000;
  const OMITTED_USER_INTENT =
    "User message omitted because it exceeds the review budget; it cannot establish authorization.";

  // Kept inside the factory because database workers evaluate its source.
  function verifiedOwnerRequestText(receipt: unknown): string | undefined {
    if (!receipt || typeof receipt !== "object" || !("kind" in receipt) ||
      !["agent-request", "delegated-continuation"].includes(String(receipt.kind)) || !("request" in receipt)) return undefined;
    const source = receipt.request;
    if (!source || typeof source !== "object" ||
      !("sessionId" in source) || typeof source.sessionId !== "string" || !source.sessionId ||
      !("clientId" in source) || typeof source.clientId !== "string" || !source.clientId) return undefined;
    // A host-checked hand-off (2026-11-05) is reviewed by the delegated work itself; only the
    // sending host writes it, and only in a turn that spoke for the owner.
    if ("plainBody" in source && source.plainBody === true) {
      return "delegatedText" in source && typeof source.delegatedText === "string" && source.delegatedText.trim()
        ? source.delegatedText : undefined;
    }
    // Older receipts carry the owner's words, marked when the sending host verified them.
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

  // Kept inside the factory: the database worker evaluates this function's source.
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

  /**
   * Strict managed attachment file validator (pure JS, no Node imports: evaluated in DB worker).
   * Accepts ONLY exact file paths under Host-managed attachment trees, never directory roots
   * or traversal segments:
   *   - .../cindy-media/blobs/<file.ext>
   *   - .../im-attachments/<channel>/staging/<file>
   *   - .../im-attachments/<channel>/sessions/<sessionId>/<file>
   *   - .../hook-attachments/<sessionId>/<file>
   */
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
    // The newest quotes are the ones nearest the user's words.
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
    // Attaching references may have promoted a plain string intent to object form.
    return {
      intent:
        authored.earlierUserMessages.length === 0 && !authored.historyOmitted
          ? authored.currentUserMessage
          : authored,
      references,
    };
  }

  /** References have their own budget; they never displace authored history or restrictions. */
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
    // A wrapper that only carries references must not count against the authored budget.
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
    // Keep only the newest contiguous messages so a kept grant never outlives a dropped later
    // restriction; flag the gap and never sample the latest text. Trimming down to half the
    // budget leaves later appends prefix-stable, which lets a provider that caches prefixes reuse them.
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
  ): AutoReviewUserIntent {
    const latest = text.trim();
    if (!latest || previous === undefined || previous === "")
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
    // Pre-upgrade unanswered/expired pending cards have no autoReviewUserText yet,
    // status === "pending", and no recorded answers/feedback.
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
    // Never let an empty user row supersede a non-empty card clarification/restriction.
    return !answer.text.trim() || replyText.trim().length > 0;
  }

  function readAutoReviewUserText(content: unknown, wireText?: string): string | null {
    if (typeof content === "string") {
      const raw = content;
      // A serialized structured envelope ({ text: wireText, ... }) or block array is
      // always strictly longer than wireText; exact equality proves verbatim plain text.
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

  function ambiguousAnswers(
    history: readonly AutoReviewHistoryMessage[],
    current?: { clientId: string; text: string },
  ): boolean {
    const paired = pairedAsyncReplyTexts(history, current);
    const active = history.filter((message) => !isSupersededInteraction(message, paired));
    const counts = new Map<number, number>();
    const times = active.map(
      (message, index) =>
        interactionAnswer(message)?.acceptedAt ?? message.createdAt ?? index,
    );
    times.forEach((at) => counts.set(at, (counts.get(at) ?? 0) + 1));
    return active.some(
      (message, index) =>
        interactionAnswer(message) !== null && counts.get(times[index]!)! > 1,
    );
  }

  function isSynthetic(message: AutoReviewHistoryMessage): boolean {
    if (message.role !== "user") return false;
    const meta = message.agentMeta;
    const receipt = meta?.autoReviewUserText;
    return !!(meta?.autoResume || meta?.contextRebuild ||
      (receipt && typeof receipt === "object" && "kind" in receipt &&
        (receipt.kind === "scheduled-continuation" ||
          (receipt.kind === "delegated-continuation" && verifiedOwnerRequestText(receipt) === undefined))));
  }

  function restoreAutoReviewUserIntent(
    history: readonly AutoReviewHistoryMessage[],
    current?: { clientId: string; content: unknown; authoredText?: string },
  ): AutoReviewUserIntent {
    history = history.filter((message) => !isSynthetic(message));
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
    // Cards are created before the user answers; their acceptance time orders authority.
    const ordered = history
      .map((message, index) => ({
        message,
        index,
        at:
          interactionAnswer(message)?.acceptedAt ?? message.createdAt ?? index,
      }))
      .sort((a, b) => a.at - b.at || a.index - b.index);
    if (ambiguousAnswers(history, currentPair)) return "";
    for (let index = 0; index < ordered.length; index++) {
      const { message } = ordered[index]!;
      if (message.role === "ask_user" || message.role === "plan_review") {
        const answer = interactionAnswer(message);
        if (!answer) {
          if (isPendingInteraction(message)) continue;
          intent = "";
          continue;
        }
        // Millisecond ties cannot establish whether a card overrode a newer restriction.
        if (answer.text)
          intent = appendAutoReviewUserIntent(intent, answer.text);
        continue;
      }
      if (message.role !== "user") continue;
      // An already-persisted retry is the same input, not a second authorization.
      // An empty ID (used by synthetic steers) does not identify a persisted retry.
      if (current?.clientId && message.clientId === current.clientId) {
        const receipt = message.agentMeta?.autoReviewUserText;
        if ((typeof receipt === "string" ? receipt : verifiedOwnerRequestText(receipt)) !== latest) return "";
        replayed = true;
      }
      const meta = message.agentMeta;
      const receipt = meta?.autoReviewUserText;
      const isAgentRequestReceipt =
        receipt !== null && typeof receipt === "object" && "kind" in receipt
        && (receipt.kind === "agent-request" || receipt.kind === "delegated-continuation");
      const text = typeof receipt === "string" ? receipt
        : !meta?.sourcePlugin && !meta?.sharedTaskAuthor ? verifiedOwnerRequestText(receipt) : undefined;
      if (typeof text === "string" && text.startsWith("[UI_ACTION_TRIGGER]"))
        omitted = true;
      // An unverified inter-task/teammate message (`agent-request`) does not grant new
      // authority, but it must not wipe out the owner's earlier explicit instructions.
      // Old rows without Host-captured text still cannot safely restore authorization.
      if (
        typeof text !== "string" ||
        !["turn", "steer"].includes(String(meta?.delivery))
      ) {
        if (!isAgentRequestReceipt) {
          intent = "";
        }
        continue;
      }
      const isVerbatimReceiptText = typeof receipt === "string" && message.content === receipt;
      if (!isVerbatimReceiptText && readAutoReviewUserText(message.content) === null) intent = "";
      intent = appendAutoReviewUserIntent(intent, text);
    }
    if (replayed || !current) return withOmission(intent, omitted);
    const isCurrentVerbatimText =
      typeof current.authoredText === "string" && current.content === current.authoredText;
    if (!isCurrentVerbatimText && readAutoReviewUserText(current.content) === null) intent = "";
    return withOmission(latest !== null ? appendAutoReviewUserIntent(intent, latest) : "", omitted);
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
      const receipt = m.agentMeta?.autoReviewUserText;
      // Empty authored receipts reset earlier resource consent and need ordering too.
      const authored =
        typeof receipt === "string" ||
        verifiedOwnerRequestText(receipt) !== undefined ||
        (receipt &&
          typeof receipt === "object" &&
          "text" in receipt &&
          typeof receipt.text === "string");
      if (authored) {
        const at = eventTime(m);
        if (!Number.isFinite(at) || at <= 0 || times.has(at)) omitted = true;
        times.add(at);
      }
      if (m.role === "ask_user" || m.role === "plan_review") {
        // A card answer can constrain the task, but an unanswered card grants nothing.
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
          // Legacy/unverified cards may contain restrictions; absence is not consent.
          omitted = true;
        }
      } else if (m.role === "user") {
        const relayed = !m.agentMeta?.sourcePlugin && !m.agentMeta?.sharedTaskAuthor
          ? verifiedOwnerRequestText(receipt) : undefined;
        // Legacy UI triggers and literal user text share this string receipt.
        // Keep restrictions, but do not let ambiguous provenance establish Auto consent.
        if (typeof receipt === "string" && receipt.startsWith("[UI_ACTION_TRIGGER]"))
          omitted = true;
        if (
          (typeof receipt === "string" || relayed !== undefined) &&
          ["turn", "steer"].includes(String(m.agentMeta?.delivery))
        ) {
          const isVerbatimReceiptText = typeof receipt === "string" && m.content === receipt;
          if (!isVerbatimReceiptText && readAutoReviewUserText(m.content) === null) intent = "";
          intent = appendAutoReviewUserIntent(intent, typeof receipt === "string" ? receipt : relayed!);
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
    verifiedOwnerRequestText,
    restore: restoreAutoReviewUserIntent,
    ambiguousAnswers,
    isSynthetic,
    reviewState,
    withOmission,
    review: (history: readonly AutoReviewHistoryMessage[], complete = true) => {
      const state = reviewState(history, complete);
      return withOmission(state.intent, state.unverified);
    },
  };
}
