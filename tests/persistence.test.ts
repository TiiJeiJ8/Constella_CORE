import * as Y from 'yjs';
import fs from 'fs';
import path from 'path';
import { LevelDBPersistence, MemoryPersistence } from '../src/yjs/persistence';
import { YjsWebSocketServer } from '../src/yjs/server';
import http from 'http';
import { migrateDocumentContent } from '../src/yjs/nodeSchema';
import { cleanupTest } from './setup';
afterAll(cleanupTest);

test('legacy node content migrates once to shared fields and Y.Text without losing plugin data', () => {
    const doc = new Y.Doc();
    const node = new Y.Map<unknown>();
    node.set('content', { kind: 'markdown', data: 'legacy **draft**', metadata: { color: 'red' }, displayMode: 'full' });
    doc.getMap('nodes').set('legacy', node);
    migrateDocumentContent(doc);
    const text = node.get('contentText') as Y.Text;
    expect(text).toBeInstanceOf(Y.Text);
    expect(text.toString()).toBe('legacy **draft**');
    expect(node.get('content')).toBeInstanceOf(Y.Map);
    expect((node.get('content') as Y.Map<unknown>).toJSON()).toEqual({ kind: 'markdown', metadata: { color: 'red' }, displayMode: 'full' });
    text.insert(text.length, ' changed');
    migrateDocumentContent(doc);
    expect(node.get('contentText')).toBe(text);
    expect(text.toString()).toBe('legacy **draft** changed');
    doc.destroy();
});

test('LevelDB concurrent writes, compaction and shutdown retain every independent update', async () => {
    const location = path.join(process.env.CONSTELLA_CONFIG_DIR!, 'level-concurrency');
    let persistence = new LevelDBPersistence(location);
    const updates = Array.from({ length: 40 }, (_, i) => {
        const doc = new Y.Doc();
        doc.getMap('nodes').set(`node-${i}`, { x: i });
        const update = Y.encodeStateAsUpdate(doc);
        doc.destroy();
        return update;
    });
    await Promise.all(updates.map(update => persistence.storeUpdate('room', update)));
    await persistence.compactDocument('room');
    const late = new Y.Doc();
    late.getMap('nodes').set('last-before-shutdown', true);
    const pending = persistence.storeUpdate('room', Y.encodeStateAsUpdate(late));
    await persistence.close();
    await pending;
    late.destroy();
    persistence = new LevelDBPersistence(location);
    const [left, right] = await Promise.all([persistence.getYDoc('room'), persistence.getYDoc('room')]);
    expect(left).toBe(right);
    expect(left.getMap('nodes').size).toBe(41);
    await persistence.close();
});

test('restore awaits persistence and propagates failures without accepting malformed state', async () => {
    class FailingPersistence extends MemoryPersistence {
        async storeUpdate(_docName: string, _update: Uint8Array): Promise<void> { throw new Error('disk unavailable'); }
    }
    const server = http.createServer();
    const persistence = new FailingPersistence();
    const realtime = new YjsWebSocketServer(server, { path: '/ws', persistence });
    await expect(realtime.restoreSnapshot('room', { nodes: [{ id: 'n' }], edges: [] })).rejects.toThrow('disk unavailable');
    const doc = await persistence.getYDoc('room');
    await expect(realtime.restoreSnapshot('room', { nodes: [{ id: 'a' }, { id: 'a' }], edges: [] })).rejects.toThrow('Invalid snapshot');
    expect(doc.getMap('nodes').has('n')).toBe(true);
    // The failed write is intentionally retried by a subsequent successful operation before closing.
    persistence.storeUpdate = MemoryPersistence.prototype.storeUpdate;
    await realtime.restoreSnapshot('room', { nodes: [{ id: 'n' }], edges: [] });
    await realtime.close();
});

test('a successful restore after a transient write failure remains readable after restart', async () => {
    class InterruptedPersistence extends LevelDBPersistence {
        failNext = true;
        async storeUpdate(name: string, update: Uint8Array): Promise<void> {
            if (this.failNext) { this.failNext = false; throw new Error('transient disk failure'); }
            await super.storeUpdate(name, update);
        }
    }
    const location = path.join(process.env.CONSTELLA_CONFIG_DIR!, 'restore-retry');
    const persistence = new InterruptedPersistence(location);
    const server = http.createServer();
    const realtime = new YjsWebSocketServer(server, { path: '/ws', persistence });
    await expect(realtime.restoreSnapshot('room', { nodes: [{ id: 'first', x: 1 }], edges: [] })).rejects.toThrow('transient');
    await realtime.restoreSnapshot('room', { nodes: [{ id: 'second', x: 2 }], edges: [] });
    await realtime.close();
    const reopened = new LevelDBPersistence(location);
    try {
        const doc = await reopened.getYDoc('room');
        expect(doc.getMap('nodes').toJSON()).toEqual({ second: { x: 2, content: { kind: 'blank' }, contentText: '' } });
    } finally { await reopened.close(); }
});
