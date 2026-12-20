import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from 'typescript';
import { beforeAll, describe, expect, it } from "vitest";
import { i18n } from "@/i18n";
import {
  buildSessionOperationLayout,
  composerDisabledReasonI18nKey,
} from "@/session/sessionOperationLayout";

beforeAll(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("session operation layout", () => {
  it("keeps the footer empty except the resync hint when the session is not synchronized", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: false,
        hasActivePendingInteraction: true,
      }),
    ).toEqual({
      canUseComposer: false,
      composerDisabledReason: "当前任务还没有同步完成。",
      composerDisabledReasonSource: "session-syncing",
      composerSlot: "missing-session",
      messageHistoryMode: "hidden",
      pendingInteractionPlacement: "none",
      showPendingInteraction: false,
      showQueue: false,
    });
  });

  it("promotes pending interactions over the queue and composer", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
      }),
    ).toEqual({
      canUseComposer: false,
      composerDisabledReason: "先处理电脑端的待处理请求后才能继续输入。",
      composerDisabledReasonSource: "pending-interaction",
      composerSlot: "pending-interaction",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "composer",
      showPendingInteraction: true,
      showQueue: false,
    });
  });

  it("keeps the composer usable when the pending request cannot be resolved on mobile", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
        pendingInteractionBlocksComposer: false,
      }),
    ).toEqual({
      canUseComposer: true,
      composerDisabledReason: null,
      composerDisabledReasonSource: null,
      composerSlot: "editable",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "above-composer",
      showPendingInteraction: true,
      showQueue: true,
    });

    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
        pendingInteractionBlocksComposer: false,
        readOnlyReason: "worker session is read-only on mobile",
      }),
    ).toEqual({
      canUseComposer: false,
      composerDisabledReason: "worker session is read-only on mobile",
      composerDisabledReasonSource: "caller-provided",
      composerSlot: "read-only",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "above-composer",
      showPendingInteraction: true,
      showQueue: true,
    });
  });

  it("keeps deterministic remote failures visible and prevents send actions", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: true,
        remoteUnavailableReason: "这台电脑已撤销手机访问权限。",
      }),
    ).toEqual({
      canUseComposer: false,
      composerDisabledReason: "这台电脑已撤销手机访问权限。",
      composerDisabledReasonSource: "caller-provided",
      composerSlot: "editable",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "none",
      showPendingInteraction: false,
      showQueue: false,
    });
  });

  it("keeps read-only collaboration sessions inspectable without enabling composer input", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: false,
        readOnlyReason: "worker session is read-only on mobile",
      }),
    ).toEqual({
      canUseComposer: false,
      composerDisabledReason: "worker session is read-only on mobile",
      composerDisabledReasonSource: "caller-provided",
      composerSlot: "read-only",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "none",
      showPendingInteraction: false,
      showQueue: true,
    });
  });

  it("routes the shared model own disabled reasons through the locale catalog", () => {
    expect(composerDisabledReasonI18nKey("session-syncing")).toBe(
      "session.screen.composerSessionNotSynced",
    );
    expect(composerDisabledReasonI18nKey("pending-interaction")).toBe(
      "interaction.panel.composerBlockedByPending",
    );
    expect(composerDisabledReasonI18nKey("caller-provided")).toBeNull();
    expect(composerDisabledReasonI18nKey(null)).toBeNull();

    for (const lang of ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-PT", "pt-BR"]) {
      const session = JSON.parse(
        readFileSync(
          resolve(process.cwd(), `src/i18n/locales/${lang}/session.json`),
          "utf8",
        ),
      );
      const interaction = JSON.parse(
        readFileSync(
          resolve(process.cwd(), `src/i18n/locales/${lang}/interaction.json`),
          "utf8",
        ),
      );
      expect(
        session.screen?.composerSessionNotSynced,
        `${lang} composerSessionNotSynced`,
      ).toBeTruthy();
      expect(
        interaction.panel?.composerBlockedByPending,
        `${lang} composerBlockedByPending`,
      ).toBeTruthy();
    }

    const sessionScreenSource = readFileSync(
      resolve(process.cwd(), "app/sessions/[sessionId].tsx"),
      "utf8",
    );
    const tree = ts.createSourceFile('session.tsx', sessionScreenSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const expressions = new Map<string, ts.Expression>();
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer) expressions.set(node.name.getText(tree), node.initializer);
      ts.forEachChild(node, visit);
    }
    visit(tree);
    const key = expressions.get('composerDisabledReasonKey');
    const reason = expressions.get('composerDisabledReason');
    if (!key || !reason) throw new Error('Missing production composer disabled reason');
    const renderReason = new Function('sessionOperationLayout', 'composerDisabledReasonI18nKey', 'companionEntry', 'sessionResourceCards', 't', 'cancellingCreation = null',
      `const composerDisabledReasonKey = ${key.getText(tree)}; return (${reason.getText(tree)});`);
    for (const source of ['session-syncing', 'pending-interaction'] as const) {
      expect(renderReason({ composerDisabledReasonSource: source, composerDisabledReason: 'untranslated' }, composerDisabledReasonI18nKey, { canCompose: true }, { blocked: false }, (key: string) => 'translated:' + key))
        .toBe('translated:' + composerDisabledReasonI18nKey(source));
    }
    for (const worktree of [undefined, {}]) {
      expect(renderReason({ composerDisabledReasonSource: 'session-syncing' }, composerDisabledReasonI18nKey,
        { canCompose: true }, { blocked: false }, (key: string) => 'translated:' + key, { creation: { worktree } }))
        .toBe('translated:' + (worktree ? 'session.new.worktreeCleanupPending' : 'session.screen.deleteUnconfirmed'));
    }
  });

  it("shows queue and composer for normal writable sessions", () => {
    expect(
      buildSessionOperationLayout({
        hasCurrentSession: true,
        hasActivePendingInteraction: false,
      }),
    ).toEqual({
      canUseComposer: true,
      composerDisabledReason: null,
      composerDisabledReasonSource: null,
      composerSlot: "editable",
      messageHistoryMode: "visible",
      pendingInteractionPlacement: "none",
      showPendingInteraction: false,
      showQueue: true,
    });
  });
});
