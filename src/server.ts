import { onStopRequest, reportLifecycle, requestJwtSecret } from './lifecycle';

const startServer = async () => {
    let stopping = false;
    let failed = false;
    let server: import('http').Server | undefined;
    let persistence: ReturnType<typeof import('./yjs')['createPersistence']> | undefined;
    let yjsServer: import('./yjs/server').YjsWebSocketServer | undefined;
    let maintenance: ReturnType<typeof import('./maintenance')['startDatabaseMaintenance']> | undefined;
    let logger: typeof import('./config/logger').default | undefined;
    let db: typeof import('./config/database').db | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    let initialized!: () => void;
    const startupDone = new Promise<void>(resolve => { initialized = resolve; });

    async function shutdown(reason: string) {
        if (stopping) return;
        stopping = true;
        logger?.info(reason + ' received, closing server gracefully');
        const timeout = setTimeout(() => {
            logger?.error('Forced shutdown after timeout');
            process.exit(1);
        }, 10000);
        await startupDone;
        const httpClosed = new Promise<void>(resolve => {
            if (server?.listening) server.close(() => resolve());
            else resolve();
        });
        try { await cleanup?.(); }
        catch (error) { failed = true; logger?.error('Shutdown cleanup failed:', error); }
        try { await httpClosed; }
        catch (error) { failed = true; logger?.error('HTTP shutdown failed:', error); }
        try { await db?.close(); }
        catch (error) { failed = true; logger?.error('Database shutdown failed:', error); }
        clearTimeout(timeout);
        if (!failed) reportLifecycle('stopped');
        setImmediate(() => process.exit(failed ? 1 : 0));
    }
    onStopRequest(reason => { void shutdown(reason); });
    try {
        const secret = await requestJwtSecret();
        if (secret) process.env.JWT_SECRET = secret;
        const [appModule, configModule, loggerModule, databaseModule, yjsModule, discoveryModule,
            maintenanceModule, tokenModule, httpModule] = await Promise.all([
            import('./app'), import('./config'), import('./config/logger'), import('./config/database'),
            import('./yjs'), import('./discovery'), import('./maintenance'), import('./models/refreshToken.model'), import('http'),
        ]);
        const app = appModule.default;
        const config = configModule.config;
        const activeLogger = loggerModule.default;
        logger = activeLogger;
        db = databaseModule.db;
        const { YjsWebSocketServer, createPersistence, setYjsWebSocketServer } = yjsModule;
        const { getDiscoveryMetadata, startLanDiscoveryPublisher, stopLanDiscoveryPublisher } = discoveryModule;
        const { startDatabaseMaintenance } = maintenanceModule;
        const { RefreshTokenModel } = tokenModule;
        const { createServer } = httpModule;
        cleanup = async () => {
            setYjsWebSocketServer(null);
            await maintenance?.stop();
            if (yjsServer) await yjsServer.close();
            else await persistence?.close();
            await stopLanDiscoveryPublisher();
        };
        activeLogger.info('Initializing database connection...');
        await db.initialize();
        if (stopping) return;
        await RefreshTokenModel.migratePlaintextTokens();
        if (stopping) return;
        activeLogger.info('Database connection established');

        const listener = server = createServer(app);

        activeLogger.info('Initializing YJS WebSocket server...');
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
        activeLogger.info('YJS WebSocket server initialized at ' + config.websocket.path);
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
        activeLogger.info('Server is running on port ' + port);
        activeLogger.info('Environment: ' + config.env);
        activeLogger.info('Database type: ' + db.getType());
        activeLogger.info('API available at: http://localhost:' + port + config.apiPrefix);
        const metadata = getDiscoveryMetadata();
        reportLifecycle('ready', {
            host: '127.0.0.1', port, apiPrefix: config.apiPrefix, websocketPath: config.websocket.path,
            instanceId: metadata.instanceId, serverName: metadata.serverName, version: metadata.version,
        });
        startLanDiscoveryPublisher(port);
        maintenance = startDatabaseMaintenance();

        process.on('unhandledRejection', (reason: Error) => {
            activeLogger.error('Unhandled Rejection:', reason);
            throw reason;
        });

        process.on('uncaughtException', (error: Error) => {
            activeLogger.error('Uncaught Exception:', error);
            process.exit(1);
        });
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code || 'STARTUP_FAILED';
        logger?.error('Failed to start server:', code);
        reportLifecycle('failed', { code });
        failed = true;
        void shutdown('startup failure');
    } finally {
        initialized();
    }
};

startServer();
