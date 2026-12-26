## 1. 目录结构(最小可用)

```
my-ghost/
├── ghost.json    ← 身份卡(必须,zip 根部)
├── main.js       ← 电子脑:后台逻辑入口(声明了 tools/cindy 时必须)
├── intro/        ← 可选:详情页介绍，文件名和目录由 readme 指定（§2.0）
│   ├── en.md
│   └── zh-CN.md
├── assets/
│   └── icon.png  ← 插件图标(用户提供或同意后生成；scaffold 不生成占位图，声明 icon 字段时文件必须存在)
├── locales/      ← 可选:宿主驱动的清单文案翻译(声明 locales 时英文必须存在)
│   ├── en.json
│   ├── zh-CN.json
│   ├── ja.json
│   └── ko.json
├── node/
│   └── worker.cjs ← 可选:随包 Node/stdio MCP 入口(声明 node 时必须,见 §4.12)
├── panel.html    ← 面板界面(声明了 panel.html 时必须)
├── panel.css
├── panel.js
├── main-view.html ← 一级主视图(声明了 mainView.html 时必须,见 §4.20)
└── settings.html ← 自定义设置区(声明了 settingsHtml 时必须,见 §4.8)
```

想看**真实完整范例**,浏览官方插件源码仓
`github.com/makecindy/cindy-official-plugins`:仓库根下每个**含 ghost.json 的
一级目录**(cindy-art、cindy-github、cindy-web-search……)都是一个已上架插件的
全部源码,各类能力(聊天卡片/
面板/网络/设置页)都有现成写法可对照;`.tests`、`docs` 等无 ghost.json 的
目录是仓库自身的基础设施。往已有插件仓库新增插件时，沿用仓库布局和契约测试，
在独立源码目录维护清单、语言资源和随包文件。按[宿主版本与源码核验（§0a）](plugin-source-verification.md)
先定位目标版本。**API 契约一律以本手册为准**（读取目标版本随包的手册），实际覆盖与限制用对应源码核实。
