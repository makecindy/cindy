/**
 * WeCom template card builder unit tests.
 * Verifies text_notice vs button_interaction mapping, automatic >6-button pagination,
 * quote_area option legend, and longBodyMarkdown companion extraction.
 */
import { describe, expect, it } from "vitest";

import {
  buildWecomTemplateCard,
  parseWecomButtonKey,
} from "../cards.js";

describe("buildWecomTemplateCard", () => {
  it("builds text_notice when there are no buttons", () => {
    const built = buildWecomTemplateCard(
      {
        title: "🔧 Tool call",
        body: "**Allowed** once",
        buttons: [],
      },
      "card_1",
    );
    expect(built.card.card_type).toBe("text_notice");
    expect(built.card.main_title?.title).toBe("🔧 Tool call");
    expect(built.card.sub_title_text).toBe("Allowed once");
    expect(built.longBodyMarkdown).toBeUndefined();
  });

  it("builds single-page button_interaction for up to 6 buttons", () => {
    const built = buildWecomTemplateCard(
      {
        title: "🤖 Switch model",
        body: "Choose one",
        buttons: [
          { id: "opus", label: "Claude Opus", type: "primary" },
          { id: "sonnet", label: "Claude Sonnet" },
          { id: "cancel", label: "Cancel", type: "danger" },
        ],
      },
      "card_2",
    );
    expect(built.card.card_type).toBe("button_interaction");
    expect(built.card.button_list).toHaveLength(3);
    expect(built.card.button_list?.[0]?.style).toBe(1);
    expect(built.card.button_list?.[2]?.style).toBe(3);
    expect(built.totalPages).toBe(1);
    expect(parseWecomButtonKey(built.card.button_list![0]!.key)).toEqual({
      kind: "button",
      index: 0,
    });
    expect(parseWecomButtonKey(built.card.button_list![2]!.key)).toEqual({
      kind: "button",
      index: 2,
    });
  });

  it("paginates cards with more than 6 buttons into 4 items/page with navigation keys", () => {
    const buttons = Array.from({ length: 10 }, (_, idx) => ({
      id: `proj_${idx + 1}`,
      label: `Project Number ${idx + 1} with a long descriptive name`,
    }));

    const page0 = buildWecomTemplateCard(
      { title: "📂 Projects", body: "Pick a project", buttons },
      "card_3",
      0,
    );
    expect(page0.totalPages).toBe(3);
    expect(page0.page).toBe(0);
    // 4 options + 1 next button = 5 (<=6 WeCom hard cap)
    expect(page0.card.button_list).toHaveLength(5);
    expect(page0.card.quote_area?.quote_text).toContain("1. Project Number 1");
    expect(page0.card.quote_area?.quote_text).toContain("4. Project Number 4");
    expect(parseWecomButtonKey(page0.card.button_list![4]!.key)).toEqual({
      kind: "page",
      page: 1,
    });

    const page1 = buildWecomTemplateCard(
      { title: "📂 Projects", body: "Pick a project", buttons },
      "card_3",
      1,
    );
    // 4 options + prev + next = 6 (exact WeCom hard cap)
    expect(page1.card.button_list).toHaveLength(6);
    expect(parseWecomButtonKey(page1.card.button_list![4]!.key)).toEqual({
      kind: "page",
      page: 0,
    });
    expect(parseWecomButtonKey(page1.card.button_list![5]!.key)).toEqual({
      kind: "page",
      page: 2,
    });
    expect(parseWecomButtonKey(page1.card.button_list![0]!.key)).toEqual({
      kind: "button",
      index: 4,
    });
  });

  // Unit regression for PR #15698: a long question without buttons was truncated on send.
  it.each([
    { buttons: [] },
    { buttons: [{ id: "approve", label: "Approve", type: "primary" as const }] },
  ])("keeps full markdown alongside a card with buttons $buttons", ({ buttons }) => {
    const longBody = "x".repeat(500) + "\nReply Q12345678";
    const built = buildWecomTemplateCard({ title: "Plan", body: longBody, buttons }, "card_4");
    expect(built.longBodyMarkdown).toBe(longBody);
    expect(built.card.quote_area?.quote_text?.length).toBeLessThanOrEqual(480);
  });
});
