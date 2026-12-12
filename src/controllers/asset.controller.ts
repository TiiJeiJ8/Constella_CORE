import { Request, Response, NextFunction } from 'express';
import { createHash, randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { successResponse, errorResponse } from '../utils/response';
import { RoomMemberModel } from '../models/roomMember.model';
import { RoomRole } from '../types/database';
import logger from '../config/logger';
import { loadSharp } from '../utils/sharp';

const UPLOAD_BASE_DIR = path.join(process.cwd(), 'uploads');
const ASSETS_DIR = path.join(UPLOAD_BASE_DIR, 'assets');

const ALLOWED_MIME_TYPES = [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/svg+xml',
    'application/pdf',
];

const MAX_FILE_SIZE = 30 * 1024 * 1024;

interface AssetMetadata {
    id: string;
    name: string;
    size: number;
    type: string;
    uploadedBy?: string;
    uploadedAt?: string;
    originalHash?: string;
    originalWidth?: number;
    originalHeight?: number;
    previewWidth?: number;
    previewHeight?: number;
    previewType?: string;
}

export class AssetController {
    private async ensureUploadDir(roomId: string): Promise<string> {
        const roomDir = path.join(ASSETS_DIR, roomId);
        await fs.mkdir(roomDir, { recursive: true });
        return roomDir;
    }

    private getMetadataPath(roomDir: string, assetId: string): string {
        return path.join(roomDir, `${assetId}.meta.json`);
    }

    private isMetadataFile(fileName: string): boolean {
        return fileName.endsWith('.meta.json');
    }

    private async writeMetadata(roomDir: string, metadata: AssetMetadata): Promise<void> {
        const metadataPath = this.getMetadataPath(roomDir, metadata.id);
        await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2), 'utf8');
    }

    private async readMetadata(roomDir: string, assetId: string): Promise<AssetMetadata | null> {
        try {
            const metadataPath = this.getMetadataPath(roomDir, assetId);
            const content = await fs.readFile(metadataPath, 'utf8');
            return JSON.parse(content) as AssetMetadata;
        } catch {
            return null;
        }
    }

    private async findAssetFile(roomDir: string, assetId: string): Promise<string | null> {
        const files = await fs.readdir(roomDir);
        const targetFile = files.find((fileName) => {
            if (this.isMetadataFile(fileName)) return false;
            return path.basename(fileName, path.extname(fileName)) === assetId;
        });

        return targetFile || null;
    }

    private previewPath(roomDir: string, assetId: string): string {
        return path.join(roomDir, `${assetId}.preview.webp`);
    }

    private isPreviewable(type: string | undefined, fileName: string): boolean {
        const extension = path.extname(fileName).toLowerCase();
        return ['image/jpeg', 'image/png', 'image/webp'].includes(type || '')
            || ['.jpg', '.jpeg', '.png', '.webp'].includes(extension);
    }

    private async updateImageMetadata(roomDir: string, filePath: string, metadata: AssetMetadata): Promise<AssetMetadata> {
        if (!metadata.originalHash || !metadata.originalWidth || !metadata.originalHeight) {
            try {
                const [buffer, dimensions] = await Promise.all([
                    fs.readFile(filePath),
                    loadSharp().then(sharp => sharp(filePath, { failOn: 'none' }).metadata())
                ]);
                metadata.originalHash ||= createHash('sha256').update(buffer).digest('hex');
                metadata.originalWidth ||= dimensions.width;
                metadata.originalHeight ||= dimensions.height;
                await this.writeMetadata(roomDir, metadata);
            } catch (error) {
                logger.warn(`Unable to inspect image asset ${metadata.id}:`, error);
            }
        }
        return metadata;
    }

    private async createPreview(roomDir: string, assetId: string, filePath: string, metadata: AssetMetadata): Promise<void> {
        if (!this.isPreviewable(metadata.type, filePath)) return;
        const previewFile = this.previewPath(roomDir, assetId);
        try {
            await fs.access(previewFile);
            try {
                const sharp = await loadSharp();
                const dimensions = await sharp(previewFile, { failOn: 'none' }).metadata();
                metadata.previewWidth ||= dimensions.width;
                metadata.previewHeight ||= dimensions.height;
                metadata.previewType ||= 'image/webp';
                await this.writeMetadata(roomDir, metadata);
                return;
            } catch {
                // A stale or partial preview should be regenerated below.
                await fs.unlink(previewFile).catch(() => undefined);
            }
        } catch {
            // Generate lazily for assets that predate preview support.
        }
        try {
            const sharp = await loadSharp();
            const pipeline = sharp(filePath, { failOn: 'none' }).rotate().resize({
                width: 1600,
                height: 1600,
                fit: 'inside',
                withoutEnlargement: true
            });
            const info = await pipeline.webp({ quality: 82, alphaQuality: 82 }).toFile(previewFile);
            metadata.previewWidth = info.width;
            metadata.previewHeight = info.height;
            metadata.previewType = 'image/webp';
            await this.writeMetadata(roomDir, metadata);
        } catch (error) {
            logger.warn(`Unable to generate preview for asset ${assetId}:`, error);
            try { await fs.unlink(previewFile); } catch { /* no partial preview */ }
            throw error;
        }
    }

    private async authorizeAsset(req: Request, res: Response): Promise<{ roomDir: string; assetId: string; userId: string } | null> {
        const { id: roomId, assetId } = req.params;
        const userId = req.user?.userId;
        if (!userId) {
            res.status(401).json(errorResponse('User authentication required', 401));
            return null;
        }
        if (!roomId || !assetId) {
            res.status(400).json(errorResponse('Room ID and Asset ID are required', 400));
            return null;
        }
        if (!/^[\w-]+$/.test(assetId)) {
            res.status(400).json(errorResponse('Invalid Asset ID', 400));
            return null;
        }
        const member = await RoomMemberModel.findByRoomAndUser(roomId, userId);
        if (!member) {
            res.status(403).json(errorResponse('Access denied: not a room member', 403));
            return null;
        }
        return { roomDir: path.join(ASSETS_DIR, roomId), assetId, userId };
    }

    async uploadAsset(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { id: roomId } = req.params;
            const userId = req.user?.userId;

            if (!userId) {
                res.status(401).json(errorResponse('User authentication required', 401));
                return;
            }

            if (!roomId) {
                res.status(400).json(errorResponse('Room ID is required', 400));
                return;
            }

            const member = await RoomMemberModel.findByRoomAndUser(roomId, userId);
            if (!member) {
                res.status(403).json(errorResponse('Access denied: not a room member', 403));
                return;
            }

            if (member.role === RoomRole.VIEWER) {
                res.status(403).json(errorResponse('Access denied: viewer cannot upload assets', 403));
                return;
            }

            const file = (req as any).file;
            if (!file) {
                res.status(400).json(errorResponse('No file uploaded', 400));
                return;
            }

            let originalName = file.originalname;
            try {
                originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
            } catch {
                originalName = file.originalname;
            }

            if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
                res.status(400).json(errorResponse(`File type not allowed: ${file.mimetype}`, 400));
                return;
            }

            if (file.size > MAX_FILE_SIZE) {
                res.status(400).json(errorResponse(`File too large. Max size is ${MAX_FILE_SIZE / 1024 / 1024}MB`, 400));
                return;
            }

            const roomDir = await this.ensureUploadDir(roomId);
            const fileExt = path.extname(originalName);
            const assetId = randomUUID();
            const fileName = `${assetId}${fileExt}`;
            const filePath = path.join(roomDir, fileName);

            if (file.buffer) {
                await fs.writeFile(filePath, file.buffer);
            } else if (file.path) {
                await fs.rename(file.path, filePath);
            }

            const uploadedAt = new Date().toISOString();
            const metadata: AssetMetadata = {
                id: assetId,
                name: originalName,
                size: file.size,
                type: file.mimetype,
                uploadedBy: userId,
                uploadedAt,
                originalHash: createHash('sha256').update(file.buffer || await fs.readFile(filePath)).digest('hex'),
            };
            if (this.isPreviewable(file.mimetype, fileName)) {
                try {
                    const sharp = await loadSharp();
                    const dimensions = await sharp(filePath, { failOn: 'none' }).metadata();
                    metadata.originalWidth = dimensions.width;
                    metadata.originalHeight = dimensions.height;
                } catch (error) {
                    logger.warn(`Unable to inspect uploaded image asset ${assetId}:`, error);
                }
                await this.createPreview(roomDir, assetId, filePath, metadata).catch(() => undefined);
            }
            await this.writeMetadata(roomDir, metadata);

            const asset = {
                ...metadata,
                url: `/uploads/assets/${roomId}/${fileName}`,
                originalUrl: `/api/v1/rooms/${roomId}/assets/${assetId}/file`,
                originalHash: metadata.originalHash,
                originalWidth: metadata.originalWidth,
                originalHeight: metadata.originalHeight,
                previewUrl: this.isPreviewable(file.mimetype, fileName) ? `/api/v1/rooms/${roomId}/assets/${assetId}/preview` : undefined,
                previewWidth: metadata.previewWidth,
                previewHeight: metadata.previewHeight,
                canDelete: true,
            };

            logger.info(`Asset uploaded: ${assetId} for room ${roomId} by user ${userId}`);
            res.status(201).json(successResponse(asset, 'Asset uploaded successfully'));
        } catch (error) {
            logger.error('Upload asset error:', error);
            next(error);
        }
    }

    async getAssets(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { id: roomId } = req.params;
            const userId = req.user?.userId;

            if (!userId) {
                res.status(401).json(errorResponse('User authentication required', 401));
                return;
            }

            if (!roomId) {
                res.status(400).json(errorResponse('Room ID is required', 400));
                return;
            }

            const member = await RoomMemberModel.findByRoomAndUser(roomId, userId);
            if (!member) {
                res.status(403).json(errorResponse('Access denied: not a room member', 403));
                return;
            }
            const isAdmin = member.role === RoomRole.OWNER || member.role === RoomRole.ADMIN;
            const roomDir = path.join(ASSETS_DIR, roomId);

            try {
                const files = await fs.readdir(roomDir);
                const assets = await Promise.all(
                    files
                        .filter((fileName) => !this.isMetadataFile(fileName) && !fileName.endsWith('.preview.webp'))
                        .map(async (fileName) => {
                            const filePath = path.join(roomDir, fileName);
                            const stat = await fs.stat(filePath);
                            const assetId = path.basename(fileName, path.extname(fileName));
                            let metadata = await this.readMetadata(roomDir, assetId);
                            // Assets uploaded before metadata/preview support may
                            // have only the original file on disk. Build a
                            // temporary metadata record so listing the asset
                            // exposes its dimensions/hash and the preview route
                            // can lazily create a preview on first access.
                            if (!metadata) {
                                metadata = {
                                    id: assetId,
                                    name: fileName,
                                    size: stat.size,
                                    type: this.mimeFromExtension(fileName)
                                };
                            }
                            if (this.isPreviewable(metadata.type, fileName)) {
                                metadata = await this.updateImageMetadata(roomDir, filePath, metadata);
                            }
                            const previewExists = metadata && this.isPreviewable(metadata.type, fileName)
                                ? await fs.access(this.previewPath(roomDir, assetId)).then(() => true).catch(() => false)
                                : false;

                            return {
                                id: assetId,
                                name: metadata?.name || fileName,
                                type: metadata?.type,
                                size: metadata?.size || stat.size,
                                url: `/uploads/assets/${roomId}/${fileName}`,
                                originalUrl: `/api/v1/rooms/${roomId}/assets/${assetId}/file`,
                                originalHash: metadata?.originalHash,
                                originalWidth: metadata?.originalWidth,
                                originalHeight: metadata?.originalHeight,
                                previewUrl: this.isPreviewable(metadata?.type, fileName) ? `/api/v1/rooms/${roomId}/assets/${assetId}/preview` : undefined,
                                previewWidth: metadata?.previewWidth,
                                previewHeight: metadata?.previewHeight,
                                previewReady: previewExists,
                                uploadedBy: metadata?.uploadedBy,
                                uploadedAt: metadata?.uploadedAt || stat.birthtime.toISOString(),
                                canDelete: isAdmin || metadata?.uploadedBy === userId,
                            };
                        })
                );

                res.status(200).json(successResponse(assets, 'Assets retrieved successfully'));
            } catch (err: any) {
                if (err.code === 'ENOENT') {
                    res.status(200).json(successResponse([], 'No assets found'));
                } else {
                    throw err;
                }
            }
        } catch (error) {
            logger.error('Get assets error:', error);
            next(error);
        }
    }

    async getAssetImage(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const authorized = await this.authorizeAsset(req, res);
            if (!authorized) return;
            const { roomDir, assetId } = authorized;
            const targetFile = await this.findAssetFile(roomDir, assetId);
            if (!targetFile) {
                res.status(404).json(errorResponse('Asset not found', 404));
                return;
            }
            const filePath = path.join(roomDir, targetFile);
            let metadata = await this.readMetadata(roomDir, assetId) || {
                id: assetId, name: targetFile, type: this.mimeFromExtension(targetFile), size: (await fs.stat(filePath)).size
            };
            if (req.params.variant === 'preview') {
                if (!this.isPreviewable(metadata.type, targetFile)) {
                    res.status(415).json(errorResponse('Preview is not available for this file type', 415));
                    return;
                }
                metadata = await this.updateImageMetadata(roomDir, filePath, metadata);
                await this.createPreview(roomDir, assetId, filePath, metadata);
            }
            const selectedPath = req.params.variant === 'preview' ? this.previewPath(roomDir, assetId) : filePath;
            const etagValue = req.params.variant === 'preview'
                ? `${metadata.originalHash || assetId}-preview-v1`
                : metadata.originalHash || assetId;
            res.setHeader('ETag', `"${etagValue}"`);
            res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
            if (req.headers['if-none-match'] === `"${etagValue}"`) {
                res.status(304).end();
                return;
            }
            res.type(req.params.variant === 'preview' ? 'image/webp' : metadata.type || this.mimeFromExtension(targetFile));
            res.sendFile(selectedPath, (error) => {
                if (error && !res.headersSent) next(error);
            });
        } catch (error) {
            logger.error('Get asset image error:', error);
            next(error);
        }
    }

    private mimeFromExtension(fileName: string): string {
        switch (path.extname(fileName).toLowerCase()) {
            case '.jpg': case '.jpeg': return 'image/jpeg';
            case '.png': return 'image/png';
            case '.gif': return 'image/gif';
            case '.webp': return 'image/webp';
            case '.svg': return 'image/svg+xml';
            case '.pdf': return 'application/pdf';
            default: return 'application/octet-stream';
        }
    }

    async deleteAsset(req: Request, res: Response, next: NextFunction): Promise<void> {
        try {
            const { id: roomId, assetId } = req.params;
            const userId = req.user?.userId;

            if (!userId) {
                res.status(401).json(errorResponse('User authentication required', 401));
                return;
            }

            if (!roomId || !assetId) {
                res.status(400).json(errorResponse('Room ID and Asset ID are required', 400));
                return;
            }

            const member = await RoomMemberModel.findByRoomAndUser(roomId, userId);
            if (!member) {
                res.status(403).json(errorResponse('Access denied: not a room member', 403));
                return;
            }

            const isAdmin = member.role === RoomRole.OWNER || member.role === RoomRole.ADMIN;
            const roomDir = path.join(ASSETS_DIR, roomId);

            try {
                const targetFile = await this.findAssetFile(roomDir, assetId);
                const metadata = await this.readMetadata(roomDir, assetId);

                if (!targetFile) {
                    res.status(404).json(errorResponse('Asset not found', 404));
                    return;
                }

                const isUploader = metadata?.uploadedBy === userId;
                if (!isAdmin && !isUploader) {
                    res.status(403).json(errorResponse('Access denied: insufficient permissions to delete this asset', 403));
                    return;
                }

                await fs.unlink(path.join(roomDir, targetFile));
                try { await fs.unlink(this.previewPath(roomDir, assetId)); } catch { /* no preview */ }
                try {
                    await fs.unlink(this.getMetadataPath(roomDir, assetId));
                } catch {
                    // ignore missing metadata
                }

                logger.info(`Asset deleted: ${assetId} from room ${roomId} by user ${userId}`);
                res.status(200).json(successResponse({ id: assetId }, 'Asset deleted successfully'));
            } catch (err: any) {
                if (err.code === 'ENOENT') {
                    res.status(404).json(errorResponse('Asset not found', 404));
                } else {
                    throw err;
                }
            }
        } catch (error) {
            logger.error('Delete asset error:', error);
            next(error);
        }
    }
}

export const assetController = new AssetController();

