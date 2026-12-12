# Cindy 用户文档站

国际版提供简体中文和英文，中国版提供简体中文。官网导航、下载页和桌面版的 Linux 更新提示使用稳定的 `/docs/<语言>/<栏目>/<页面>/` 地址。页面带源码核对日期和提交号，搜索在访客设备上使用随站点发布的 Pagefind 索引。每页的 `index.md` 和站点的 `llms.txt` 也能供其他工具读取。

## 本地运行

从仓库根目录进入独立工作区。Node.js 至少为 22.23.4，pnpm 版本见本目录的 package.json。

```sh
cd apps/docs
pnpm install --frozen-lockfile
pnpm check
pnpm dev
```

开发地址为 `http://localhost:4321/docs/`。要验证某个市场的完整输出：

```sh
pnpm build:global
node scripts/check-edition.mjs dist global
pnpm build:cn
node scripts/check-edition.mjs dist cn
```

两次构建各自替换 `dist/`。若要保留两份，使用 `CINDY_DOCS_MARKET=global pnpm build --outDir=dist-global` 和对应的中国版命令。设置 `CINDY_DOCS_RELEASES_FILE` 可以重放同一批 GitHub Releases 数据。

## 内容如何更新

| 来源 | 何时更新 |
| --- | --- |
| FAQ、隐私、离线伙伴设置 | 构建使用 `docs/` 中相应的双语原稿 |
| 错误代码 | 构建直接读取桌面版中英文界面消息 |
| 更新日志 | 发布检查读取 GitHub 正式版 Releases，排除草稿和预发布 |
| 用户操作指南 | 每天 02:23 UTC 读取上次成功记录之后的主仓变更，检查受影响页面和未覆盖的新功能。还会读取带 `question` 标签的已关闭问题及维护者回复，用产品源码核实后补进相应指南 |

手写页面在 `src/content/docs/`。英文和简体中文用相同路径，`sources` 填与步骤相关的仓库文件或通配路径。写作约定见 [AGENTS.md](./AGENTS.md)。

`Sync user guides` 直接通过 `scripts/request-sync.mjs` 调用 Anthropic Messages API，复用代码审阅的 `ANTHROPIC_API_KEY` 和可选 `ANTHROPIC_BASE_URL`。默认模型为 `claude-sonnet-5-5`，可用仓库变量 `DOCS_SYNC_MODEL` 指定该服务支持的模型。模型不拥有通用文件系统、Shell 或环境变量工具，只能通过受限只读工具查看已提交的 Git 源码、变更 diff 和现有指南，并通过结构化工具输出成对的 Markdown 数据。写入和发布前，脚本会拦截包含工作流凭证或常见密钥格式的响应，再检查路径、正文、翻译配对、两区构建、链接、搜索索引和地区下载入口。遇到无法核实的操作或任一检查失败，GitHub Actions 显示失败，下次从同一位置重试。

通过后，独立的 Actions 作业使用仓库自带的写令牌，在 `automation/docs-generated` 分支同时保存指南数据、已核对的主仓提交和问题查询时间。分支上的历史记录可逐次比较。官网固定从主仓 `main` 执行构建代码，只从该分支读取数据。若有人通过常规 PR 修改了某对手写指南，官网立即采用手写版本，之后的同步从这份新版继续。首页入口、生成器、样式及工作流按仓库正常评审流程维护。

## 官网如何发布

1. 首次合入主仓的文档项目和官网仓库的发布工作流。按官网发布流程让两个生产分支分别包含为 `docs` 和 `docs/*` 预留的 OSS 路径。
2. 官网每小时第 41 分检查。手册源码、生成输入、指南快照、正式版发布记录和发布器一起决定是否重建。只有游标前移时不会重复上传。可选 `DOCS_SITE_DISPATCH_TOKEN` 用于在主仓文档变更后立即唤起官网；每小时检查可独立完成发布。
3. 两个市场各自构建，复用官网已有环境的 OSS 权限。上传程序给每个带尾斜杠的地址写入 HTML 对象，再从该区域官网检查首页、手机指南和模型指南。检查通过后才写成功标记 `/docs/build.json`。失败可重跑 `Publish official user guides`。
4. 每周一的 `docs` 工作流检查两区站内链接，并在运行摘要中列出超过 60 天没有核对的页面。

若生成稿需订正，可在 `main` 的常规 PR 中更新对应的中英文页面，也可为自动新增的路径补上两份手写原稿。
