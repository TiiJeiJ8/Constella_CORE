import fs from 'fs';
import os from 'os';
import path from 'path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-142-'));
process.env.NODE_ENV = 'test';
process.env.CONSTELLA_CONFIG_DIR = root;
process.env.CONSTELLA_USER_CONFIG_DIR = root;
process.env.JWT_SECRET = 'constella-isolated-test-secret-at-least-32-characters';
fs.writeFileSync(path.join(root, 'test.yaml'), JSON.stringify({
    app: { env: 'test', apiPrefix: '/api/v1' },
    database: { type: 'sqlite', sqlite: { filepath: path.join(root, 'test.db') } },
    yjs: { persistence: { type: 'memory' } },
    performance: { maintenance: { enabled: false, snapshotRetention: 5 } },
    logging: { level: 'error' },
}));
fs.copyFileSync(path.join(root, 'test.yaml'), path.join(root, 'default.yaml'));

jest.mock('../src/config/logger', () => ({
    __esModule: true,
    default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.setTimeout(20000);
beforeAll(async () => { await require('../src/config/database').db.initialize(); });
export async function cleanupTest() {
    await require('../src/config/database').db.close();
    if (!root.startsWith(path.join(os.tmpdir(), 'constella-142-'))) throw new Error('Unsafe test cleanup');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
