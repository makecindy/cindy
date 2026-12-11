import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";
import {
  SESSION_ROUTE_NAME,
  findStackedSessionRoute,
  navigateToCollabSession,
  planCollabSessionNavigation,
  resolveOrcaSourceSessionTarget,
  type CollabSessionNavigator,
  type CollabSessionRouteLike,
  type CollabSessionStateLike,
  type CollabSessionTarget,
} from "@/session/collabSessionNavigation";
import { recentTaskKey } from "@/session/recentTasks";
import { StackRouter } from "expo-router/build/react-navigation/routers/StackRouter";

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, "\n");

const lead: CollabSessionTarget = {
  sessionId: "lead-1",
  deviceId: "pc",
  deviceName: "PC",
};
const worker: CollabSessionTarget = {
  sessionId: "worker-1",
  deviceId: "pc",
  deviceName: "PC",
};
const deviceList: CollabSessionTarget = {
  sessionId: "device-list",
  deviceId: "pc",
  deviceName: "PC",
};

describe("resolveOrcaSourceSessionTarget", () => {
  const workers = [
    { sessionId: "local-worker" },
    {
      sessionId: "proxy-worker",
      executionDevice: {
        deviceId: "executor", deviceName: "Executor", remoteSessionId: "real-worker", reachable: true,
      },
    },
  ];

  it.each(["proxy-worker", "pc::proxy-worker"])(
    "opens the execution task for a report from %s",
    (source) => {
      expect(resolveOrcaSourceSessionTarget(source, "pc", workers)).toEqual({
        deviceId: "executor", sessionId: "real-worker",
      });
    },
  );

  it.each([
    ["local-worker", { sessionId: "local-worker" }],
    ["different-pc::proxy-worker", { deviceId: "different-pc", sessionId: "proxy-worker" }],
  ])("keeps the original target for %s", (source, target) => {
    expect(resolveOrcaSourceSessionTarget(source, "pc", workers)).toEqual(target);
  });
});

const route = (
  target: CollabSessionTarget,
  key: string,
): CollabSessionRouteLike => ({
  name: SESSION_ROUTE_NAME,
  key,
  params: target,
});

const stack = (
  ...routes: CollabSessionRouteLike[]
): CollabSessionStateLike => ({ routes });

function fakeNavigator(state: CollabSessionStateLike | undefined) {
  return {
    getState: () => state,
    push: vi.fn(),
    dismissTo: vi.fn(),
  };
}

describe("collaboration session navigation decision", () => {
  it("falls back (popTo) when the target session is already on the stack", () => {
    const navigator = fakeNavigator(
      stack(route(lead, "L"), route(worker, "W")),
    );

    expect(navigateToCollabSession(navigator, lead, "worker-1")).toBe("popTo");
    expect(navigator.push).not.toHaveBeenCalled();
    expect(navigator.dismissTo).toHaveBeenCalledExactlyOnceWith(lead);
  });

  it("pushes only when the target session is not on the stack yet", () => {
    const navigator = fakeNavigator(
      stack(route(lead, "L"), route(worker, "W")),
    );
    const fresh: CollabSessionTarget = { ...lead, sessionId: "worker-2" };

    expect(navigateToCollabSession(navigator, fresh, "worker-1")).toBe("push");
    expect(navigator.dismissTo).not.toHaveBeenCalled();
    expect(navigator.push).toHaveBeenCalledExactlyOnceWith(fresh);
  });

  it("does nothing on the current session, a missing device or a missing session id", () => {
    const withState = fakeNavigator(stack(route(lead, "L")));

    expect(navigateToCollabSession(withState, lead, "lead-1")).toBe("noop");
    expect(
      navigateToCollabSession(withState, { ...worker, deviceId: "" }, "lead-1"),
    ).toBe("noop");
    expect(
      navigateToCollabSession(
        withState,
        { ...worker, sessionId: "" },
        "lead-1",
      ),
    ).toBe("noop");
    expect(withState.push).not.toHaveBeenCalled();
    expect(withState.dismissTo).not.toHaveBeenCalled();

    const stateless = fakeNavigator(undefined);
    expect(navigateToCollabSession(stateless, lead, "worker-1")).toBe("push");
    expect(stateless.push).toHaveBeenCalledOnce();
  });

  it("matches the stacked route with the same id the Stack getId derives", () => {
    const nested: CollabSessionStateLike = {
      routes: [
        route(lead, "L"),
        { name: "tabs", state: stack(route(lead, "NESTED")) },
      ],
    };
    const otherDevice: CollabSessionTarget = { ...lead, deviceId: "other-pc" };

    expect(findStackedSessionRoute(nested, lead)).toBe(true);
    expect(findStackedSessionRoute(nested, otherDevice)).toBe(false);
    expect(planCollabSessionNavigation(nested, lead, "lead-1")).toBe("noop");
    expect(planCollabSessionNavigation(nested, otherDevice, "worker-1")).toBe(
      "push",
    );
    expect(recentTaskKey({ deviceId: "pc", sessionId: "lead-1" })).toBe(
      recentTaskKey(lead),
    );
  });
});

describe("collaboration navigation against the real StackRouter", () => {
  const getId = ({ params }: { params?: Record<string, unknown> }) =>
    recentTaskKey(params ?? {});
  const routerConfig = {
    routeNames: [SESSION_ROUTE_NAME],
    routeParamList: {},
    routeGetIdList: { [SESSION_ROUTE_NAME]: getId },
  };
  interface TestRoute {
    key: string;
    name: string;
    params?: Record<string, unknown>;
    state?: unknown;
  }
  interface TestState {
    index: number;
    key: string;
    routeKeySeq: number;
    routeNames: string[];
    routes: TestRoute[];
    stale: boolean;
    type: "stack";
  }
  const startState = (): TestState => ({
    index: 0,
    key: "Stack-root",
    routeKeySeq: 1,
    routeNames: [SESSION_ROUTE_NAME],
    routes: [{ ...(route(deviceList, "DEVICES") as TestRoute) }],
    stale: false,
    type: "stack",
  });
  const sessionIds = (state: TestState) =>
    state.routes.map((item) => String((item.params ?? {}).sessionId));
  const toParams = (target: CollabSessionTarget) => ({
    sessionId: target.sessionId,
    deviceId: target.deviceId,
    deviceName: target.deviceName,
  });

  const createDriver = () => {
    const router = StackRouter({});
    let state = startState();
    const apply = (action: unknown) => {
      const next = router.getStateForAction(
        state as never,
        action as never,
        routerConfig as never,
      );
      if (next && typeof next === "object") state = next.state as TestState;
    };
    return {
      get state() {
        return state;
      },
      apply,
      push: (target: CollabSessionTarget) =>
        apply({
          type: "PUSH",
          payload: { name: SESSION_ROUTE_NAME, params: toParams(target) },
        }),
      dismissTo: (target: CollabSessionTarget) =>
        apply({
          type: "POP_TO",
          payload: { name: SESSION_ROUTE_NAME, params: toParams(target) },
        }),
    };
  };

  const driveThroughDecision = () => {
    const driver = createDriver();
    const navigator: CollabSessionNavigator = {
      getState: () => driver.state as unknown as CollabSessionStateLike,
      push: driver.push,
      dismissTo: driver.dismissTo,
    };
    const steps: { plan: string; stack: string[] }[] = [];
    const open = (target: CollabSessionTarget, currentSessionId: string) => {
      const plan = navigateToCollabSession(navigator, target, currentSessionId);
      steps.push({ plan, stack: [...sessionIds(driver.state)] });
    };

    open(lead, deviceList.sessionId);
    open(worker, lead.sessionId);
    open(lead, worker.sessionId);
    open(worker, lead.sessionId);
    open(lead, worker.sessionId);
    const beforeBack = [...sessionIds(driver.state)];
    driver.apply({ type: "GO_BACK" });
    return { steps, beforeBack, afterBack: sessionIds(driver.state) };
  };

  const driveWithLegacyPush = () => {
    const driver = createDriver();
    const steps: { stack: string[] }[] = [];
    const open = (target: CollabSessionTarget) => {
      driver.push(target);
      steps.push({ stack: [...sessionIds(driver.state)] });
    };
    open(lead);
    open(worker);
    open(lead);
    open(worker);
    open(lead);
    const beforeBack = [...sessionIds(driver.state)];
    driver.apply({ type: "GO_BACK" });
    return { steps, beforeBack, afterBack: sessionIds(driver.state) };
  };

  it("reproduces the reordered history when a stacked session is pushed again", () => {
    const legacy = driveWithLegacyPush();
    expect(legacy.steps.map((step) => step.stack)).toEqual([
      ["device-list", "lead-1"],
      ["device-list", "lead-1", "worker-1"],
      ["device-list", "worker-1", "lead-1"],
      ["device-list", "lead-1", "worker-1"],
      ["device-list", "worker-1", "lead-1"],
    ]);
    expect(legacy.beforeBack).toEqual(["device-list", "worker-1", "lead-1"]);
    expect(legacy.afterBack).toEqual(["device-list", "worker-1"]);
  });

  it("keeps the history truthful when a stacked session is popped back to", () => {
    const fixed = driveThroughDecision();
    expect(fixed.steps.map((step) => step.plan)).toEqual([
      "push",
      "push",
      "popTo",
      "push",
      "popTo",
    ]);
    expect(fixed.steps.map((step) => step.stack)).toEqual([
      ["device-list", "lead-1"],
      ["device-list", "lead-1", "worker-1"],
      ["device-list", "lead-1"],
      ["device-list", "lead-1", "worker-1"],
      ["device-list", "lead-1"],
    ]);
    expect(fixed.beforeBack).toEqual(["device-list", "lead-1"]);
    expect(fixed.afterBack).toEqual(["device-list"]);
  });
});

describe("collaboration navigation wiring", () => {
  const source = readTextLf(
    resolve(process.cwd(), "app/sessions/[sessionId].tsx"),
    "utf8",
  );
  const start = source.indexOf("const openCollabSession = useCallback");
  const end = source.indexOf("const collabProvidersRef = useRef", start);

  it("routes collab navigation through the popTo/push decision", () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(source).toContain("} from '@/session/collabSessionNavigation';");
    expect(source).toContain("navigateToCollabSession,");
    expect(source).toContain("type CollabSessionStateLike,");
    expect(block).toContain("navigateToCollabSession(");
    expect(block).toContain("getState: () => navigation.getState(),");
    expect(block).toContain("push: (target) => pushSessionDrillDown(router, {");
    expect(block).toContain("dismissTo: (target) => router.dismissTo({");
    expect(block).not.toContain(
      "params: { sessionId: targetSessionId, deviceId, deviceName }",
    );
    expect(source).not.toContain("navigation.getRootState()");
  });
});
