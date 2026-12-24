// Local, isolated release acceptance. Requires Docker Compose and Node 22.12.0.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto')
const assert = require('node:assert/strict'), net = require('node:net')
const { spawnSync } = require('node:child_process'), { once } = require('node:events')
const Y = require('yjs'), { WebsocketProvider } = require('y-websocket'), WebSocket = require('ws')
const root = path.resolve(__dirname, '..')
const version = require(path.join(root, 'package.json')).version.replace(/^v/, '')
const reportDir = path.join(root, '.cache', `release-${version}`)
fs.mkdirSync(reportDir, { recursive: true })
const env = { ...process.env, JWT_SECRET: crypto.randomBytes(48).toString('hex'), CORS_ORIGIN: 'http://localhost:5173' }
const composeArgs = ['compose', '--project-name', `constella-${version.replace(/\./g, '')}-validation-${Date.now()}`, '--file', path.join(root, 'docker-compose.yml')]
const clients = []
let base, roomId, owner, peer, asset, snapshotId
const password = crypto.randomBytes(18).toString('base64url')
function docker(args, compose = false) {
    const result = spawnSync('docker', [...(compose ? composeArgs : []), ...args], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: args[0] === 'build' ? 600000 : 120000 })
    if (result.status !== 0) throw new Error(`Docker ${args[0]} failed: ${result.stderr || result.error || result.stdout}`)
    return result.stdout.trim()
}
async function api(route, { method = 'GET', body, account = owner } = {}) {
    const result = await fetch(`${base}/api/v1${route}`, { method,
        headers: { Connection: 'close', ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(account ? { Authorization: `Bearer ${account.access_token}` } : {}) },
        body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) })
    assert.ok(result.ok, `${method} ${route}: HTTP ${result.status}`)
    return (await result.json()).data
}
async function wait(condition) {
    const end = Date.now() + 15000
    while (!condition()) { if (Date.now() > end) throw new Error('Collaboration timed out'); await new Promise(r => setTimeout(r, 25)) }
}
async function connect(account) {
    const relay = await api(`/rooms/${roomId}/relay-token`, { method: 'POST', body: {}, account })
    const collaboration = await api(`/rooms/${roomId}/collaboration-state`, { account })
    const doc = new Y.Doc()
    const provider = new WebsocketProvider(base.replace('http:', 'ws:') + '/ws', roomId, doc, {
        WebSocketPolyfill: WebSocket, params: { token: relay.relay_token, protocol: '1', generation: String(collaboration.generation) }, disableBc: true, connect: false,
    })
    provider.messageHandlers[4] = () => undefined
    const value = { doc, provider }; clients.push(value); provider.connect()
    await wait(() => provider.synced)
    return value
}
function closeClients() { clients.splice(0).forEach(({ provider, doc }) => { provider.destroy(); doc.destroy() }) }
async function verifyPersisted() {
    const login = await api('/auth/login', { method: 'POST', body: { email: owner.user.username, password }, account: null })
    const rooms = await api('/rooms', { account: login })
    assert.ok(rooms.rooms.some(room => room.id === roomId))
    assert.ok((await api(`/rooms/${roomId}/snapshots`)).snapshots.some(snapshot => snapshot.id === snapshotId))
    assert.equal((await api(`/rooms/${roomId}/snapshots/${snapshotId}`)).snapshot.state.nodes[0].rotation, 19)
    const loaded = await connect(owner)
    assert.equal(loaded.doc.getMap('nodes').get('persisted-node').get('x'), 314)
    assert.ok(loaded.doc.getMap('edges').has('persisted-edge'))
    assert.ok(loaded.doc.getMap('nodes').has('offline-container-node'))
    const response = await fetch(base + asset.url)
    assert.equal(response.status, 200)
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), asset.sha256)
    closeClients()
}
async function main() {
    const probe = net.createServer().listen(0, '127.0.0.1'); await once(probe, 'listening')
    env.PORT = String(probe.address().port); await new Promise(r => probe.close(r)); base = `http://127.0.0.1:${env.PORT}`
    docker(['config', '--quiet'], true)
    docker(['build', 'core'], true)
    docker(['up', '-d', '--no-build', '--wait', '--wait-timeout', '90'], true)
    console.log('Initial container is healthy')
    const container = docker(['ps', '-q', 'core'], true)
    const nodeVersion = docker(['exec', container, 'node', '--version']); assert.equal(nodeVersion, 'v22.12.0')
    const health = JSON.parse(docker(['inspect', '--format', '{{json .State.Health}}', container])); assert.equal(health.Status, 'healthy')
    const username = `container_${crypto.randomBytes(6).toString('hex')}`
    owner = await api('/auth/register', { method: 'POST', body: { username, email: `${username}@example.invalid`, password }, account: null })
    console.log('Registration succeeded')
    peer = await api('/auth/register', { method: 'POST', body: { username: `${username}_peer`, email: `${username}_peer@example.invalid`, password }, account: null })
    roomId = (await api('/rooms', { method: 'POST', body: { name: `Docker ${version} acceptance` } })).room.id
    await api(`/rooms/${roomId}/join`, { method: 'POST', body: {}, account: peer })
    const first = await connect(owner), second = await connect(peer)
    first.doc.getMap('nodes').set('persisted-node', new Y.Map([['x', 314], ['rotation', 19]]))
    first.doc.getMap('edges').set('persisted-edge', new Y.Map([['label', 'durable']]))
    await wait(() => second.doc.getMap('edges').has('persisted-edge'))
    const state = { nodes: [{ id: 'persisted-node', x: 314, rotation: 19 }], edges: [{ id: 'persisted-edge', label: 'durable' }] }
    snapshotId = (await api(`/rooms/${roomId}/snapshots`, { method: 'POST', body: { name: 'Docker snapshot', auto: false, state } })).snapshot.id
    first.doc.getMap('nodes').get('persisted-node').set('x', 999)
    await wait(() => second.doc.getMap('nodes').get('persisted-node')?.get('x') === 999)
    await api(`/rooms/${roomId}/snapshots/${snapshotId}/restore`, { method: 'POST', body: {} })
    await wait(() => second.doc.getMap('nodes').get('persisted-node')?.get('x') === 314)
    first.provider.disconnect()
    first.doc.getMap('nodes').set('offline-container-node', new Y.Map([['x', 42]]))
    first.provider.params.generation = String(first.doc.getMap('collaboration').get('generation') || 0)
    first.provider.connect()
    await wait(() => second.doc.getMap('nodes').has('offline-container-node'))
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const form = new FormData(); form.set('file', new Blob([image], { type: 'image/png' }), 'acceptance.png')
    asset = { ...await api(`/rooms/${roomId}/assets`, { method: 'POST', body: form }), sha256: crypto.createHash('sha256').update(image).digest('hex') }
    closeClients()
    console.log('Sync, restore, offline edits and upload succeeded')
    docker(['restart', 'core'], true)
    docker(['up', '-d', '--no-build', '--wait', '--wait-timeout', '90'], true)
    await verifyPersisted()
    console.log('Restart persistence succeeded')
    docker(['up', '-d', '--no-build', '--force-recreate', '--wait', '--wait-timeout', '90'], true)
    await verifyPersisted()
    console.log('Recreation persistence succeeded')
    const logs = docker(['logs', '--no-color', 'core'], true)
    assert.ok(!logs.includes('Forced shutdown'))
    const result = { measuredAt: new Date().toISOString(), nodeVersion, health: health.Status,
        registration: true, legacyUsernameLogin: true, roomFlow: true, uploadHash: true, yjsSync: true,
        snapshotRestore: true, offlineReconnect: true, sqliteRestartAndRecreate: true,
        leveldbRestartAndRecreate: true, uploadsRestartAndRecreate: true,
        version,
        imageId: docker(['image', 'inspect', '--format', '{{.Id}}', `constella-core-api:${version}`]),
        baseImageDigests: JSON.parse(docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', 'node:22.12.0-bookworm-slim'])) }
    fs.writeFileSync(path.join(reportDir, 'docker-result.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify(result, null, 2))
}
main().catch(error => {
    try { fs.writeFileSync(path.join(reportDir, 'docker-failure.log'), docker(['logs', '--no-color', 'core'], true)) } catch {}
    console.error(error.stack); if (error.cause) console.error(error.cause); process.exitCode = 1
}).finally(() => {
    closeClients()
    try { docker(['down', '--volumes'], true) } catch (error) { console.error(error.message); process.exitCode = 1 }
})
