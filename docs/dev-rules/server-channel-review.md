# 服务器通道调用审查

> **读取时机**：新增或修改直接/间接的服务器请求、订阅、推送、同步、轮询或重试之前
> **适用路径**：`packages/{device-link,device-link-relay,heartbeat-client}/**`、`apps/desktop/src/main/{heartbeatService,clientEndpointsService,serverApiClient*}.ts`、`apps/desktop/src/main/companion-cloud/**`、`apps/harmony/entry/src/main/ets/services/{platform,workspace,homeDevices,groupChats,companions,roomActions,nativeEntry}.js`

沿完整调用链（含 Renderer/Mobile）核对共享连接容量、累计频次、回包体积与失败退避；按真实影响报告 P0/P1/P2 缺陷，不据此要求新增统一限流或 CI。
