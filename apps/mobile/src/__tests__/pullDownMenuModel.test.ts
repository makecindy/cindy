import { describe, expect, it } from "vitest";
import {
  buildPullDownMenuSections,
  pullDownMenuVerticalLayout,
  resolvePullDownSubmenu,
} from "@/platform/chrome/pullDownMenuModel";

describe("pull-down menu model", () => {
  it("turns inline groups into titled sections and keeps loose rows together", () => {
    const sections = buildPullDownMenuSections([
      { id: "all", title: "All" },
      { id: "team", title: "Buddies" },
      {
        id: "group.sort",
        title: "Sort",
        displayInline: true,
        subactions: [
          { id: "sort.a", title: "A" },
          {
            id: "nested",
            title: "",
            displayInline: true,
            subactions: [{ id: "sort.b", title: "B" }],
          },
        ],
      },
      {
        id: "group.blank",
        title: "  ",
        displayInline: true,
        subactions: [{ id: "x", title: "X" }],
      },
      { id: "tail", title: "Tail" },
    ]);
    expect(
      sections.map((section) => [
        section.title,
        section.rows.map((row) => row.id),
      ]),
    ).toEqual([
      [undefined, ["all", "team"]],
      ["Sort", ["sort.a", "sort.b"]],
      [undefined, ["x"]],
      [undefined, ["tail"]],
    ]);
  });

  it("resolves submenu paths through inline groups and drops stale paths", () => {
    const actions = [
      {
        id: "group",
        title: "Group",
        displayInline: true,
        subactions: [
          {
            id: "more",
            title: "More",
            subactions: [
              {
                id: "deep",
                title: "Deep",
                subactions: [{ id: "leaf", title: "Leaf" }],
              },
            ],
          },
        ],
      },
    ];
    expect(resolvePullDownSubmenu(actions, ["more"])?.id).toBe("more");
    expect(resolvePullDownSubmenu(actions, ["more", "deep"])?.id).toBe("deep");
    expect(resolvePullDownSubmenu(actions, ["missing"])).toBeNull();
  });
});

describe("pull-down menu vertical bounds", () => {
  const place = (y: number, height: number) =>
    pullDownMenuVerticalLayout(
      { top: y - 4, bottom: y + 44 + 4 },
      { height, insetTop: 32, insetBottom: 24 },
      240,
    );

  it("keeps a bottom trigger's menu visible when a tablet split shrinks", () => {
    expect(place(780, 900).vertical).toEqual({ bottom: 124 });
    expect(place(780, 320)).toEqual({
      vertical: { bottom: 24 },
      maxPanelHeight: 264,
    });
  });

  it("keeps both edges inside a split shorter than the usual menu floor", () => {
    expect(place(50, 160)).toEqual({
      vertical: { top: 32 },
      maxPanelHeight: 104,
    });
    expect(place(90, 160)).toEqual({
      vertical: { bottom: 24 },
      maxPanelHeight: 104,
    });
  });

  it("still prefers room below an ordinary trigger and clears the top inset", () => {
    expect(place(80, 800).vertical).toEqual({ top: 128 });
    expect(place(-120, 320).vertical).toEqual({ top: 32 });
  });
});
