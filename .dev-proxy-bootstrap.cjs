// 临时引导：给 Node 内置 fetch（undici）挂代理调度器，仅用于本机拉 GitHub 资产。
const { EnvHttpProxyAgent, setGlobalDispatcher } = require('undici');
setGlobalDispatcher(new EnvHttpProxyAgent());
