import request from 'supertest';
import http from 'http';
import path from 'path';
import { once } from 'events';
import * as Y from 'yjs';
import WebSocket from 'ws';
import { WebsocketProvider } from 'y-websocket';
import app from '../src/app';
import { db } from '../src/config/database';
import { RoomMemberModel } from '../src/models/roomMember.model';
import { RoomRole } from '../src/types/database';
import { LevelDBPersistence } from '../src/yjs/persistence';
import { YjsWebSocketServer } from '../src/yjs/server';
import { setYjsWebSocketServer } from '../src/yjs/runtime';
import { register, waitFor } from './helpers';
import { cleanupTest } from './setup';

type Account = Awaited<ReturnType<typeof register>>;
let server: http.Server;
let realtime: YjsWebSocketServer;
let origin: string;
let owner: Account;
let admin: Account;
let editor: Account;
let viewer: Account;
let outsider: Account;
let roomId: string;
const providers: WebsocketProvider[] = [];
const documents: Y.Doc[] = [];
const snapshotState = {
    nodes: [{ id: 'node-original', x: 12, y: 34, width: 180, height: 120, fill: '#aabbcc', stroke: '#112233',
        rotation: 17, scaleX: 1.2, scaleY: 0.8, zIndex: 4,
        content: { kind: 'notice-card', data: 'persistent snapshot', metadata: { custom: ['one', 'two'] } } }],
    edges: [{ id: 'edge-original', sourceId: 'node-original', targetId: 'node-original', label: 'retained', dashArray: [2, 3] }],
};
const api = (account = owner) => request(app);
const auth = (account: Account) => `Bearer ${account.access_token}`;

async function startRealtime() {
    server = http.createServer(app);
    realtime = new YjsWebSocketServer(server, { path: '/custom/relay', persistence: new LevelDBPersistence(path.join(process.env.CONSTELLA_CONFIG_DIR!, 'yjs')) });
    setYjsWebSocketServer(realtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `ws://127.0.0.1:${(server.address() as any).port}/custom/relay`;
}
async function stopRealtime() {
    providers.splice(0).forEach(provider => provider.destroy());
    documents.splice(0).forEach(doc => doc.destroy());
    await realtime.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    setYjsWebSocketServer(null);
}
async function client(account: Account, relayToken?: string) {
    const response = relayToken ? null : await request(app).post(`/api/v1/rooms/${roomId}/relay-token`).set('Authorization', auth(account)).send({});
    const token = relayToken || response!.body.data.relay_token;
    const state = await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`).set('Authorization', auth(account));
    expect(state.status).toBe(200);
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(origin, roomId, doc, { WebSocketPolyfill: WebSocket as any, params: { token, protocol: '1', generation: String(state.body.data.generation) }, disableBc: true, connect: false });
    (provider as any).messageHandlers[4] = () => undefined;
    providers.push(provider);
    documents.push(doc);
    provider.connect();
    await waitFor(() => provider.synced);
    return { doc, provider, token };
}
async function createSnapshot(account = owner, name = 'Snapshot') {
    return request(app).post(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(account)).send({ name, auto: false, state: snapshotState });
}

beforeAll(async () => {
    [owner, admin, editor, viewer, outsider] = await Promise.all(Array.from({ length: 5 }, register));
    const room = await request(app).post('/api/v1/rooms').set('Authorization', auth(owner)).send({ name: 'Isolated collaboration' });
    expect(room.status).toBe(201);
    roomId = room.body.data.room.id;
    await RoomMemberModel.create({ room_id: roomId, user_id: admin.user.id, role: RoomRole.ADMIN });
    await RoomMemberModel.create({ room_id: roomId, user_id: editor.user.id, role: RoomRole.EDITOR });
    await RoomMemberModel.create({ room_id: roomId, user_id: viewer.user.id, role: RoomRole.VIEWER });
    await startRealtime();
});
afterAll(async () => { await stopRealtime(); await cleanupTest(); });

test('snapshot permission matrix, metadata lists, exact state and SQLite restart', async () => {
    const created = await createSnapshot();
    expect(created.status).toBe(201);
    const id = created.body.data.snapshot.id;
    for (const account of [owner, admin, editor, viewer]) {
        const list = await request(app).get(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(account));
        expect(list.status).toBe(200);
        expect(Object.keys(list.body.data.snapshots[0]).sort()).toEqual(['auto', 'createdAt', 'id', 'name']);
        const detail = await request(app).get(`/api/v1/rooms/${roomId}/snapshots/${id}`).set('Authorization', auth(account));
        expect(detail.body.data.snapshot.state).toEqual(snapshotState);
    }
    for (const account of [editor, viewer, outsider]) {
        expect((await createSnapshot(account)).status).toBe(403);
        for (const method of ['delete', 'post'] as const) {
            const suffix = method === 'post' ? '/restore' : '';
            expect((await request(app)[method](`/api/v1/rooms/${roomId}/snapshots/${id}${suffix}`).set('Authorization', auth(account)).send({})).status).toBe(403);
        }
    }
    expect((await request(app).get(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(outsider))).status).toBe(403);
    expect((await request(app).get(`/api/v1/rooms/${roomId}/snapshots`)).status).toBe(401);
    const otherRoom = await request(app).post('/api/v1/rooms').set('Authorization', auth(owner)).send({ name: 'Other room' });
    expect((await request(app).get(`/api/v1/rooms/${otherRoom.body.data.room.id}/snapshots/${id}`).set('Authorization', auth(owner))).status).toBe(404);
    await db.close();
    await db.initialize();
    const detail = await request(app).get(`/api/v1/rooms/${roomId}/snapshots/${id}`).set('Authorization', auth(owner));
    expect(detail.body.data.snapshot.state).toEqual(snapshotState);
    const stored = await db.query('SELECT * FROM room_documents WHERE room_id = $1', [roomId]);
    expect(stored.rows.every(row => row.doc_name.startsWith('snapshot:'))).toBe(true);
    expect((await createSnapshot(admin)).status).toBe(201);
});

test('restore is authorized on the server and broadcasts through the custom WebSocket path', async () => {
    const left = await client(owner);
    const right = await client(viewer);
    const created = await createSnapshot();
    const id = created.body.data.snapshot.id;
    left.doc.getMap('nodes').set('obsolete', new Y.Map());
    await waitFor(() => right.doc.getMap('nodes').has('obsolete'));
    const restored = await request(app).post(`/api/v1/rooms/${roomId}/snapshots/${id}/restore`).set('Authorization', auth(admin)).send({});
    expect(restored.status).toBe(200);
    const state = await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`).set('Authorization', auth(owner));
    expect(state.body.data).toEqual({ generation: 1, protocolVersion: 1, authorization: { can_view: true, can_edit: true, role: 'owner' } });
    await waitFor(() => right.doc.getMap('nodes').has('node-original') && !right.doc.getMap('nodes').has('obsolete'));
    const restoredNode = right.doc.getMap('nodes').get('node-original') as Y.Map<any>;
    const serialized = restoredNode.toJSON();
    const { contentText, ...fields } = serialized;
    expect(restoredNode.get('contentText')).toBeInstanceOf(Y.Text);
    expect({ ...fields, content: { ...fields.content, data: contentText } }).toEqual(Object.fromEntries(Object.entries(snapshotState.nodes[0]).filter(([key]) => key !== 'id')));
    expect(right.doc.getMap('edges').has('edge-original')).toBe(true);
    const invalid = { nodes: [{ id: 'duplicate' }, { id: 'duplicate' }], edges: [] };
    expect((await request(app).post(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(owner)).send({ name: 'invalid', auto: false, state: invalid })).status).toBe(400);
    await db.query('UPDATE room_documents SET doc_data = $1 WHERE room_id = $2 AND doc_name = $3', [Buffer.from(JSON.stringify({ name: 'invalid', auto: false, state: invalid })), roomId, `snapshot:${id}`]);
    expect((await request(app).post(`/api/v1/rooms/${roomId}/snapshots/${id}/restore`).set('Authorization', auth(owner)).send({})).status).toBe(400);
    expect(right.doc.getMap('nodes').has('node-original')).toBe(true);
    expect((await request(app).delete(`/api/v1/rooms/${roomId}/snapshots/${id}`).set('Authorization', auth(admin))).status).toBe(200);
    expect((await request(app).get(`/api/v1/rooms/${roomId}/snapshots/${id}`).set('Authorization', auth(owner))).status).toBe(404);
});

test('independent editor clients exchange canvas updates and presence in both directions', async () => {
    const ownerClient = await client(owner);
    const editorClient = await client(editor);
    const ownerNode = new Y.Map<any>([['x', 140], ['y', 220]]);

    ownerClient.doc.getMap('nodes').set('node-from-owner', ownerNode);
    await waitFor(() => editorClient.doc.getMap('nodes').has('node-from-owner'));

    const joinedNode = editorClient.doc.getMap('nodes').get('node-from-owner') as Y.Map<any>;
    joinedNode.set('x', 360);
    editorClient.doc.getMap('edges').set('edge-from-editor', new Y.Map([['label', 'shared']]));
    await waitFor(() => {
        const replicatedNode = ownerClient.doc.getMap('nodes').get('node-from-owner') as Y.Map<any> | undefined;
        return replicatedNode?.get('x') === 360 && ownerClient.doc.getMap('edges').has('edge-from-editor');
    });

    ownerClient.provider.awareness.setLocalStateField('user', { id: owner.user.id, name: 'Owner client' });
    editorClient.provider.awareness.setLocalStateField('user', { id: editor.user.id, name: 'Editor client' });
    await waitFor(() => {
        const ownerSeesEditor = [...ownerClient.provider.awareness.getStates().values()].some(state => state.user?.id === editor.user.id);
        const editorSeesOwner = [...editorClient.provider.awareness.getStates().values()].some(state => state.user?.id === owner.user.id);
        return ownerSeesEditor && editorSeesOwner;
    });

    expect((ownerClient.doc.getMap('nodes').get('node-from-owner') as Y.Map<any>).get('x')).toBe(360);
    expect(editorClient.doc.getMap('edges').has('edge-from-editor')).toBe(true);
});

test('offline edits merge after reconnect and survive a LevelDB restart', async () => {
    const left = await client(owner);
    const right = await client(admin);
    left.provider.disconnect();
    left.doc.getMap('nodes').set('offline-node', new Y.Map([['x', 314]]));
    left.doc.getMap('edges').set('offline-edge', new Y.Map([['label', 'offline edge']]));
    expect(right.doc.getMap('nodes').has('offline-node')).toBe(false);
    left.provider.connect();
    await waitFor(() => right.doc.getMap('nodes').has('offline-node') && right.doc.getMap('edges').has('offline-edge'));
    await stopRealtime();
    await startRealtime();
    const restarted = await client(owner);
    expect(restarted.doc.getMap('nodes').has('offline-node')).toBe(true);
    expect(restarted.doc.getMap('edges').has('offline-edge')).toBe(true);
});

test('collaboration state requires membership and reports current authorization', async () => {
    const denied = await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`).set('Authorization', auth(outsider));
    expect(denied.status).toBe(403);
    expect((await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`)).status).toBe(401);
    const readonly = await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`).set('Authorization', auth(viewer));
    expect(readonly.status).toBe(200);
    expect(readonly.body.data.authorization).toEqual({ can_view: true, can_edit: false, role: 'viewer' });
});

test('write handshakes reject stale or missing generations and incompatible protocol writes stay blocked', async () => {
    const token = (await request(app).post(`/api/v1/rooms/${roomId}/relay-token`).set('Authorization', auth(owner)).send({})).body.data.relay_token;
    const state = (await request(app).get(`/api/v1/rooms/${roomId}/collaboration-state`).set('Authorization', auth(owner))).body.data;
    for (const suffix of ['&generation=999999', '']) {
        const status = await new Promise<number>((resolve, reject) => {
            const socket = new WebSocket(`${origin}/${roomId}?token=${token}&protocol=1${suffix}`);
            socket.on('unexpected-response', (_request, response) => { const code = response.statusCode!; response.resume(); socket.terminate(); resolve(code); });
            socket.on('error', () => undefined);
            socket.on('open', () => { socket.terminate(); reject(new Error('Stale generation was accepted')); });
        });
        expect(status).toBe(409);
    }
    const observer = await client(owner);
    const doc = new Y.Doc();
    const unsupported = new WebsocketProvider(origin, roomId, doc, { WebSocketPolyfill: WebSocket as any, params: { token, protocol: 'obsolete', generation: String(state.generation) }, disableBc: true, connect: false });
    (unsupported as any).messageHandlers[4] = () => undefined;
    providers.push(unsupported); documents.push(doc); unsupported.connect();
    await waitFor(() => unsupported.synced);
    doc.getMap('nodes').set('blocked-old-protocol', new Y.Map());
    observer.doc.getMap('nodes').set('protocol-barrier', new Y.Map());
    await waitFor(() => doc.getMap('nodes').has('protocol-barrier'));
    expect(observer.doc.getMap('nodes').has('blocked-old-protocol')).toBe(false);
});

test('downgrade closes all old sockets and a stale write token reconnects read-only', async () => {
    const first = await client(editor);
    const second = await client(editor);
    const observer = await client(owner);
    let closed = 0;
    [first, second].forEach(({ provider }) => provider.on('connection-close', () => { closed++; provider.shouldConnect = false; }));
    const member = await RoomMemberModel.findByRoomAndUser(roomId, editor.user.id);
    const response = await request(app).patch(`/api/v1/rooms/${roomId}/members/${member!.id}/role`).set('Authorization', auth(owner)).send({ role: 'viewer' });
    expect(response.status).toBe(200);
    await waitFor(() => closed === 2);
    const readonly = await client(editor, first.token);
    readonly.doc.getMap('nodes').set('forbidden-write', new Y.Map());
    // A separate accepted owner update establishes that the server processed this connection's messages.
    observer.doc.getMap('nodes').set('permission-barrier', new Y.Map());
    await waitFor(() => readonly.doc.getMap('nodes').has('permission-barrier'));
    expect(observer.doc.getMap('nodes').has('forbidden-write')).toBe(false);
});

test('member removal closes existing connections and denies stale-token handshakes', async () => {
    const memberClient = await client(viewer);
    let closed = false;
    memberClient.provider.on('connection-close', () => { closed = true; memberClient.provider.shouldConnect = false; });
    const member = await RoomMemberModel.findByRoomAndUser(roomId, viewer.user.id);
    expect((await request(app).delete(`/api/v1/rooms/${roomId}/members/${member!.id}`).set('Authorization', auth(owner))).status).toBe(200);
    await waitFor(() => closed);
    const members = await request(app).get('/api/v1/rooms/' + roomId + '/members').set('Authorization', auth(viewer));
    expect(members.status).toBe(403);
    expect(members.body.data).toBe('ROOM_ACCESS_DENIED');
    const status = await new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(`${origin}/${roomId}?token=${memberClient.token}&protocol=1`);
        socket.on('unexpected-response', (_request, response) => { const code = response.statusCode!; response.resume(); socket.terminate(); resolve(code); });
        socket.on('error', () => undefined);
        socket.on('open', () => { socket.terminate(); reject(new Error('Removed member reconnected')); });
    });
    expect(status).toBe(403);
});

test('snapshotRetention removes old snapshot documents', async () => {
    for (let index = 0; index < 8; index++) expect((await createSnapshot(owner, `retention-${index}`)).status).toBe(201);
    const list = await request(app).get(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(owner));
    expect(list.body.data.snapshots).toHaveLength(5);
    expect(list.body.data.snapshots.map((snapshot: any) => snapshot.name)).toContain('retention-7');
});

test('snapshot state larger than the ordinary JSON limit round-trips without truncating plugin data', async () => {
    const state = { nodes: [{ id: 'large-plugin-node', content: { kind: 'markdown', data: 'x'.repeat(128 * 1024) } }], edges: [] };
    const created = await request(app).post(`/api/v1/rooms/${roomId}/snapshots`).set('Authorization', auth(owner))
        .send({ name: 'Large state', auto: false, state });
    expect(created.status).toBe(201);
    const detail = await request(app).get(`/api/v1/rooms/${roomId}/snapshots/${created.body.data.snapshot.id}`).set('Authorization', auth(owner));
    expect(detail.body.data.snapshot.state).toEqual(state);
});
