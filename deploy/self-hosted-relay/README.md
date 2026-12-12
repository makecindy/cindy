# Cindy 自建中转 Docker 部署指南（单容器：设备中转 + Agent-Net）

本目录提供自建中转的单容器部署方案，适用于 **1Panel / Docker / NAS** 等已有反向 Proxy 占用 80/443 端口的服务器环境。

镜像内一次打包并运行两个中转进程：
- **设备中转**（`relay.mjs`，承载 `/api/device-link/` 与 WebSocket）
- **私人 Agent-Net**（`agent-net.mjs`，承载 `/api/agent-net/`、WebSocket 与 UDP 中转）

二者由容器内的纯 HTTP 合流网关统一监听非特权端口 `8080`，不占用宿主机 80/443，HTTPS 证书继续由 1Panel（OpenResty）/ Nginx / Caddy 管理。

> 与无头 Cindy Host 不同，本镜像**不包含网页管理界面或登录凭据**。所有者私钥始终留在发起认领的 Cindy 桌面端系统钥匙串中，容器仅保存公开初始化材料（公钥、设备证书与凭证哈希）。

---

## 快速部署（1Panel / Docker Compose）

### 1. 拉起容器

无需提前在本地生成或上传 `bootstrap.json`。直接使用本目录下的 [`docker-compose.yml`](./docker-compose.yml)：

```yaml
services:
  cindy-relay:
    image: ${CINDY_RELAY_IMAGE:-ghcr.io/makecindy/cindy-relay:latest}
    restart: unless-stopped
    environment:
      PUBLIC_URL: ${PUBLIC_URL:?set PUBLIC_URL, e.g. https://relay.example.com}
      SETUP_TOKEN: ${SETUP_TOKEN:?set a random SETUP_TOKEN (>= 16 chars)}
      TRUSTED_PROXIES: ${TRUSTED_PROXIES:-127.0.0.0/8,::1,172.16.0.0/12,192.168.0.0/16,10.0.0.0/8}
      UDP_PORT: ${UDP_PORT:-13479}
    volumes:
      - cindy-relay-data:/var/lib/cindy-relay
    ports:
      - "127.0.0.1:${PORT:-18080}:8080"
      - "${UDP_PORT:-13479}:${UDP_PORT:-13479}/udp"

volumes:
  cindy-relay-data:
```

- `PUBLIC_URL`：对外访问的 HTTPS 域名（如 `https://relay.example.com`）。
- `SETUP_TOKEN` / `SETUP_TOKEN_FILE`：首次初始化必须提供的一次性认领码（至少 16 个字符，例如用 `openssl rand -base64 24` 生成；也可以挂载密钥文件并设置 `SETUP_TOKEN_FILE`）。容器**绝不会**将认领码输出到日志；认领成功后可从环境变量中移除。
- `TRUSTED_PROXIES`：可信反向 Proxy IP/CIDR 列表（容器内仅信任回环地址与此处配置的网段，用于在反代后准确区分客户端 IP 限流）。
- `UDP_PORT`：**宿主机映射端口必须与环境变量 `UDP_PORT` 一致**（`docker-compose.yml` 默认使用 `13479` 避开常见端口），因为 Agent-Net 会把该端口通过 `/api/agent-net/info` 告知客户端。
- 宿主机防火墙与云安全组需放行对应的 UDP 端口（Compose 默认 `13479/udp`）。若防火墙仅允许开放 80/443，也可以去掉 UDP 端口映射，Agent-Net 会自动走 443/tcp 的 WebSocket 正常通信（仅关闭 UDP 加速与内置 STUN）。

### 2. 在 1Panel（OpenResty / Nginx）配置 HTTPS 反向 Proxy

为你的域名申请并启用 HTTPS 证书后，添加反向 Proxy 指向 `http://127.0.0.1:18080`（或你自定义的 `PORT`），确保包含以下配置：

```nginx
location ^~ /api/device-link/ {
    proxy_pass http://127.0.0.1:18080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    proxy_request_buffering off;
    client_max_body_size 0;
}

location ^~ /api/agent-net/ {
    proxy_pass http://127.0.0.1:18080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    proxy_buffering off;
    proxy_request_buffering off;
    client_max_body_size 0;
}
```

> 关键点：必须透传 `X-Forwarded-Proto https`，否则 Agent-Net 会将升级请求判定为非加密连接而拒绝下发 UDP 中转凭据；大附件传输需要关闭缓冲并放开 `client_max_body_size 0`。

### 3. 在 Cindy 桌面端一次性认领

1. 打开第一台电脑的 Cindy：**设置 → 远程连接 → 连接线路 → Docker 部署**。
2. 填写 HTTPS 域名（如 `relay.example.com`）、一次性认领码（`SETUP_TOKEN`）和显示名称。
3. 点击「连接并初始化」：
   - 桌面端在本地生成所有者私钥并写入系统钥匙串；
   - 通过 HTTPS 向容器的 `/api/device-link/relay/docker-setup` 提交公开初始化材料；
   - 容器写入数据卷并**永久关闭认领接口**，随即拉起设备中转与 Agent-Net 服务；
   - 桌面端自动校验 `/api/device-link/relay/info` 与 `/api/agent-net/directory`。
4. 在「连接线路」中切换到该 Docker 中转即可使用。

### 4. 加入第二台设备（其他电脑 / 手机）

无需再次操作 Docker 或输入 `SETUP_TOKEN`：
- **同账号设备**：登录同一 Cindy 账号后，打开中转设置即可直接看到该中转并一键切换，由第一台电脑自动放行。
- **跨账号或手动加入**：在第一台电脑点击该中转右侧的「分享这个中转」，生成 5 分钟一次性链接供其他设备加入。

---

## 升级与重置

- **升级**：直接在 1Panel 拉取新版本镜像并重启容器即可。只要 `cindy-relay-data` 数据卷保留，容器会自动跳过认领阶段直接启动，已加入设备不受影响。
- **重新初始化**：先在 Cindy 移除旧记录，再清空 `cindy-relay-data` 数据卷并重启容器，即可重新进入待认领状态。

---

## 本地构建镜像

在仓库根目录执行：

```bash
pnpm --filter @cindy/device-link-relay bundle
pnpm --filter @cindy/agent-net-relay bundle
docker build -f deploy/self-hosted-relay/Dockerfile -t cindy-relay:local .
```

## 环境变量说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PUBLIC_URL` | （认领时回填） | 对外 HTTPS 地址，如 `https://relay.example.com` |
| `SETUP_TOKEN` | （首次启动必填，或用 `SETUP_TOKEN_FILE`） | 首次初始化用的一次性认领码（至少 16 个字符，绝不写入日志） |
| `SETUP_TOKEN_FILE` | （可选） | 包含一次性认领码的密钥文件路径（优先于 `SETUP_TOKEN`） |
| `DATA_DIR` | `/var/lib/cindy-relay` | 持久化数据目录 |
| `HTTP_HOST` | `0.0.0.0` | 容器内合流网关监听地址 |
| `HTTP_PORT` | `8080` | 容器内合流网关监听端口（非特权端口） |
| `UDP_HOST` | `0.0.0.0` | Agent-Net UDP 监听地址 |
| `UDP_PORT` | `3479`（`docker-compose.yml` 预设 `13479`） | Agent-Net UDP 端口（须与宿主机映射端口一致） |
| `STUN_HOST` | （可选） | 当 UDP 与 HTTPS 域名分离时指定的公网主机名或 IP |
| `TRUSTED_PROXIES` | （默认仅回环，`docker-compose.yml` 预设私网段） | 可信反向 Proxy IP/CIDR 列表（用于解析 `X-Forwarded-For`） |

> TURN（`eturnal`）是独立原生程序，不在本镜像范围内。
