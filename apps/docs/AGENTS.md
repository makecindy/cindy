# 用户指南的写作约定

读者需要知道先点哪里、接下来会看到什么，以及失败后如何恢复。用任务或问题给页面命名，按实际操作顺序写，按钮名称使用当前界面的中英文文案。每项操作都应能在对应代码、产品规则或正式版说明中核实。区域名称和产品术语见 [区域与版本关系](../../docs/product-rules/region-and-editions.md) 和 [设计规范](../../docs/design-rules/DESIGN.md)。

同一篇指南放在 `src/content/docs/zh-cn/` 和 `src/content/docs/en/` 下的相同路径。页面头部包含 `title`、`description`、`sources`、`verified` 和 `verifiedRevision`。日期和主仓提交对应实际核对的代码。选择具体的源文件或目录，使自动同步能找到受影响的页面。站内链接采用同语言的完整路径，例如 `/docs/zh-cn/devices/mobile/`。小节用二级及以下标题。已发布的页面保留地址。

可以用 `:::global` 或 `:::cn` 标记只在某一版显示的完整段落，结束行写 `:::`。需要限定整页时，用 `markets: [global]` 或 `markets: [cn]`。FAQ、隐私说明、离线伙伴、错误代码、更新日志由构建从原始资料生成，修改各自来源。

自动同步仅通过受限的仓库只读工具核对已提交源码与现有指南，不开放通用文件读取、Shell 或环境变量访问，并在写入和发布前拦截含凭证的响应。无法核实的变化记录在 `unresolved`。验证、快照发布和人工订正的方法见 [维护说明](./README.md)。
