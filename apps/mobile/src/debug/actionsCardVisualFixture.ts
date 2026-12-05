import { REMOTE_RESOURCE_GET_CHANNEL } from "@cindy/device-link";
import { UI_MOCK_ACTIONS_CARD_IDS } from "@cindy/maker-shared/ui-mock";

/**
 * Card resources for the shared "Actions 进度卡各状态" mock task: what a desktop host sends a phone
 * that reads `plugin-card-structured` for the GitHub plugin's Actions card (running with a job's steps
 * open, settings open, a failed job, waiting on an environment approval). Generated from the plugin's
 * HTML through the desktop sanitizer and projection, so the phone draws real data.
 */
const BLOCKS: Record<keyof typeof UI_MOCK_ACTIONS_CARD_IDS, unknown[]> = {
  "running": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "Release\ncindy\\-demo/web · main"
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
            "label": "Release",
            "url": "https://github.com/cindy-demo/web/actions/runs/6201",
            "disabled": false
          },
          {
            "id": "actions:settings",
            "label": "Actions 设置",
            "disabled": false,
            "icon": "settings",
            "iconOnly": true,
            "disclosure": "closed"
          },
          {
            "id": "actions:more",
            "label": "详情 · 已展开",
            "disabled": false,
            "disclosure": "open"
          },
          {
            "id": "actions:detailsteps:1",
            "label": "Lint · 已通过",
            "disabled": false,
            "displayParts": [
              "Lint · 1 分 5 秒"
            ],
            "disclosure": "closed",
            "zone": "details"
          },
          {
            "id": "actions:detailsteps:2",
            "label": "Unit tests · 运行中 · 已展开",
            "disabled": false,
            "displayParts": [
              "Unit tests · 6 分 48 秒 运行中 · Run tests"
            ],
            "disclosure": "open",
            "zone": "details"
          },
          {
            "id": "actions:refresh",
            "label": "刷新状态",
            "disabled": false,
            "icon": "refresh-cw",
            "zone": "details"
          },
          {
            "id": "actions:follow",
            "label": "开启通知",
            "disabled": false,
            "primary": true,
            "icon": "bell"
          }
        ],
        "structured": {
          "status": "running",
          "progress": {
            "segments": [
              "success",
              "running",
              "queued"
            ],
            "lines": [
              "已结束 1 / 3 个作业 · 运行中 1",
              "Unit tests · Run tests"
            ],
            "end": "8 分 0 秒"
          },
          "details": [
            {
              "row": {
                "status": "success",
                "lines": [
                  "Lint"
                ],
                "end": "1 分 5 秒",
                "level": 1,
                "action": "actions:detailsteps:1"
              }
            },
            {
              "row": {
                "status": "running",
                "lines": [
                  "Unit tests",
                  "运行中 · Run tests"
                ],
                "end": "6 分 48 秒",
                "level": 1,
                "action": "actions:detailsteps:2",
                "open": true
              }
            },
            {
              "row": {
                "status": "success",
                "lines": [
                  "Checkout"
                ],
                "end": "4 秒",
                "level": 2
              }
            },
            {
              "row": {
                "status": "running",
                "lines": [
                  "Run tests"
                ],
                "end": "6 分 44 秒",
                "level": 2
              }
            },
            {
              "row": {
                "status": "queued",
                "lines": [
                  "Publish"
                ],
                "end": "排队中",
                "level": 1
              }
            },
            {
              "text": "#6201 · aaaaaaaa · 最后检查 01/02 01:08"
            },
            {
              "action": "actions:refresh"
            }
          ]
        }
      }
    }
  ],
  "failed": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "Release\ncindy\\-demo/web · main"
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
            "label": "Release",
            "url": "https://github.com/cindy-demo/web/actions/runs/6201",
            "disabled": false
          },
          {
            "id": "actions:settings",
            "label": "Actions 设置",
            "disabled": false,
            "icon": "settings",
            "iconOnly": true,
            "disclosure": "closed"
          },
          {
            "id": "actions:more",
            "label": "详情",
            "disabled": false,
            "disclosure": "closed"
          },
          {
            "id": "actions:refresh",
            "label": "刷新状态",
            "disabled": false,
            "icon": "refresh-cw",
            "iconOnly": true
          },
          {
            "id": "link:4",
            "label": "查看失败日志",
            "url": "https://github.com/cindy-demo/web/actions/runs/6201/job/1",
            "disabled": false,
            "icon": "file-text",
            "primary": true
          }
        ],
        "structured": {
          "status": "failure",
          "progress": {
            "segments": [
              "success",
              "failure"
            ],
            "lines": [
              "Verify · 失败"
            ],
            "end": "已结束 2/2 个步骤 · 2 分 55 秒"
          },
          "callout": [
            "失败步骤：Run tests"
          ]
        }
      }
    }
  ],
  "waiting": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "Release\ncindy\\-demo/web · main"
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
            "id": "actions:settings",
            "label": "Actions 设置",
            "disabled": false,
            "icon": "settings",
            "iconOnly": true,
            "disclosure": "closed"
          },
          {
            "id": "actions:more",
            "label": "详情",
            "disabled": false,
            "disclosure": "closed"
          },
          {
            "id": "actions:refresh",
            "label": "刷新状态",
            "disabled": false,
            "icon": "refresh-cw",
            "iconOnly": true
          },
          {
            "id": "actions:follow",
            "label": "开启通知",
            "disabled": false,
            "icon": "bell"
          },
          {
            "id": "link:4",
            "label": "去 GitHub 审批",
            "url": "https://github.com/cindy-demo/web/actions/runs/6201",
            "disabled": false,
            "icon": "external-link",
            "primary": true
          }
        ],
        "structured": {
          "status": "waiting",
          "progress": {
            "segments": [
              "success",
              "waiting"
            ],
            "lines": [
              "正在等待环境批准",
              "已结束 1 / 2 个作业"
            ],
            "end": "8 分 0 秒"
          }
        }
      }
    }
  ],
  "settings": [
    {
      "id": "text",
      "primitive": "markdown",
      "fallbackMarkdown": "Release\ncindy\\-demo/web · main"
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
            "label": "Release",
            "url": "https://github.com/cindy-demo/web/actions/runs/6201",
            "disabled": false
          },
          {
            "id": "actions:settings",
            "label": "收起设置",
            "disabled": false,
            "icon": "settings",
            "iconOnly": true,
            "disclosure": "open"
          },
          {
            "id": "actions:more",
            "label": "详情",
            "disabled": false,
            "disclosure": "closed"
          },
          {
            "id": "actions:set:scope:repo",
            "label": "本仓库（当前）",
            "disabled": false,
            "selected": true,
            "displayParts": [
              "本仓库"
            ],
            "zone": "details"
          },
          {
            "id": "actions:set:scope:global",
            "label": "所有任务",
            "disabled": false,
            "zone": "details"
          },
          {
            "id": "actions:set:toggle:cardEnabled",
            "label": "关闭「启用 Actions 进度卡」",
            "disabled": false,
            "toggle": {
              "on": true,
              "title": "启用 Actions 进度卡",
              "hint": "关闭后不再主动展示进度卡或自动开启通知，改用简短文字回复"
            },
            "zone": "details"
          },
          {
            "id": "actions:set:toggle:autoNotify",
            "label": "开启「发版/部署时自动开启状态通知」",
            "disabled": false,
            "toggle": {
              "on": false,
              "title": "发版/部署时自动开启状态通知",
              "hint": "触发发版、发布或部署后自动订阅状态通知（只读，不修改运行）"
            },
            "zone": "details"
          },
          {
            "id": "actions:set:rule:exceptions",
            "label": "异常与结果（当前）",
            "disabled": false,
            "selected": true,
            "displayParts": [
              "异常与结果"
            ],
            "zone": "details"
          },
          {
            "id": "actions:set:rule:final",
            "label": "仅最终结果",
            "disabled": false,
            "zone": "details"
          },
          {
            "id": "actions:refresh",
            "label": "刷新状态",
            "disabled": false,
            "icon": "refresh-cw",
            "iconOnly": true
          },
          {
            "id": "actions:follow",
            "label": "开启通知",
            "disabled": false,
            "primary": true,
            "icon": "bell"
          }
        ],
        "structured": {
          "status": "running",
          "progress": {
            "segments": [
              "success",
              "running",
              "queued"
            ],
            "lines": [
              "已结束 1 / 3 个作业 · 运行中 1",
              "Unit tests · Run tests"
            ],
            "end": "8 分 0 秒"
          },
          "details": [
            {
              "action": "actions:set:scope:repo"
            },
            {
              "action": "actions:set:scope:global"
            },
            {
              "text": "仅覆盖 cindy-demo/web 仓库的 Actions 进度卡与通知设置"
            },
            {
              "action": "actions:set:toggle:cardEnabled"
            },
            {
              "action": "actions:set:toggle:autoNotify"
            },
            {
              "text": "通知时机"
            },
            {
              "action": "actions:set:rule:exceptions"
            },
            {
              "action": "actions:set:rule:final"
            },
            {
              "text": "选择哪些运行变化触发后台通知"
            }
          ]
        }
      }
    }
  ]
};

export function actionsCardVisualFixture(channel: string, args: unknown[]): unknown {
  const request = args[0] as { ref?: { collectionId: string; kind: string; id: string } } | undefined;
  if (channel !== REMOTE_RESOURCE_GET_CHANNEL || request?.ref?.collectionId !== "plugin-results") return undefined;
  let callId: unknown;
  try { callId = (JSON.parse(request.ref.id) as unknown[])[1]; } catch { return undefined; }
  const state = (Object.keys(UI_MOCK_ACTIONS_CARD_IDS) as Array<keyof typeof UI_MOCK_ACTIONS_CARD_IDS>)
    .find((key) => UI_MOCK_ACTIONS_CARD_IDS[key] === callId);
  if (!state) return undefined;
  return { ref: request.ref, revision: "1", display: { title: "GitHub" }, actions: [], links: [], blocks: BLOCKS[state] };
}
