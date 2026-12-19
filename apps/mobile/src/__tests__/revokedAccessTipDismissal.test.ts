import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ModalContentArea } from "@/platform/ModalContentArea";

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children, style }: any) => React.createElement("div", { style }, children),
  ScrollView: ({ children }: any) => React.createElement("section", null, children),
}));
vi.mock("@/theme", async () => import("@/theme/tokens"));
vi.mock("@/session/useMobileKeyboardState", () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock("@/platform/AdaptiveWindowContext", () => ({ useAdaptiveWindow: () => ({
  width: 720, height: 240, insets: { top: 0, left: 0, right: 0, bottom: 0 },
  regions: [{ kind: "division", x: 320, y: 0, width: 40, height: 240 }],
}) }));

function revokedAccessTipSource(): string {
  const source = readFileSync(
    resolve(process.cwd(), "src/session/HomeSurface.tsx"),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const start = source.indexOf("function RevokedAccessTip(");
  const end = source.indexOf("\n}\n", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

describe("revoked access tip dismissal", () => {
  it("does not close when the backdrop is tapped", () => {
    const tip = revokedAccessTipSource();
    expect(tip).toContain(
      '<View style={styles.revokedTipBackdrop} testID="home.revokedTip.backdrop">',
    );
    expect(tip).not.toMatch(/<Pressable[^>]*revokedTipBackdrop/);
  });

  it("still closes through the × button and system Back", () => {
    const tip = revokedAccessTipSource();
    expect(tip).toMatch(/<Modal[^>]*onRequestClose=\{onClose\}/);
    expect(tip).toMatch(
      /accessibilityLabel=\{t\('devices\.list\.a11y\.close'\)\}[\s\S]*?onPress=\{onClose\}/,
    );
  });
});

it.each(["android", "ios"])("keeps the retry and close controls together in a short %s window", (os) => {
  const code = ts.transpileModule(revokedAccessTipSource(), {
    fileName: "HomeSurface.tsx",
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const passthrough = ({ children }: { children?: React.ReactNode }) => children;
  const bindings = {
    React, Fragment: React.Fragment, Platform: { OS: os }, ModalContentArea,
    useTranslation: () => ({ t: (key: string) => key }), useTheme: () => ({ colors: {} }),
    useThemedStyles: () => ({}), makeStyles: {}, iconSize: {}, iconStroke: {},
    View: passthrough, Text: passthrough, Modal: passthrough, Lock: () => null, X: () => null,
    Pressable: () => "Close", MainWindowActionButton: ({ action }: any) => action.label,
  };
  const Tip = new Function(...Object.keys(bindings), code + ";return RevokedAccessTip;")(...Object.values(bindings));
  const html = renderToStaticMarkup(React.createElement(Tip, { deviceName: "Laptop", retrying: false }));
  if (os === "android") {
    expect(html).toContain("left:380px");
    expect(html).toContain("height:200px");
    expect(html).toMatch(/<section>Close.*devices\.list\.revoked\.retry<\/section>/);
  } else {
    expect(html).not.toContain("<section>");
    expect(html).toContain("devices.list.revoked.retry");
  }
});
