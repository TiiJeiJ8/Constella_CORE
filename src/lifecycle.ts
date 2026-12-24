interface DesktopPort {
    on(event: 'message', handler: (event: { data: unknown }) => void): void;
    removeListener(event: 'message', handler: (event: { data: unknown }) => void): void;
    postMessage(message: unknown): void;
}

const port = (process as NodeJS.Process & { parentPort?: DesktopPort }).parentPort;
const generation = process.env.CONSTELLA_BACKEND_GENERATION;
const desktop = ['dev', 'node', 'utility'].includes(process.env.CONSTELLA_DESKTOP_RUNTIME || '');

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

export function requestJwtSecret(): Promise<string | undefined> {
    if (!desktop || !generation) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
        const finish = (error?: Error, secret?: string) => {
            clearTimeout(timeout);
            if (port) port.removeListener('message', receivePort);
            else process.removeListener('message', receiveProcess);
            if (error) reject(error);
            else resolve(secret);
        };
        const accept = (value: unknown) => {
            if (!value || typeof value !== 'object') return;
            const response = value as Record<string, unknown>;
            if (response.type !== 'constella-backend-jwt-secret' || response.generation !== generation) return;
            if (typeof response.secret !== 'string' || response.secret.trim().length < 32) {
                finish(Object.assign(new Error('JWT_SECRET_INVALID'), { code: 'JWT_SECRET_INVALID' }));
                return;
            }
            finish(undefined, response.secret.trim());
        };
        const receivePort = (event: { data: unknown }) => accept(event.data);
        const receiveProcess = (value: unknown) => accept(value);
        const timeout = setTimeout(() => {
            finish(Object.assign(new Error('JWT_SECRET_HANDSHAKE_TIMEOUT'), { code: 'JWT_SECRET_HANDSHAKE_TIMEOUT' }));
        }, 15000);
        if (port) {
            port.on('message', receivePort);
            port.postMessage({ type: 'constella-backend-jwt-secret-request', generation });
        } else if (process.send && process.connected) {
            process.on('message', receiveProcess);
            process.send({ type: 'constella-backend-jwt-secret-request', generation }, error => {
                if (error) finish(error);
            });
        } else {
            finish(Object.assign(new Error('JWT_SECRET_PARENT_UNAVAILABLE'), { code: 'JWT_SECRET_PARENT_UNAVAILABLE' }));
        }
    });
}
