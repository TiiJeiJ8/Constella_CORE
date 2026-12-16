import { db } from './database';

export async function getServiceIdentity(): Promise<string> {
    const result = await db.query<{ id: string; service_id: string }>('SELECT * FROM service_identity WHERE id = $1', ['primary']);
    const serviceId = result.rows[0]?.service_id;
    if (typeof serviceId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(serviceId)) {
        throw new Error('Service identity is unavailable');
    }
    return serviceId;
}
