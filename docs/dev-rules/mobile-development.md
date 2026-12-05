# Mobile 开发与冷更边界

> **读取时机**：开发/调试 `apps/mobile` 或修改原生配置/插件/模块之前
> **适用路径**：`apps/mobile/**`

- 鼓励为更好体验采用原生方案并正常触发冷更；纯 JS/UI 改动避免误碰 runtime fingerprint 输入（`app.json`/`app.config.js`/`eas.json`/`package.json`/`plugins/`/`modules/`）；有原生改动时对旧包做能力探测与平滑降级。
