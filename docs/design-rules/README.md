# 设计专题

视觉语言与具体选择在 [DESIGN.md](DESIGN.md) 维护。修改界面、布局、组件、样式、动效或文案前先读它开头的[「阅读路由」](DESIGN.md#阅读路由)：按要做的事列出该读的章节、专题文件与例外登记，这里不再另列一份。另外三个入口不在路由里：根目录同名 `DESIGN.md` 只做跳转；手机端文字角色、字号、行高、字重与字色见[手机设计指南](../../apps/mobile/docs/mobile-design-guide.md) §3；全部设计文档的索引、版本台账、登录 [Token 决策表](token-decision-table.md)与历史裁决见[设计系统索引](cindy-design-system.md)。

参数、例外与兼容边界只有一个正本，索引不复制数值。能由 Token 和组件统一表达的设计决定落在公共实现里，
新界面自然继承。

## 往哪里写

- **单个功能的界面规格写进专题文件。** 某个弹窗、某个页面、某段动效长什么样，只对这一个功能适用的，写进对应的专题文件；没有合适的就新建一个，在 DESIGN.md「阅读路由」的专题表和[设计系统索引](cindy-design-system.md)的文档索引里各加一行，并在文件开头写明读取时机与适用路径（[开发工作流](../dev-rules/development-workflow.md) §4）。DESIGN.md 只在相关章节留一行入口：一句话说明，加一个链接。所有界面都适用的规则仍写进 DESIGN.md。
- **新标题不写日期和来源。** 写「### Worker creation dialog」，不写「### Worker creation dialog (owner-approved, 2026-11-10)」。
- **新规则不写来源括号。** 正文不写「(owner decision, 2026-11-28)」这类说明；谁在什么时候、为什么这样定，写进 [design-decision-log.md](design-decision-log.md)。
- **新例外写进登记文件。** 只对某个组件或某个位置成立的窄例外（颜色、排版、间距与内容形状、动效、品牌界面），写进 `exceptions/` 下对应领域的登记文件，DESIGN.md 不再直接加例外段落；还没有对应领域的，新建一份登记文件，在 DESIGN.md「阅读路由」和[设计系统索引](cindy-design-system.md)的文档索引里各加一行，并在文件开头写明读取时机。
