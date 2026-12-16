const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const Database = require('better-sqlite3')

function main() {
    const args = process.argv.slice(2)
    if (args.length !== 3 || args[0] !== '--database' || args[2] !== '--confirm-new-service') {
        throw new Error('Stop the cloned service, back up its data, then run: node scripts/rotate-service-identity.cjs --database <existing-sqlite-file> --confirm-new-service')
    }
    const target = fs.realpathSync(path.resolve(args[1]))
    if (!fs.statSync(target).isFile()) throw new Error('An existing SQLite database file is required')
    const database = new Database(target, { fileMustExist: true, timeout: 1000 })
    try {
        database.exec('BEGIN EXCLUSIVE')
        const row = database.prepare('SELECT service_id FROM service_identity WHERE id = ?').get('primary')
        if (!row || typeof row.service_id !== 'string') throw new Error('Initialize this service with the current server once before rotating its identity')
        database.prepare('UPDATE service_identity SET service_id = ? WHERE id = ?').run(randomUUID(), 'primary')
        database.exec('COMMIT')
        process.stdout.write('Service identity rotated. Existing client AI settings will remain in the previous service scope.\n')
    } catch (error) {
        if (database.inTransaction) database.exec('ROLLBACK')
        throw error
    } finally {
        database.close()
    }
}
try { main() } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Service identity rotation failed') + '\n')
    process.exitCode = 1
}
