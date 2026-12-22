import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const readTextLf = (path: string): string =>
  String(readFileSync(resolve(process.cwd(), path), "utf8")).replace(/\r\n/g, "\n");

const screen = readTextLf("app/sessions/[sessionId].tsx");

function hiddenModelSendBlock(): string {
  const start = screen.indexOf("if (blockedModel) {");
  expect(start).toBeGreaterThan(0);
  const end = screen.indexOf("return;\n    }", start);
  expect(end).toBeGreaterThan(start);
  return screen.slice(start, end);
}

describe("session send blocked by a hidden model", () => {
  it("points the model sheet at the selection being validated before opening it", () => {
    const block = hiddenModelSendBlock();
    const init = block.indexOf("setModelSheetAgentKind(blockedModel.agent);");
    const open = block.indexOf("setModelSheetOpen(true);");
    expect(init).toBeGreaterThan(0);
    expect(open).toBeGreaterThan(init);
  });

  it("uses the latest session row for ordinary messages and preserves the manual picker entry", () => {
    expect(screen).toContain("const sessionAtSend = readSessionRowNow() ?? currentSession;");
    expect(screen).toMatch(/!earlyLocalCommand && !earlyDesktopCommand\s+&& blockedSessionModelAtSend\(sessionAtSend,/);
    expect(screen).toContain("setModelSheetAgentKind(agentSwitchIntent?.targetAgentKind ?? sessionAgentKind);");
  });
});
