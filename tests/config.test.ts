import { cleanupTest } from './setup';
import fs from 'fs';
import os from 'os';
import path from 'path';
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

test('production accepts a JWT secret file and rejects conflicting sources', () => {
    const original = { ...process.env };
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-jwt-config-'));
    const filePath = path.join(directory, 'jwt-secret');
    fs.writeFileSync(filePath, 'file-based-jwt-secret-for-production-validation-1234567890\n', { mode: 0o600 });
    try {
        process.env.NODE_ENV = 'production';
        process.env.CORS_ORIGIN = 'https://example.invalid';
        delete process.env.JWT_SECRET;
        process.env.JWT_SECRET_FILE = filePath;
        jest.isolateModules(() => {
            const { config } = require('../src/config');
            expect(config.jwt.secret).toBe('file-based-jwt-secret-for-production-validation-1234567890');
        });
        process.env.JWT_SECRET = 'environment-jwt-secret-for-production-validation-1234567890';
        expect(() => jest.isolateModules(() => require('../src/config'))).toThrow('Configure either JWT_SECRET or JWT_SECRET_FILE');
    } finally {
        process.env = original;
        fs.rmSync(directory, { recursive: true, force: true });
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
