import request from 'supertest';
import { createHash, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import app from '../src/app';
import { db } from '../src/config/database';
import { config } from '../src/config';
import { RefreshTokenModel } from '../src/models/refreshToken.model';
import { password, register } from './helpers';
import { cleanupTest } from './setup';
afterAll(cleanupTest);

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
