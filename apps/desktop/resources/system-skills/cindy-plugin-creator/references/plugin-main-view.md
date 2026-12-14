## 4.20 一级主视图(mainView 能力)

插件需要一个从 Cindy 左侧导航进入的完整页面时，直接声明 `mainView`：

```json
{
  "schemaVersion": 3,
  "minCindyVersion": "1.2.3",
  "mainView": {
    "title": "工作台",
    "icon": "puzzle",
    "html": "main-view.html"
  }
}
```

- `mainView.html` 必须是包内安全相对路径且文件真实存在；`title` 可省略，省略时
  回退插件 `name`。声明过基础 title 后，locale 文件可用
  `"mainView": { "title": "Workspace" }` 翻译；没有基础 title 时不要声明该翻译；
- `mainView.icon` 可省略，省略时使用 `puzzle`。它只控制主视图的左侧导航入口，不会
  替代或修改根级 `icon` 品牌图片。可用值与 Cindy 系统图标名完全一致：
  `puzzle`、`globe`、`code`、`folder`、`database`、`chart-column`、
  `image`、`message-circle`、`calendar-days`；不接受别名、任意图标名或图片路径；
- `mainView.preferredIcon` 可选，用于侧栏、自定义导航与新增页签菜单。支持上述图标以及
  `tablet-smartphone`、`contact-round`、`podcast`、`workflow`、`file-pen`、`file-pen-line`、
  `file-text`、`square-pen`、`pen-line`、`book-open`。客户端不认识首选名称时使用
  `mainView.icon`，两项都省略时使用拼图。插件品牌图仍由根级 `icon` 指定。
- `mainView.open` 可省略(缺省 `page`:左侧导航入口点开后撑满内容区)。`sidebar` =
  作为不跟对话的页签放进聊天区某一边的页签组(`side`:`left` / `right` / `top` /
  `bottom`,缺省 right;其它 open 值下声明 side 拒装);`window` = 弹成独立 OS 窗口。
  这只是**默认**:用户把页签拖到别的边、弹出或合并回来之后,主机记住用户的放置,
  左侧导航入口此后按用户的位置打开,直到用户在插件详情页「恢复默认位置」;
- **同一视图缺省单实例**:主机保证你的主视图同一时刻只活在一个地方——用户进整页时
  侧栏 / 独立窗口里的页签会被收掉,页签出现时整页让位。两份同一界面各自保存整份数据
  会互相覆盖,这条兜底让你不必自己做多视图防覆盖。只有自己已处理好多视图一致性(共享
  写入方 / 保存带版本号 / BroadcastChannel 同步)的插件才声明 `"multiple": true` 放开;
- `mainView` 与 `panel` 是两种独立 UI 贡献项。可以让两者指向同一 HTML，但必须分别
  声明；主视图不接受 position、宽度或 systemButtons；
- **主题与壁纸画布**：主视图在整页、侧栏和独立窗口中都跟随所在宿主的主题与壁纸状态。
  壁纸开启时，Host 注入 `html, body { background-color: transparent !important; }`，
  覆盖普通文档底色，让宿主壁纸透出；关闭时移除该覆盖，恢复主题底色基线。
  主视图的底色注入只写 `background-color`，保留作者的 `background-image`、尺寸与平铺设置；
  自绘背景图仍会绘制在宿主壁纸之上。主题 token 不会变透明，输入框、卡片、弹窗等子元素
  仍使用各自的主题表面色。需要承载不透明内容时，在对应内容容器上使用主题 token，
  不依赖 `html` / `body` 的普通背景色；避免用全页不透明容器遮住壁纸。
  该壁纸覆盖仅适用于 `mainView`，不改变独立 `panel` 或插件设置页的底色行为；
- 插件批准并启用后，入口默认显示。用户可以在插件详情关闭“显示在左侧导航”；这只隐藏
  导航入口，不停用插件，也不关闭 tool、network、panel 或后台能力；
- 主视图与 panel 共用同一 Ghost WebView 沙箱：零 Node、零通用 preload、每插件专属
  partition、CSP 和导航守门不变。`mainView` 本身不附赠联网、文件、凭证或其它能力；
- 页面需要电子脑逻辑时仍先 `fetch('/wake')`，通信和媒体协议与 §5 完全相同。插件停用、
  卸载或失去批准后，Host 会卸载页面并退出该路由。

### 可选的导航图标

在 `mainView` 中写 `"navIcon": "assets/nav.svg"`，同时保留 `icon` 或 `preferredIcon` 作为后备。展开侧栏按 15 px、窄栏按 18 px 显示；「更多」、自定义导航和「＋」页签菜单也使用这张图。根级 `icon` 继续用于品牌展示。声明 `navIcon` 时，`minCindyVersion` 至少填 `0.1.92`。更早的客户端会拒绝未知的主视图字段。从 0.1.92 起，尚未支持自定义图标的客户端会显示系统图标。

使用透明背景，在实际大小下检查轮廓。颜色由作者选择，彩色图标也可以使用。下面的示例用 `viewBox` 声明画布，分别为浅色与深色背景指定描边颜色：

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <style>
    .mark { stroke: #245766 }
    @media (prefers-color-scheme: dark) { .mark { stroke: #8cdae8 } }
  </style>
  <path class="mark" d="M4 12l5 5L20 6" fill="none" stroke-width="3"
        stroke-linecap="round" stroke-linejoin="round"/>
</svg>
```

- 文件须为包内安全相对路径的 SVG。源文件最多 65536 字节，清洗后的 UTF-8 文本最多 6144 字节。请提供有效的 `viewBox` 或正数宽高。Forge 会将宽高转为可缩放的画布，并压缩路径空白。
- 请将渐变颜色直接写为 `<stop offset="0" stop-color="#245766"/>`。脚本、事件属性、外部图片、`foreignObject` 和 `feImage` 会被移除。`href` 和 `url()` 只允许引用文件内的 `#id`，样式中禁止 `@import`。
- Forge 会把干净副本写进安装包，保留作者的源文件；已签名的源码目录会在包里保留原文件，避免签名失效，安装后同样只显示清洗后的副本。打包结果的 `navIcon.changes` 列出改动，`navIcon.warnings` 给出深色配色及对比度提醒。每条提醒都有稳定的 `code` 和中文 `message`；对比度提醒还包含 `color`、`ratio`、`scheme`、`background`，以及说明颜色出处（元素或样式规则，及 `fill`、`stroke` 或 `stop-color`）的 `source`。`mask`、`clipPath`、滤镜内部和不透明度为 0 的颜色不参与检查。对比度提醒仅对能静态解析的颜色、透明度、渐变和 <use> 引用进行有限分析，不模拟遮罩、裁剪、滤镜、图案填充、混合模式或完整的 SVG 渲染效果。提醒只用于辅助，上架审核仍以浅色和深色主题下的实际预览为准。按提示调整颜色，使图形与背景的对比度至少为 3:1，再预览两种主题。清洗后缺少图形、画布无效或仍超限时，请根据错误修改源文件后重试。
- 安装或读取已安装的插件时，图标损坏或加载失败会回退到系统图标。导航图标不增加权限。
- 导航图标可以包含 CSS 动画，由 `@keyframes` 定义并通过 `animation` 或 `animation-name` 引用。SVG 自带的动画元素（`animate`、`set`、`animateTransform`、`animateMotion`）会被删除。平时显示去掉动画后的样子，鼠标移入支持动效的左侧导航控件，或键盘焦点进入支持动效的菜单项和触发控件时播放一次，无限循环也只播一次。无法确定播放时长或次数的写法、导航范围外的入口，以及系统或 Cindy 关闭动效时，均显示静止图标。检测到动画时，`navIcon.warnings` 返回 `NAV_ICON_ANIMATION`，其中 `infinite` 表示源文件是否声明无限循环，上架审核会看到「含动画」标记。

容易犯的错：

- `currentColor` 不会跟随 Cindy 的文字颜色。导航图标按图片显示，`currentColor` 固定为黑色，深色模式下几乎看不见。请写具体颜色，并在 `@media (prefers-color-scheme: dark)` 中为深色模式另配颜色。
- 线条图形要写 `fill="none"`。没写 `fill` 时默认填充黑色，开放路径也会被填出一块。
- 不支持嵌入位图。`<image>` 会被移除，只剩位图的文件会被拒绝；请从设计软件导出为矢量 SVG。
- 文字和 emoji 依赖用户电脑上的字体，不同系统显示不同。请在设计软件中把文字转成路径。
- 打包后在 Cindy 里切换浅色和深色，分别看一遍导航图标。
