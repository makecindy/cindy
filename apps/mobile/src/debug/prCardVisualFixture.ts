import { REMOTE_RESOURCE_GET_CHANNEL } from "@cindy/device-link";
import { UI_MOCK_ID_PREFIX, UI_MOCK_PR_CARD_IDS } from "@cindy/maker-shared/ui-mock";
import {
  prStatusKey,
  prStatusQuery,
  sessionPrUrl,
  type PrIdentity,
  type PrStatusResult,
  type SessionPrRef,
} from "@cindy/maker-shared";

/**
 * Card resources for the shared "PR 卡片各状态" mock task. The blocks are what a rich desktop host
 * sends for the GitHub plugin's PR card (asking, draft, following, merged with settings open and
 * the archive button), generated from the plugin's HTML through the desktop projection, so the
 * phone renders real data.
 */
const BLOCKS: Record<keyof typeof UI_MOCK_PR_CARD_IDS, unknown[]> = {
  "ask": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "要发 PR 吗？\ncindy\\-demo/web\n\nfix/login\\-width → main · 1 个提交 · 1 个文件"
    },
    {
      "id": "actions",
      "primitive": "plugin-card-actions",
      "fallbackMarkdown": "",
      "data": {
        "pluginId": "cindy-github",
        "revision": "1",
        "mail": null,
        "legacyMail": false,
        "mailUpload": false,
        "form": null,
        "items": [
          {
            "id": "prui:settings",
            "label": "PR 设置",
            "disabled": false
          },
          {
            "id": "pr:draft",
            "label": "发成草稿",
            "disabled": false
          },
          {
            "id": "pr:publish",
            "label": "发 PR",
            "disabled": false,
            "primary": true
          }
        ]
      }
    }
  ],
  "draft": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "\\#42 登录页表单随窗口收缩\ncindy\\-demo/web · 草稿\n\nfix/login\\-width → main · 1 个提交 · 1 个文件"
    },
    {
      "id": "actions",
      "primitive": "plugin-card-actions",
      "fallbackMarkdown": "",
      "data": {
        "pluginId": "cindy-github",
        "revision": "1",
        "mail": null,
        "legacyMail": false,
        "mailUpload": false,
        "form": null,
        "items": [
          {
            "id": "link:0",
            "label": "#42 登录页表单随窗口收缩",
            "url": "https://github.com/cindy-demo/web/pull/42",
            "disabled": false,
            "prState": "draft"
          },
          {
            "id": "prui:settings",
            "label": "PR 设置",
            "disabled": false
          },
          {
            "id": "pr:ready",
            "label": "转为正式 PR",
            "disabled": false,
            "primary": true
          }
        ]
      }
    }
  ],
  "following": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "\\#42 登录页表单随窗口收缩\ncindy\\-demo/web"
    },
    {
      "id": "actions",
      "primitive": "plugin-card-actions",
      "fallbackMarkdown": "",
      "data": {
        "pluginId": "cindy-github",
        "revision": "1",
        "mail": null,
        "legacyMail": false,
        "mailUpload": false,
        "form": null,
        "items": [
          {
            "id": "link:0",
            "label": "#42 登录页表单随窗口收缩",
            "url": "https://github.com/cindy-demo/web/pull/42",
            "disabled": false,
            "prState": "open"
          },
          {
            "id": "prui:settings",
            "label": "PR 设置",
            "disabled": false
          },
          {
            "id": "pr:stop",
            "label": "停止",
            "disabled": false
          }
        ],
        "live": "跟进中",
        "prStatus": [
          {
            "key": "cindy-demo/web#42",
            "fallback": [
              "CI 通过",
              "没有待处理意见",
              "可以合并"
            ],
            "status": {
              "ok": true,
              "owner": "cindy-demo",
              "repo": "web",
              "prNumber": 42,
              "status": "open",
              "title": "",
              "htmlUrl": "",
              "branch": "",
              "unresolvedCount": 0,
              "checks": {
                "total": 4,
                "passed": 4,
                "failed": 0,
                "pending": 0,
                "skipped": 0
              },
              "mergeState": "CLEAN",
              "reviewDecision": "APPROVED"
            }
          }
        ]
      }
    }
  ],
  "merged": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "\\#42 登录页表单随窗口收缩\ncindy\\-demo/web · 已合并 · 跟进已结束\n\nfix/login\\-width → main · 1 个提交 · 1 个文件\n\nPR 设置\n自动跟进用的模型"
    },
    {
      "id": "actions",
      "primitive": "plugin-card-actions",
      "fallbackMarkdown": "",
      "data": {
        "pluginId": "cindy-github",
        "revision": "1",
        "mail": null,
        "legacyMail": false,
        "mailUpload": false,
        "form": null,
        "items": [
          {
            "id": "link:0",
            "label": "#42 登录页表单随窗口收缩",
            "url": "https://github.com/cindy-demo/web/pull/42",
            "disabled": false,
            "prState": "merged"
          },
          {
            "id": "prui:settings",
            "label": "收起 PR 设置",
            "disabled": false
          },
          {
            "id": "prset:rename",
            "label": "关闭「发完自动改名」",
            "disabled": false,
            "toggle": {
              "on": true,
              "title": "发完自动改名",
              "hint": "任务标题改成 PR 号和标题"
            }
          },
          {
            "id": "prset:follow",
            "label": "关闭「发完自动跟进」",
            "disabled": false,
            "toggle": {
              "on": true,
              "title": "发完自动跟进",
              "hint": "后台修 CI 和 review 意见，需要你时再通知"
            }
          },
          {
            "id": "prset:archive",
            "label": "关闭「合并后自动归档」",
            "disabled": false,
            "toggle": {
              "on": true,
              "title": "合并后自动归档",
              "hint": "你看过已合并的卡片、离开这个任务后归档；有未提交的改动时保留"
            }
          },
          {
            "id": "prset:modelTask",
            "label": "跟随当前任务",
            "disabled": false
          },
          {
            "id": "prset:model",
            "label": "指定模型（当前）",
            "disabled": false,
            "displayParts": ["指定模型"]
          },
          {
            "id": "prset:modelPick",
            "label": "更换模型（当前：Sonnet 5.5 · Anthropic）",
            "disabled": false,
            "displayParts": ["Sonnet 5.5 · Anthropic", "高"]
          }
        ],
        "taskArchive": { "auto": true }
      }
    }
  ]
};

/**
 * Linked PRs for the same mock task, so the session's PR strip above the composer shows every
 * state at once: open with failing / running checks, a merge conflict, draft without checks,
 * merged, closed and a GitLab MR. Other mock tasks fall through and keep no linked PRs.
 */
const STRIP_SESSION_ID = `${UI_MOCK_ID_PREFIX}pr-card`;
type StripStatus = Extract<PrStatusResult, { ok: true }>;
const STRIP_PRS: Array<{ ref: Omit<SessionPrRef, "id" | "sessionId" | "url" | "firstSeenAt">; status: Omit<StripStatus, keyof PrIdentity | "ok" | "htmlUrl" | "branch" | "unresolvedCount"> }> = [
  { ref: { owner: "makecindy", repo: "cindy", prNumber: 15319, lastSeenAt: 9 },
    status: { status: "open", title: "在桌面和手机上用时间线显示当前工具步骤", checks: { total: 34, passed: 30, skipped: 0, failed: 1, pending: 3 } } },
  { ref: { owner: "makecindy", repo: "cindy", prNumber: 15164, lastSeenAt: 8 },
    status: { status: "open", title: "从首页任务菜单分支新任务", conflicts: true, checks: { total: 15, passed: 10, skipped: 0, failed: 0, pending: 5 } } },
  { ref: { owner: "makecindy", repo: "cindy", prNumber: 15330, lastSeenAt: 7 },
    status: { status: "draft", title: "手机端关联 PR 横条", checks: null } },
  { ref: { provider: "gitlab", host: "gitlab.example.com", owner: "cindy-demo/platform", repo: "web", prNumber: 88, lastSeenAt: 6 },
    status: { status: "open", title: "登录页表单随窗口收缩", checks: { total: 15, passed: 12, skipped: 3, failed: 0, pending: 0 } } },
  { ref: { owner: "cindy-demo", repo: "web", prNumber: 42, lastSeenAt: 5 },
    status: { status: "merged", title: "fix(login): 表单宽度随窗口收缩", checks: { total: 43, passed: 43, skipped: 0, failed: 0, pending: 0 } } },
  { ref: { owner: "makecindy", repo: "cindy", prNumber: 15317, lastSeenAt: 4 },
    status: { status: "merged", title: "桌面和手机提问卡用徽标标出推荐选项", checks: { total: 43, passed: 41, skipped: 2, failed: 0, pending: 0 } } },
  { ref: { owner: "makecindy", repo: "cindy", prNumber: 15155, lastSeenAt: 3 },
    status: { status: "closed", title: "头像连接圆环升级为多层渐变与高光", checks: { total: 22, passed: 20, skipped: 0, failed: 2, pending: 0 } } },
];

function prStripVisualFixture(channel: string, args: unknown[]): unknown {
  if (channel === "git-context:pr-refs:list") {
    if (args[0] !== STRIP_SESSION_ID) return undefined;
    return STRIP_PRS.map(({ ref }, index): SessionPrRef => ({
      ...ref,
      id: `visual-strip-pr-${index}`,
      sessionId: STRIP_SESSION_ID,
      url: sessionPrUrl(ref),
      firstSeenAt: 1,
      associationSource: "explicit",
      removedAt: null,
    }));
  }
  if (channel !== "git-context:pr-status" && channel !== "git-context:mr-status") return undefined;
  const request = args[0] as { sessionId?: string; queries?: PrIdentity[] } | undefined;
  if (request?.sessionId !== STRIP_SESSION_ID) return undefined;
  return (request.queries ?? []).flatMap((query) => {
    const pr = STRIP_PRS.find(({ ref }) => prStatusKey(ref) === prStatusKey(query));
    if (!pr) return [];
    return [{ ...prStatusQuery(pr.ref), ok: true, htmlUrl: sessionPrUrl(pr.ref), branch: "feature", unresolvedCount: 0, ...pr.status } satisfies StripStatus];
  });
}

export function prCardVisualFixture(channel: string, args: unknown[]): unknown {
  const strip = prStripVisualFixture(channel, args);
  if (strip !== undefined) return strip;
  const request = args[0] as { ref?: { collectionId: string; kind: string; id: string } } | undefined;
  if (channel !== REMOTE_RESOURCE_GET_CHANNEL || request?.ref?.collectionId !== "plugin-results") return undefined;
  let callId: unknown;
  try { callId = (JSON.parse(request.ref.id) as unknown[])[1]; } catch { return undefined; }
  const state = (Object.keys(UI_MOCK_PR_CARD_IDS) as Array<keyof typeof UI_MOCK_PR_CARD_IDS>)
    .find((key) => UI_MOCK_PR_CARD_IDS[key] === callId);
  if (!state) return undefined;
  return { ref: request.ref, revision: "1", display: { title: "GitHub" }, actions: [], links: [], blocks: BLOCKS[state] };
}
