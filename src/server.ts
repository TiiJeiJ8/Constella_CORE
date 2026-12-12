import app from './app';
import { config } from './config';
import logger from './config/logger';
import { db } from './config/database';
import { YjsWebSocketServer, createPersistence, setYjsWebSocketServer } from './yjs';
import { getDiscoveryMetadata, startLanDiscoveryPublisher, stopLanDiscoveryPublisher } from './discovery';
import { startDatabaseMaintenance } from './maintenance';
import { RefreshTokenModel } from './models/refreshToken.model';
import { createServer } from 'http';

function reportLifecycle(type: 'ready' | 'failed', detail: Record<string, unknown>) {
    if (!process.send || !process.connected) return;
    process.send({ type: `constella-backend-${type}`, generation: process.env.CONSTELLA_BACKEND_GENERATION, ...detail });
}

const startServer = async () => {
    try {
        logger.info('Initializing database connection...');
        await db.initialize();
        await RefreshTokenModel.migratePlaintextTokens();
        logger.info('Database connection established');

        const server = createServer(app);

        logger.info('Initializing YJS WebSocket server...');
        const yjsPersistence = createPersistence(config.yjs.persistence.type, {
            leveldbPath: config.yjs.persistence.leveldbPath,
            fallbackToMemoryOnLock: config.env === 'development',
        });
        await yjsPersistence.waitUntilReady?.();
        const yjsServer = new YjsWebSocketServer(server, {
            path: config.websocket.path,
            pingInterval: config.websocket.pingInterval,
            persistence: yjsPersistence,
        });
        setYjsWebSocketServer(yjsServer);
        logger.info(`YJS WebSocket server initialized at ${config.websocket.path}`);
        await new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => reject(error);
            server.once('error', onError);
            server.listen(config.port, '0.0.0.0', () => {
                server.removeListener('error', onError);
                resolve();
            });
        });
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
        const maintenance = startDatabaseMaintenance();

        let shuttingDown = false;
        const gracefulShutdown = async (signal: string) => {
            if (shuttingDown) return;
            shuttingDown = true;
            logger.info(`${signal} received, closing server gracefully`);
            const timeout = setTimeout(() => {
                logger.error('Forced shutdown after timeout');
                process.exit(1);
            }, 10000);
            // HTTP close waits for upgraded sockets, so stop WebSockets before awaiting it.
            const httpClosed = new Promise<void>(resolve => server.close(() => resolve()));
            let failed = false;
            maintenance.stop();
            for (const close of [() => yjsServer.close(), () => stopLanDiscoveryPublisher(), () => httpClosed, () => db.close()]) {
                try { await close(); }
                catch (error) { failed = true; logger.error('Shutdown cleanup failed:', error); }
            }
            clearTimeout(timeout);
            process.exit(failed ? 1 : 0);
        };

        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
        process.on('SIGINT', () => gracefulShutdown('SIGINT'));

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
        process.exit(1);
    }
};

startServer();
