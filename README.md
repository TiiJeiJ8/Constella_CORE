# Constella Server

Constella 的后端服务，负责认证、房间与权限、资源管理、局域网发现发布，以及 Yjs 协作中继。

[English](./README-en.md) | [前端](https://github.com/TiiJeiJ8/Constella)

## 版本

- 源码版本：以 [package.json](./package.json) 的 `version` 为准。本文介绍当前分支，不代表已发布版本。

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
- 健康检查：`GET /api/v1/health`
- Yjs WebSocket 默认路径：`/ws`

## 配置加载规则

服务从 `CONSTELLA_CONFIG_DIR` 指定的目录读取配置；未指定时使用工作目录下的 `config/`。存在 `config/{NODE_ENV}.yaml` 时使用该文件，否则使用 `config/default.yaml`。环境配置是完整配置文件，与 default 文件之间不做合并。

`config/production.yaml` 明确使用 SQLite 和 LevelDB，数据文件相对于服务工作目录保存在 `data/db/constella.db`、`data/yjs/`，上传文件在 `uploads/`。`PORT`、`API_PREFIX`、`CORS_ORIGIN` 和 `LOG_LEVEL` 可通过环境变量设置。CORS 来源使用精确的 origin，可用英文逗号列出多个值，例如 `https://notes.example.com,http://localhost:5173`。Electron `file://` 客户端需要访问独立后端时，可显式添加 `null` 来源。

## JWT 密钥（打包分发场景）

为避免默认密钥导致令牌伪造风险，服务端已不再使用硬编码 JWT 默认值。

JWT 密钥优先级如下：

1. 环境变量 `JWT_SECRET`
2. YAML 配置中的 `jwt.secret`
3. 用户本地运行时配置文件 `config.local.yaml`
4. 若以上都不存在或不安全：首次启动自动生成随机密钥并写入用户目录

Windows 下默认写入路径：

- `%APPDATA%/Constella/config.local.yaml`

可通过环境变量 `CONSTELLA_USER_CONFIG_DIR` 自定义本地配置目录。

注意事项：

- 生产环境显式提供的 `JWT_SECRET` 必须是至少 32 个字符的有效值，不安全的值会阻止启动。未显式提供密钥的桌面分发场景仍会生成并保存本地随机密钥。
- 生产环境如果无法写入本地配置且又未提供有效密钥，服务会启动失败。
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

在 `server/` 中复制 `.env.example` 为 `.env`，填写 `JWT_SECRET` 和 `CORS_ORIGIN`。密钥可通过 `openssl rand -hex 32` 生成。`.env.example` 中两个值为空，Compose 会在缺失时提示配置。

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

### 桌面运行时调整

默认桌面构建不再额外携带 `node.exe`。本次运行时调整不改变 HTTP、WebSocket 或现有存储格式，不需要手动转换数据库。自托管服务和 Docker 仍需满足生产环境的 CORS 和 JWT 配置要求。

升级前停止服务，在同一时间点备份 SQLite、LevelDB、上传文件、配置和有效 JWT 密钥。桌面版沿用用户数据目录中的 `backend/` 和 `config.local.yaml`，不要只备份安装目录。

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

MIT
