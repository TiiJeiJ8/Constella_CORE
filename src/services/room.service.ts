import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import path from 'path';
import fs from 'fs/promises';
import { RoomModel } from '../models/room.model';
import { RoomMemberModel } from '../models/roomMember.model';
import { UserModel } from '../models/user.model';
import { RoomRole } from '../types/database';
import { config } from '../config';
import logger from '../config/logger';
import { AppError } from '../utils/appError';
import { ROOM_ERRORS } from '../constants/errorCodes';
import { getYjsWebSocketServer } from '../yjs';
import { RoomAuditLogModel } from '../models/roomAuditLog.model';
import { roomAuditService } from './roomAudit.service';
import { RoomInvitationModel } from '../models/roomInvitation.model';
import { RoomTodoModel } from '../models/roomTodo.model';
import { RoomDocumentModel } from '../models/roomDocument.model';
import { RoomSnapshot, RoomSnapshotState } from '../types/database';
import { isSnapshotState } from '../utils/snapshot';

interface CreateRoomParams {
    name: string;
    description?: string;
    is_private?: boolean;
    password?: string;
    settings?: object;
    owner_id: string;
}

interface JoinRoomParams {
    room_id: string;
    user_id: string;
    password?: string;
    requester_key?: string;
}

interface InviteUserParams {
    room_id: string;
    inviter_id: string;
    email: string;
    role?: RoomRole;
}

interface CreateInviteCodeParams {
    room_id: string;
    inviter_id: string;
    role?: RoomRole;
}

interface GetActiveInviteCodeParams {
    room_id: string;
    requester_id: string;
}

interface JoinByInviteCodeParams {
    token: string;
    user_id: string;
}

interface UpdatePermissionsParams {
    room_id: string;
    requester_id: string;
    member_id: string;
    new_role: RoomRole;
}

interface RemoveMemberParams {
    room_id: string;
    requester_id: string;
    member_id: string;
}

interface TransferOwnershipParams {
    room_id: string;
    requester_id: string;
    member_id: string;
}

interface UpdateRoomSettingsParams {
    room_id: string;
    requester_id: string;
    name?: string;
    description?: string;
    is_private?: boolean;
    settings?: Record<string, any>;
}

interface UpdateRoomPasswordParams {
    room_id: string;
    requester_id: string;
    current_password?: string;
    new_password?: string;
    is_private?: boolean;
}

interface RoomSettingsRecord {
    permissions?: Record<string, any>;
    appearance?: Record<string, any>;
    canvas?: Record<string, any>;
    collaboration?: Record<string, any>;
    [key: string]: any;
}

interface RelayTokenPayload {
    room_id: string;
    user_id: string;
    role?: RoomRole;
    can_write?: boolean;
}

interface RoomCapabilities {
    can_view: boolean;
    can_edit: boolean;
    can_manage_members: boolean;
    can_manage_room: boolean;
    can_upload_assets: boolean;
    can_manage_snapshots: boolean;
    can_delete_room: boolean;
}

export class RoomService {
    private readonly maxPasswordAttempts = 5;
    private readonly passwordAttemptWindowMs = 10 * 60 * 1000;
    private readonly passwordBlockDurationMs = 15 * 60 * 1000;
    private readonly inviteCodeExpiresInMs = 7 * 24 * 60 * 60 * 1000;
    private readonly passwordAttemptTracker = new Map<string, {
        count: number;
        firstAttemptAt: number;
        blockedUntil: number;
    }>();

    private generateInviteCode(length = 10): string {
        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';

        for (let i = 0; i < length; i += 1) {
            const index = Math.floor(Math.random() * alphabet.length);
            code += alphabet[index];
        }

        return code;
    }

    private getPasswordAttemptKey(roomId: string, requesterKey?: string): string {
        return `${roomId}:${requesterKey?.trim() || 'unknown'}`;
    }

    private assertPasswordAttemptAllowed(roomId: string, requesterKey?: string): void {
        const key = this.getPasswordAttemptKey(roomId, requesterKey);
        const now = Date.now();
        const record = this.passwordAttemptTracker.get(key);

        if (!record) {
            return;
        }

        if (record.blockedUntil > now) {
            throw new AppError('Too many password attempts. Please try again later', 429);
        }

        if (record.firstAttemptAt + this.passwordAttemptWindowMs <= now) {
            this.passwordAttemptTracker.delete(key);
        }
    }

    private recordPasswordAttemptFailure(roomId: string, requesterKey?: string): void {
        const key = this.getPasswordAttemptKey(roomId, requesterKey);
        const now = Date.now();
        const existing = this.passwordAttemptTracker.get(key);

        if (!existing || existing.firstAttemptAt + this.passwordAttemptWindowMs <= now) {
            this.passwordAttemptTracker.set(key, {
                count: 1,
                firstAttemptAt: now,
                blockedUntil: 0,
            });
            return;
        }

        const nextCount = existing.count + 1;
        this.passwordAttemptTracker.set(key, {
            count: nextCount,
            firstAttemptAt: existing.firstAttemptAt,
            blockedUntil: nextCount >= this.maxPasswordAttempts ? now + this.passwordBlockDurationMs : 0,
        });
    }

    private clearPasswordAttemptFailures(roomId: string, requesterKey?: string): void {
        this.passwordAttemptTracker.delete(this.getPasswordAttemptKey(roomId, requesterKey));
    }

    private mergeRoomSettings(base: RoomSettingsRecord | null | undefined, patch: RoomSettingsRecord | null | undefined) {
        const source = base && typeof base === 'object' ? base : {};
        const nextPatch = patch && typeof patch === 'object' ? patch : {};
        const merged: Record<string, any> = { ...source };

        Object.entries(nextPatch).forEach(([sectionKey, sectionValue]) => {
            if (sectionValue && typeof sectionValue === 'object' && !Array.isArray(sectionValue)) {
                merged[sectionKey] = {
                    ...(source[sectionKey] && typeof source[sectionKey] === 'object' ? source[sectionKey] : {}),
                    ...sectionValue,
                };
            } else {
                merged[sectionKey] = sectionValue;
            }
        });

        return merged;
    }

    private splitRoomIconGraphemes(value: string): string[] {
        if (typeof Intl !== 'undefined' && typeof Intl.Segmenter !== 'undefined') {
            const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
            return Array.from(segmenter.segment(value), segment => segment.segment);
        }

        return Array.from(value);
    }

    private isEmojiLike(segment: string): boolean {
        return /\p{Extended_Pictographic}/u.test(segment);
    }

    private isCjkLike(segment: string): boolean {
        return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(segment);
    }

    private getRoomIconWeight(segment: string): number {
        if (this.isEmojiLike(segment)) {
            return 4;
        }

        if (this.isCjkLike(segment)) {
            return 2;
        }

        return 1;
    }

    private normalizeRoomIcon(icon: unknown): string | null {
        if (typeof icon !== 'string') {
            return null;
        }

        const trimmed = icon.trim();
        if (!trimmed) {
            return null;
        }

        const normalized: string[] = [];
        let usedWeight = 0;

        for (const segment of this.splitRoomIconGraphemes(trimmed)) {
            const segmentWeight = this.getRoomIconWeight(segment);
            if (usedWeight + segmentWeight > 4) {
                break;
            }

            normalized.push(segment);
            usedWeight += segmentWeight;
        }

        return normalized.length ? normalized.join('') : null;
    }

    private getDefaultJoinRole(room: { settings?: any | null }): RoomRole {
        const configuredRole = room?.settings?.permissions?.defaultRole;
        return this.normalizeRole(configuredRole) || RoomRole.EDITOR;
    }

    private canPreviewPrivateRoom(room: { is_private: boolean; settings?: any | null }, role: RoomRole | null): boolean {
        if (!room.is_private) {
            return true;
        }

        if (role) {
            return true;
        }

        return room?.settings?.permissions?.showPrivateInList === true;
    }

    private normalizeRole(role: RoomRole | string | null | undefined): RoomRole | null {
        if (!role) {
            return null;
        }

        if (role === RoomRole.MEMBER || role === 'member') {
            return RoomRole.EDITOR;
        }

        if (role === RoomRole.OWNER || role === RoomRole.ADMIN || role === RoomRole.EDITOR || role === RoomRole.VIEWER) {
            return role;
        }

        return null;
    }

    private buildCapabilities(role: RoomRole | string | null): RoomCapabilities {
        const normalizedRole = this.normalizeRole(role);
        const canView = normalizedRole !== null;
        const canEdit = normalizedRole === RoomRole.OWNER || normalizedRole === RoomRole.ADMIN || normalizedRole === RoomRole.EDITOR;

        return {
            can_view: canView,
            can_edit: canEdit,
            can_manage_members: normalizedRole === RoomRole.OWNER || normalizedRole === RoomRole.ADMIN,
            can_manage_room: normalizedRole === RoomRole.OWNER || normalizedRole === RoomRole.ADMIN,
            can_upload_assets: canEdit,
            can_manage_snapshots: normalizedRole === RoomRole.OWNER || normalizedRole === RoomRole.ADMIN,
            can_delete_room: normalizedRole === RoomRole.OWNER,
        };
    }

    private async getUserRole(roomId: string, userId?: string): Promise<RoomRole | null> {
        if (!userId) {
            return null;
        }

        const membership = await RoomMemberModel.findByRoomAndUser(roomId, userId);
        return this.normalizeRole(membership?.role || null);
    }

    private getJoinPreview(room: { id: string; name: string; description?: string | null; is_private: boolean; settings?: unknown; owner_id: string; created_at: Date; updated_at: Date }, memberCount: number, userRole: RoomRole | null) {
        return {
            id: room.id,
            name: room.name,
            description: room.description || '',
            is_private: room.is_private,
            settings: room.settings || {},
            owner_id: room.owner_id,
            created_at: room.created_at,
            updated_at: room.updated_at,
            member_count: memberCount,
            user_role: userRole,
            capabilities: this.buildCapabilities(userRole),
            access_scope: userRole ? 'member' : 'preview',
            join_mode: 'direct',
        };
    }

    //TODO 可以考虑引入更全面的密码强度验证库
    private validateRoomPasswordStrength(password: string): void {
        const normalizedPassword = password.trim();

        if (normalizedPassword.length < 6) {
            throw new AppError('Password must be at least 6 characters long', 400);
        }
        // if (!/[a-z]/.test(normalizedPassword)) {
        //     throw new AppError('Password must contain at least one lowercase letter', 400);
        // }
        // if (!/[A-Z]/.test(normalizedPassword)) {
        //     throw new AppError('Password must contain at least one uppercase letter', 400);
        // }
        // if (!/[0-9]/.test(normalizedPassword)) {
        //     throw new AppError('Password must contain at least one number', 400);
        // }
        // if (!/[^A-Za-z0-9]/.test(normalizedPassword)) {
        //     throw new AppError('Password must contain at least one special character', 400);
        // }
    }

    async createRoom(params: CreateRoomParams) {
        try {
            let hashedPassword = null;
            if (params.is_private) {
                if (!params.password || !params.password.trim()) {
                    throw new AppError('Password is required for private rooms', 400);
                }

                this.validateRoomPasswordStrength(params.password);
                hashedPassword = await bcrypt.hash(params.password.trim(), 10);
            }

            const room = await RoomModel.create({
                name: params.name,
                description: params.description,
                is_private: params.is_private || false,
                password: hashedPassword,
                settings: this.mergeRoomSettings({
                    permissions: {
                        defaultRole: RoomRole.EDITOR,
                        showPrivateInList: false,
                    },
                }, params.settings as RoomSettingsRecord | null | undefined),
                owner_id: params.owner_id,
            });

            await RoomMemberModel.create({
                room_id: room.id,
                user_id: params.owner_id,
                role: RoomRole.OWNER,
            });

            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { password, ...roomWithoutPassword } = room;

            return {
                room: roomWithoutPassword,
                user_role: RoomRole.OWNER,
                capabilities: this.buildCapabilities(RoomRole.OWNER),
            };
        } catch (error) {
            logger.error('Error creating room:', error);
            throw error;
        }
    }

    async getRooms(filterUserId?: string, currentUserId?: string, limit = 50, offset = 0) {
        try {
            let rooms;

            if (filterUserId) {
                const members = await RoomMemberModel.findByUserId(filterUserId);
                const roomIds = members.map((m) => m.room_id);

                if (roomIds.length === 0) {
                    return { rooms: [], total: 0 };
                }

                rooms = await Promise.all(roomIds.map((id) => RoomModel.findById(id)));
                rooms = rooms.filter((r) => r !== null);
            } else {
                rooms = await RoomModel.findAllRooms(limit, offset);
            }

            const enrichedRooms = await Promise.all(
                rooms.map(async (room) => {
                    if (!room) return null;

                    const owner = await UserModel.findById(room.owner_id);
                    const members = await RoomMemberModel.findByRoomId(room.id);
                    const userRole = currentUserId
                        ? this.normalizeRole(members.find((m) => m.user_id === currentUserId)?.role || null)
                        : null;
                    if (!this.canPreviewPrivateRoom(room, userRole)) {
                        return null;
                    }

                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    const { password, ...roomData } = room;

                    return {
                        ...roomData,
                        owner: owner
                            ? {
                                id: owner.id,
                                username: owner.username,
                                email: owner.email,
                            }
                            : null,
                        member_count: members.length,
                        user_role: userRole,
                        capabilities: this.buildCapabilities(userRole),
                        access_scope: userRole ? 'member' : 'preview',
                        join_mode: 'direct',
                    };
                })
            );

            const validRooms = enrichedRooms.filter((r) => r !== null);

            return {
                rooms: validRooms,
                total: validRooms.length,
            };
        } catch (error) {
            logger.error('Error getting rooms:', error);
            throw error;
        }
    }

    async getAllRooms(currentUserId?: string, limit = 50, offset = 0) {
        try {
            const rooms = await RoomModel.findAllRooms(limit, offset);

            const enrichedRooms = await Promise.all(
                rooms.map(async (room) => {
                    if (!room) return null;

                    const userRole = await this.getUserRole(room.id, currentUserId);
                    if (!this.canPreviewPrivateRoom(room, userRole)) {
                        return null;
                    }

                    const owner = await UserModel.findById(room.owner_id);
                    const members = await RoomMemberModel.findByRoomId(room.id);

                    // eslint-disable-next-line @typescript-eslint/no-unused-vars
                    const { password, ...roomData } = room;

                    return {
                        ...roomData,
                        owner: owner
                            ? {
                                id: owner.id,
                                username: owner.username,
                                email: owner.email,
                            }
                            : null,
                        member_count: members.length,
                        user_role: userRole,
                        capabilities: this.buildCapabilities(userRole),
                        access_scope: userRole ? 'member' : 'preview',
                        join_mode: 'direct',
                    };
                })
            );

            const validRooms = enrichedRooms.filter((r) => r !== null);

            return {
                rooms: validRooms,
                total: validRooms.length,
            };
        } catch (error) {
            logger.error('Error getting all rooms:', error);
            throw error;
        }
    }

    async getRoomById(roomId: string, userId?: string) {
        try {
            const room = await RoomModel.findById(roomId);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const userRole = await this.getUserRole(roomId, userId);
            if (!this.canPreviewPrivateRoom(room, userRole)) {
                throw new AppError('Access denied', 403, ROOM_ERRORS.ACCESS_DENIED);
            }

            const members = await RoomMemberModel.findByRoomId(roomId);
            const memberCount = members.length;

            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { password, ...roomWithoutPassword } = room;

            if (!userRole) {
                return {
                    room: this.getJoinPreview(roomWithoutPassword, memberCount, null),
                    members: memberCount,
                    user_role: null,
                    capabilities: this.buildCapabilities(null),
                    access_scope: 'preview',
                };
            }

            return {
                room: roomWithoutPassword,
                members: memberCount,
                user_role: userRole,
                capabilities: this.buildCapabilities(userRole),
                access_scope: 'member',
            };
        } catch (error) {
            logger.error('Error getting room by id:', error);
            throw error;
        }
    }

    async getRoomMembers(roomId: string, requesterId?: string) {
        try {
            const requesterRole = await this.getUserRole(roomId, requesterId);
            if (!requesterRole) {
                throw new AppError('Access denied', 403, ROOM_ERRORS.ACCESS_DENIED);
            }

            const members = await RoomMemberModel.findByRoomId(roomId);
            const detailedMembers = await RoomMemberModel.findDetailedByRoomId(roomId);
            const detailedByMemberId = new Map(detailedMembers.map((member) => [member.id, member]));

            const enrichedMembers = await Promise.all(
                members.map(async (member) => {
                    const detailedMember = detailedByMemberId.get(member.id);
                    const fallbackUser = detailedMember?.username ? null : await UserModel.findById(member.user_id);
                    const username = detailedMember?.username || fallbackUser?.username || '';
                    const email = detailedMember?.email || fallbackUser?.email || '';

                    return {
                        id: member.id,
                        room_id: member.room_id,
                        user_id: member.user_id,
                        role: this.normalizeRole(member.role) || RoomRole.EDITOR,
                        joined_at: member.joined_at,
                        user: username || email
                            ? {
                                id: member.user_id,
                                username: username || member.user_id,
                                email: email || undefined,
                            }
                            : null,
                    };
                })
            );

            return {
                members: enrichedMembers,
                total: enrichedMembers.length,
                requester_role: requesterRole,
                capabilities: this.buildCapabilities(requesterRole),
            };
        } catch (error) {
            logger.error('Error getting room members:', error);
            throw error;
        }
    }

    async getRoomAuditLogs(roomId: string, requesterId?: string, limit = 100, offset = 0) {
        try {
            const requesterRole = await this.getUserRole(roomId, requesterId);
            if (!requesterRole) {
                throw new AppError('Access denied', 403);
            }

            const logs = await RoomAuditLogModel.findByRoomId(roomId, limit, offset);

            return {
                logs,
                total: logs.length,
                requester_role: requesterRole,
                capabilities: this.buildCapabilities(requesterRole),
            };
        } catch (error) {
            logger.error('Error getting room audit logs:', error);
            throw error;
        }
    }

    async joinRoom(params: JoinRoomParams) {
        try {
            const { room_id, user_id, password, requester_key } = params;

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const existingMember = await RoomMemberModel.findByRoomAndUser(room_id, user_id);
            if (existingMember) {
                throw new AppError('User is already a member of this room', 409, ROOM_ERRORS.ALREADY_JOINED);
            }

            if (room.is_private && room.password) {
                if (!password) {
                    throw new AppError('Password required for private room', 400, ROOM_ERRORS.INVALID_PASSWORD);
                }

                this.assertPasswordAttemptAllowed(room_id, requester_key);
                const isPasswordValid = await bcrypt.compare(password, room.password);
                if (!isPasswordValid) {
                    this.recordPasswordAttemptFailure(room_id, requester_key);
                    await roomAuditService.record({
                        room_id,
                        actor_user_id: user_id,
                        action: 'room_join_password_failed',
                        metadata: {
                            requester_key: requester_key || null,
                        },
                    });
                    throw new AppError('Invalid room password', 401, ROOM_ERRORS.INVALID_PASSWORD);
                }
                this.clearPasswordAttemptFailures(room_id, requester_key);
            }

            const defaultJoinRole = this.getDefaultJoinRole(room);
            const member = await RoomMemberModel.create({
                room_id,
                user_id,
                role: defaultJoinRole,
            });

            const normalizedRole = this.normalizeRole(member.role) || defaultJoinRole;

            await roomAuditService.record({
                room_id,
                actor_user_id: user_id,
                target_user_id: user_id,
                action: 'room_joined',
                metadata: {
                    role: normalizedRole,
                },
            });

            return {
                member: {
                    ...member,
                    role: normalizedRole,
                },
                user_role: normalizedRole,
                capabilities: this.buildCapabilities(normalizedRole),
            };
        } catch (error) {
            logger.error('Error joining room:', error);
            throw error;
        }
    }

    async updateRoomPassword(params: UpdateRoomPasswordParams) {
        try {
            const { room_id, requester_id, current_password, new_password, is_private } = params;

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            const requesterRole = this.normalizeRole(requesterMember?.role);
            if (requesterRole !== RoomRole.OWNER) {
                throw new AppError('Only the owner can update room password', 403);
            }

            const trimmedNewPassword = typeof new_password === 'string' ? new_password.trim() : '';
            const nextIsPrivate = typeof is_private === 'boolean' ? is_private : room.is_private;

            if (room.is_private && room.password) {
                if (!current_password) {
                    throw new AppError('Current password is required', 400);
                }

                const currentPasswordValid = await bcrypt.compare(current_password, room.password);
                if (!currentPasswordValid) {
                    throw new AppError('Current password is incorrect', 401);
                }
            }

            if (nextIsPrivate && !trimmedNewPassword && !room.is_private) {
                throw new AppError('New password is required when making room private', 400);
            }

            if (nextIsPrivate && !trimmedNewPassword && room.is_private) {
                throw new AppError('New password is required when updating a private room password', 400);
            }

            if (!nextIsPrivate && !room.is_private) {
                throw new AppError('Room is already public', 400);
            }

            if (nextIsPrivate && trimmedNewPassword) {
                this.validateRoomPasswordStrength(trimmedNewPassword);
            }

            const updates: Record<string, any> = {
                is_private: nextIsPrivate,
                password: nextIsPrivate ? await bcrypt.hash(trimmedNewPassword, 10) : null,
            };

            const updatedRoom = await RoomModel.update(room_id, updates);
            if (!updatedRoom) {
                throw new AppError('Failed to update room password', 500);
            }

            await roomAuditService.record({
                room_id,
                actor_user_id: requester_id,
                action: 'room_password_updated',
                metadata: {
                    is_private: nextIsPrivate,
                    previous_is_private: room.is_private,
                },
            });

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_settings_updated',
                roomId: room_id,
                targetUserId: requester_id,
                memberId: requesterMember?.id || requester_id,
                actorUserId: requester_id,
            });

            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { password: _password, ...roomWithoutPassword } = updatedRoom;

            return {
                room: roomWithoutPassword,
                user_role: requesterRole,
                capabilities: this.buildCapabilities(requesterRole),
            };
        } catch (error) {
            logger.error('Error updating room password:', error);
            throw error;
        }
    }

    async inviteUser(params: InviteUserParams) {
        try {
            const { room_id, inviter_id, email, role } = params;

            const inviterMember = await RoomMemberModel.findByRoomAndUser(room_id, inviter_id);
            if (!inviterMember) {
                throw new AppError('Inviter is not a member of this room', 403);
            }

            if (inviterMember.role !== RoomRole.OWNER && inviterMember.role !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can invite users', 403);
            }

            const invitedUser = await UserModel.findByEmail(email);
            if (!invitedUser) {
                throw new AppError('User not found', 404);
            }

            const existingMember = await RoomMemberModel.findByRoomAndUser(room_id, invitedUser.id);
            if (existingMember) {
                throw new AppError('User is already a member of this room', 409);
            }

            const member = await RoomMemberModel.create({
                room_id,
                user_id: invitedUser.id,
                role: this.normalizeRole(role || RoomRole.EDITOR) || RoomRole.EDITOR,
            });

            await roomAuditService.record({
                room_id,
                actor_user_id: inviter_id,
                target_user_id: invitedUser.id,
                action: 'room_member_invited',
                metadata: {
                    role: this.normalizeRole(member.role) || RoomRole.EDITOR,
                    invitee_email: email,
                },
            });

            return {
                member: {
                    ...member,
                    role: this.normalizeRole(member.role) || RoomRole.EDITOR,
                }
            };
        } catch (error) {
            logger.error('Error inviting user:', error);
            throw error;
        }
    }

    async createInviteCode(params: CreateInviteCodeParams) {
        try {
            const { room_id, inviter_id, role } = params;

            const inviterMember = await RoomMemberModel.findByRoomAndUser(room_id, inviter_id);
            if (!inviterMember) {
                throw new AppError('Inviter is not a member of this room', 403);
            }

            const inviterRole = this.normalizeRole(inviterMember.role);
            if (inviterRole !== RoomRole.OWNER && inviterRole !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can create invite codes', 403);
            }

            const normalizedRole = this.normalizeRole(role || RoomRole.EDITOR);
            if (normalizedRole !== RoomRole.EDITOR && normalizedRole !== RoomRole.VIEWER) {
                throw new AppError('Invite code role must be editor or viewer', 400);
            }

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const invite = await RoomInvitationModel.create({
                room_id,
                inviter_id,
                invitee_email: '',
                role: normalizedRole,
                token: this.generateInviteCode(),
                expires_at: new Date(Date.now() + this.inviteCodeExpiresInMs),
            });

            await roomAuditService.record({
                room_id,
                actor_user_id: inviter_id,
                action: 'room_invite_code_created',
                metadata: {
                    role: normalizedRole,
                    expires_at: invite.expires_at,
                    is_private: room.is_private,
                },
            });

            return {
                invite_code: invite.token,
                role: normalizedRole,
                expires_at: invite.expires_at,
            };
        } catch (error) {
            logger.error('Error creating invite code:', error);
            throw error;
        }
    }

    async getActiveInviteCode(params: GetActiveInviteCodeParams) {
        try {
            const { room_id, requester_id } = params;

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            if (!requesterMember) {
                throw new AppError('Requester is not a member of this room', 403);
            }

            const requesterRole = this.normalizeRole(requesterMember.role);
            if (requesterRole !== RoomRole.OWNER && requesterRole !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can view invite codes', 403);
            }

            const invite = await RoomInvitationModel.findLatestActiveCodeByRoom(room_id);
            if (!invite) {
                return {
                    invite_code: '',
                    role: null,
                    expires_at: null,
                };
            }

            return {
                invite_code: invite.token,
                role: this.normalizeRole(invite.role) || RoomRole.EDITOR,
                expires_at: invite.expires_at,
            };
        } catch (error) {
            logger.error('Error getting active invite code:', error);
            throw error;
        }
    }

    async joinRoomByInviteCode(params: JoinByInviteCodeParams) {
        try {
            const { token, user_id } = params;
            const normalizedToken = token.trim().toUpperCase();
            if (!normalizedToken) {
                throw new AppError('Invite code is required', 400);
            }

            const invitation = await RoomInvitationModel.findByToken(normalizedToken);
            if (!invitation) {
                throw new AppError('Invite code is invalid', 404);
            }

            const isRoomInviteCode = !invitation.invitee_email;

            if (invitation.accepted) {
                throw new AppError('Invite code has already been used', 409);
            }

            if (new Date(invitation.expires_at).getTime() <= Date.now()) {
                throw new AppError('Invite code has expired', 410);
            }

            const room = await RoomModel.findById(invitation.room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { password: existingRoomPassword, ...roomWithoutPassword } = room;

            const existingMember = await RoomMemberModel.findByRoomAndUser(room.id, user_id);
            if (existingMember) {
                return {
                    room: roomWithoutPassword,
                    member: {
                        ...existingMember,
                        role: this.normalizeRole(existingMember.role) || RoomRole.EDITOR,
                    },
                    user_role: this.normalizeRole(existingMember.role) || RoomRole.EDITOR,
                    capabilities: this.buildCapabilities(existingMember.role),
                };
            }

            const role = this.normalizeRole(invitation.role) || RoomRole.EDITOR;
            const member = await RoomMemberModel.create({
                room_id: room.id,
                user_id,
                role,
            });

            if (!isRoomInviteCode) {
                await RoomInvitationModel.markAccepted(invitation.id);
            }

            await roomAuditService.record({
                room_id: room.id,
                actor_user_id: invitation.inviter_id,
                target_user_id: user_id,
                action: 'room_joined_by_invite',
                metadata: {
                    role,
                    invite_code: normalizedToken,
                },
            });

            return {
                room: roomWithoutPassword,
                member: {
                    ...member,
                    role,
                },
                user_role: role,
                capabilities: this.buildCapabilities(role),
            };
        } catch (error) {
            logger.error('Error joining room by invite code:', error);
            throw error;
        }
    }

    async updatePermissions(params: UpdatePermissionsParams) {
        return this.updateMemberRole(params);
    }

    async updateMemberRole(params: UpdatePermissionsParams) {
        try {
            const { room_id, requester_id, member_id, new_role } = params;

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            if (!requesterMember) {
                throw new AppError('Requester is not a member of this room', 403);
            }

            const requesterRole = this.normalizeRole(requesterMember.role);
            if (requesterRole !== RoomRole.OWNER && requesterRole !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can update permissions', 403);
            }

            const targetMember = await RoomMemberModel.findById(member_id);
            if (!targetMember || targetMember.room_id !== room_id) {
                throw new AppError('Member not found in this room', 404);
            }

            const targetRole = this.normalizeRole(targetMember.role);
            const nextRole = this.normalizeRole(new_role);

            if (!nextRole) {
                throw new AppError('Invalid role', 400);
            }

            if (targetRole === RoomRole.OWNER || nextRole === RoomRole.OWNER) {
                throw new AppError('Owner role can only be changed via ownership transfer', 403);
            }

            if (requesterRole === RoomRole.ADMIN) {
                if (targetRole === RoomRole.ADMIN || nextRole === RoomRole.ADMIN) {
                    throw new AppError('Admins can only manage editors and viewers', 403);
                }
            }

            const updatedMember = await RoomMemberModel.updateRole(member_id, nextRole);

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_permissions_updated',
                roomId: room_id,
                targetUserId: targetMember.user_id,
                memberId: member_id,
                role: nextRole,
                actorUserId: requester_id,
            });

            const previousCapabilities = this.buildCapabilities(targetRole);
            const nextCapabilities = this.buildCapabilities(nextRole);
            const lostCapability = Object.keys(previousCapabilities).some((key) => (
                previousCapabilities[key as keyof typeof previousCapabilities] &&
                !nextCapabilities[key as keyof typeof nextCapabilities]
            ));
            if (lostCapability) {
                getYjsWebSocketServer()?.closeUserConnections(room_id, targetMember.user_id, 'Room permissions changed');
            }

            await roomAuditService.record({
                room_id,
                actor_user_id: requester_id,
                target_user_id: targetMember.user_id,
                action: 'room_member_role_updated',
                metadata: {
                    member_id,
                    previous_role: targetRole,
                    new_role: nextRole,
                },
            });

            return {
                member: updatedMember
                    ? {
                        ...updatedMember,
                        role: this.normalizeRole(updatedMember.role) || nextRole,
                    }
                    : updatedMember
            };
        } catch (error) {
            logger.error('Error updating member role:', error);
            throw error;
        }
    }

    async removeMember(params: RemoveMemberParams) {
        try {
            const { room_id, requester_id, member_id } = params;

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            if (!requesterMember) {
                throw new AppError('Requester is not a member of this room', 403);
            }

            const requesterRole = this.normalizeRole(requesterMember.role);
            if (requesterRole !== RoomRole.OWNER && requesterRole !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can remove members', 403);
            }

            const targetMember = await RoomMemberModel.findById(member_id);
            if (!targetMember || targetMember.room_id !== room_id) {
                throw new AppError('Member not found in this room', 404);
            }

            const targetRole = this.normalizeRole(targetMember.role);

            if (targetRole === RoomRole.OWNER) {
                throw new AppError('Owner can only be changed via ownership transfer', 403);
            }

            if (requesterRole === RoomRole.ADMIN && targetRole === RoomRole.ADMIN) {
                throw new AppError('Admins cannot remove other admins', 403);
            }

            const removed = await RoomMemberModel.delete(member_id);
            if (!removed) {
                throw new AppError('Failed to remove member', 500);
            }

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_members_updated',
                roomId: room_id,
                targetUserId: targetMember.user_id,
                memberId: member_id,
                actorUserId: requester_id,
            });
            getYjsWebSocketServer()?.closeUserConnections(room_id, targetMember.user_id, 'Room membership removed');

            await roomAuditService.record({
                room_id,
                actor_user_id: requester_id,
                target_user_id: targetMember.user_id,
                action: 'room_member_removed',
                metadata: {
                    member_id,
                    removed_role: targetRole,
                },
            });

            return {
                removed: true,
                member_id: member_id,
                user_id: targetMember.user_id,
            };
        } catch (error) {
            logger.error('Error removing member:', error);
            throw error;
        }
    }

    async transferOwnership(params: TransferOwnershipParams) {
        try {
            const { room_id, requester_id, member_id } = params;

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            if (!requesterMember || this.normalizeRole(requesterMember.role) !== RoomRole.OWNER) {
                throw new AppError('Only the owner can transfer ownership', 403);
            }

            const targetMember = await RoomMemberModel.findById(member_id);
            if (!targetMember || targetMember.room_id !== room_id) {
                throw new AppError('Member not found in this room', 404);
            }

            if (targetMember.user_id === requester_id) {
                throw new AppError('Cannot transfer ownership to yourself', 400);
            }

            const targetRole = this.normalizeRole(targetMember.role);
            if (!targetRole) {
                throw new AppError('Target member role is invalid', 400);
            }

            const updatedRequester = await RoomMemberModel.updateRole(requesterMember.id, RoomRole.ADMIN);
            getYjsWebSocketServer()?.closeUserConnections(room_id, requester_id, 'Room ownership changed');
            const updatedTarget = await RoomMemberModel.updateRole(member_id, RoomRole.OWNER);
            await RoomModel.update(room_id, { owner_id: targetMember.user_id });

            await roomAuditService.record({
                room_id,
                actor_user_id: requester_id,
                target_user_id: targetMember.user_id,
                action: 'room_ownership_transferred',
                metadata: {
                    previous_owner_user_id: requester_id,
                    new_owner_user_id: targetMember.user_id,
                    member_id,
                },
            });

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_permissions_updated',
                roomId: room_id,
                targetUserId: requester_id,
                memberId: requesterMember.id,
                role: RoomRole.ADMIN,
                actorUserId: requester_id,
            });

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_permissions_updated',
                roomId: room_id,
                targetUserId: targetMember.user_id,
                memberId: member_id,
                role: RoomRole.OWNER,
                actorUserId: requester_id,
            });

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_ownership_transferred',
                roomId: room_id,
                targetUserId: targetMember.user_id,
                memberId: member_id,
                role: RoomRole.OWNER,
                actorUserId: requester_id,
            });

            return {
                previous_owner: updatedRequester
                    ? { ...updatedRequester, role: this.normalizeRole(updatedRequester.role) || RoomRole.ADMIN }
                    : null,
                new_owner: updatedTarget
                    ? { ...updatedTarget, role: this.normalizeRole(updatedTarget.role) || RoomRole.OWNER }
                    : null,
            };
        } catch (error) {
            logger.error('Error transferring ownership:', error);
            throw error;
        }
    }

    async updateRoomSettings(params: UpdateRoomSettingsParams) {
        try {
            const { room_id, requester_id, name, description, is_private, settings } = params;

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            const requesterMember = await RoomMemberModel.findByRoomAndUser(room_id, requester_id);
            const requesterRole = this.normalizeRole(requesterMember?.role);
            if (requesterRole !== RoomRole.OWNER && requesterRole !== RoomRole.ADMIN) {
                throw new AppError('Only owners and admins can update room settings', 403);
            }

            const patch: RoomSettingsRecord = settings && typeof settings === 'object' ? settings : {};
            const touchesSecuritySettings = typeof is_private === 'boolean' ||
                Boolean(patch.permissions && typeof patch.permissions === 'object');

            if (touchesSecuritySettings && requesterRole !== RoomRole.OWNER) {
                throw new AppError('Only the owner can update security settings', 403);
            }

            if (typeof is_private === 'boolean') {
                throw new AppError('Privacy changes must be made via the password update flow', 400);
            }

            const sanitizedSettings: Record<string, any> = {};

            if (patch.appearance && typeof patch.appearance === 'object') {
                const sanitizedIcon = this.normalizeRoomIcon(patch.appearance.icon);
                sanitizedSettings.appearance = {
                    ...(sanitizedIcon ? { icon: sanitizedIcon } : {}),
                    ...(typeof patch.appearance.accentColor === 'string' ? { accentColor: patch.appearance.accentColor.trim().slice(0, 32) } : {}),
                };
            }

            if (patch.canvas && typeof patch.canvas === 'object') {
                const nextCanvas: Record<string, any> = {};
                if (typeof patch.canvas.defaultZoom === 'number' && Number.isFinite(patch.canvas.defaultZoom)) {
                    nextCanvas.defaultZoom = Math.min(2, Math.max(0.5, patch.canvas.defaultZoom));
                }
                if (typeof patch.canvas.gridEnabled === 'boolean') {
                    nextCanvas.gridEnabled = patch.canvas.gridEnabled;
                }
                if (typeof patch.canvas.snapToGrid === 'boolean') {
                    nextCanvas.snapToGrid = patch.canvas.snapToGrid;
                }
                sanitizedSettings.canvas = nextCanvas;
            }

            if (patch.collaboration && typeof patch.collaboration === 'object') {
                const nextCollaboration: Record<string, any> = {};
                if (typeof patch.collaboration.enableCursor === 'boolean') {
                    nextCollaboration.enableCursor = patch.collaboration.enableCursor;
                }
                if (typeof patch.collaboration.enablePresence === 'boolean') {
                    nextCollaboration.enablePresence = patch.collaboration.enablePresence;
                }
                sanitizedSettings.collaboration = nextCollaboration;
            }

            if (patch.permissions && typeof patch.permissions === 'object' && requesterRole === RoomRole.OWNER) {
                const nextPermissions: Record<string, any> = {};
                const defaultRole = this.normalizeRole(patch.permissions.defaultRole);
                if (defaultRole === RoomRole.EDITOR || defaultRole === RoomRole.VIEWER) {
                    nextPermissions.defaultRole = defaultRole;
                }
                if (typeof patch.permissions.allowInvite === 'boolean') {
                    nextPermissions.allowInvite = patch.permissions.allowInvite;
                }
                if (typeof patch.permissions.showPrivateInList === 'boolean') {
                    nextPermissions.showPrivateInList = patch.permissions.showPrivateInList;
                }
                if (typeof patch.permissions.allowAnonymous === 'boolean') {
                    nextPermissions.allowAnonymous = patch.permissions.allowAnonymous;
                }
                sanitizedSettings.permissions = nextPermissions;
            }

            const nextSettings = this.mergeRoomSettings(room.settings as Record<string, any> | null | undefined, sanitizedSettings);
            const updates: Record<string, any> = {};

            if (typeof name === 'string') {
                updates.name = name.trim();
            }

            if (typeof description === 'string') {
                updates.description = description.trim();
            }

            updates.settings = nextSettings;

            const updatedRoom = await RoomModel.update(room_id, updates);
            if (!updatedRoom) {
                throw new AppError('Failed to update room settings', 500);
            }

            getYjsWebSocketServer()?.broadcastRoomEvent(room_id, {
                type: 'room_settings_updated',
                roomId: room_id,
                targetUserId: requester_id,
                memberId: requesterMember?.id || requester_id,
                actorUserId: requester_id,
            });

            return {
                room: updatedRoom,
                user_role: requesterRole,
                capabilities: this.buildCapabilities(requesterRole),
            };
        } catch (error) {
            logger.error('Error updating room settings:', error);
            throw error;
        }
    }

    async deleteRoom(params: { room_id: string; user_id: string; password?: string }) {
        try {
            const { room_id, user_id, password } = params;

            const room = await RoomModel.findById(room_id);
            if (!room) {
                throw new AppError('Room not found', 404);
            }

            if (room.owner_id !== user_id) {
                throw new AppError('Only room owner can delete the room', 403);
            }

            if (room.is_private && room.password) {
                if (!password) {
                    throw new AppError('Password required for private room', 400);
                }

                const passwordMatch = await bcrypt.compare(password, room.password);
                if (!passwordMatch) {
                    throw new AppError('Incorrect password', 401);
                }
            }

            const deleted = await RoomModel.delete(room_id);
            if (!deleted) {
                throw new AppError('Failed to delete room', 500);
            }

            logger.info(`Room ${room_id} deleted by user ${user_id}`);

            getYjsWebSocketServer()?.closeRoom(room_id, 'Room deleted by owner');

            try {
                const assetsDir = path.join(process.cwd(), 'uploads', 'assets', room_id);
                await fs.rm(assetsDir, { recursive: true, force: true });
                logger.info(`Assets directory removed for room ${room_id}`);
            } catch (err) {
                logger.error(`Failed to remove assets for room ${room_id}:`, err);
            }

            return { success: true };
        } catch (error) {
            logger.error('Error deleting room:', error);
            throw error;
        }
    }

    async generateRelayToken(params: RelayTokenPayload) {
        try {
            const { room_id, user_id } = params;

            const member = await RoomMemberModel.findByRoomAndUser(room_id, user_id);
            if (!member) {
                throw new AppError('User is not a member of this room', 403);
            }

            const capabilities = this.buildCapabilities(member.role);
            const payload: RelayTokenPayload = {
                room_id,
                user_id,
                role: this.normalizeRole(member.role) || RoomRole.EDITOR,
                can_write: capabilities.can_edit,
            };

            const token = jwt.sign(payload, config.jwt.secret, {
                expiresIn: '15m',
            });

            return {
                relay_token: token,
                user_role: this.normalizeRole(member.role) || RoomRole.EDITOR,
                capabilities,
            };
        } catch (error) {
            logger.error('Error generating relay token:', error);
            throw error;
        }
    }

    async getRoomSnapshots(roomId: string, requesterId: string) {
        const role = await this.getUserRole(roomId, requesterId);
        if (!this.buildCapabilities(role).can_view) {
            throw new AppError('User is not a member of this room', 403);
        }

        return { snapshots: await RoomDocumentModel.listRoomSnapshots(roomId) };
    }

    async createRoomSnapshot(params: {
        roomId: string;
        requesterId: string;
        name: string;
        auto: boolean;
        state: RoomSnapshotState;
    }): Promise<{ snapshot: RoomSnapshot }> {
        const role = await this.getUserRole(params.roomId, params.requesterId);
        if (!this.buildCapabilities(role).can_manage_snapshots) {
            throw new AppError('User cannot manage snapshots in this room', 403);
        }

        const name = params.name.trim();
        if (!name || !isSnapshotState(params.state)) {
            throw new AppError('Valid snapshot name and state are required', 400);
        }

        const snapshot = await RoomDocumentModel.createRoomSnapshot(params.roomId, {
            name,
            auto: params.auto,
            state: params.state,
        });
        const retention = config.performance.maintenance.snapshotRetention;
        if (retention > 0) {
            await RoomDocumentModel.cleanRoomSnapshots(params.roomId, retention);
        }

        return { snapshot };
    }

    async getRoomSnapshot(roomId: string, snapshotId: string, requesterId: string) {
        const role = await this.getUserRole(roomId, requesterId);
        if (!this.buildCapabilities(role).can_view) {
            throw new AppError('User is not a member of this room', 403);
        }

        const snapshot = await RoomDocumentModel.getRoomSnapshot(roomId, snapshotId);
        if (!snapshot) {
            throw new AppError('Snapshot not found', 404);
        }

        return { snapshot };
    }

    async restoreRoomSnapshot(roomId: string, snapshotId: string, requesterId: string) {
        const role = await this.getUserRole(roomId, requesterId);
        if (!this.buildCapabilities(role).can_manage_snapshots) {
            throw new AppError('User cannot manage snapshots in this room', 403);
        }
        const snapshot = await RoomDocumentModel.getRoomSnapshot(roomId, snapshotId);
        if (!snapshot) throw new AppError('Snapshot not found', 404);
        if (!isSnapshotState(snapshot.state)) throw new AppError('Invalid snapshot state', 400);
        const realtime = getYjsWebSocketServer();
        if (!realtime) throw new AppError('Realtime service unavailable', 503);
        await realtime.restoreSnapshot(roomId, snapshot.state);
        return { success: true, snapshotId };
    }

    async deleteRoomSnapshot(roomId: string, snapshotId: string, requesterId: string) {
        const role = await this.getUserRole(roomId, requesterId);
        if (!this.buildCapabilities(role).can_manage_snapshots) {
            throw new AppError('User cannot manage snapshots in this room', 403);
        }

        const deleted = await RoomDocumentModel.deleteRoomSnapshot(roomId, snapshotId);
        if (!deleted) {
            throw new AppError('Snapshot not found', 404);
        }

        return { success: true };
    }

    async getRoomTodos(roomId: string, requesterId: string) {
        const role = await this.getUserRole(roomId, requesterId);
        if (!this.buildCapabilities(role).can_view) {
            throw new AppError('User is not a member of this room', 403);
        }

        return RoomTodoModel.findVisibleByRoom(roomId, requesterId);
    }

    async createRoomTodo(params: {
        roomId: string;
        requesterId: string;
        text: string;
        dueDate?: string | null;
        assigneeId?: string | null;
        assigneeName?: string | null;
        creatorName?: string | null;
        isPublic?: boolean;
    }) {
        const role = await this.getUserRole(params.roomId, params.requesterId);
        if (!this.buildCapabilities(role).can_edit) {
            throw new AppError('User cannot create todos in this room', 403);
        }

        const text = params.text.trim();
        if (!text) {
            throw new AppError('Todo text is required', 400);
        }

        if (params.assigneeId) {
            const assignee = await RoomMemberModel.findByRoomAndUser(params.roomId, params.assigneeId);
            if (!assignee) {
                throw new AppError('Assignee is not a room member', 400);
            }
        }

        return RoomTodoModel.create({
            room_id: params.roomId,
            text,
            due_date: params.dueDate || null,
            assignee_id: params.assigneeId || null,
            assignee_name: params.assigneeName || null,
            creator_id: params.requesterId,
            creator_name: params.creatorName || null,
            is_public: Boolean(params.isPublic),
        });
    }

    async updateRoomTodo(params: {
        roomId: string;
        todoId: string;
        requesterId: string;
        text?: string;
        done?: boolean;
        dueDate?: string | null;
        assigneeId?: string | null;
        assigneeName?: string | null;
        isPublic?: boolean;
    }) {
        const todo = await RoomTodoModel.findById(params.todoId);
        if (!todo || todo.room_id !== params.roomId) {
            throw new AppError('Todo not found', 404);
        }

        const role = await this.getUserRole(params.roomId, params.requesterId);
        const canEditRoom = this.buildCapabilities(role).can_edit;
        const canOperateTodo = todo.creator_id === params.requesterId || todo.assignee_id === params.requesterId;
        if (!canEditRoom && !canOperateTodo) {
            throw new AppError('User cannot update this todo', 403);
        }

        if (params.assigneeId) {
            const assignee = await RoomMemberModel.findByRoomAndUser(params.roomId, params.assigneeId);
            if (!assignee) {
                throw new AppError('Assignee is not a room member', 400);
            }
        }

        const nextText = params.text === undefined ? undefined : params.text.trim();
        if (params.text !== undefined && !nextText) {
            throw new AppError('Todo text is required', 400);
        }

        return RoomTodoModel.update(params.todoId, {
            text: nextText,
            done: params.done,
            due_date: params.dueDate,
            assignee_id: params.assigneeId,
            assignee_name: params.assigneeName,
            is_public: params.isPublic,
        });
    }

    async deleteRoomTodo(roomId: string, todoId: string, requesterId: string) {
        const todo = await RoomTodoModel.findById(todoId);
        if (!todo || todo.room_id !== roomId) {
            throw new AppError('Todo not found', 404);
        }

        const role = await this.getUserRole(roomId, requesterId);
        const canEditRoom = this.buildCapabilities(role).can_edit;
        const canOperateTodo = todo.creator_id === requesterId || todo.assignee_id === requesterId;
        if (!canEditRoom && !canOperateTodo) {
            throw new AppError('User cannot delete this todo', 403);
        }

        return { success: await RoomTodoModel.delete(todoId) };
    }
}

export const roomService = new RoomService();
