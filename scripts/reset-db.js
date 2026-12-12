#!/usr/bin/env node
// Development data reset. Run only after stopping the development app/server.
// Old data is moved to .cache/dev-db-resets/, never permanently deleted.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const yaml = require('js-yaml');
const Database = require('better-sqlite3');
const { Level } = require('level');

const root = fs.realpathSync(path.resolve(__dirname, '..'));
const inside = candidate => candidate.toLowerCase().startsWith(`${root}${path.sep}`.toLowerCase());

function confined(relative) {
    const target = path.resolve(root, relative);
    if (!inside(target)) throw new Error(`Path is outside this server workspace: ${target}`);
    let current = root;
    for (const part of path.relative(root, target).split(path.sep)) {
        current = path.join(current, part);
        let entry;
        try { entry = fs.lstatSync(current); }
        catch (error) { if (error.code === 'ENOENT') break; throw error; }
        // lstat also detects dangling links, which existsSync would miss.
        if (entry.isSymbolicLink()) throw new Error(`Refusing linked data path: ${current}`);
        if (!inside(fs.realpathSync(current))) throw new Error(`Path resolves outside this server workspace: ${current}`);
    }
    return target;
}

async function requireStopped(port) {
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
        probe.once('error', error => reject(new Error(`Cannot reserve development port ${port} (${error.code}). Close the development app/server before resetting.`)));
        probe.listen(port, '0.0.0.0', resolve);
    });
    return probe;
}

async function reset() {
    require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
    const env = process.env.NODE_ENV || 'development';
    if (!['development', 'development-sqlite'].includes(env)) throw new Error('reset:db only supports development environments.');
    if (process.env.CONSTELLA_CONFIG_DIR && path.resolve(process.env.CONSTELLA_CONFIG_DIR) !== path.join(root, 'config')) {
        throw new Error('Custom configuration directory detected; refusing to reset the default development database.');
    }
    const config = yaml.load(fs.readFileSync(confined(`config/${env}.yaml`), 'utf8'));
    if (config.database?.type !== 'sqlite' || config.yjs?.persistence?.type !== 'leveldb') {
        throw new Error('Expected development SQLite and LevelDB configuration.');
    }
    const database = confined(config.database.sqlite.filepath);
    const yjs = confined(config.yjs.persistence.leveldbPath);
    if (database !== confined('data/constella-dev.db') || yjs !== confined('data/yjs')) {
        throw new Error('Nonstandard development data paths detected; refusing to reset another store.');
    }
    const assets = confined('uploads/assets');
    const port = Number(process.env.PORT || config.app.port);
    // Reserve the listening endpoint as an extra guard. The entire app and
    // watcher must already be stopped: server startup opens the DB first.
    const reservation = await requireStopped(port);
    try {
        if (fs.existsSync(yjs)) {
            const lockCheck = new Level(yjs, { valueEncoding: 'binary' });
            try { await lockCheck.open(); }
            finally { await lockCheck.close(); }
        }
        // Load the same current schema initializer used by the server before
        // moving anything. This also fails early for missing runtime modules.
        process.chdir(root);
        process.env.NODE_ENV = env;
        process.env.CONSTELLA_CONFIG_DIR = path.join(root, 'config');
        require('ts-node/register/transpile-only');
        const { db } = require('../src/config/database.ts');
        require('../src/config/logger.ts').default.silent = true;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backup = confined(path.join('.cache', 'dev-db-resets', stamp));
        const targets = [database, ...['-wal', '-shm', '-journal'].map(suffix => confined(`data/constella-dev.db${suffix}`)), yjs, assets];
        const moved = [];
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.mkdirSync(backup);
        try {
            for (const target of targets) {
                if (!fs.existsSync(target)) continue;
                // Recheck resolved source and destination immediately before
                // each move, including recursive directory moves on Windows.
                confined(path.relative(root, target));
                const destination = confined(path.join(path.relative(root, backup), path.relative(root, target)));
                fs.mkdirSync(path.dirname(destination), { recursive: true });
                fs.renameSync(target, destination);
                moved.push({ target, destination });
            }
        } catch (error) {
            const failures = [];
            for (const item of moved.reverse()) {
                try {
                    confined(path.relative(root, item.destination));
                    confined(path.relative(root, item.target));
                    fs.renameSync(item.destination, item.target);
                } catch (rollbackError) { failures.push(rollbackError.message); }
            }
            if (failures.length) throw new Error(`Backup move failed (${error.message}); restore failures: ${failures.join('; ')}. Backup: ${backup}`);
            throw error;
        }
        try {
            try { await db.initialize(); }
            finally { await db.close(); }
            const freshYjs = new Level(yjs, { valueEncoding: 'binary' });
            try {
                await freshYjs.open();
                if ((await freshYjs.iterator().all()).length !== 0) throw new Error('New Yjs store is not empty.');
            } finally { await freshYjs.close(); }
            fs.mkdirSync(assets, { recursive: true });
            if (fs.readdirSync(assets).length !== 0) throw new Error('New asset directory is not empty.');
            const freshDb = new Database(database, { readonly: true, fileMustExist: true });
            let counts;
            try {
                const tables = freshDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
                counts = Object.fromEntries(tables.map(({ name }) => {
                    if (!/^[a-z_]+$/.test(name)) throw new Error('Unexpected database table name.');
                    return [name, freshDb.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get().count];
                }));
                if (!tables.length || Object.values(counts).some(count => count !== 0)) throw new Error('Fresh database verification failed.');
                if (freshDb.pragma('quick_check', { simple: true }) !== 'ok') throw new Error('SQLite integrity check failed.');
            } finally { freshDb.close(); }
            const result = { initialized: true, environment: env, backup, moved: moved.map(item => path.relative(root, item.target)), counts, yjsEntries: 0, assetFiles: 0 };
            fs.writeFileSync(path.join(backup, 'reset-result.json'), `${JSON.stringify(result, null, 2)}\n`);
            console.log(JSON.stringify(result, null, 2));
            console.log('\nDevelopment data initialized. Start the app with npm run dev from the web directory, then register/sign in again.');
        } catch (error) {
            console.error(`Initialization failed. Original data is preserved at: ${backup}`);
            throw error;
        }
    } finally {
        await new Promise(resolve => reservation.close(resolve));
    }
}

reset().catch(error => {
    console.error(`Development database reset failed: ${error.message}`);
    process.exitCode = 1;
});
