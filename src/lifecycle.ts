interface DesktopPort {
    on(event: 'message', handler: (event: { data: unknown }) => void): void;
    postMessage(message: unknown): void;
}

const port = (process as NodeJS.Process & { parentPort?: DesktopPort }).parentPort;
const generation = process.env.CONSTELLA_BACKEND_GENERATION;

export function reportLifecycle(type: 'ready' | 'failed' | 'stopped', detail: Record<string, unknown> = {}) {
    const message = { type: `constella-backend-${type}`, generation, ...detail };
    if (port) port.postMessage(message);
    else if (process.send && process.connected) process.send(message, () => undefined);
}

export function onStopRequest(stop: (reason: string) => void) {
    function receive(value: unknown) {
        if (!generation || !value || typeof value !== 'object') return;
        const request = value as Record<string, unknown>;
        if (request.type === 'constella-backend-shutdown' && request.generation === generation) stop('IPC');
    }
    if (port) port.on('message', event => receive(event.data));
    else if (process.send && generation) {
        process.on('message', receive);
        process.once('disconnect', () => stop('disconnect'));
    }
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
}
