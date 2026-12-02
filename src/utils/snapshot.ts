import { RoomSnapshotState } from '../types/database';

/** Validate both maps before any mutation of a live Y.Doc. */
export function isSnapshotState(value: unknown): value is RoomSnapshotState {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const state = value as { nodes?: unknown; edges?: unknown };
    return [state.nodes, state.edges].every(items => {
        if (!Array.isArray(items)) return false;
        const ids = new Set<string>();
        return items.every(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item) ||
                typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)) return false;
            ids.add(item.id);
            return true;
        });
    });
}
