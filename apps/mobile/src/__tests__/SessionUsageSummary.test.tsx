// @vitest-environment jsdom
import { createElement } from 'react';
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionUsageSummary } from "@/session/SessionUsageSummary";
import { computeWeightedQuotaPool } from "@cindy/maker-shared/quota-pool-math";
import { i18n } from "@/i18n";
import type { RemoteSession } from "@/session/types";
import type { useSessionMenuUsage } from "@/session/useSessionMenuUsage";
import { useSessionMenuContextUsage } from "@/session/useSessionMenuContextUsage";

const theme = vi.hoisted(() => ({ mode: "light" }));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const view =
    (tag: string) =>
    ({
      children,
      onPress,
      accessibilityLabel,
      testID,
    }: {
      children?: ReactNode;
      onPress?: () => void;
      accessibilityLabel?: string;
      testID?: string;
    }) =>
      createElement(
        tag,
        {
          onClick: onPress,
          "aria-label": accessibilityLabel,
          ...(testID ? { "data-testid": testID } : {}),
        },
        children,
      );
  return {
    View: view("div"),
    Pressable: view("button"),
    Text: view("span"),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  };
});
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
}));
vi.mock("lucide-react-native", () => ({ ChevronRight: () => null }));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  const colors = () =>
    theme.mode === "light" ? tokens.lightColors : tokens.darkColors;
  return {
    iconSize: tokens.iconSize,
    iconStroke: tokens.iconStroke,
    useTheme: () => ({ colors: colors() }),
    useThemedStyles: (make: (value: typeof tokens.lightColors) => unknown) =>
      make(colors()),
  };
});
let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await i18n.changeLanguage("zh-CN");
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
});
const session = {
  model: "gpt-5",
  agentKind: "codex",
  providerId: "openai",
  totalCostUsd: 0,
  contextTokens: 45,
  contextWindow: 100,
} as RemoteSession;
const usage: ReturnType<typeof useSessionMenuUsage> = {
  account: {
    source: "chatgpt",
    plan: "pro",
    updatedAt: Date.now(),
    amounts: [],
    windows: [
      {
        id: "primary",
        minutes: 300,
        remainingPercent: 72,
        resetsAt: Date.now() / 1000 + 3600,
      },
    ],
  },
  estimate: {
    amount: 12.3,
    currency: "USD",
    approximate: true,
    kind: "value-estimate",
  },
  loading: false,
  accountFailed: false,
  estimateFailed: false,
  refresh: () => {},
};
describe("task menu usage summary", () => {
  it('shows model and channel rows in the shared detail view', () => {
    const costs = [{ model: 'same-model', category: 'conversation' as const, billingSource: 'subscription' as const,
      money: usage.estimate! }, { model: 'same-model', category: 'additional' as const, billingSource: 'cindy-ai' as const,
      money: { amount: 2, currency: 'USD' as const, approximate: false, kind: 'actual-cost' as const } }];
    act(() => root.render(<SessionUsageSummary session={session}
      usage={{ ...usage, costBreakdown: costs }} contextUsage={null} detail />));
    expect(host.textContent?.match(/same-model/g)).toHaveLength(2);
    expect(host.textContent).toContain('附加费用');
    expect(host.textContent).toContain('订阅');
    expect(host.textContent).toContain('Cindy AI');
  });
  it.each(["light", "dark"])(
    "shows quota, value and context in the first-level entry with %s tokens",
    (mode) => {
      theme.mode = mode;
      const onPress = vi.fn();
      act(() =>
        root.render(
          <SessionUsageSummary
            session={session}
            usage={usage}
            contextUsage={null}
            onPress={onPress}
          />,
        ),
      );
      expect(host.textContent).toContain("剩余 72%");
      expect(host.textContent).toContain("本任务价值");
      expect(host.textContent).toContain("≈ $12.30");
      expect(host.textContent).toContain("45%");
      act(() => host.querySelector("button")!.click());
      expect(onPress).toHaveBeenCalledOnce();
    },
  );
  it("writes one mixed balance for a routed task, and lists the account in use, expiring quota and sources in details", () => {
    const mixed = {
      name: "Anthropic",
      left: 24,
      members: [
        { key: "a", name: "Claude Max", left: 8, off: false },
        { key: "b", name: "Team", left: 40, off: false },
        { key: "c", name: "Old", left: null, off: true },
      ],
      expiring: [{ key: "x", name: "me@example.test", remaining: 65, resetsAt: Date.now() / 1000 + 5 * 3600, level: "crit" as const }],
    };
    act(() => root.render(<SessionUsageSummary session={session} usage={usage} mixed={mixed} contextUsage={null} onPress={() => {}} />));
    expect(host.textContent).toContain("Anthropic");
    expect(host.textContent).toContain("剩余 24%");
    expect(host.textContent).toContain("尽情用");
    expect(host.textContent).not.toContain("快过期");
    expect(host.textContent).not.toContain("剩余 72%");
    expect(host.textContent).not.toContain("全部来源");
    act(() => root.render(<SessionUsageSummary session={session} usage={usage} mixed={mixed} contextUsage={null} detail />));
    expect(host.textContent).toContain("1 份配额即将回满，尽情用");
    expect(host.textContent).toContain("me@example.test");
    expect(host.textContent).toContain("正在用");
    expect(host.textContent).toContain("剩余 72%");
    expect(host.textContent).toContain("全部来源");
    expect(host.textContent).toContain("Claude Max8%");
    expect(host.textContent).toContain("Old：没在用");
  });
  it("omits the legacy quota disclaimer without attributing its plan to the task", () => {
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={{
            ...usage,
            estimate: null,
            account: { ...usage.account!, accountOnly: true },
          }}
          contextUsage={null}
        />,
      ),
    );
    expect(host.textContent).toContain("gpt-5");
    expect(host.textContent).not.toContain("openai");
    expect(host.textContent).not.toContain(
      "ChatGPT 账号配额，未确认本任务使用此套餐",
    );
    expect(host.textContent).not.toContain("pro");
    expect(host.textContent).toContain("本任务用量");
    expect(host.textContent).not.toContain("本任务价值");
    act(() => root.render(
      <SessionUsageSummary
        session={{ ...session, providerId: 'openai-05c14cbf' }}
        providerName="OpenAI"
        usage={usage}
        contextUsage={null}
      />,
    ));
    expect(host.textContent).toContain('gpt-5 · OpenAI');
    expect(host.textContent).not.toContain('openai-05c14cbf');
  });
  it("shows a mixed task breakdown without presenting estimated value as a charge", () => {
    act(() =>
      root.render(
        <SessionUsageSummary
          session={{ ...session, totalCostUsd: 2 }}
          usage={usage}
          contextUsage={null}
          detail
        />,
      ),
    );
    expect(host.textContent).toContain("实际费用$2.00");
    expect(host.textContent).toContain("估算价值≈ $12.30");
    expect(host.textContent).toContain("不代表实际扣款");
  });
  it("does not pair an uninitialized zero with a window from a different reading", () => {
    const task = { ...session, agentKind: "acp", contextTokens: 0, contextWindow: 0 } satisfies RemoteSession;
    const onPress = vi.fn();
    const render = (contextUsage: unknown) => act(() => root.render(
      <SessionUsageSummary session={task} usage={usage} contextUsage={contextUsage} onPress={onPress} />,
    ));
    render({ rawMaxTokens: 8000 });
    expect(host.textContent).toContain("上下文暂未获取");
    expect(host.textContent).not.toContain("上下文0%");
    render({ totalTokens: 4000, rawMaxTokens: 8000 });
    expect(host.textContent).toContain("上下文50%");
    render({ totalTokens: 0, rawMaxTokens: 8000 });
    expect(host.textContent).toContain("上下文0%");
  });

  it("shows reported context when returning from details but not after switching task device", async () => {
    const task = {
      ...session, id: "task-a", deviceLinkDeviceId: "device-a", agentKind: "acp", contextTokens: 0, contextWindow: 0,
    } satisfies RemoteSession;
    const reply = { totalTokens: 4000, rawMaxTokens: 8000, percentage: 50 };
    const reader = { getContextUsage: vi.fn().mockResolvedValue(reply) };
    const onError = vi.fn();
    const onPress = vi.fn();
    function TaskMenu({ session, inspecting }: { session: RemoteSession; inspecting: boolean }) {
      const { contextUsage } = useSessionMenuContextUsage(session, reader, inspecting, onError);
      return <SessionUsageSummary session={session} usage={usage} contextUsage={contextUsage}
        detail={inspecting} onPress={inspecting ? undefined : onPress} />;
    }
    const render = (session: RemoteSession, inspecting: boolean) => act(async () => root.render(
      <TaskMenu session={session} inspecting={inspecting} />,
    ));
    await render(task, false);
    expect(host.querySelector('[data-testid="session.menuUsageRow"]')).not.toBeNull();
    expect(host.textContent).toContain("上下文暂未获取");
    expect(reader.getContextUsage).not.toHaveBeenCalled();
    await render(task, true);
    expect(host.textContent).not.toContain("上下文50%");
    await render(task, false);
    expect(host.textContent).toContain("上下文50%");
    await render({ ...task, deviceLinkDeviceId: "device-b" }, false);
    expect(host.textContent).toContain("上下文暂未获取");
    expect(host.textContent).not.toContain("上下文50%");
    expect(reader.getContextUsage).toHaveBeenCalledTimes(1);
  });

  it("prefers live context counters over a previous detail query", () => {
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={usage}
          contextUsage={{ totalTokens: 90, rawMaxTokens: 100 }}
        />,
      ),
    );
    expect(host.textContent).toContain("45%");
    expect(host.textContent).not.toContain("90%");
  });
  it.each([0, -1, NaN, Infinity, undefined])(
    "falls back from an uninitialized window (%s), then accepts live counters including zero",
    (contextWindow) => {
      const render = (task: RemoteSession, contextUsage: unknown) =>
        act(() =>
          root.render(
            <SessionUsageSummary
              session={task}
              usage={usage}
              contextUsage={contextUsage}
            />,
          ),
        );
      const task = { ...session, contextWindow };
      render(task, null);
      expect(host.textContent).toContain("暂未获取");
      render(task, { totalTokens: 90, rawMaxTokens: 0, maxTokens: 100 });
      expect(host.textContent).toContain("45%");
      for (const field of [
        "rawMaxTokens",
        "maxContextTokens",
        "contextWindow",
      ]) {
        render(task, { totalTokens: 90, [field]: 100 });
        expect(host.textContent).toContain("45%");
      }
      render(
        { ...task, contextTokens: 0, contextWindow: 200 },
        { totalTokens: 90, rawMaxTokens: 100 },
      );
      expect(host.textContent).toContain("上下文0%");
      expect(host.textContent).not.toContain("90%");
    },
  );
  it("keeps the overall exhausted weekly limit visible beside the model-specific limit", () => {
    const account = {
      ...usage.account!,
      source: "claude" as const,
      windows: [
        { id: "weekly", minutes: 10080, remainingPercent: 0, resetsAt: null },
        {
          id: "model-weekly",
          modelLabel: "Opus",
          minutes: 10080,
          remainingPercent: 80,
          resetsAt: null,
        },
      ],
    };
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={{ ...usage, account }}
          contextUsage={null}
        />,
      ),
    );
    expect(host.textContent).toContain("剩余 0%");
    expect(host.textContent).toContain("剩余 80%");
  });
  it("keeps last-known quota visible with its observation time when offline", () => {
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={{ ...usage, accountFailed: true }}
          contextUsage={null}
        />,
      ),
    );
    expect(host.textContent).toContain("剩余 72%");
    expect(host.textContent).toContain("上次更新");
  });
  it("hides quota for custom API routes and does not display missing data as zero", () => {
    const unavailable = {
      ...usage,
      account: { ...usage.account!, source: "api" as const, windows: [] },
      estimate: null,
      estimateFailed: true,
    };
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={unavailable}
          contextUsage={null}
        />,
      ),
    );
    expect(host.textContent).not.toContain("账号配额");
    expect(host.textContent).not.toContain("$0.00");
    expect(host.textContent).toContain("暂未获取");
  });
  it("renders outer recovery hint when collapsed and dual-layer quota bars in detail mode for 5h-blocked mixed pools", () => {
    const nowMs = Date.now();
    const pool = computeWeightedQuotaPool(
      [
        {
          id: "a",
          name: "Claude Max",
          family: "anthropic",
          plan: "Max 20x",
          windows: [
            { label: "5h", remainingPercent: 0, windowMinutes: 300, resetsAtMs: nowMs + 2 * 3_600_000 },
            { label: "weekly", remainingPercent: 80, windowMinutes: 10_080, resetsAtMs: nowMs + 4 * 86_400_000 },
          ],
        },
        {
          id: "b",
          name: "Claude Pro",
          family: "anthropic",
          plan: "Pro",
          windows: [
            { label: "5h", remainingPercent: 0, windowMinutes: 300, resetsAtMs: nowMs + 3 * 3_600_000 },
            { label: "weekly", remainingPercent: 60, windowMinutes: 10_080, resetsAtMs: nowMs + 5 * 86_400_000 },
          ],
        },
      ],
      nowMs,
    );
    const mixed = {
      name: "Anthropic Route",
      left: pool.usableNowPercent,
      pool,
      expiring: [],
      members: [
        { key: "a", name: "Claude Max", left: 0, off: false },
        { key: "b", name: "Claude Pro", left: 0, off: false },
      ],
    };
    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={usage}
          contextUsage={null}
          mixed={mixed}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="session.usage.mixed.outerRecovery"]')).not.toBeNull();

    act(() =>
      root.render(
        <SessionUsageSummary
          session={session}
          usage={usage}
          contextUsage={null}
          mixed={mixed}
          detail
        />,
      ),
    );
    expect(host.querySelector('[data-testid="session.usage.mixed.outerRecovery"]')).toBeNull();
    expect(host.querySelector('[data-testid="session.usage.mixed.bar"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.usage.mixed.source.a.bar"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="session.usage.mixed.recovery"]')).not.toBeNull();
  });
});
