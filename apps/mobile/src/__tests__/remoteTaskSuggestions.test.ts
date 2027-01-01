import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  countHomeSuggestionSessions,
  isRemoteTaskSuggestionId,
  remoteTaskSuggestionsMode,
  REMOTE_TASK_SUGGESTION_BATCHES,
} from "@/session/remoteTaskSuggestionsModel";
import { buildMobileHomePresentation, type MobileHomePresentation } from "@/session/mobileHome";
import type { RemoteSessionListItem } from "@/session/sessionList";
import { deviceDisplayName } from "@/device-link/deviceName";
import { isHomeDeviceSyncFailed, type HomeDeviceConnectionState } from '@/session/homeDeviceSync';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, "\n");

const emptyHome = { pinned: [], chats: [], projects: [] };
const item = (sessionCount?: number) =>
  ({
    session: { id: "task" },
    ...(sessionCount ? { automationGroup: { sessionCount } } : {}),
  }) as RemoteSessionListItem;
const mode = (sessionCount: number, extra = {}) =>
  remoteTaskSuggestionsMode({
    sessionCount,
    totalSessionCount: sessionCount,
    ready: true,
    hasSearchOrFilter: false,
    ...extra,
  });

describe("remote task suggestions visibility", () => {
  it("shows the full welcome only for a genuinely empty list", () => {
    expect(mode(0)).toBe("empty");
    expect(mode(0, { totalSessionCount: 5 })).toBeNull();
    expect(mode(0, { hasSearchOrFilter: true })).toBeNull();
  });
  it("shows 1–3 filtered sessions, hides at 4, and reappears at 3", () => {
    expect(
      [1, 2, 3, 4, 8, 3].map((count) =>
        mode(count, {
          hasSearchOrFilter: true,
          totalSessionCount: 20,
        }),
      ),
    ).toEqual(["footer", "footer", "footer", null, null, "footer"]);
  });
  it("does not offer tasks on an unavailable or unsettled device", () => {
    for (const count of [0, 1, 3, 4])
      expect(mode(count, { ready: false })).toBeNull();
  });
  it("counts sessions inside projects, rather than visible folder headers", () => {
    const home = {
      ...emptyHome,
      projects: [
        {
          sessionCount: 4,
          sessions: [],
          deviceId: "computer",
          deviceName: "Computer",
          key: "project",
          title: "Project",
          subtitle: "",
          workingDir: "/project",
          latestActivityAt: "",
          pendingInteractionCount: 0,
        },
      ],
    } as Pick<MobileHomePresentation, "pinned" | "chats" | "projects">;
    expect(mode(countHomeSuggestionSessions(home))).toBeNull();
  });
  it("includes collapsed pinned sessions and automation runs", () => {
    expect(
      countHomeSuggestionSessions({
        ...emptyHome,
        pinned: [item(), item()],
        chats: [item(2)],
      }),
    ).toBe(4);
    expect(
      mode(countHomeSuggestionSessions({ ...emptyHome, chats: [item(4)] })),
    ).toBeNull();
  });
  it("uses indexed search results instead of the unfiltered home count, including zero results", () => {
    const home = { ...emptyHome, chats: [item(), item(), item(), item()] };
    expect(countHomeSuggestionSessions(home, [item()])).toBe(1);
    expect(countHomeSuggestionSessions(home, [])).toBe(0);
  });
});

describe("pinned sessions in the suggestion count", () => {
  type HomeSession = Parameters<typeof buildMobileHomePresentation>[0]["sessions"][number];
  const session = (id: string, extra: Partial<HomeSession> = {}) => ({
    id, title: id, status: "active", workspaceKind: "dialogue", agentKind: "claude-code",
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...extra,
  }) as HomeSession;
  const pinnedAt = "2026-12-02T00:00:00.000Z";
  const inProject = { workspaceKind: "project", workingDir: "/project" } as const;
  const count = (sessions: HomeSession[], inboxMode: boolean) => countHomeSuggestionSessions(
    buildMobileHomePresentation({ sessions, inboxMode, statusFilter: inboxMode ? "all" : "active" }));

  it.each([
    ["dialogues", {}],
    ["project tasks", inProject],
  ])("counts pinned %s once in the inbox and on the home list", (_label, extra) => {
    const sessions = [session("a", { ...extra, pinnedAt }), session("b", { ...extra, pinnedAt })];
    expect(count(sessions, false)).toBe(2);
    expect(count(sessions, true)).toBe(2);
    expect(mode(count(sessions, true))).toBe("footer");
  });

  it("counts a mix of pinned and unpinned tasks once and still hides at four", () => {
    const sessions = [session("a", { pinnedAt }), session("b", { ...inProject, pinnedAt }), session("c", inProject)];
    for (const inboxMode of [false, true]) {
      expect(count(sessions, inboxMode)).toBe(3);
      expect(mode(count([...sessions, session("d")], inboxMode))).toBeNull();
    }
  });

  it("keeps every run of a collapsed automation group in the count", () => {
    const runs = ["r1", "r2"].map(id => session(id, { title: "[定时] 日报", source: "scheduler" }));
    const sessions = [...runs, session("a", { pinnedAt })];
    const home = buildMobileHomePresentation({ sessions });
    expect(home.chats).toHaveLength(1);
    expect(home.chats[0].automationGroup?.sessionCount).toBe(2);
    expect(count(sessions, false)).toBe(3);
    expect(count(sessions, true)).toBe(3);
  });
});

describe("suggestion route IDs", () => {
  it("accepts only known task templates, not arbitrary route content", () => {
    for (const id of REMOTE_TASK_SUGGESTION_BATCHES.flat())
      expect(isRemoteTaskSuggestionId(id)).toBe(true);
    for (const value of [
      undefined,
      "",
      "unknown",
      ["findFile"],
      "deleteEverything",
    ])
      expect(isRemoteTaskSuggestionId(value)).toBe(false);
  });
});


describe("home recommendation connection readiness", () => {
  it("hides both modes after disconnect despite a retained online device snapshot", () => {
    const source = readTextLf(resolve(process.cwd(), "src/session/HomeSurface.tsx"), "utf8");
    const file = ts.createSourceFile('HomeSurface.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let expression: string | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'taskSuggestionsCandidateMode'
        && node.initializer && ts.isCallExpression(node.initializer)) {
        const options = node.initializer.arguments[0];
        if (options && ts.isObjectLiteralExpression(options)) {
          const ready = options.properties.find(property => ts.isPropertyAssignment(property)
            && property.name.getText(file) === 'ready');
          if (ready && ts.isPropertyAssignment(ready)) expression = ready.initializer.getText(file);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    expect(expression).toBeTruthy();
    const evaluateReady = new Function("status", "activeConnectionIssue", "recoveringDeviceIds", "selectedDeviceId", "isHomeDeviceSyncFailed", "rawDeviceConnectionStates", `
      const unresponsiveDevices = new Set();
      const initialHomeLoading = false, initialHomeError = null, connectionError = null;
      const indexedSearch = { status: 'idle' }, newSessionDisabled = false;
      const deviceModels = [{ deviceId: 'computer', canOpen: true }];
      const home = { primaryDevice: { deviceId: 'computer' } };
      const taskSuggestionsDeviceId = selectedDeviceId ?? home.primaryDevice.deviceId;
      return ${expression};
    `);
    const ready = (status: string, issue: unknown = null, recovering: string[] = [], selected: string | null = 'computer', states: Record<string, HomeDeviceConnectionState> = {}) =>
      evaluateReady(status, issue, new Set(recovering), selected, isHomeDeviceSyncFailed, states);
    for (const count of [0, 3]) {
      expect(mode(count, { ready: ready("online") })).toBe(count === 0 ? "empty" : "footer");
      expect(mode(count, { ready: ready("stopped") })).toBeNull();
      expect(mode(count, { ready: ready("connecting") })).toBeNull();
      expect(mode(count, { ready: ready("online", { kind: "unstable" }) })).toBeNull();
      for (const selected of [null, "computer"]) {
        for (const state of ["failed", "appNotRunning"] as const) {
          expect(mode(count, { ready: ready("online", null, [], selected, { computer: state }) })).toBeNull();
        }
        expect(mode(count, { ready: ready("online", null, ["computer"], selected) })).toBeNull();
        expect(mode(count, { ready: ready("online", null, ["another-computer"], selected) })).toBe(count === 0 ? "empty" : "footer");
        expect(mode(count, { ready: ready("online", null, [], selected) })).toBe(count === 0 ? "empty" : "footer");
      }
      expect(mode(count, { ready: ready("online") })).toBe(count === 0 ? "empty" : "footer");
    }
  });
});

describe("recommendation route target", () => {
  it("passes the checked computer explicitly for both empty and template actions", () => {
    const source = readTextLf(resolve(process.cwd(), "src/session/HomeSurface.tsx"), "utf8");
    const openBody = source.match(/const openNewSession = useStableCallback\([^\n]*=> \{([\s\S]*?)\n  \}\);/)?.[1];
    const suggestedBody = source.match(/const openSuggestedSession = useStableCallback\([^\n]*=> \{([\s\S]*?)\n  \}\);/)?.[1];
    expect(openBody).toBeTruthy();
    expect(suggestedBody).toBeTruthy();
    expect(source.match(/onSelect=\{openSuggestedSession\}/g)).toHaveLength(2);
    expect(source.match(/onNewSession=\{\(\) => openSuggestedSession\(\)\}/g)).toHaveLength(2);
    const open = new Function("project", "suggestion", "explicitDeviceId", "guardedPush", "deviceDisplayName", `
      const newSessionTargetRef = { current: {
        primaryDevice: { deviceId: 'fallback', label: 'Fallback' },
        newSessionDeviceOptions: [{ deviceId: 'checked', name: 'Checked' }],
        selectedDeviceId: null,
      } };
      // 推荐入口不带 origin,不应触发 composer 形变入场。
      const origin = undefined;
      const rememberComposerEntry = () => { throw new Error('unexpected composer morph'); };
      const serializeNewSessionDeviceOptions = JSON.stringify;
      const setError = (error) => { throw new Error(error); }, t = (key) => key;
      ${openBody}
    `);
    const suggested = new Function("suggestion", "openNewSession", "taskSuggestionsDeviceId", suggestedBody!);
    for (const suggestion of [undefined, "findFile"]) {
      let route: { params: Record<string, string> } | undefined;
      suggested(suggestion, (project: unknown, id: unknown, deviceId: unknown) =>
        open(project, id, deviceId, (value: typeof route) => { route = value; }, deviceDisplayName), "checked");
      expect(route?.params).toMatchObject({ deviceId: "checked", deviceName: "Checked", deviceExplicit: "1" });
      expect(route?.params.suggestion).toBe(suggestion);
    }
  });
});
