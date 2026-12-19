import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { shareSelectionStore } from "@/session/shareSelectionStore";

describe("mobile conversation share guards", () => {
  const source = readFileSync(
    resolve(process.cwd(), "app/sessions/[sessionId].tsx"),
    "utf8",
  );

  it("invalidates an export when the share selection revision changes", () => {
    expect(source).toContain(
      "const shareSelectionRevisionRef = useRef(shareSelectionRevision);",
    );
    expect(source).toContain(
      "shareSelectionRevisionRef.current = shareSelectionRevision;",
    );
    expect(source).toContain(
      "const operationSelectionRevision = shareSelectionRevisionRef.current;",
    );
    expect(source).toContain(
      "shareSelectionRevisionRef.current === operationSelectionRevision",
    );
    expect(source).not.toContain("conversationShareHtmlRef");
    expect(source).not.toContain("operationShareHtml");
  });

  const start = source.indexOf("const enterShareSelection =");
  const end = source.indexOf("async function send(", start);
  const callbacks = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;

  it.each(["stay", "leave", "return"])("handles %s while writing the share image", async (action) => {
    let focused = true;
    let blur = () => {};
    const started = Promise.withResolvers<void>();
    const written = Promise.withResolvers<string>();
    const shareAsync = vi.fn();
    const remove = vi.fn();
    const busy = vi.fn();
    const cancel = vi.fn();
    const share = runInNewContext(callbacks + "\nshareSelectedConversation", {
      useCallback: (fn: unknown) => fn,
      useFocusEffect: (effect: () => () => void) => { blur = effect(); },
      navigation: { isFocused: () => focused },
      sessionId: "task", shareSelectionStore, shareImages: { prepare: () => [{}], cancel },
      nativeConversationShareAvailable: false, conversationShareSvgRef: { current: { exportPng: () => "png" } },
      allShareableIds: ["item"], conversationShareColors: {}, conversationShareWidth: 420,
      mode: "light", shareCharacterSrc: null, shareLogoSrc: null,
      conversationShareBusy: false, setConversationShareBusy: busy,
      shareSelectionActive: true, selectedShareMessages: [{}], shareSelectionRevision: 1,
      shareSelectionActiveRef: { current: true }, shareSelectionRevisionRef: { current: 1 },
      shareOperationSeqRef: { current: 0 }, cleanupConversationSharePngTemps: vi.fn(),
      writeConversationSharePngTemp: () => { started.resolve(); return written.promise; },
      deleteConversationSharePngTemp: remove, t: (key: string) => key,
      require(name: string) {
        if (name !== "expo-sharing") throw new Error(name);
        return { shareAsync };
      },
    });
    shareSelectionStore.enter("task", "item");
    try {
      const pending = share();
      await started.promise;
      if (action !== "stay") {
        focused = false;
        blur();
        if (action === "return") focused = true;
      }
      written.resolve("file:///share.png");
      await pending;
      expect(shareAsync).toHaveBeenCalledTimes(action === "stay" ? 1 : 0);
      expect(shareSelectionStore.getSelectedIds()).toEqual(action === "stay" ? [] : ["item"]);
      expect(busy).toHaveBeenLastCalledWith(false);
      if (action === "stay") expect(remove).not.toHaveBeenCalled();
      else {
        expect(cancel).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledWith("file:///share.png");
      }
    } finally {
      shareSelectionStore.exit();
    }
  });
});
