<div align="center">

# Constella Server

为 Constella 工作区提供账号认证、房间权限、资源管理、局域网发现与 Yjs 实时协作。

[快速开始](#快速开始) · [Docker](#docker) · [升级与兼容](#升级与兼容) · [API](docs/API.md) · [前端](https://github.com/TiiJeiJ8/Constella) · [English](README-en.md)

</div>

## 版本

本分支对应 [Constella Server 1.5.0](./package.json)。客户端与服务端一起升级后，可按服务和账号区分个人 AI 设置。

## 运行要求

| 运行方式 | 运行环境 |
| --- | --- |
| 独立服务器 | Node.js `22.12.0`、npm `>=9` |
| Docker | 镜像内的 Node.js `22.12.0` |
| 桌面端开发 | 系统 Node.js |
| Windows x64 桌面默认构建 | Electron `45.7.0` 的 `utilityProcess`，使用内置 Node.js，无需另装 |

> [!NOTE]
> 从 `v1.0.0` 开始，已移除 `pkg`/`exe` 打包路径。
> 独立部署时请提供 `dist/`、`config/` 和生产依赖，并在目标机器安装 Node.js。

## 当前能力

- Express API 服务，统一前缀 `/api/v1`
- 健康检查与 discovery 元数据
- 认证能力：注册、登录、refresh token
- 房间能力：创建/列表/详情/加入/邀请/权限更新/删除
- 资源能力：房间内上传、列表、删除
- Yjs WebSocket 协作中继（与主服务同进程）
- 房间 relay token 生成与校验
- 持久化快照列表、创建、读取、删除与服务端恢复同步
- Bonjour/mDNS 局域网发现发布
- 数据维护任务（快照、token、孤立资源清理）

## 服务生命周期

内嵌后端在独立进程中运行。数据库和协作服务初始化完成、HTTP 监听成功后，才向桌面端报告就绪、实际端口和实例标识。首页据此识别同一服务的多个地址。启动失败时可手动重试。

正常关闭时，后端停止接受新连接和运行维护任务，关闭协作连接、完成 Yjs 持久化，停止局域网广播并释放网络和数据库资源。独立服务无需 Electron，也无需父进程。

## 当前数据与持久化

- 业务数据库：`memory` 或 `sqlite`（production 默认 SQLite）
- Yjs 持久化：`leveldb` 或 `memory`

## API 与网络基础

- HTTP 基础地址：`http://<host>:<port>/api/v1`
- 健康检查：`GET /api/v1/health`。构建时将版本写入 `dist/package.json`，独立部署应复制完整的 `dist/` 目录。
- 登录身份：[`GET /api/v1/auth/identity`](./docs/API.md)，携带 Bearer 访问令牌，返回 `serviceId` 和 `userId`。
- Yjs WebSocket 默认路径：`/ws`

## 配置加载规则

服务从 `CONSTELLA_CONFIG_DIR` 指定的目录读取配置；未指定时使用工作目录下的 `config/`。存在 `config/{NODE_ENV}.yaml` 时使用该文件，否则使用 `config/default.yaml`。环境配置是完整配置文件，与 default 文件之间不做合并。

`config/production.yaml` 明确使用 SQLite 和 LevelDB，数据文件相对于服务工作目录保存在 `data/db/constella.db`、`data/yjs/`，上传文件在 `uploads/`。`PORT`、`API_PREFIX`、`CORS_ORIGIN` 和 `LOG_LEVEL` 可通过环境变量设置。CORS 来源使用精确的 origin，可用英文逗号列出多个值，例如 `https://notes.example.com,http://localhost:5173`。Electron `file://` 客户端需要访问独立后端时，可显式添加 `null` 来源。

## JWT 密钥（打包分发场景）

为避免默认密钥导致令牌伪造风险，服务端已不再使用硬编码 JWT 默认值。

JWT 密钥优先级如下：

1. 桌面端由 Electron `safeStorage` 提供的密钥
2. 环境变量 `JWT_SECRET_FILE`
3. 环境变量 `JWT_SECRET`
4. YAML 配置中的 `jwt.secret`
5. 本地开发进程内生成的随机密钥

Windows 下默认写入路径：

- `%APPDATA%/Constella/jwt-key-v1.json`

可通过环境变量 `CONSTELLA_USER_CONFIG_DIR` 自定义本地配置目录。

注意事项：

- Windows 桌面端使用 DPAPI 保护 `jwt-key-v1.json`，旧版本 `config.local.yaml` 中的明文密钥会在首次启动时迁移并清除。
- 生产环境通过 `JWT_SECRET_FILE` 或 `JWT_SECRET` 提供至少 32 个字符的有效值。不安全值、两个来源同时配置或来源缺失都会阻止启动。
- 本地开发服务在进程内生成随机密钥，进程重启后需要重新登录。需要跨重启调试时显式提供 `JWT_SECRET`。
- `your_jwt_secret_key`、`your_jwt_secret_key_change_in_production` 等占位符会被视为不安全并拒绝使用。
- 测试环境（`NODE_ENV=test`）仍允许测试密钥，避免影响自动化测试。

## 快速开始

```bash
cd server
npm ci
npm run dev
```

## 生产运行

```bash
npm ci
npm run build
npm run start:prod
```

执行构建后，也可以从服务目录直接运行，并显式设置生产环境。

```bash
NODE_ENV=production node dist/server.js
```

## Docker

`Dockerfile` 的构建和运行阶段均使用 `node:22.12.0-bookworm-slim`。编译工具留在构建阶段，运行镜像携带生产依赖并使用 `node` 用户启动。Compose 提供一个 `core` 服务。

在 `server/` 中复制 `.env.example` 为 `.env`，填写 `JWT_SECRET` 和 `CORS_ORIGIN`。密钥可通过 `openssl rand -hex 48` 生成。旧 Compose 配置继续支持 `JWT_SECRET`。

需要使用 Docker Secret 时，将密钥写入受保护的宿主机文件，设置 `CONSTELLA_JWT_SECRET_PATH`，然后使用 `docker compose -f docker-compose.yml -f docker-compose.secrets.yml up -d --build` 启动。

`JWT_SECRET_FILE` 和 `JWT_SECRET` 不能同时设置。Docker Secret 文件由宿主机负责保护，容器内只读挂载到 `/run/secrets/constella_jwt`。

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=100 core
```

默认宿主端口为 3000，可在 `.env` 中设置 `PORT`。Compose 健康检查请求容器内的 `/health`，服务就绪后状态变为 healthy。

五个命名卷保存业务 SQLite、Yjs LevelDB、上传文件、日志和本地运行时配置。`docker compose down` 保留命名卷，再次启动时会继续使用；`docker compose down --volumes` 会删除这些数据。升级前应备份数据卷和有效 JWT 密钥。

备份时先用 `docker compose stop core` 停止写入，再复制 SQLite 卷、Yjs 卷、上传文件卷和运行时配置卷。恢复时在停止服务的状态下恢复同一组卷，再启动并检查登录、房间与画布内容。SQLite、LevelDB 和上传文件须以同一停机时间点的一组数据恢复。

Docker Desktop 和 bridge 网络下的 mDNS 广播通常无法直接到达宿主局域网。客户端可手动填写服务器的宿主 IP 与端口，或反向代理的 HTTPS 地址。公网部署需由反向代理提供 HTTPS/WSS，并转发 `/api/v1`、`/ws` 与 `/uploads`。

## 升级与兼容

### 1.5.0 服务身份与个人 AI 设置

首次启动会在 SQLite 中自动创建 `service_identity` 表并保存服务标识，现有房间可直接打开。升级、恢复备份或迁移原服务时保留同一份数据库。`memory` 模式的服务标识随进程重建。客户端在登录后核实服务和账号，无法核实时请先升级服务，再到「设置 → AI 供应商」重新核实身份。

模型目录和文字生成由客户端直连用户选择的供应商，费用按供应商规则计算。Core 负责身份、房间权限和已采纳节点的协作同步。管理员无需在此服务配置模型或 AI Key。Web 端还需要供应商允许浏览器跨域访问。

**从数据库副本另建独立服务**时，副本也会继承原标识。仅在副本上执行以下操作。若来自旧版，先用新版启动副本一次以建表。停止副本服务并备份，确认数据库路径后，在有依赖的服务端源码目录运行 [轮换脚本](./scripts/rotate-service-identity.cjs)。

```bash
node scripts/rotate-service-identity.cjs --database /path/to/clone/constella.db --confirm-new-service
```

重启副本并重新登录，为新服务配置个人连接。原服务升级或搬迁时保留原标识。

### 桌面运行时调整

默认桌面构建不再额外携带 `node.exe`。本次运行时调整不改变 HTTP、WebSocket 或现有存储格式，不需要手动转换数据库。自托管服务和 Docker 仍需满足生产环境的 CORS 和 JWT 配置要求。

升级前停止服务，在同一时间点备份 SQLite、LevelDB、上传文件、配置和有效 JWT 密钥。桌面版沿用用户数据目录中的 `backend/` 与 `jwt-key-v1.json`，旧版 `config.local.yaml` 会在升级时迁移。

### 1.4.2 升级与兼容

- 登录标识是用户名 / User ID，正式请求字段为 `username`。旧 `{ email: "<用户名>", password }` 继续可用；同时提供两字段时以 `username` 为准。注册分别检查用户名与邮箱重复。
- 启动监听前自动逐条将旧刷新令牌明文转换为 SHA-256 摘要，可在中断后重启继续；已转换的摘要不再次哈希。客户端令牌、有效期及刷新响应格式不变。升级前备份业务库和有效密钥；摘要迁移后不要直接回退到只识别明文令牌的旧后端。
- production 业务库默认 SQLite。早期 memory 实例中的内存数据不会凭空迁入新库；升级前确认实际数据目录。桌面应用将可变后端数据保存在用户数据目录的 `backend/`，不写入安装目录；旧安装目录中已有的数据需要停机备份后迁入该位置。
- 快照在 `room_documents` 中持久保存，遵循既有 `snapshotRetention`。列表、详情、创建、删除及服务端恢复见 [API](./docs/API.md)。恢复成功前等待 Yjs 持久化，普通编辑和断线重连仍使用既有协作通道。
- 成员降权或移除立即关闭该成员在房间内的已有实时连接；重连按当前权限授权。
- CI 在 Node 20.19.0 / 22.12.0 执行构建（含类型检查）与 Jest。容器运行时固定为 Node 22.12.0。

## 常用脚本

- `npm run dev`：开发模式，默认使用持久化 SQLite `data/constella-dev.db`
- `npm run dev:sqlite`：显式使用同一持久化 SQLite 配置的兼容命令
- `npm run build`：编译到 `dist/`
- `npm run start`：启动编译产物
- `npm run start:prod`：生产模式启动
- `npm test -- --runInBand`：运行后端回归测试

## 文档

- [API](./docs/API.md)
- [错误码](./docs/ERROR_CODES.md)
- [房间设置](./docs/ROOM_SETTINGS.md)
- [数据库](./docs/DATABASE.md)
- [数据库使用](./docs/DATABASE_USAGE.md)

## License

[Apache License 2.0](./LICENSE)
