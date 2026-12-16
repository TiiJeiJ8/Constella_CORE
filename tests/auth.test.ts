import request from 'supertest';
import { createHash, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import app from '../src/app';
import { db } from '../src/config/database';
import { config } from '../src/config';
import { RefreshTokenModel } from '../src/models/refreshToken.model';
import { password, register } from './helpers';
import { cleanupTest } from './setup';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
afterAll(cleanupTest);

test('authenticated identity binds a persistent service to the verified account', async () => {
    expect((await request(app).get('/api/v1/auth/identity')).status).toBe(401);
    const first = await register();
    const second = await register();
    const readIdentity = (token: string) => request(app).get('/api/v1/auth/identity').set('Authorization', `Bearer ${token}`);
    const identity = await readIdentity(first.access_token);
    expect(identity.status).toBe(200);
    expect(identity.body.data.userId).toBe(first.user.id);
    expect(identity.body.data.serviceId).toMatch(/^[0-9a-f-]{36}$/);
    const anotherAccount = await readIdentity(second.access_token);
    expect(anotherAccount.body.data.serviceId).toBe(identity.body.data.serviceId);
    expect(anotherAccount.body.data.userId).not.toBe(identity.body.data.userId);
    await db.close();
    await db.initialize();
    expect((await readIdentity(first.access_token)).body.data).toEqual(identity.body.data);
});

test('a copied deployment receives a new service identity through the explicit offline rotation command', async () => {
    const account = await register();
    const readIdentity = () => request(app).get('/api/v1/auth/identity').set('Authorization', `Bearer ${account.access_token}`);
    const original = (await readIdentity()).body.data;
    const database = config.database.sqlite.filepath;
    if (!database) throw new Error('The isolated test database is required');
    const clone = path.join(path.dirname(database), 'clone-service.db');
    try {
        await db.close();
        fs.copyFileSync(database, clone);
        config.database.sqlite.filepath = clone;
        await db.initialize();
        expect((await readIdentity()).body.data).toEqual(original);
        await db.close();
        const refused = spawnSync(process.execPath, ['scripts/rotate-service-identity.cjs', '--database', clone], { encoding: 'utf8' });
        expect(refused.status).not.toBe(0);
        const rotated = spawnSync(process.execPath, ['scripts/rotate-service-identity.cjs', '--database', clone, '--confirm-new-service'], { encoding: 'utf8' });
        expect(rotated.status).toBe(0);
        await db.initialize();
        const replaced = (await readIdentity()).body.data;
        expect(replaced.userId).toBe(original.userId);
        expect(replaced.serviceId).not.toBe(original.serviceId);
    } finally {
        await db.close();
        config.database.sqlite.filepath = database;
        await db.initialize();
    }
    expect((await readIdentity()).body.data).toEqual(original);
});

test('username login and legacy email alias keep the authentication contract', async () => {
    const account = await register();
    for (const body of [{ username: account.user.username }, { email: account.user.username }, { username: account.user.username, email: 'ignored-alias' }]) {
        const response = await request(app).post('/api/v1/auth/login').send({ ...body, password });
        expect(response.status).toBe(200);
        expect(response.body.data.user.id).toBe(account.user.id);
        expect(typeof response.body.data.refresh_token).toBe('string');
    }
    expect((await request(app).post('/api/v1/auth/login').send({ username: '', email: account.user.username, password })).status).toBe(400);
    expect((await request(app).post('/api/v1/auth/login').send({ username: account.user.username, password: 'wrong' })).status).toBe(401);
});

test('registration distinguishes duplicate usernames and emails', async () => {
    const account = await register();
    const duplicateName = await request(app).post('/api/v1/auth/register').send({ username: account.user.username, email: 'other@example.invalid', password });
    const duplicateEmail = await request(app).post('/api/v1/auth/register').send({ username: randomUUID(), email: account.user.email, password });
    expect(duplicateName.status).toBe(409);
    expect(duplicateEmail.status).toBe(409);
    expect(duplicateName.body.data).not.toBe(duplicateEmail.body.data);
});

test('new refresh tokens are digests at rest and preserve the refresh response', async () => {
    const account = await register();
    const rows = await db.query('SELECT * FROM refresh_tokens WHERE user_id = $1', [account.user.id]);
    expect(rows.rows[0].token).toBe(createHash('sha256').update(account.refresh_token).digest('hex'));
    const response = await request(app).post('/api/v1/auth/refresh').send({ refresh_token: account.refresh_token });
    expect(response.status).toBe(200);
    expect(Object.keys(response.body.data)).toEqual(['access_token']);
    await RefreshTokenModel.revoke(account.refresh_token);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refresh_token: account.refresh_token })).status).toBe(401);
});

async function insertLegacy(userId: string, options: { expired?: boolean; revoked?: boolean } = {}) {
    const token = jwt.sign({ userId, email: 'legacy@example.invalid' }, config.jwt.secret, {
        expiresIn: options.expired ? -60 : 3600, jwtid: randomUUID(),
    });
    const id = randomUUID();
    await db.query(`INSERT INTO refresh_tokens (id, user_id, token, expires_at, revoked, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`, [id, userId, token, new Date(Date.now() + (options.expired ? -60000 : 3600000)), Boolean(options.revoked)]);
    return { id, token };
}

test('plaintext migration is resumable, idempotent and survives a real SQLite restart', async () => {
    const account = await register();
    const valid = await insertLegacy(account.user.id);
    const expired = await insertLegacy(account.user.id, { expired: true });
    const revoked = await insertLegacy(account.user.id, { revoked: true });
    const query = db.query.bind(db);
    let updates = 0;
    const failure = jest.spyOn(db, 'query').mockImplementation(async (sql: string, params?: any[]) => {
        if (/UPDATE refresh_tokens\s+SET token/.test(sql) && ++updates === 2) throw new Error('Simulated migration interruption');
        return query(sql, params);
    });
    await expect(RefreshTokenModel.migratePlaintextTokens()).rejects.toThrow('interruption');
    failure.mockRestore();
    expect(await RefreshTokenModel.migratePlaintextTokens()).toBe(2);
    expect(await RefreshTokenModel.migratePlaintextTokens()).toBe(0);
    await db.close();
    await db.initialize();
    expect(await RefreshTokenModel.migratePlaintextTokens()).toBe(0);
    expect((await request(app).post('/api/v1/auth/refresh').send({ refresh_token: valid.token })).status).toBe(200);
    for (const legacy of [expired, revoked]) {
        expect((await request(app).post('/api/v1/auth/refresh').send({ refresh_token: legacy.token })).status).toBe(401);
    }
    const rows = await db.query('SELECT * FROM refresh_tokens');
    expect(rows.rows.every(row => /^[0-9a-f]{64}$/.test(row.token))).toBe(true);
});
