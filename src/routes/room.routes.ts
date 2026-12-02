import { Router } from 'express';
import multer from 'multer';
import { roomController } from '../controllers/room.controller';
import { assetController } from '../controllers/asset.controller';
import { authenticateToken } from '../middleware/auth';

const router = Router();

// 配置 multer 使用内存存储
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 10 * 1024 * 1024, // 10MB
    },
});

/**
 * POST /api/v1/rooms
 * 创建新房间（需要认证）
 */
router.post('/', authenticateToken, (req, res, next) => roomController.createRoom(req, res, next));

/**
 * GET /api/v1/rooms/all
 * 获取所有房间（公开+私密，需要认证以获取角色信息）
 */
router.get('/all', authenticateToken, (req, res, next) => roomController.getAllRooms(req, res, next));

/**
 * GET /api/v1/rooms
 * 获取房间列表（支持分页与按用户过滤，需要认证以获取角色信息）
 */
router.get('/', authenticateToken, (req, res, next) => roomController.getRooms(req, res, next));

/**
 * GET /api/v1/rooms/:id
 * 获取房间详情（可选认证，认证后可获取用户角色）
 */
/**
 * GET /api/v1/rooms/:id/members
 * Room member list for member management.
 */
router.get('/:id/members', authenticateToken, (req, res, next) => roomController.getRoomMembers(req, res, next));
router.get('/:id/collaboration-state', authenticateToken, (req, res, next) => roomController.getCollaborationState(req, res, next));
router.get('/:id/audit-logs', authenticateToken, (req, res, next) => roomController.getRoomAuditLogs(req, res, next));
router.get('/:id/snapshots', authenticateToken, (req, res, next) => roomController.getRoomSnapshots(req, res, next));
router.post('/:id/snapshots', authenticateToken, (req, res, next) => roomController.createRoomSnapshot(req, res, next));
router.get('/:id/snapshots/:snapshotId', authenticateToken, (req, res, next) => roomController.getRoomSnapshot(req, res, next));
router.post('/:id/snapshots/:snapshotId/restore', authenticateToken, (req, res, next) => roomController.restoreRoomSnapshot(req, res, next));
router.delete('/:id/snapshots/:snapshotId', authenticateToken, (req, res, next) => roomController.deleteRoomSnapshot(req, res, next));
router.get('/:id/todos', authenticateToken, (req, res, next) => roomController.getRoomTodos(req, res, next));
router.post('/:id/todos', authenticateToken, (req, res, next) => roomController.createRoomTodo(req, res, next));
router.patch('/:id/todos/:todoId', authenticateToken, (req, res, next) => roomController.updateRoomTodo(req, res, next));
router.delete('/:id/todos/:todoId', authenticateToken, (req, res, next) => roomController.deleteRoomTodo(req, res, next));
router.patch('/:id/members/:memberId/role', authenticateToken, (req, res, next) => roomController.updateMemberRole(req, res, next));
router.delete('/:id/members/:memberId', authenticateToken, (req, res, next) => roomController.removeMember(req, res, next));
router.post('/:id/members/:memberId/transfer-ownership', authenticateToken, (req, res, next) => roomController.transferOwnership(req, res, next));
router.patch('/:id/settings', authenticateToken, (req, res, next) => roomController.updateRoomSettings(req, res, next));
router.patch('/:id/password', authenticateToken, (req, res, next) => roomController.updateRoomPassword(req, res, next));
router.post('/join-by-invite', authenticateToken, (req, res, next) => roomController.joinByInviteCode(req, res, next));
router.get('/:id/invite-codes/active', authenticateToken, (req, res, next) => roomController.getActiveInviteCode(req, res, next));
router.post('/:id/invite-codes', authenticateToken, (req, res, next) => roomController.createInviteCode(req, res, next));

router.get('/:id', authenticateToken, (req, res, next) => roomController.getRoomById(req, res, next));

/**
 * DELETE /api/v1/rooms/:id
 * 删除房间（需要认证，仅房主可删除）
 */
router.delete('/:id', authenticateToken, (req, res, next) =>
    roomController.deleteRoom(req, res, next)
);

/**
 * POST /api/v1/rooms/:id/join
 * 加入房间（需要认证）
 */
router.post('/:id/join', authenticateToken, (req, res, next) =>
    roomController.joinRoom(req, res, next)
);

/**
 * POST /api/v1/rooms/:id/invite
 * 邀请用户加入房间（需要认证，权限：房主或管理员）
 */
router.post('/:id/invite', authenticateToken, (req, res, next) =>
    roomController.inviteUser(req, res, next)
);

/**
 * PUT /api/v1/rooms/:id/permissions
 * 更新成员权限（需要认证，权限：房主或管理员）
 */
router.put('/:id/permissions', authenticateToken, (req, res, next) =>
    roomController.updatePermissions(req, res, next)
);

/**
 * POST /api/v1/rooms/:id/relay-token
 * 生成 Relay Token 用于 WSS 连接（需要认证）
 */
router.post('/:id/relay-token', authenticateToken, (req, res, next) =>
    roomController.getRelayToken(req, res, next)
);

/**
 * POST /api/v1/rooms/:id/assets
 * 上传资源（需要认证）
 */
router.post('/:id/assets', authenticateToken, upload.single('file'), (req, res, next) =>
    assetController.uploadAsset(req, res, next)
);

/**
 * GET /api/v1/rooms/:id/assets
 * 获取房间资源列表（需要认证）
 */
router.get('/:id/assets', authenticateToken, (req, res, next) =>
    assetController.getAssets(req, res, next)
);

/** Authenticated asset bytes. variant is fixed by the route; the client cannot choose a URL. */
router.get('/:id/assets/:assetId/file', authenticateToken, (req, res, next) =>
    assetController.getAssetImage(req, res, next)
);
router.get('/:id/assets/:assetId/preview', authenticateToken, (req, res, next) => {
    req.params.variant = 'preview';
    assetController.getAssetImage(req, res, next);
});

/**
 * DELETE /api/v1/rooms/:id/assets/:assetId
 * 删除资源（需要认证，仅管理员）
 */
router.delete('/:id/assets/:assetId', authenticateToken, (req, res, next) =>
    assetController.deleteAsset(req, res, next)
);

export default router;
