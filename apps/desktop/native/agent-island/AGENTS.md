# 灵动岛原生 helper 不可约简陷阱

- 单文件 `main.swift` 中 SwiftUI `@State` 内联初值会退化为零值，非零初值放 `ObservableObject.init`；`Slider`/`Picker` 会吞初值。
- 调角色参数务必回到 1× 真实尺寸验收（`pnpm --filter desktop preview:island-mascots`）。
- macOS PROLED CenterHUD 绘制在面板之上且不吞点击，默认避让其展开区。
- ActivityKit 拒收子进程 helper（须由主进程 N-API 发起）且发起时须有可见窗口；扩展中仅 `Assets.car` 或 `NSImage(data:)` 正常显示；链接须带 `-e _NSExtensionMain`，发布签名单独签扩展且禁用 `--deep`。
- 余量芯片双周期：含 5 小时／每周窗口的订阅账号完整芯片同时显示两周期（缺失留空位，沿用 30%／10% 告警分界、>30%–50% 绿、>50% 中性；多模型组插件账号按菜单栏快照算出的默认模型组 `MenubarDetail.defaultGroupId` 展示、不跟随详情页临时切组，极窄宽度保留菜单栏最低来源单百分比回退）；展开面板按账号列出刷新时间（超 4 行内部滚动不挤占任务列表，按是否有已知重置时刻优先展示 5 小时，5 小时无重置时刻而周窗口有时回退展示标明「周」的重置时刻，陈旧远端读数改展示读数距今时长）。
