// abs-auto-kindle.ts
// Sends new ebooks from Audiobookshelf to a Kindle. Runs in a loop.
// Needs Node 23.6+ (runs .ts files directly) and uses the built-in node:sqlite module.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// ---------- Types ----------

interface Config {
  serverUrl: string
  apiToken: string
  deviceName: string
  libraryIds: string[]
  checkLimit: number
  intervalMinutes: number
  delayBetweenSendsMs: number
  requestTimeoutMs: number
  dbPath: string
  legacyJsonPath: string
}

// Only the ABS response fields this script uses.
interface AbsLibrary {
  id: string
  mediaType: 'book' | 'podcast'
}

interface AbsLibraryItem {
  id: string
  media?: {
    ebookFormat?: string | null
    ebookFile?: unknown
    metadata?: { title?: string | null }
  }
}

interface LibrariesResponse {
  libraries: AbsLibrary[]
}

interface LibraryItemsResponse {
  results?: AbsLibraryItem[]
}

type SentSource = 'sent' | 'baseline' | 'import'

interface Store {
  isSent(id: string): boolean
  markSent(id: string, title: string | null, source: SentSource): void
  isInitialized(): boolean
  setInitialized(): void
  count(): number
  transaction(fn: () => void): void
  close(): void
}

// ---------- Config ----------

function toInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const env = process.env
const dbPath = env.DB_PATH || '/data/abs-auto-kindle.db'

const CONFIG: Config = {
  serverUrl: (env.ABS_URL || 'http://host.docker.internal:13378').replace(/\/+$/, ''),
  apiToken: env.ABS_API_TOKEN || '',
  deviceName: env.DEVICE_NAME || '',
  libraryIds: (env.LIBRARY_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
  checkLimit: toInt(env.CHECK_LIMIT, 50),
  intervalMinutes: toInt(env.INTERVAL_MINUTES, 15),
  delayBetweenSendsMs: toInt(env.SEND_DELAY_MS, 5000),
  requestTimeoutMs: toInt(env.REQUEST_TIMEOUT_MS, 60000),
  dbPath,
  legacyJsonPath: env.LEGACY_JSON_PATH || path.join(path.dirname(dbPath), 'sent-books.json')
}

const log = (msg: string): void => console.log(`[${new Date().toISOString()}] ${msg}`)

// fetch() hides the real network error (e.g. ECONNREFUSED) in err.cause.
function errText(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = err.cause as { code?: string; message?: string } | undefined
  return err.message + (cause ? ` (${cause.code || cause.message})` : '')
}

// ---------- Shutdown handling ----------

let stopping = false
let wakeUp: (() => void) | null = null

function requestStop(signal: NodeJS.Signals): void {
  if (stopping) return
  log(`Received ${signal}. Stopping after the current step...`)
  stopping = true
  wakeUp?.()
}
process.on('SIGTERM', requestStop)
process.on('SIGINT', requestStop)

// Sleep that ends early when a stop is requested.
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (stopping) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      wakeUp = null
      resolve()
    }
    const timer = setTimeout(done, ms)
    wakeUp = done
  })
}

// ---------- Database ----------

function openDb(): Store {
  fs.mkdirSync(path.dirname(CONFIG.dbPath), { recursive: true })
  const db = new DatabaseSync(CONFIG.dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sent_books (
      id TEXT PRIMARY KEY,
      title TEXT,
      source TEXT NOT NULL,          -- 'sent', 'baseline' or 'import'
      sent_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  const stmts = {
    isSent: db.prepare('SELECT 1 FROM sent_books WHERE id = ?'),
    markSent: db.prepare(
      'INSERT OR IGNORE INTO sent_books (id, title, source, sent_at) VALUES (?, ?, ?, ?)'
    ),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'),
    count: db.prepare('SELECT COUNT(*) AS n FROM sent_books')
  }

  return {
    isSent: (id) => stmts.isSent.get(id) !== undefined,
    markSent: (id, title, source) => {
      stmts.markSent.run(id, title, source, new Date().toISOString())
    },
    isInitialized: () => (stmts.getMeta.get('initialized') as { value: string } | undefined)?.value === '1',
    setInitialized: () => {
      stmts.setMeta.run('initialized', '1')
    },
    count: () => Number((stmts.count.get() as { n: number | bigint }).n),
    transaction(fn) {
      db.exec('BEGIN')
      try {
        fn()
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },
    close: () => db.close()
  }
}

// Imports IDs from an old sent-books.json file, one time only.
function importLegacyJson(store: Store): void {
  if (store.isInitialized() || !fs.existsSync(CONFIG.legacyJsonPath)) return
  const data = JSON.parse(fs.readFileSync(CONFIG.legacyJsonPath, 'utf8')) as { sent?: unknown }
  const ids = Array.isArray(data?.sent) ? data.sent.filter((id): id is string => typeof id === 'string') : []
  store.transaction(() => {
    for (const id of ids) store.markSent(id, null, 'import')
    store.setInitialized()
  })
  log(`Imported ${ids.length} sent IDs from ${CONFIG.legacyJsonPath}. First-run baseline is skipped.`)
}

// ---------- ABS API ----------

async function api<T = unknown>(method: 'GET' | 'POST', endpoint: string, body?: object): Promise<T> {
  const res = await fetch(`${CONFIG.serverUrl}${endpoint}`, {
    method,
    headers: { Authorization: `Bearer ${CONFIG.apiToken}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(CONFIG.requestTimeoutMs)
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`${method} ${endpoint} failed: ${res.status} ${text}`)
  }
  const type = res.headers.get('content-type') || ''
  return (type.includes('application/json') ? await res.json() : await res.text()) as T
}

async function getBookLibraryIds(): Promise<string[]> {
  if (CONFIG.libraryIds.length) return CONFIG.libraryIds
  const data = await api<LibrariesResponse>('GET', '/api/libraries')
  return data.libraries.filter((l) => l.mediaType === 'book').map((l) => l.id)
}

async function getNewestItems(libraryId: string): Promise<AbsLibraryItem[]> {
  const data = await api<LibraryItemsResponse>(
    'GET',
    `/api/libraries/${encodeURIComponent(libraryId)}/items?sort=addedAt&desc=1&limit=${CONFIG.checkLimit}`
  )
  return data.results || []
}

const hasEbook = (item: AbsLibraryItem): boolean => Boolean(item.media?.ebookFormat || item.media?.ebookFile)
const titleOf = (item: AbsLibraryItem): string => item.media?.metadata?.title || item.id

// ---------- One check ----------

async function runOnce(store: Store): Promise<void> {
  const firstRun = !store.isInitialized()
  const libraryIds = await getBookLibraryIds()
  if (!libraryIds.length) return log('No book libraries found.')

  // First run: collect every current ebook, mark all as sent, send nothing.
  if (firstRun) {
    const items: AbsLibraryItem[] = []
    for (const libraryId of libraryIds) {
      for (const item of await getNewestItems(libraryId)) {
        if (hasEbook(item)) items.push(item)
      }
    }
    store.transaction(() => {
      for (const item of items) store.markSent(item.id, titleOf(item), 'baseline')
      store.setInitialized()
    })
    return log(`First run: marked ${items.length} existing ebooks as already sent. Nothing was emailed.`)
  }

  let sentCount = 0
  let failedCount = 0
  for (const libraryId of libraryIds) {
    if (stopping) break
    for (const item of await getNewestItems(libraryId)) {
      if (stopping) break
      if (!hasEbook(item) || store.isSent(item.id)) continue
      try {
        log(`Sending "${titleOf(item)}"...`)
        await api('POST', '/api/emails/send-ebook-to-device', {
          libraryItemId: item.id,
          deviceName: CONFIG.deviceName
        })
        store.markSent(item.id, titleOf(item), 'sent')
        sentCount++
        log(`Sent "${titleOf(item)}".`)
        await sleep(CONFIG.delayBetweenSendsMs)
      } catch (err) {
        failedCount++
        log(`FAILED "${titleOf(item)}": ${errText(err)}`)
      }
    }
  }
  log(`Check done. Sent ${sentCount} new ebook(s)${failedCount ? `, ${failedCount} failed (will retry)` : ''}.`)
}

// ---------- Main loop ----------

function checkConfig(): void {
  const missing: string[] = []
  if (!CONFIG.apiToken) missing.push('ABS_API_TOKEN')
  if (!CONFIG.deviceName) missing.push('DEVICE_NAME')
  if (missing.length) {
    log(`ERROR: Missing required setting(s): ${missing.join(', ')}. Set them in the .env file.`)
    process.exit(1)
  }
}

async function main(): Promise<void> {
  checkConfig()
  const store = openDb()
  importLegacyJson(store)

  log(
    `Started. ABS: ${CONFIG.serverUrl}, device: "${CONFIG.deviceName}", ` +
      `interval: ${CONFIG.intervalMinutes} min, DB: ${CONFIG.dbPath} (${store.count()} IDs stored).`
  )

  const runOnlyOnce = CONFIG.intervalMinutes === 0
  while (!stopping) {
    // Runs are sequential, so they can never overlap.
    try {
      await runOnce(store)
    } catch (err) {
      log(`ERROR during check: ${errText(err)}`)
    }
    if (runOnlyOnce) break
    await sleep(CONFIG.intervalMinutes * 60 * 1000)
  }

  store.close()
  log('Stopped.')
}

main().catch((err: unknown) => {
  log(`FATAL: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  process.exit(1)
})
