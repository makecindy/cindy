# 灵动岛原生 helper 不可约简陷阱

- 单文件 `main.swift` 中 SwiftUI `@State` 内联初值会退化为零值，非零初值放 `ObservableObject.init`；`Slider`/`Picker` 会吞初值。
- 调角色参数务必回到 1× 真实尺寸验收（`pnpm --filter desktop preview:island-mascots`）。
- macOS PROLED CenterHUD 绘制在面板之上且不吞点击，默认避让其展开区。
- ActivityKit 拒收子进程 helper（须由主进程 N-API 发起）且发起时须有可见窗口；扩展中仅 `Assets.car` 或 `NSImage(data:)` 正常显示；链接须带 `-e _NSExtensionMain`，发布签名单独签扩展且禁用 `--deep`。
