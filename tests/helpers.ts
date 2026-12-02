import request from 'supertest';
import { randomUUID } from 'crypto';
import app from '../src/app';

export const password = 'Isolated-test-password-142';
export async function register() {
    const username = `test_${randomUUID()}`;
    const result = await request(app).post('/api/v1/auth/register').send({ username, email: `${username}@example.invalid`, password });
    if (result.status !== 200) throw new Error(`Registration failed: ${result.status}`);
    return result.body.data as { user: { id: string; username: string; email: string }; access_token: string; refresh_token: string };
}
export async function waitFor(condition: () => boolean, timeout = 6000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for collaboration state');
        await new Promise(resolve => setTimeout(resolve, 15));
    }
}
