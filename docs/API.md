# API 设计（最小集合）

## 统一返回体
```json
{
    "code": 状态码,
    "message": "English message",
    "data": "ERROR_CODE" || {} || [] || null
}
```

### HTTP 状态码

- 200 正常返回
- 201 创建成功
- 400 请求错误
- 401 登录失效/未认证
- 403 权限不足
- 404 未找到
- 409 冲突（如资源已存在）
- 500 服务器错误

### 错误码

所有错误码详见 [ERROR_CODES.md](./ERROR_CODES.md)

**认证相关错误码示例：**
- `AUTH_MISSING_FIELDS` - 必填字段缺失
- `AUTH_EMAIL_EXISTS` - 邮箱已被注册
- `AUTH_USERNAME_EXISTS` - 用户名已被使用
- `AUTH_INVALID_CREDENTIALS` - 登录凭证错误
- `AUTH_INVALID_TOKEN` - 令牌无效
- `AUTH_TOKEN_REVOKED` - 令牌已被撤销
- `AUTH_TOKEN_EXPIRED` - 令牌已过期

**前端多语言处理：**
前端应根据 `data` 字段中的错误码进行多语言映射，不应直接显示 `message` 字段内容。

## 认证
### GET /api/v1/auth/identity

1.5.0 起，客户端使用 `Authorization: Bearer <access_token>` 核实当前登录身份。成功响应为 HTTP 200，带 `Cache-Control: no-store`。

```json
{
  "code": 200,
  "message": "Identity verified",
  "data": {
    "serviceId": "<service-id>",
    "userId": "<user-id>"
  }
}
```

`serviceId` 来自 SQLite 的 `service_identity` 记录，在内存模式下仅本次进程有效。`userId` 为当前用户的 ID。客户端使用这对标识区分个人配置，房间访问仍按成员权限校验。访问令牌缺失、无效、过期或账号已失效时返回 HTTP 401。独立克隆的处理见[升级说明](../README.md)。

### POST /api/v1/auth/register
注册新用户

**Request Body:**
```json
{
    "username": "string",
    "email": "string",
    "password": "string"
}
```

**Success Response (200):**
```json
{
    "code": 200,
    "message": "Registration successful",
    "data": {
        "user": {
            "id": "uuid",
            "username": "string",
            "email": "string",
            "created_at": "ISO8601"
        },
        "access_token": "string",
        "refresh_token": "string"
    }
}
```

**Error Responses:**
- 400 - Missing fields: `{ "code": 400, "message": "Required fields are missing", "data": "AUTH_MISSING_FIELDS" }`
- 409 - Email exists: `{ "code": 409, "message": "Email already registered", "data": "AUTH_EMAIL_EXISTS" }`
- 409 - Username exists: `{ "code": 409, "message": "Username already taken", "data": "AUTH_USERNAME_EXISTS" }`

### POST /api/v1/auth/login
用户登录，标识为用户名 / User ID。`username` 是正式字段；旧 `{ "email": "<用户名>" }` 请求继续兼容，`email` 在此不表示邮箱登录。两字段同时出现时以 `username` 为准。

**Request Body:**
```json
{
    "username": "string",
    "password": "string"
}
```

**Success Response (200):**
```json
{
    "code": 200,
    "message": "Login successful",
    "data": {
        "access_token": "string",
        "refresh_token": "string"
    }
}
```

**Error Responses:**
- 400 - Missing fields: `{ "code": 400, "message": "Required fields are missing", "data": "AUTH_MISSING_FIELDS" }`
- 401 - Invalid credentials: `{ "code": 401, "message": "Invalid username or password", "data": "AUTH_INVALID_CREDENTIALS" }`

刷新令牌仍使用原有 JWT 客户端格式；数据库只保存 SHA-256 摘要。服务启动监听前自动逐条转换旧明文记录，重复启动不会再次哈希摘要，也不要求客户端重新登录。刷新响应仍只在 `data` 中返回 `access_token`。

### POST /api/v1/auth/refresh
刷新访问令牌

**Request Body:**
```json
{
    "refresh_token": "string"
}
```

**Success Response (200):**
```json
{
    "code": 200,
    "message": "Token refresh successful",
    "data": {
        "access_token": "string"
    }
}
```

**Error Responses:**
- 400 - Missing token: `{ "code": 400, "message": "Refresh token is required", "data": "AUTH_TOKEN_MISSING" }`
- 401 - Invalid token: `{ "code": 401, "message": "Invalid refresh token", "data": "AUTH_INVALID_TOKEN" }`
- 401 - Token revoked: `{ "code": 401, "message": "Refresh token has been revoked", "data": "AUTH_TOKEN_REVOKED" }`
- 401 - Token expired: `{ "code": 401, "message": "Refresh token has expired", "data": "AUTH_TOKEN_EXPIRED" }`

## 用户
- GET /api/v1/users/:id
  Auth: Bearer
  返回用户信息（不含 password_hash）

## 房间
- POST /api/v1/rooms
  Auth: Bearer
  body: { name, is_private, password?, settings? }
  返回: { room }

- GET /api/v1/rooms
  支持分页与按用户过滤

- GET /api/v1/rooms/:id
  返回房间元数据（含权限概览）

- POST /api/v1/rooms/:id/join
  body: { password? }
  处理加入与权限校验

- POST /api/v1/rooms/:id/invite
  权限: 房主或管理员
  body: { email, role }

- PUT /api/v1/rooms/:id/permissions
  权限: 房主/管理员，更新成员权限

- POST /api/v1/rooms/:id/relay-token
  Auth: Bearer
  Returns: short-lived token 用于 WSS（包含 room_id, user_id, exp, signature）

## 房间附件与图片预览（1.4.2）

资产列表和上传响应包含 `originalHash`（原图 SHA-256）、原图宽高以及可用时的 `previewUrl`、预览宽高。JPEG、PNG、WebP 预览使用 WebP 编码，最长边 1600px、质量 82，保持宽高比且不放大；GIF、SVG 和非图像文件不转码。老资产首次请求预览时按需生成，失败时返回原图查看路径。

| 接口 | 权限 | 说明 |
| --- | --- | --- |
| `GET /rooms/:id/assets/:assetId/file` | Bearer + 房间成员 | 返回原始附件字节，图片查看器读取此路由 |
| `GET /rooms/:id/assets/:assetId/preview` | Bearer + 房间成员 | 返回 WebP 预览；其他格式返回 415 |

两个字节接口支持 `ETag` / `If-None-Match`，当前响应使用 `Cache-Control: private, max-age=0, must-revalidate`。房间成员均可查看附件；上传和删除继续遵循既有资产能力及所有者规则。删除资产会同时删除元数据和预览文件。

## 持久化快照（1.4.2）

所有接口使用 Bearer 认证和既有 `{ code, message, data }` 封装。下表省略默认 `/api/v1` 前缀。

| 接口 | 权限 | 成功响应的 data |
| --- | --- | --- |
| `GET /rooms/:id/snapshots` | `can_view` | `{ snapshots: [{ id, name, createdAt, auto }] }`，只含元数据 |
| `POST /rooms/:id/snapshots` | `can_manage_snapshots` | `{ snapshot: { id, name, createdAt, auto, state } }`，HTTP 201 |
| `GET /rooms/:id/snapshots/:snapshotId` | `can_view` | `{ snapshot: { id, name, createdAt, auto, state } }` |
| `DELETE /rooms/:id/snapshots/:snapshotId` | `can_manage_snapshots` | `{ success: true }` |
| `POST /rooms/:id/snapshots/:snapshotId/restore` | `can_manage_snapshots` | `{ success: true, snapshotId }` |

创建请求示例：

```json
{
    "name": "Before review",
    "auto": false,
    "state": {
        "nodes": [{ "id": "node-1", "x": 12, "y": 34, "content": { "kind": "markdown", "data": "# Draft", "metadata": { "custom": true } } }],
        "edges": [{ "id": "edge-1", "sourceId": "node-1", "targetId": "node-1", "label": "Draft" }]
    }
}
```

`name` 必须是非空字符串，`auto` 是布尔值，`state.nodes/edges` 必须是数组，各数组内记录的 `id` 必须是唯一非空字符串。节点、连线及插件内容的其他 JSON 字段原样保存。快照请求 JSON 上限为 10 MB；普通 API 继续使用既有解析上限。

owner/admin 可创建、恢复和删除；editor/viewer 可查看。非成员访问返回 403；未认证返回 401；有效房间内不存在的快照（包括其他房间的快照 ID）返回 404；非法字段或损坏的恢复状态返回 400。无效状态会在更改画布前被拒绝。

快照复用 `room_documents`，名称为 `snapshot:<uuid>`，不增加表。创建及周期维护均遵循 `performance.maintenance.snapshotRetention`（默认每房间保留 5 条；非正值停用数量清理）。列表按时间倒序。详情的 `state` 是 JSON 节点和连线，而不是 Yjs 二进制增量。

恢复接口不接受客户端替换状态：服务端读取所属房间的已保存快照，重新检查权限，在一次 Yjs transaction 中替换 `nodes/edges`，等待 LevelDB 写入完成后响应，并通过现有 WebSocket 通道同步给连接的客户端。实时服务不可用返回 503，持久化错误会向调用方传播。恢复是协作编辑操作；其他客户端之后的新写入仍按 Yjs 规则合并，并不会锁定整个房间。前端不得自行清空重建画布来代替此接口。

## 健康检查
- GET /api/v1/health
  返回 200 OK

## 授权说明
- relay-token 应包含 room_id、user_id、exp 与签名（HMAC 或 JWT）；relay 在 WSS 握手时验证 token。

# Yjs 文档结构与持久化策略

## 命名
- 每个房间对应一个 Y.Doc，实时文档名为房间 UUID 本身；WebSocket 地址为 `<配置路径>/<room_id>?token=<relay_token>`。

## Root 结构
- `doc.getMap('nodes')`：key 为 nodeId，value 为 Y.Map，包含坐标、尺寸、样式、`content` 等节点字段（ID 由 map key 表示）。
- `doc.getMap('edges')`：key 为 edgeId，value 为 Y.Map，包含 `sourceId/targetId`、标签、样式等字段。
- 视口、当前工具等界面状态不在快照的 nodes/edges 之外另行恢复。

## Awareness
- 使用 y-protocols/awareness，在内存中广播，不持久化到 doc。

## 持久化
- production 使用 LevelDB 增量日志；同一文档的增量与计数在一个原子 batch 中串行提交，广播等待对应写入。关闭服务等待待写操作并释放数据库。
- 写入失败会向恢复调用方报错；后续成功写入使用完整 Yjs 状态补齐失败增量的因果依赖，并向客户端广播该检查点，避免“后续返回成功、重启却为空”。
- 周期压缩保留现有活动 Y.Doc；客户端连接时先加载持久化状态，再处理有大小上限的初始化消息队列。
- REST 快照保存在业务 SQLite，与实时 LevelDB 分别备份，升级时保留同一停机时间点的数据集。

## 授权与安全
- relay 必须在 WSS 握手时验证短期 token（来自主后端，包含 room_id、user_id、exp、签名）。
- 强制在生产环境使用 WSS（TLS）。
- 默认 WebSocket 路径为 `/ws`，服务端支持配置中的其他路径；反向代理必须转发该路径及房间 ID 后缀。
- 每次握手按当前成员身份重新授权。成员被移除或能力下降时，该房间中该成员所有已有连接立即失去写入能力并关闭；旧 relay token 不会绕过新的身份检查。viewer 重连后只读，已移除成员被拒绝。

## 实时协作状态与协议

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/rooms/:id/collaboration-state` | Bearer + 房间成员 | 返回 `{ generation, protocolVersion, authorization: { can_view, can_edit, role } }`，客户端在建立 Yjs 写连接前校验本地 IndexedDB 文档代数及当前权限。公开房间的非成员预览不授予此接口访问权。 |

Yjs WebSocket 写连接需要携带 `protocol=1&generation=<协作状态接口返回的代数>` 查询参数；写连接缺少代数或代数过期时拒绝握手（HTTP 409），避免状态预检与握手之间恢复快照的竞态。缺少或不兼容的协作协议仍可读取服务端状态，但服务端会阻止该连接写入。快照恢复会在一次事务中替换节点和连线并递增 `generation`，持久化并广播成功后关闭旧连接；新客户端重连前必须重新查询状态和授权。服务端在发送历史节点前统一把旧 `content.data` 转为独立 `Y.Text`，REST 快照仍以字符串 `content.data` 表示正文。
