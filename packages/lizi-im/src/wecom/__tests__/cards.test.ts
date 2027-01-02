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

describe("企业微信授权卡片原样显示命令", () => {
  const buttons = [{ id: "allow", label: "Allow", type: "primary" as const }];
  const fence = "```";
  const bodyOf = (text: string) => `**Params**\n${fence}\n${text}\n${fence}`;
  const shownOn = (built: ReturnType<typeof buildWecomTemplateCard>) =>
    built.card.sub_title_text ?? built.card.quote_area?.quote_text;

  it.each([
    "rm -rf **/dist/**",
    "echo `cat token.txt`",
    "python tools/__main__.py",
    'echo "[done]($(date))"',
    "# one\n> two\n\n\n\n  *three* _four_",
    `printf '${fence}x${fence}'`,
  ])("keeps command %# unchanged and still formats the prose", (command) => {
    const built = buildWecomTemplateCard({ title: "T", body: bodyOf(command), buttons }, "card");
    expect(shownOn(built)).toBe(`Params\n${command}`);
    expect(built.longBodyMarkdown).toBeUndefined();
  });

  it("keeps every code block and formats the prose between them", () => {
    const body = `${bodyOf("a **b**")}\n\n__next__\n${fence}sh\nc __d__\n${fence}\n**end**`;
    const built = buildWecomTemplateCard({ title: "T", body, buttons }, "card");
    expect(shownOn(built)).toBe("Params\na **b**\n\nnext\nc __d__\nend");
  });

  it("keeps indentation when the card has no title", () => {
    const built = buildWecomTemplateCard({ body: bodyOf("if x:\n\n    y()"), buttons }, "card");
    expect(shownOn(built)).toBe("Params\nif x:\n\n    y()");
  });

  it.each([
    { before: "", text: `cat <<E\n${fence}\n**a**\n${fence}\nE` },
    { before: `Note ${fence}\n${fence}\n\n`, text: "rm -rf **/dist/**" },
  ])("keeps declared command %# unchanged", ({ before, text }) => {
    const spec = { title: "T", body: before + bodyOf(text), buttons, verbatim: { text, full: text } };
    expect(shownOn(buildWecomTemplateCard(spec, "card"))?.endsWith(`Params\n${text}`)).toBe(true);
  });

  it("only adds a reference when the complete command is sent separately", () => {
    const spec = { title: "T", body: bodyOf("ls"), buttons, verbatim: { text: "ls", full: "ls" } };
    const built = buildWecomTemplateCard(spec, "card");
    expect(built.longBodyMarkdown).toBeUndefined();
    expect(built.card.main_title?.title).toBe("T");
  });

  it("sends the complete command alongside a card that cannot hold it", () => {
    const full = `echo **${"x".repeat(1000)}** && last`;
    const text = `${full.slice(0, 800)}…\n220 hidden`;
    const spec = { title: "T", body: bodyOf(text), buttons, verbatim: { text, full } };
    const built = buildWecomTemplateCard(spec, "card");
    expect(shownOn(built)?.length).toBeLessThanOrEqual(480);
    expect(built.longBodyMarkdown).toBe(`[CARD]\n${bodyOf(full)}`);
    expect(built.card.main_title?.title).toBe("[CARD] T");
    expect(built.verbatimFileText).toBeUndefined();
  });

  it("sends the complete command once it outgrows the subtitle", () => {
    const text = "x".repeat(150);
    const spec = { title: "T", body: bodyOf(text), buttons, verbatim: { text, full: text } };
    expect(buildWecomTemplateCard(spec, "card").longBodyMarkdown).toBe(`[CARD]\n${bodyOf(text)}`);
  });

  it.each([
    { full: `${fence}\n${"**a**\n".repeat(200)}${fence}` },
    { full: "长".repeat(7000) },
  ])("sends complete command %# as a file", ({ full }) => {
    const text = `${full.slice(0, 800)}…`;
    const spec = { title: "T", body: bodyOf(text), buttons, verbatim: { text, full } };
    const built = buildWecomTemplateCard(spec, "card");
    expect(built.longBodyMarkdown).toBe("[CARD]\n**Params**");
    expect(built.verbatimFileText).toBe(full);
  });
});
