import { cleanupTest } from './setup';
afterAll(cleanupTest);

test('production rejects unsafe JWT secrets and wildcard, path, or missing browser origins', () => {
    const original = { ...process.env };
    try {
        process.env.NODE_ENV = 'production';
        process.env.JWT_SECRET = 'test-production-secret-long-enough-142';
        delete process.env.CONSTELLA_BUNDLED_NODE;
        delete process.env.CONSTELLA_DESKTOP_RUNTIME;
        for (const origin of [undefined, '*', 'https://example.invalid/path', 'https://example.invalid,*']) {
            if (origin === undefined) delete process.env.CORS_ORIGIN;
            else process.env.CORS_ORIGIN = origin;
            expect(() => jest.isolateModules(() => require('../src/config'))).toThrow('CORS_ORIGIN');
        }
        delete process.env.CORS_ORIGIN;
        process.env.CONSTELLA_BUNDLED_NODE = 'unused';
        expect(() => jest.isolateModules(() => require('../src/config'))).toThrow('CORS_ORIGIN');
        for (const runtime of ['node', 'utility']) {
            process.env.CONSTELLA_DESKTOP_RUNTIME = runtime;
            delete process.env.CORS_ORIGIN;
            jest.isolateModules(() => expect(require('../src/config').config.corsOrigin).toEqual(['http://localhost:5173', 'http://localhost:3000']));
            process.env.CORS_ORIGIN = '*';
            expect(() => jest.isolateModules(() => require('../src/config'))).toThrow('CORS_ORIGIN');
        }
        delete process.env.CONSTELLA_DESKTOP_RUNTIME;
        process.env.CORS_ORIGIN = 'https://example.invalid,http://localhost:5173';
        expect(() => jest.isolateModules(() => require('../src/config'))).not.toThrow();
        process.env.CORS_ORIGIN = 'https://example.invalid,null';
        expect(() => jest.isolateModules(() => require('../src/config'))).not.toThrow();
        process.env.JWT_SECRET = 'changeme';
        expect(() => jest.isolateModules(() => require('../src/config'))).toThrow('JWT_SECRET');
    } finally {
        process.env = original;
    }
});

test('default development configuration keeps room data in persistent SQLite', () => {
    const original = { ...process.env };
    try {
        process.env.NODE_ENV = 'development';
        process.env.JWT_SECRET = 'test-development-secret-long-enough-142';
        delete process.env.CONSTELLA_CONFIG_DIR;
        jest.isolateModules(() => {
            const { config } = require('../src/config');
            expect(config.database.type).toBe('sqlite');
            expect(config.database.sqlite.filepath).toBe('./data/constella-dev.db');
        });
    } finally {
        process.env = original;
    }
});
