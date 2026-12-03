# 托管 Node 云实例的设置授权需求

托管 Node 云实例接入 CIS 前，需要给同一台实例的设置会话、实例所有者和凭据交付建立可验证的绑定。自用 Node 云主机沿用同账号设备的远程管理和本机录入。

| 接口 | CIS 需要提供的合同 |
| --- | --- |
| 控制端实例列表和设置会话 | `GET /instance-login/api/manage/instances` 返回当前成员可管理的实例与唯一 `deviceId` 的对应关系。通过 `POST /client/instances/{instanceId}/settings/sessions` 重新核所有者后签发限时会话，向控制端声明 `managementV1` 和实际支持的设置域。 |
| 实例设置登记和轮询 | 沿用 `/instances/self/settings/` 下的登记、`poll` 和 `requests/{requestId}/result`。实例端使用受信签发的资源凭据，服务端将其成员和设备声明与部署时认领记录核对。请求携带 `requestId`、`runtimeId`、`sessionKey`、`expiresAtMs` 和封闭的 `command`。 |
| IM 管理操作 | 复用 `manage` 的列出、执行、查询、应答和取消，绑定控制端会话、实例运行代次、动作和资源。仅在当前部署实例拥有写权时交付秘密参数。结果遗漏时允许查原操作或重送同一回执。 |
| 失权和重启 | 重启、换成员、退役设备或会话撤销即退役旧轮询和票据，迟到回包无法给新实例作证。票据过期、浏览器取消和同一动作并发分别返回固定错误。 |

机器人密钥只在专用授权链路传递，由实例写入当前账号的加密存储。状态、回执、授权链接和日志只暴露非秘密字段。验收需要有合成所有者和设备的 CIS 隔离实例，验证同成员设备匹配、跨成员拒绝、设备不匹配、旧运行代次拒绝、断线对账和取消后零写。

已核对客户端当前的 [云实例合同](../cloud-instances.md)、`cloud-settings-client/service.ts`、`host-settings/snapshotRuntime.ts` 与 `host-settings/webTransport.ts`。本地服务端检出的 `auth-server` 和 `model-access-server` 有 Linux 云主机的登录和设备采用路径，CIS 位于独立服务。正式托管实例的登记和票据交付还需 CIS 提供上述合同和联调环境。
