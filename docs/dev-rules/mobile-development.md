# Mobile 开发与冷更边界

> **读取时机**：开发/调试 `apps/mobile` 或修改原生配置/插件/模块之前
> **适用路径**：`apps/mobile/**`

- 鼓励为更好体验采用原生方案并正常触发冷更；纯 JS/UI 改动避免误碰 runtime fingerprint 输入（`app.json`/`app.config.js`/`eas.json`/`package.json`/`plugins/`/`modules/`）；有原生改动时对旧包做能力探测与平滑降级。
- 历史缓存持久层（`Paths.document/history-views-v1`，512 MiB LRU / 单条 8 MiB）依赖本地原生模块 `CindyHistoryStorage`（`apps/mobile/modules/cindy-history-storage/`）在运行时确认排除出 iOS iCloud / Android 备份后才启用；未含该模块的旧原生包仅收 JS 热更时自动留在 `Paths.cache/history-views-v1`。
- **循环指示器别占用每一帧**：转圈、呼吸、扫光等「运行中」动效用 `LoopMotion`（`apps/mobile/src/components/LoopMotion.ios.tsx`），由 `useLoopingAnimation` 决定何时播放：离屏、切后台、减弱动态效果和低电量模式下都静止。iOS 上由系统渲染服务播放；`Animated.loop` 和 Reanimated 循环会让 App 每帧都醒，只留给旧原生包和 Android 兜底。
- **页面关掉后要能回收**：下面两种写法会让关掉的任务页或历次渲染一直留在内存里，越用越多。
  - 交给手势和动画的回调：传给 `runOnJS`／`scheduleOnRN` 的函数，以及 worklet 捕获的对象里的函数，由原生侧强引用；它的作用域里若又有这个手势，就成了两边都回收不了的环。这类回调用 `useStableCallback`（`apps/mobile/src/hooks/useStableCallback.ts`），worklet 只捕获用到的数值，不捕获带函数的对象。
  - 大组件里的 `useCallback`／`useMemo`：同一次渲染的闭包共用一个作用域，两组依赖在不同渲染里刷新时会互相留住上一次渲染。只被本组件其他函数调用的写成普通函数；交给子组件或副作用、只在事件里调用的改用 `useStableCallback`（渲染期间调用会拿到上一次提交的版本）；渲染期间要调用的在模块顶层创建，把用到的值传进去。只有引用变化本身要触发副作用时才留 `useCallback`。
  - 是否泄漏以 `hermesc -O` 优化包的堆快照为准，开发包会多报；回归测试用 `apps/mobile/src/__tests__/fixtures/collectGarbage.ts`。
- **远程文件的手机副本**：打开预览、全屏原图先用手机里的副本并在后台核对版本；分享、下载先向电脑核对版本，未变就用副本，变了才重新下载。电脑暂时连不上时，分享改用最近一次的副本；下载到一半的内容按文件版本留在本机，取消、断线或切换任务后只补缺少的部分；共享任务每次复验权限，连不上即失败。直连服务端的群聊附件每次打开先经服务端授权，再用 `chat-files` 副本，退群、换账号或登出时与群聊图片一起清除。音频播放保持流式地址，内嵌播放器读不了 `file://`。
- **只订阅用得到的连接状态**：`useDeviceLink()` 返回整份连接状态，任何一台电脑的忙闲变化都会让调用它的组件重画；一个小 hook 这样写，就会带着整个任务页一起重画。只要函数用 `useDeviceLinkActions()`，要状态用 `apps/mobile/src/device-link/deviceLinkStateStore.ts` 里对应的细分 hook。存量由 `engineering-guards` 按文件计数，只减不增。
- **传给页面和列表行的对象、函数要稳定**：`<Stack.Screen options>` 每收到一个新对象，整个导航器就再刷新一次，固定选项用 `apps/mobile/src/platform/stackScreenOptions.ts`，会变的用 `useMemo`；传给首页列表行的回调只要有一个每次换新，所有行都会跟着重画，自定义 hook 返回对象时先 `useMemo`，或只取里面稳定的函数当依赖。
- **首页列表的后台更新要合并**：电脑推送、同步结果和自动化进度经 `remoteSessionStore.updateInBackground`／`updateWithHomeList` 进列表，200 毫秒内合成一次重算，切回 App 后的 4 秒内放宽到 800 毫秒；归档、置顶、改名等用户操作直接写 store，会立即刷新并带上已攒下的更新。首页每次重算都会重建整份列表，新增后台来源时不要逐条触发。首页被任务页盖住时，分组、筛选和排序用 `useVisibleMemo`（`apps/mobile/src/utils/useVisibleMemo.ts`）保留上次结果，回到首页的那次渲染再算。
