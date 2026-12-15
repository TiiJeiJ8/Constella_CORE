import app from './app';
import { config } from './config';
import logger from './config/logger';
import { db } from './config/database';
import { YjsWebSocketServer, createPersistence, setYjsWebSocketServer } from './yjs';
import { getDiscoveryMetadata, startLanDiscoveryPublisher, stopLanDiscoveryPublisher } from './discovery';
import { startDatabaseMaintenance } from './maintenance';
import { RefreshTokenModel } from './models/refreshToken.model';
import { createServer } from 'http';

import { onStopRequest, reportLifecycle } from './lifecycle';

const startServer = async () => {
    let stopping = false;
    let failed = false;
    let server: ReturnType<typeof createServer> | undefined;
    let persistence: ReturnType<typeof createPersistence> | undefined;
    let yjsServer: YjsWebSocketServer | undefined;
    let maintenance: ReturnType<typeof startDatabaseMaintenance> | undefined;
    let initialized!: () => void;
    const startupDone = new Promise<void>(resolve => { initialized = resolve; });

    async function shutdown(reason: string) {
        if (stopping) return;
        stopping = true;
        logger.info(`${reason} received, closing server gracefully`);
        const timeout = setTimeout(() => {
            logger.error('Forced shutdown after timeout');
            process.exit(1);
        }, 10000);
        await startupDone;
        const httpClosed = new Promise<void>(resolve => {
            if (server?.listening) server.close(() => resolve());
            else resolve();
        });
        setYjsWebSocketServer(null);
        for (const close of [
            () => maintenance?.stop(),
            () => yjsServer ? yjsServer.close() : persistence?.close(),
            () => stopLanDiscoveryPublisher(),
            () => httpClosed,
            () => db.close(),
        ]) {
            try { await close(); }
            catch (error) { failed = true; logger.error('Shutdown cleanup failed:', error); }
        }
        clearTimeout(timeout);
        if (!failed) reportLifecycle('stopped');
        setImmediate(() => process.exit(failed ? 1 : 0));
    }
    onStopRequest(reason => { void shutdown(reason); });
    try {
        logger.info('Initializing database connection...');
        await db.initialize();
        if (stopping) return;
        await RefreshTokenModel.migratePlaintextTokens();
        if (stopping) return;
        logger.info('Database connection established');

        const listener = server = createServer(app);

        logger.info('Initializing YJS WebSocket server...');
        persistence = createPersistence(config.yjs.persistence.type, {
            leveldbPath: config.yjs.persistence.leveldbPath,
            fallbackToMemoryOnLock: config.env === 'development',
        });
        await persistence.waitUntilReady?.();
        if (stopping) return;
        yjsServer = new YjsWebSocketServer(server, {
            path: config.websocket.path,
            pingInterval: config.websocket.pingInterval,
            persistence,
        });
        setYjsWebSocketServer(yjsServer);
        logger.info(`YJS WebSocket server initialized at ${config.websocket.path}`);
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => reject(error);
            listener.once('error', onError);
            listener.listen(config.port, '0.0.0.0', () => {
                listener.removeListener('error', onError);
                resolve();
            });
        });
        if (stopping) return;
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : config.port;
        logger.info(`Server is running on port ${port}`);
        logger.info(`Environment: ${config.env}`);
        logger.info(`Database type: ${db.getType()}`);
        logger.info(`API available at: http://localhost:${port}${config.apiPrefix}`);
        const metadata = getDiscoveryMetadata();
        reportLifecycle('ready', {
            host: '127.0.0.1', port, apiPrefix: config.apiPrefix, websocketPath: config.websocket.path,
            instanceId: metadata.instanceId, serverName: metadata.serverName, version: metadata.version,
        });
        startLanDiscoveryPublisher(port);
        maintenance = startDatabaseMaintenance();

        process.on('unhandledRejection', (reason: Error) => {
            logger.error('Unhandled Rejection:', reason);
            throw reason;
        });

        process.on('uncaughtException', (error: Error) => {
            logger.error('Uncaught Exception:', error);
            process.exit(1);
        });
    } catch (error) {
        logger.error('Failed to start server:', error);
        reportLifecycle('failed', { code: (error as NodeJS.ErrnoException)?.code || 'STARTUP_FAILED' });
        failed = true;
        void shutdown('startup failure');
    } finally {
        initialized();
    }
};

startServer();
