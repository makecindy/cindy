# Mobile 入口

继承根 [AGENTS.md](../../AGENTS.md)。
- 鼓励为更好体验采用原生方案并正常触发冷更；纯 JS/UI 改动避免误碰 runtime fingerprint 输入（`app.json`/`app.config.js`/`eas.json`/`package.json`/`plugins/`/`modules/`）；有原生改动时对旧原生包做能力探测与平滑降级。
