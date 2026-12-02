import fs from 'fs/promises';
import path from 'path';
import request from 'supertest';
import sharp from 'sharp';
import app from '../src/app';
import { cleanupTest } from './setup';
import { register } from './helpers';

const auth = (account: Awaited<ReturnType<typeof register>>) => `Bearer ${account.access_token}`;

async function createRoom(account: Awaited<ReturnType<typeof register>>, name: string) {
    const response = await request(app)
        .post('/api/v1/rooms')
        .set('Authorization', auth(account))
        .send({ name });
    expect(response.status).toBe(201);
    return response.body.data.room.id as string;
}

async function upload(roomId: string, account: Awaited<ReturnType<typeof register>>, buffer: Buffer, filename: string, contentType: string) {
    const response = await request(app)
        .post(`/api/v1/rooms/${roomId}/assets`)
        .set('Authorization', auth(account))
        .attach('file', buffer, { filename, contentType });
    expect(response.status).toBe(201);
    return response.body.data as {
        id: string;
        name: string;
        type: string;
        originalHash?: string;
        originalWidth?: number;
        originalHeight?: number;
        previewUrl?: string;
        previewWidth?: number;
        previewHeight?: number;
        previewReady?: boolean;
    };
}

async function imageBuffer(width: number, height: number, alpha = 1): Promise<Buffer> {
    return sharp({
        create: {
            width,
            height,
            channels: 4,
            background: { r: 220, g: 80, b: 40, alpha }
        }
    }).png().toBuffer();
}

afterAll(cleanupTest);

test('image previews preserve alpha/aspect ratio and never enlarge small images', async () => {
    const account = await register();
    const roomId = await createRoom(account, 'Image preview geometry');

    const transparent = await upload(roomId, account, await imageBuffer(3200, 1000, 0.45), 'wide.png', 'image/png');
    expect(transparent.originalWidth).toBe(3200);
    expect(transparent.originalHeight).toBe(1000);
    expect(transparent.previewUrl).toContain(`/assets/${transparent.id}/preview`);
    expect(transparent.previewWidth).toBe(1600);
    expect(transparent.previewHeight).toBe(500);

    const preview = await request(app)
        .get(`/api/v1/rooms/${roomId}/assets/${transparent.id}/preview`)
        .set('Authorization', auth(account));
    expect(preview.status).toBe(200);
    expect(preview.headers['content-type']).toMatch(/^image\/webp/);
    const previewMetadata = await sharp(preview.body).metadata();
    expect(previewMetadata.width).toBe(1600);
    expect(previewMetadata.height).toBe(500);
    expect(previewMetadata.hasAlpha).toBe(true);

    const small = await upload(roomId, account, await imageBuffer(80, 40), 'small.png', 'image/png');
    expect(small.previewWidth).toBe(80);
    expect(small.previewHeight).toBe(40);

    const gif = await upload(roomId, account, Buffer.from('GIF89a-test'), 'animation.gif', 'image/gif');
    expect(gif.previewUrl).toBeUndefined();
    expect((await request(app)
        .get(`/api/v1/rooms/${roomId}/assets/${gif.id}/preview`)
        .set('Authorization', auth(account))).status).toBe(415);

    const svg = await upload(roomId, account, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"/>'), 'vector.svg', 'image/svg+xml');
    expect(svg.previewUrl).toBeUndefined();
    expect((await request(app)
        .get(`/api/v1/rooms/${roomId}/assets/${svg.id}/preview`)
        .set('Authorization', auth(account))).status).toBe(415);
});

test('legacy image files lazily receive metadata and preview, then delete cleans all variants', async () => {
    const account = await register();
    const roomId = await createRoom(account, 'Legacy image assets');
    const assetId = 'legacy-image-142';
    const roomDir = path.join(process.cwd(), 'uploads', 'assets', roomId);
    const originalPath = path.join(roomDir, `${assetId}.png`);
    await fs.mkdir(roomDir, { recursive: true });
    await fs.writeFile(originalPath, await imageBuffer(640, 320));

    const listed = await request(app)
        .get(`/api/v1/rooms/${roomId}/assets`)
        .set('Authorization', auth(account));
    expect(listed.status).toBe(200);
    const legacy = listed.body.data.find((asset: { id: string }) => asset.id === assetId);
    expect(legacy).toMatchObject({
        id: assetId,
        originalWidth: 640,
        originalHeight: 320,
        previewReady: false
    });
    expect(legacy.previewWidth).toBeUndefined();
    expect(legacy.previewHeight).toBeUndefined();
    expect(legacy.previewUrl).toContain(`/assets/${assetId}/preview`);
    expect(await fs.readFile(path.join(roomDir, `${assetId}.meta.json`))).toBeTruthy();

    const generated = await request(app)
        .get(`/api/v1/rooms/${roomId}/assets/${assetId}/preview`)
        .set('Authorization', auth(account));
    expect(generated.status).toBe(200);
    expect((await fs.stat(path.join(roomDir, `${assetId}.preview.webp`))).isFile()).toBe(true);
    const generatedMetadata = JSON.parse(await fs.readFile(path.join(roomDir, `${assetId}.meta.json`), 'utf8'));
    expect(generatedMetadata).toMatchObject({ previewWidth: 640, previewHeight: 320, previewType: 'image/webp' });

    const deleted = await request(app)
        .delete(`/api/v1/rooms/${roomId}/assets/${assetId}`)
        .set('Authorization', auth(account));
    expect(deleted.status).toBe(200);
    await expect(fs.access(originalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(roomDir, `${assetId}.meta.json`))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(roomDir, `${assetId}.preview.webp`))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(roomDir, { recursive: true, force: true });
});

