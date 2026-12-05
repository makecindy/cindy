# 插件卡片的通用结构提示（`plugin-card-structured`）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

## 约定（2026-12-05，未发布）

卡片净化器新放行一组不带业务含义的结构属性，插件用它们标出卡片自己的结构，电脑端照常按插件
样式显示，手机据此画原生控件：

- `data-ghost-status`（`span` / `div`）：`running`、`queued`、`success`、`failure`、`waiting`、
  `cancelled`、`skipped` 之一，其余值丢弃。
- `data-ghost-progress`（`div`）：逗号分隔的上述状态，1–60 段，任一段不合法整条丢弃；元素里的文字是
  进度说明，其中 `data-ghost-row-end` 位是说明右侧的文字（如耗时）。
- `data-ghost-callout`（`div`）：需要用户注意的一段说明（如失败位置）。
- `data-ghost-details`（`div`）：展开区；其中按文档顺序的行、文字和按钮原样成为展开内容。
- `data-ghost-row`（`div` / `button`，空值或 `2` 表示次级行）与 `data-ghost-row-end`（`span` / `div`，行尾文字）。
  行尾文字开头的分隔符（`·`、`•`、`|`）由宿主去掉：插件可以在行尾位开头放一个视觉隐藏的「 · 」，
  让旧读者和读屏把「Lint · 1 分」读在同一行。
- `data-ghost-disclosure="open|closed"`（`button`）：这颗按钮展开或收起卡片的某个区域。
- App 图标位 `data-ghost-icon` 用在 `span` / `div` 上，值须在 `GHOST_CARD_ICONS` 中登记；本次新增
  `refresh-cw`、`bell`、`file-text`、`external-link`。桌面端用相应的 App 图标替换兜底图形；旧宿主忽略未知图标名，保留插件提供的兜底图形。

手机读取 `plugin-results` 时在 `plugin-card-rich` 之外再声明 `plugin-card-structured`。只有同时声明了两者的
读者，宿主才在 `plugin-card-actions.data` 里附带 `structured`（`status`、`progress{segments,lines,end?}`、
`callout`、`details[]`，`details` 的每项是 `row` / `text` / `action` 之一，按钮只按动作 id 引用、仍从
`items` 下发），并给动作附带 `icon`、`iconOnly`、`disclosure`、`zone: 'details'`、`modelSelect`；
这些部分的文字同时移出文本块。不跨端传任何 HTML、样式或脚本。

移出文本块的文字必须在手机上以结构或控件出现，手机不画的部分不移出：

- 进度说明最多 4 行（宿主与手机同一上限）；展开区里没有任何行、文字或按钮时不下发 `details`。
- 进度、提示和行中实际下发的控件只显示一次；不下发的控件保留原文字。链接单独保留可见文字和无障碍名称。
- 已转换为原生图标的控件不再把图标位里的兜底字符计入可见标签；旧读者仍走原投影。
- 裁剪结构化文字不会删除卡片中的图片、音频或 3D 资源；媒体继续作为独立资源下发，仍遵守卡片可见性和表单预览规则。
- 展开区用同一批 `items` 的 ID 按原文顺序引用顶层按钮、外链和任务链接；没有被任何块引用的展开区动作
  （例如行内按钮）画在展开区末尾。
- 模型选择按钮声明的恢复默认动作复用既有动作 ID；已是默认值或已有同 ID 控件时不重复显示。
- 带 PR 状态位（`data-ghost-pr-status`）或任务归档按钮的卡片、邮件卡片不下发 `structured`，手机走既有布局。
- 带 `aria-label` 的链接按钮只在链接允许下发到手机时才移出文字，否则文字是它唯一的痕迹。

## 新旧组合

- 旧手机（不声明）照旧收纯文字和普通按钮，插件仍需让文本块逐行可读。
- 只声明 `plugin-card-rich` 的手机收不到 `structured`，文字留在文本块。
- 新手机连旧宿主：收不到 `structured`，回到既有布局；新手机收到格式不对的 `structured` 时整块丢弃。
- 旧宿主丢弃不认识的属性，插件卡片在电脑端照常按自己的样式显示，不用等宿主升级。
- 动作调用沿用既有 `plugin-results` action，不新增消息类型、权限、握手、IPC 白名单、服务端接口或数据库字段；
  官方与自建中转透传既有 remote-resource 请求，不需要升级。

回归入口：`cardSanitizer.test.ts`、`cardRemoteResource.test.ts`、`pluginCardActions.test.tsx`。

手机模拟任务「Actions 进度卡各状态」（`cindy://sessions/ui-mock-actions-card?deviceId=cindy-visual-mock-mac`）
覆盖运行中（展开详情和一个作业的步骤）、设置展开、作业失败和等待环境审批。数据在
`apps/mobile/src/debug/actionsCardVisualFixture.ts`，由插件 HTML 经桌面宿主净化和投影生成；点按按钮只请求模拟电脑，不改变卡片。
