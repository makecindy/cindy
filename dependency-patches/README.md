# 第三方依赖补丁

本目录保存 Cindy 对第三方 npm 依赖的本地补丁。根目录 `package.json` 中的
`pnpm.patchedDependencies` 会在 `pnpm install` 时让 pnpm 自动把这些改动应用到对应依赖。

这些补丁既可能是尚未进入上游版本的通用问题修复，也可能是 Cindy 所需的行为适配；
它们不是可以随意删除的临时文件，也不要通过直接编辑 `node_modules` 替代。

## 当前补丁

| 依赖 | 用途 |
| --- | --- |
| `@electron-forge/plugin-vite@7.11.2` | 允许单个构建入口通过 `forgeViteBuild` 选择构建函数。桌面开发版主进程使用 Vite 8 和 Rolldown 降低 Node 堆占用。其余入口和发行打包沿用 Forge 默认实现。升级时验证首轮构建完成信号、文件监听、动态导入和 CommonJS 文件 URL。 |
| `@terrazzo/parser@2.7.1` | 构建期解析 Token 组时，按 ID 的字符串前缀查找父组，保留原有字典序与继承语义，避免每个节点重复扫描、排序整张组表导致生成回归超时。Token 值、校验与生成物不变，产品运行时不依赖此包；升级时核查上游是否已有等价优化。 |
| `expo-image@58.0.18` | 修复 Android 图片绘制时的闪退（`RuntimeException`，栈在 `ExpoImageView.draw` → `BaseCanvas.throwIfCannotDraw`，Play 上集中在 Android 17）。画布遇到已回收、未预乘透明度或过大的位图会抛异常，绘制阶段的异常会带崩整个 App；上游只在绘制前检查「已回收」。补丁在绘制前把未预乘标记改正（Glide 位图池对取出的位图做同样的归一化），画布仍然拒绝时丢弃这张图而不是闪退，其它异常原样抛出。**Android 上 Expo 默认使用该模块的预编译包，源码补丁不会进包**，因此 `apps/mobile/package.json` 的 `expo.autolinking.android.buildFromSource` 把它列为从源码编译；删除补丁时一并移除该项。改变 runtime fingerprint，须随冷更发布；升级 expo-image 时核查上游是否已有等价保护。 |
| `expo-modules-core@58.0.30` | 修复 iOS 偶发闪退（`NSFastEnumerationMutation`，栈在 `-[UIViewController _recursiveUpdateContentOverlayInsetsFromParentIfNecessary]`，无 App 帧）。SwiftUI 宿主视图（`@expo/ui` 的 `Host`）挂上 / 卸下窗口时会同步 `addChild` / `removeFromParent`；而 UIKit 在状态栏或安全区变化时正遍历父控制器的子控制器，若此时有 `unstable_Immediate` 状态提交让 Fabric 当场挂载，子控制器列表就在遍历中被改动。远程桌面叠层渲染在导航栈外，它的 SwiftUI 宿主直接挂在根控制器下，画中画期间一直在。补丁让视图仍同步挂上 / 卸下，控制器的父子关系改到下一轮主线程再同步，并沿用上游对「父控制器视图不包含宿主」时跳过 containment 的判断。同一机制见 [`react-native-screens#4811`](https://github.com/software-mansion/react-native-screens/issues/4811)、[`#4168`](https://github.com/software-mansion/react-native-screens/issues/4168)。改变 iOS 原生指纹，需随冷更发版；升级 expo-modules-core 时核查上游是否已有等价修复。 |
| `expo-paste-input@0.2.2` | 优化移动端粘贴图片的处理时序，将耗时的解码、压缩和写盘移出 UI 线程，并补充加载中与失败事件。另规避 Android 系统文本拖拽的闪退（`IllegalStateException: Drag shadow dimensions must be positive`，栈在 `Editor.startDragAndDrop`，无 App 帧）：长按落在选区上会开始拖拽，拖拽缩略图按选区前 20 个字符生成，这些字符没有宽度（例如只选中了换行）时系统直接抛异常。异常在 `TextView.performLongClick` 内部，外层拦不住，所以包装层在这种选区下让本次触摸不触发长按，点按、光标与选择手柄不受影响。只覆盖被 `TextInputWrapper` 包住的输入框（任务输入框 `MobileComposerInputRow`），其它原生多行输入框不在保护范围内。改变 runtime fingerprint，须随冷更发布。 |
| `@expo/ui@58.0.27` | 为 SwiftUI Form 补充可选 `initialScrollTargetId`，用 ScrollViewReader 在每次呈现时定位一次；支持模型数据晚到，后续刷新及配置页返回不抢滚动位置；并通过可取消的 `FormInitialScrollCoordinator` 在视图消失、目标变更或子节点为空时取消延迟滚动并以无动画事务执行 `proxy.scrollTo`，防止 `UpdateCoalescingCollectionView.updateContent()` 越界触发 `UICollectionView _validateScrollingTargetIndexPath:` 闪退。未传目标的表单保持原行为。iOS 原生源码改变，需要新版安装包；随下一次计划内原生发版交付，旧安装包不能靠 OTA 获得此能力。升级 Expo UI 时检查上游是否已有等价接口。 |
| `expo-router@58.0.30` | `Stack.Toolbar.Menu` 子菜单透传 `subtitle`，让 iOS 顶栏菜单的一级行在标题下显示当前值（如「任务信息」下显示已选项）。配合下方 `react-native-screens` 补丁生效。 |
| `expo-sharing@58.0.22` | 修复 iPad 在分屏（Split View）、侧拉（Slide Over）、台前调度窄窗或当前控制器脱离窗口时调用系统分享面板触发 `-[UIPopoverPresentationController presentationTransitionWillBegin]` 闪退（`SIGABRT`）。上游 `SharingModule.swift` 的 `configurePopoverIfNeeded` 仅在 `horizontalSizeClass == .regular` 时锚定弹窗并直接取 `viewController.view.frame`；在 iPad 紧凑宽度下提前返回，导致 `UIActivityViewController` 缺少 `popoverPresentationController.sourceView` / `sourceRect`。补丁在呈现前先校验/回退到已挂入窗口的 presenter，并在 `UIDevice.current.userInterfaceIdiom == .pad || horizontalSizeClass == .regular` 时均执行锚定，优先选取已挂入窗口的视图（否则回退到当前窗口根视图或窗口本身），并改用 `sourceView.bounds` 计算默认锚点。改变 iOS 原生指纹，需随冷更发版；升级 `expo-sharing` 时核查上游是否已有等价修复。 |
| `harmonyos-sans-sc-webfont-splitted` | 移除依赖按语言全局覆盖 `font-family` 的规则，由 Cindy 自己决定界面字体。 |
| `react-native@0.85.3` | 回移 Yoga 对 `display: none` 与 `display: contents` 测量过程的布局状态修复，避免 Fabric 布局阶段因错误的 owner 关系触发断言崩溃（上游 `6fa330693fba313a2fe1121545c1efd558b60983`、`2546ce4d8219050fcd1bf432c7c830c9fd70c9af`）。移动端 iOS 通过 `expo-build-properties` 的 `buildReactNativeFromSource` 编译该补丁，不能改回预编译 RN Core。 |
| `react-native@0.88.1` | 1) 修复 iOS 27 `UIScene` 生命周期下从后台预热唤醒进入前台时 `AppState` 卡死在 `background` 且 `useWindowDimensions` 停在旧屏幕尺寸的原生缺陷：`RCTUtils.mm` 的 `RCTIsAppActive()` 与 `RCTAppState.mm` 改为同时纳入应用 `UIWindowScene`（`UIWindowSceneSessionRoleApplication`，显式排除 CarPlay `CPTemplateApplicationScene` 与外接屏）的 `activationState` 并监听 `UIScene*Notification`，同时在 `initialize` 初始化 `_lastKnownState` 消除后台唤起进入前台时 `UIApplicationWillEnterForegroundNotification` 触发的假 `background` 事件；`RCTDeviceInfo.mm` 在 `UISceneDidActivateNotification` / `UIWindowDidBecomeKeyNotification` 与帧变化时重新绑定窗口 KVO 并刷新尺寸。2) 修复 `Scheduler::uiManagerDidFinishTransaction` 与 `Scheduler::uiManagerDidDispatchCommand` 向 `RuntimeScheduler::scheduleRenderingUpdate` 异步 lambda 裸捕获原始 `SchedulerDelegate*` 指针导致的悬空指针 / UAF 崩溃（应用后台终止或重建 `RCTScheduler` 调用 `setDelegate(nullptr)` / 析构后，JS 线程仍在执行排队的渲染回调触发 `SIGSEGV` / PAC 校验失败）：改用带 `std::recursive_mutex` 的 `std::shared_ptr<DelegateHolder>` 在 `setDelegate` / `~Scheduler` 中持锁置空并在异步回调内持锁判空。3) 修复 iOS Fabric `RCTModalHostViewComponentView.mm` 在呈现/关闭竞态下遗留不可见全屏 `RCTFabricModalHostViewController` 拦截全屏触摸的缺陷：以 UIKit 实际 `presentingViewController` 为状态真相源并追踪 `_isPresenting` / `_isDismissing` / `_presentationEpoch`，避免在 `isBeingPresented` / `isBeingDismissed` 或 UIKit 拒绝呈现/关闭期间错置 `_isPresented`（被拒绝或并发过渡时经 `transitionCoordinator` 或有限退避重试，并在完成回调中重新对账）；将 `dismissViewController:animated:completion:` 改为经 `presentingViewController` 统一关闭，防止 Modal 内再弹子控制器时只关掉子控制器而把外层空壳 Modal 留在屏幕上；在 `prepareForRecycle` 与 `dealloc` 中兜底关闭仍滞留或正在呈现的孤儿 `RCTFabricModalHostViewController`。依赖 `apps/mobile/app.json` 中 `buildReactNativeFromSource: true`，改变 iOS runtime fingerprint，需随冷更发布；升级 react-native 时核查上游是否已原生修复。 |
| `react-native-gesture-handler@3.3.0` | 修复 Android 手势桥接管滚动时文字子视图收不到 `ACTION_CANCEL`、抬手后仍触发长按误选的问题（[#6219](https://github.com/makecindy/cindy/issues/6219)）。`ScrollViewHook` 经 `dispatchTouchEvent` 保留系统对子视图的取消分发，保留文字选择及滚动。修改原生依赖会改变 runtime fingerprint，须重新构建并随冷更发布；升级 RNGH 时核查上游是否已有等价修复。 |
| `react-native-reanimated@4.7.1` | 修复 Release 构建下 `LayoutAnimationsProxy::handleSubtreeRemoval` 在 `node->parent.lock()` 返回空指针（`react_native_assert` 在 Release 被编译移除）时直接调用 `parent->removeChild(node)` 触发 `NULL+0x118` 空指针解引用崩溃（`EXC_BAD_ACCESS`）：对 `Delete` 路径中的 `lightNodes_` 与 `handleSubtreeRemoval` 的 `node` / `parent` 补齐空指针防御，父节点已释放时，整棵子树跳过退出动画（包括子节点显式开启的动画），清理后根节点仅发 `DeleteMutation`。原生回归测试见 [reanimated-exit](../apps/mobile/tests/native/reanimated-exit/)。改变原生指纹，需随冷更发布；升级 Reanimated 时核查上游是否已有等价保护。 |
| `react-native-screens@4.30.1` | 1) iOS 顶栏菜单支持「保持展开」的复选：原实现每次顶栏更新都先清空再重建全部 bar button，展开中的菜单必然被关掉。补丁改为只在按钮列表真正变化时才赋值，顶栏里的普通按钮与菜单按钮在配置（菜单除外）不变时都复用原对象；菜单结构不变时原地写入勾选／副标题／禁用（整份替换会让打开的子菜单退回根层），并通过系统 `updateVisibleMenu` 把这些值同步到正在显示的菜单副本；复选项点击后由 JS 选中态更新勾选，避免改写 UIKit 传给回调的只读菜单项；子菜单支持 `subtitle`。2) 修复 `RNSScreenStackHeaderConfig.mm` 的三处 iOS 闪退：校验 `vc.parentViewController` 为 `UINavigationController` 实例而非裸强转；在 iOS 27.0 早期 beta 上用 `NSClassFromString(@"UIBarMinimization")` 与 `respondsToSelector:@selector(setNavigationBarMinimization:)` 防御未实现选择器崩溃；遍历 `config.reactSubviews` 前先拷贝快照避免快枚举中途修改异常。改变 iOS 原生指纹，需随冷更发版。 |
| `react-native-uitextview@2.2.0` | 修复 iOS 长文本渲染闪烁、布局性能、文本选择与选择手柄滚动等问题，并支持自定义选择菜单操作。 |
| `react-native-webview@14.0.1` | 将 Cindy 的文本引用操作并入 iOS 系统选择菜单，同时保留复制、翻译等系统操作。 |
| `sortablejs@1.15.7` | 修复桌面端拖拽排序时，页面上另一个可排序列表卸载会打断正在进行的拖拽。上游 `destroy()` 无条件调用 `_onDrop()`，把模块级的 `Sortable.active` 等拖拽状态清空，正在拖拽的列表却仍挂着边缘自动滚动监听，下一次移动指针后每 24ms 抛出 `Cannot read properties of null (reading '_onTouchMove')`，松手后浮动影子也留在页面上。补丁让 `destroy()` 只在本实例发起了当前拖拽或没有拖拽时才结束拖拽，并移除本实例拖拽留下的浮动影子。`Sortable.js`、`Sortable.min.js` 和 `modular/*.esm.js` 同步修改：Vite 打包走 `module` 入口，Vitest 走 `main` 入口。上游主干截至 2026-03 仍未修复。`allowUnusedPatches` 开启时升级版本会让补丁静默失效，升级 sortablejs 时先跑 `SortableList.teardownDuringDrag.test.tsx`，并核查上游是否已有等价修复。 |

SDK 58 升级已移除 `expo-image-manipulator` 的 HDR 方向补丁：58.0.16 已使用上游的渲染器路径。`react-native-screens` 的子菜单副标题已由上游实现，补丁保留菜单对象复用与实时勾选；Router 仍需透传 `subtitle`。WebView 补丁另将默认泛型从 `undefined` 改为 `unknown`，避免严格类型下 props 变成 `never`。

## 维护方式

1. 升级被补丁覆盖的依赖时，先确认补丁对应的改动是否已经进入上游。
2. 若仍需保留，使用 `pnpm patch <依赖名>@<版本>` 创建可编辑副本，完成修改后执行
   `pnpm patch-commit <编辑目录> --patches-dir dependency-patches` 生成新补丁。
3. 确认 `package.json` 与 `pnpm-lock.yaml` 都引用本目录中的正确文件，并重新执行
   `pnpm install` 验证补丁可以干净应用。
4. 删除补丁前同时移除 `pnpm.patchedDependencies` 中的声明，并验证相关功能不再依赖该改动。

提交补丁时，应在代码注释或 PR 描述中记录问题背景、受影响平台，以及对应的上游 issue / PR（如有）。
