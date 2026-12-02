import * as Y from 'yjs';

/** Migrate a legacy node once, before concurrent clients receive its state. */
export function migrateNodeContent(node: Y.Map<unknown>): void {
    const raw = node.get('content');
    const legacy = raw instanceof Y.Map ? raw.toJSON() : raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const existingText = node.get('contentText');
    if (!(existingText instanceof Y.Text)) {
        const text = new Y.Text();
        const data = typeof legacy.data === 'string' ? legacy.data : typeof node.get('text') === 'string' ? node.get('text') as string : '';
        if (data) text.insert(0, data);
        node.set('contentText', text);
    }
    if (!(raw instanceof Y.Map)) {
        const content = new Y.Map<unknown>();
        Object.entries(legacy).forEach(([key, value]) => {
            if (key !== 'data' && value !== undefined) content.set(key, value);
        });
        if (typeof legacy.kind !== 'string') content.set('kind', node.has('text') ? 'markdown' : 'blank');
        node.set('content', content);
    } else {
        raw.delete('data');
    }
}

export function migrateDocumentContent(doc: Y.Doc): void {
    doc.transact(() => {
        doc.getMap('nodes').forEach(node => {
            if (node instanceof Y.Map) migrateNodeContent(node);
        });
    }, 'node-content-migration');
}
