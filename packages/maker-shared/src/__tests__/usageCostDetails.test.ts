import { describe, expect, it } from "vitest";
import {
  groupUsageCostRows,
  messageUsageCostRows,
  normalizeUsageCostRows,
  splitUsageCost,
  usageCostTotals,
  type UsageCostMoney,
  type UsageCostRow,
} from "../usageCostDetails";

const money = (
  amount: number,
  kind: UsageCostMoney["kind"] = "actual-cost",
  currency: UsageCostMoney["currency"] = "USD",
): UsageCostMoney => ({
  amount,
  kind,
  currency,
  approximate: kind === "value-estimate",
});
const row = (patch: Partial<UsageCostRow> = {}): UsageCostRow => ({
  model: "model-a",
  category: "conversation",
  billingSource: "cindy-ai",
  money: money(1),
  ...patch,
});

describe("model and channel cost details", () => {
  it("uses a display key only when requested and retains the first raw model per source", () => {
    const rows = [row(), row({ model: "model-a[1m]" }), row({ model: "model-a[1m]", providerId: "other" })];
    expect(groupUsageCostRows(rows)).toEqual(rows);
    expect(groupUsageCostRows(rows, model => model.replace("[1m]", ""))).toEqual([
      row({ money: money(2) }), rows[2],
    ]);
    expect(rows[0].money.amount).toBe(1);
  });

  it("sums repeat calls but preserves channel, estimate, model and currency boundaries", () => {
    const rows = [
      row(),
      row(),
      row({ billingSource: "subscription", money: money(3, "value-estimate") }),
      row({ model: "model-b" }),
      row({ money: money(8, "actual-cost", "CNY") }),
    ];
    const grouped = groupUsageCostRows(rows);
    expect(grouped.map((item) => item.money.amount)).toEqual([2, 3, 1, 8]);
    expect(usageCostTotals(grouped)).toEqual([
      money(6, "value-estimate"),
      money(8, "actual-cost", "CNY"),
    ]);
    expect(rows[0].money.amount).toBe(1);
  });
  it("uses model detail plus the unidentified historical remainder, without counting totals twice", () => {
    const meta = {
      mediaCosts: [money(4)],
      mediaCostDetails: [row({ category: "additional", money: money(1.5) })],
    };
    const rows = messageUsageCostRows(meta, "user");
    expect(rows.map((item) => [item.model, item.money.amount])).toEqual([
      ["model-a", 1.5],
      ["", 2.5],
    ]);
    expect(usageCostTotals(rows)[0].amount).toBe(4);
  });
  it("lists enterprise media value estimates on the user message next to Gateway media fees", () => {
    const value = money(0.26, "value-estimate", "CNY");
    const rows = messageUsageCostRows({
      mediaCosts: [money(1)],
      mediaCostDetails: [row({ category: "additional", money: money(1) })],
      mediaValueEstimates: [money(0.4, "value-estimate", "CNY"), money(9)],
      mediaValueDetails: [
        { model: "Google 生图 v4", category: "additional", billingSource: "provider", providerId: "byok-acme",
          providerName: "腾讯云 TokenHub", money: value, valueKey: "invocation-1" },
        row({ category: "additional", money: money(5) }),
      ],
    }, "user");
    expect(rows.map((item) => [item.model, item.billingSource, item.money.kind, item.money.currency, item.money.amount])).toEqual([
      ["model-a", "cindy-ai", "actual-cost", "USD", 1],
      ["Google 生图 v4", "provider", "value-estimate", "CNY", 0.26],
      ["", "provider", "value-estimate", "CNY", expect.closeTo(0.14, 9)],
    ]);
    expect(usageCostTotals(rows)).toEqual([money(1), { ...money(0.4, "value-estimate", "CNY"), amount: expect.closeTo(0.4, 9) }]);
  });
  it("retains mixed billing facts and never derives old channel identity from the model name", () => {
    const rows = messageUsageCostRows(
      {
        turnCost: money(2),
        turnUsageDetails: {
          model: "gpt-example",
          perModelCost: [
            { model: "gpt-example", money: money(2) },
            {
              model: "claude-example",
              billingSource: "subscription",
              money: money(3, "value-estimate"),
            },
          ],
        },
      },
      "assistant",
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].billingSource).toBeUndefined();
    expect(rows[1].billingSource).toBe("subscription");
    expect(usageCostTotals(rows)[0].amount).toBe(5);
  });
  it("splits the included additional costs and leaves other currencies separate", () => {
    const split = splitUsageCost(money(2.46, "value-estimate"), [
      money(1.35),
      money(8, "actual-cost", "CNY"),
    ]);
    expect(split.conversation.amount).toBeCloseTo(1.11);
    expect(split.additional.map((item) => item.amount)).toEqual([1.35, 8]);
  });
  it.each([false, true])("retains legacy per-model USD amounts (estimate=%s)", (estimate) => {
    const rows = messageUsageCostRows({
      turnCostUsd: 3,
      turnCostIsEstimate: estimate,
      turnUsageDetails: { perModelCost: [
        { model: "legacy-a", costUsd: 1 },
        { model: "legacy-b", costUsd: 2 },
        { model: "invalid", costUsd: NaN },
      ] },
    }, "assistant");
    expect(rows.map(item => [item.model, item.money.amount, item.money.kind]))
      .toEqual([["legacy-a", 1, estimate ? "value-estimate" : "actual-cost"],
        ["legacy-b", 2, estimate ? "value-estimate" : "actual-cost"]]);
    expect(rows.every(item => item.billingSource === undefined)).toBe(true);
    expect(usageCostTotals(rows)[0].amount).toBe(3);
  });
  it("rejects malformed remote billing rows without inventing zero-cost records", () => {
    expect(
      normalizeUsageCostRows([
        {},
        row({ money: { ...money(1), amount: NaN } }),
        row({ money: { ...money(1), amount: -1 } }),
        row(),
      ]),
    ).toEqual([row()]);
    expect(
      messageUsageCostRows(
        { turnCostUsd: 2, userTurnCostUsd: 50 },
        "assistant",
      ),
    ).toEqual([{ category: "conversation", model: "", money: money(2) }]);
  });
});
