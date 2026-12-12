// Keep native image initialization out of the server's route-import path.
type SharpFactory = typeof import('sharp')['default'];
let pending: Promise<SharpFactory> | null = null;

export function loadSharp(): Promise<SharpFactory> {
    if (!pending) {
        pending = import('sharp').then(module => module.default).catch(error => {
            pending = null;
            throw error;
        });
    }
    return pending;
}
