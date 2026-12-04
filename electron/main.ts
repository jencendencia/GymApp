import { app, BrowserWindow, ipcMain, dialog, screen, session, shell, safeStorage, protocol, net, WebContents } from 'electron'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import Database from 'better-sqlite3'
import AdmZip from 'adm-zip'
import nodemailer from 'nodemailer'
import { autoUpdater } from 'electron-updater'
import { todayLocal, nowUtc, validateMember, validatePlan, validatePayment, validateCoach, validateUser, validateCheckin, clampNumber, isNonEmptyString, escapeLike, addDays, REFERRAL_POINTS, FREE_MONTH_POINTS, FREE_MONTH_DAYS } from './utils'
import { Worker } from 'worker_threads'
import * as sms from './sms'

// P4: the global, one-time membership registration cost (a setting, NOT per-plan).
// Charged when a client toggles "Is a Member" at enrollment, on top of the plan price.
// The renderer reads it via get-setting('membership_cost'); the main process only
// needs the key when migrating legacy per-plan costs.
const MEMBERSHIP_COST_KEY = 'membership_cost'

// Normalize a plan payload from the renderer: coerce numerics and accept legacy
// `membership_cost` payloads (pre-refactor clients) by dropping the field.
function modelPlan(plan: any) {
  return {
    name: plan?.name,
    type: plan?.type,
    duration_days: plan?.duration_days,
    sessions: plan?.sessions,
    price: plan?.price,
    members_only: plan?.members_only ? 1 : 0,
    promo_price: plan?.promo_price ?? null,
  }
}

let mainWindow: BrowserWindow | null = null
let kioskWindow: BrowserWindow | null = null
let db: Database.Database | null = null

// ── Native fingerprint worker bridge ──
// The U.are.U fingerprint service runs inside a worker thread (fingerprint.worker.ts)
// so the blocking dpfpdd_capture never freezes the main process. koffi's registered
// callbacks (.register/.async) crash on some Windows machines, so the worker uses
// plain synchronous FFI calls instead — the renderer talks to it through these
// request/response IPC handlers.
let fpWorker: Worker | null = null
let fpReqSeq = 0
const fpPending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>()

function fpWorkerPath(): string {
  const p = path.join(__dirname, 'fingerprint.worker.js')
  // Packaged apps: prefer the asar-unpacked copy (Node worker_threads cannot
  // load scripts from inside an asar archive).
  const unpacked = p.replace('app.asar', 'app.asar.unpacked')
  return fs.existsSync(unpacked) ? unpacked : p
}

function ensureFpWorker(): Worker {
  if (fpWorker) return fpWorker
  fpWorker = new Worker(fpWorkerPath(), {
    workerData: { libDirs: [app.getPath('userData'), path.dirname(process.execPath)] },
  })
  fpWorker.on('message', (msg: any) => {
    const p = fpPending.get(msg?.id)
    if (!p) return
    fpPending.delete(msg.id)
    if (msg.ok) p.resolve(msg.data)
    else p.reject(new Error(msg.error || 'Fingerprint worker error'))
  })
  fpWorker.on('error', (err: Error) => {
    logMain('error', 'Fingerprint worker error', { error: err.message })
    fpPending.forEach((p) => p.reject(err))
    fpPending.clear()
  })
  fpWorker.on('exit', () => {
    fpWorker = null
    fpPending.forEach((p) => p.reject(new Error('Fingerprint worker exited')))
    fpPending.clear()
  })
  return fpWorker
}

// Send a request to the fingerprint worker and resolve with its reply.
function fpCall(type: string, payload?: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = ++fpReqSeq
    fpPending.set(id, { resolve, reject })
    try {
      ensureFpWorker().postMessage({ id, type, ...(payload || {}) })
    } catch (error) {
      fpPending.delete(id)
      reject(error)
    }
  })
}

async function shutdownFpWorker() {
  if (!fpWorker) return
  const worker = fpWorker
  // Give the worker a moment to release the reader/libs (dpfpdd_close/exit)
  // before terminating; if it's stuck in a capture slice, terminate anyway.
  const done = new Promise<void>((resolve) => {
    try {
      worker.postMessage({ id: -1, type: 'shutdown' })
    } catch {
      // ignore
    }
    const timer = setTimeout(resolve, 1200)
    worker.once('message', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  await done
  worker.terminate()
  fpWorker = null
  fpPending.forEach((p) => p.reject(new Error('Fingerprint worker shut down')))
  fpPending.clear()
}

// ── Local renderer server (WebAuthn origin fix) ──
// Chromium only exposes the WebAuthn fingerprint API (Windows Hello) to HTTPS,
// localhost, or extension origins — a file:// renderer throws "only available to
// HTTPS origins with valid certificates...". In production the built renderer is
// served over http://localhost:<port> so fingerprint enrollment and kiosk
// scanning work. Dev mode keeps using the Vite dev server (already localhost).
let rendererServer: http.Server | null = null
let rendererPort = 0
const RENDERER_DIST = path.join(__dirname, '../dist')

// ── Cross-window data refresh (P2 6.5) ──
// The renderer data bus (useDataVersion) is per-window. When a mutation happens
// in one window (e.g. a check-in on the kiosk), notify every OTHER window so
// their dashboards/lists refresh in real time. The sender is excluded — it
// already bumps its own bus via notifyDataChanged().
function broadcastDataChanged(sender?: WebContents) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed() && win.webContents !== sender) {
      win.webContents.send('data-changed')
    }
  }
}

// ── Kiosk window status ──
// The dashboard shows whether the kiosk window is open/closed and disables the
// 'Open Kiosk' button while it is. Whenever the kiosk window is created or
// closed (from any window or the display auto-launch), broadcast the status so
// every renderer's UI stays in sync in real time.
function broadcastKioskStatus() {
  const open = !!(kioskWindow && !kioskWindow.isDestroyed())
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('kiosk-status-changed', open)
    }
  }
}

// ── Fingerprint template validation ──
// Valid enrollment templates are ANSI-378 FMDs: >= 26 bytes starting with the
// "FMR\0" record-header magic (46 4D 52 00). Older builds stored Windows Hello
// WebAuthn credential IDs (32-byte random blobs) as "templates" instead —
// dpfj_identify rejects the WHOLE 1:N call when any entry is malformed, so such
// rows must be filtered out everywhere templates are read, and purged once at
// startup so they never poison kiosk matching again.
function isValidFmd(template: any): boolean {
  try {
    const buf = Buffer.isBuffer(template) ? template : Buffer.from(String(template || ''), 'base64')
    return buf.length >= 26 && buf.toString('latin1', 0, 4) === 'FMR\u0000'
  } catch {
    return false
  }
}

// ── App icon ──
// Resolve the icon path for the window/taskbar. Works in dev (project root) and
// in the packaged app where Repcheck_icon.png is bundled at the app root.
function appIconPath(): string {
  return path.join(__dirname, '../Repcheck_icon.png')
}

// ── Password hashing (scrypt with per-user salt) ──
const SCRYPT_KEYLEN = 64
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }
const SCRYPT_PREFIX = 'scrypt$'

// Hash a password into the portable format: scrypt$N$r$p$saltHex$hashHex
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS)
  return `${SCRYPT_PREFIX}${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString('hex')}$${hash.toString('hex')}`
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb)
}

// Verify a password against a stored hash. Supports both the new scrypt format
// and legacy unsalted SHA-256 hashes (so existing users can still log in).
function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored || typeof stored !== 'string') return false
  if (stored.startsWith(SCRYPT_PREFIX)) {
    const parts = stored.split('$')
    if (parts.length !== 6) return false
    const n = Number(parts[1])
    const r = Number(parts[2])
    const p = Number(parts[3])
    const salt = Buffer.from(parts[4], 'hex')
    const expected = Buffer.from(parts[5], 'hex')
    if (!n || !r || !p || salt.length === 0 || expected.length === 0) return false
    try {
      const actual = crypto.scryptSync(password, salt, expected.length, { N: n, r, p })
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
    } catch {
      return false
    }
  }
  // Legacy SHA-256 hash
  const legacy = crypto.createHash('sha256').update(password).digest('hex')
  return timingSafeEqualStr(legacy, stored)
}

// ── Secret settings encryption at rest (Electron safeStorage / DPAPI on Windows) ──
// Secrets (SMTP password, owner email) are stored in the DB encrypted with safeStorage
// so a copied database file doesn't leak credentials. Values are prefixed so we can
// distinguish ciphertext from legacy plaintext and from non-secret settings.
const SECRET_PREFIX = 'enc:v1:'
const SECRET_KEYS = new Set(['smtpPass', 'reportOwnerEmail', 'backupPassword', 'cloudApiKey', 'cloudApiUsername'])

function isSecretSetting(key: string): boolean {
  return SECRET_KEYS.has(key)
}

function encryptSecret(value: string): string {
  if (!value) return value
  if (value.startsWith(SECRET_PREFIX)) return value // already encrypted
  if (!safeStorage.isEncryptionAvailable()) {
    logMain('warn', 'safeStorage unavailable — storing secret in plaintext')
    return value
  }
  try {
    const buf = safeStorage.encryptString(value)
    return SECRET_PREFIX + buf.toString('base64')
  } catch (error: any) {
    logMain('error', 'Failed to encrypt secret setting', { error: error.message })
    return value
  }
}

export function decryptSecret(value: string | null | undefined): string {
  if (!value) return value || ''
  if (!value.startsWith(SECRET_PREFIX)) return value // legacy plaintext or non-secret
  if (!safeStorage.isEncryptionAvailable()) {
    logMain('warn', 'safeStorage unavailable — cannot decrypt secret')
    return ''
  }
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(SECRET_PREFIX.length), 'base64'))
  } catch (error: any) {
    // e.g. DB copied to another machine/user where DPAPI cannot decrypt
    logMain('error', 'Failed to decrypt secret setting', { error: error.message })
    return ''
  }
}

// ── Login rate limiting (in-memory, per-username lockout) ──
const MAX_LOGIN_ATTEMPTS = 5
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000 // 15 minutes
const loginAttempts = new Map<string, { count: number; lockedUntil: number }>()

// Last staff member who logged in — used to attribute the automated end-of-day
// report email (and any other background-generated reports) to a real person.
let lastLoggedInUser: { display_name?: string | null; username?: string; role?: string } | null = null

function recordFailedLogin(username: string) {
  const key = username.toLowerCase()
  const now = Date.now()
  const entry = loginAttempts.get(key)
  if (!entry || now > entry.lockedUntil) {
    loginAttempts.set(key, { count: 1, lockedUntil: 0 })
    return
  }
  const count = entry.count + 1
  const lockedUntil = count >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_LOCKOUT_MS : entry.lockedUntil
  loginAttempts.set(key, { count, lockedUntil })
}

// ── Structured file logging (P2 6.8) ──
// Writes rotating JSONL logs to userData/logs/repcheck.log (max ~2MB per file, keeps 3).
// Exported so the SMS module can log provider responses for diagnosis.
export function logMain(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    const file = path.join(logDir, 'repcheck.log')
    const line = JSON.stringify({ ts: new Date().toISOString(), level, message, meta })
    fs.appendFileSync(file, line + '\n')
    // Rotate when file exceeds ~2MB
    if (fs.statSync(file).size > 2 * 1024 * 1024) {
      fs.renameSync(file, `${file}.1`)
      try { fs.renameSync(`${file}.1`, `${file}.2`) } catch { /* keep oldest */ }
    }
  } catch {
    // logging must never crash the app
  }
}

// Format an activity-log actor from a staff row: "Display Name (Role)" with a
// username fallback, so the audit trail records the real person's name and role
// instead of a generic "staff" label (P2 6.9 / Activity Log identity fix).
function logActorLabel(user: { display_name?: string | null; username?: string; role?: string } | null | undefined): string {
  if (!user) return 'staff'
  const name = user.display_name || user.username || 'staff'
  const role = user.role === 'admin' ? 'Admin' : user.role === 'staff' ? 'Staff' : ''
  return role ? `${name} (${role})` : name
}

// Returns remaining lockout ms (0 if not locked)
function isLoginLocked(username: string): number {
  const key = username.toLowerCase()
  const entry = loginAttempts.get(key)
  if (!entry || !entry.lockedUntil) return 0
  const now = Date.now()
  if (now < entry.lockedUntil) return entry.lockedUntil - now
  loginAttempts.delete(key)
  return 0
}

function initDatabase() {
  const dbPath = path.join(app.getPath('userData'), 'repcheck.db')
  db = new Database(dbPath)
  
  // Enable WAL mode for better performance
  db.pragma('journal_mode = WAL')
  // Enforce foreign key constraints (P1 3.4) — soft-deletes keep history and prevent orphans
  db.pragma('foreign_keys = ON')

  // Create tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('monthly', 'quarterly', 'annual', 'session_pack', 'family', 'daily')),
      duration_days INTEGER,
      sessions INTEGER,
      price REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS coaches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      specialty TEXT,
      professional_fee REAL DEFAULT 0,
      professional_fee_daily REAL DEFAULT 0,
      archived INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      photo TEXT,
      emergency_contact TEXT,
      emergency_phone TEXT,
      plan_id INTEGER,
      plan_start DATE,
      plan_end DATE,
      height REAL,
      weight REAL,
      birthday DATE,
      coach_id INTEGER,
      coaching_start DATE,
      coaching_end DATE,
      sessions_used INTEGER DEFAULT 0,
      balance REAL DEFAULT 0,
      status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'expired')),
      archived INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      waiver_template_id INTEGER DEFAULT NULL,
      -- Referral rewards (P2 5.8): who referred this member + the member's reward points balance
      referrer_id INTEGER DEFAULT NULL,
      points INTEGER DEFAULT 0,
      FOREIGN KEY (plan_id) REFERENCES plans(id),
      FOREIGN KEY (coach_id) REFERENCES coaches(id)
    );

    CREATE TABLE IF NOT EXISTS waiver_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fingerprint_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      template BLOB NOT NULL,
      quality REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    -- Staff/admin fingerprint templates (P2 6.9): enrolled in Users → used for
    -- kiosk executive intercept (admin daily report) + fingerprint login.
    CREATE TABLE IF NOT EXISTS staff_fingerprints (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      staff_id INTEGER NOT NULL,
      template BLOB NOT NULL,
      quality REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (staff_id) REFERENCES staff(id)
    );

    CREATE TABLE IF NOT EXISTS checkins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      method TEXT NOT NULL CHECK(method IN ('fingerprint', 'manual')),
      match_confidence REAL,
      status TEXT DEFAULT 'success' CHECK(status IN ('success', 'failed', 'override')),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('new_plan', 'renewal', 'top_up')),
      plan_id INTEGER,
      payment_method TEXT DEFAULT 'cash',
      transaction_ref TEXT,
      staff_id INTEGER,
      status TEXT DEFAULT 'completed' CHECK(status IN ('completed', 'refunded', 'voided')),
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (member_id) REFERENCES members(id),
      FOREIGN KEY (plan_id) REFERENCES plans(id)
    );

    CREATE TABLE IF NOT EXISTS coach_fee_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coach_id INTEGER NOT NULL,
      member_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      notes TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (coach_id) REFERENCES coaches(id),
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    CREATE TABLE IF NOT EXISTS staff (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'staff' CHECK(role IN ('admin', 'staff')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      details TEXT,
      user TEXT DEFAULT 'staff',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      type TEXT NOT NULL DEFAULT 'renewal_reminder',
      channel TEXT NOT NULL DEFAULT 'email',
      sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (member_id) REFERENCES members(id)
    );

    -- Guest / trial check-ins (P2 5.1) — day-pass or trial visitors without a full member record
    CREATE TABLE IF NOT EXISTS guest_checkins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT,
      type TEXT NOT NULL DEFAULT 'guest' CHECK(type IN ('guest', 'trial')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      checked_out_at DATETIME DEFAULT NULL
    );

    -- Cloud SMS outbox (PhilSMS — PHILSMS_SETUP_GUIDE.md). Messages are queued
    -- PENDING and the queue worker sends them (retries up to 5x, then FAILED).
    CREATE TABLE IF NOT EXISTS sms_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient TEXT NOT NULL,
      sender_id TEXT,
      message TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'plain' CHECK(type IN ('plain', 'unicode')),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'SENT', 'FAILED')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      sent_at DATETIME
    );

    CREATE INDEX IF NOT EXISTS idx_sms_logs_status ON sms_logs(status);
  `)

  // Migrate existing databases: add columns if they don't exist
  const columnsToAdd = [
    { table: 'members', column: 'height', def: 'REAL DEFAULT NULL' },
    { table: 'members', column: 'weight', def: 'REAL DEFAULT NULL' },
    { table: 'members', column: 'birthday', def: 'DATE DEFAULT NULL' },
    { table: 'members', column: 'coach_id', def: 'INTEGER DEFAULT NULL REFERENCES coaches(id)' },
    { table: 'members', column: 'coaching_start', def: 'DATE DEFAULT NULL' },
    { table: 'members', column: 'coaching_end', def: 'DATE DEFAULT NULL' },
    { table: 'coaches', column: 'professional_fee', def: 'REAL DEFAULT 0' },
    { table: 'coaches', column: 'professional_fee_daily', def: 'REAL DEFAULT 0' },
    { table: 'members', column: 'coach_fee_type', def: "TEXT DEFAULT 'monthly'" },
    { table: 'payments', column: 'payment_method', def: 'TEXT DEFAULT \'cash\'' },
    { table: 'payments', column: 'transaction_ref', def: 'TEXT DEFAULT NULL' },
    { table: 'payments', column: 'staff_id', def: 'INTEGER DEFAULT NULL' },
    { table: 'checkins', column: 'checked_out_at', def: 'DATETIME DEFAULT NULL' },
    { table: 'guest_checkins', column: 'checked_out_at', def: 'DATETIME DEFAULT NULL' },
    { table: 'members', column: 'waiver_agreed_at', def: 'DATETIME DEFAULT NULL' },
    { table: 'members', column: 'waiver_template_id', def: 'INTEGER DEFAULT NULL' },
    { table: 'staff', column: 'photo', def: 'TEXT DEFAULT NULL' },
    { table: 'staff', column: 'display_name', def: 'TEXT DEFAULT NULL' },
    { table: 'members', column: 'archived', def: 'INTEGER DEFAULT 0' },
    { table: 'coaches', column: 'archived', def: 'INTEGER DEFAULT 0' },
    { table: 'payments', column: 'status', def: "TEXT DEFAULT 'completed'" },
    { table: 'payments', column: 'note', def: 'TEXT DEFAULT NULL' },
    // P2 5.2: auto-renew flag — renews the plan automatically on expiry
    { table: 'members', column: 'auto_renew', def: 'INTEGER DEFAULT 0' },
    // P2 5.8: referral rewards — who referred this member + reward points balance
    { table: 'members', column: 'referrer_id', def: 'INTEGER DEFAULT NULL' },
    { table: 'members', column: 'points', def: 'INTEGER DEFAULT 0' },
    // P4: members-only plans — only clients flagged is_member can avail these plans
    { table: 'plans', column: 'members_only', def: 'INTEGER DEFAULT 0' },
    // P4: members-only promo price (NULL = no promo) — only is_member clients can avail
    { table: 'plans', column: 'promo_price', def: 'REAL DEFAULT NULL' },
    // P4: membership registration flag — the client opted in as a gym member
    { table: 'members', column: 'is_member', def: 'INTEGER DEFAULT 0' },
    // P3: plan freeze — admin can freeze a member's plan for a set number of days
    { table: 'members', column: 'frozen', def: 'INTEGER DEFAULT 0' },
    { table: 'members', column: 'freeze_reason', def: 'TEXT DEFAULT NULL' },
    { table: 'members', column: 'freeze_days', def: 'INTEGER DEFAULT 0' },
    { table: 'members', column: 'freeze_start', def: 'DATE DEFAULT NULL' },
    { table: 'members', column: 'freeze_end', def: 'DATE DEFAULT NULL' },
    { table: 'members', column: 'freeze_attachment', def: 'TEXT DEFAULT NULL' },
  ]

  for (const col of columnsToAdd) {
    try {
      db!.exec(`ALTER TABLE ${col.table} ADD COLUMN ${col.column} ${col.def}`)
    } catch {
      // Column already exists — ignore
    }
  }

  // P4 migration: membership cost used to live on each plan; now it is one global
  // setting. Adopt the highest per-plan cost as the app-wide value, then drop the
  // legacy column so stale per-plan amounts can never resurface.
  {
    const planCols = (db?.prepare("PRAGMA table_info(plans)").all() as any[]) || []
    if (planCols.some(c => c.name === 'membership_cost')) {
      const highest = db?.prepare('SELECT MAX(membership_cost) as max FROM plans').get() as any
      const legacyCost = Number(highest?.max)
      if (Number.isFinite(legacyCost) && legacyCost > 0) {
        const existing = db?.prepare('SELECT value FROM settings WHERE key = ?').get(MEMBERSHIP_COST_KEY) as any
        if (!existing?.value) {
          db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(MEMBERSHIP_COST_KEY, String(legacyCost))
        }
      }
      db?.exec('ALTER TABLE plans DROP COLUMN membership_cost')
    }
  }

  // Seed default admin if no staff exist
  const staffCount = db?.prepare('SELECT COUNT(*) as count FROM staff').get() as any
  if (staffCount && staffCount.count === 0) {
    const hash = hashPassword('admin')
    db?.prepare('INSERT INTO staff (username, password_hash, role, display_name) VALUES (?, ?, ?, ?)')
      .run('admin', hash, 'admin', 'Administrator')
    logMain('info', 'Default admin user created (admin/admin)')
  }

  // Optional env seeding for cloud SMS (PhilSMS / Semaphore / Telnyx / ClickSend) —
  // CLOUD_PROVIDER / CLOUD_API_KEY / CLOUD_API_USERNAME / CLOUD_SENDER are used
  // as defaults until changed in Settings.
  const envSeed: [string, string | undefined][] = [
    ['cloudProvider', process.env.CLOUD_PROVIDER],
    ['cloudApiKey', process.env.CLOUD_API_KEY],
    ['cloudApiUsername', process.env.CLOUD_API_USERNAME],
    ['cloudSender', process.env.CLOUD_SENDER],
  ]
  for (const [key, value] of envSeed) {
    if (!value) continue
    const existing = db?.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    if (!existing?.value) {
      const stored = isSecretSetting(key) ? encryptSecret(value) : value
      db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, stored)
    }
  }

  // ── Indexes on hot query columns (P1 4.1) ──
  db!.exec(`
    CREATE INDEX IF NOT EXISTS idx_checkins_member ON checkins(member_id);
    CREATE INDEX IF NOT EXISTS idx_checkins_timestamp ON checkins(timestamp);
    CREATE INDEX IF NOT EXISTS idx_payments_member ON payments(member_id);
    CREATE INDEX IF NOT EXISTS idx_payments_created ON payments(created_at);
    CREATE INDEX IF NOT EXISTS idx_members_status ON members(status);
    CREATE INDEX IF NOT EXISTS idx_members_plan_end ON members(plan_end);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at);
  `)

  // ── Versioned migrations (P2 6.7) — bump PRAGMA user_version as schema evolves ──
  // P1 4.5: migrate any legacy base64 member photos to disk at startup
  migratePhotosToDisk()

  const runMigrations = () => {
    const row = db!.prepare('PRAGMA user_version').get() as any
    const current = row?.user_version ?? 0
    if (current < 1) {
      // v1: soft-delete flags + payment status
      const cols = [
        { table: 'members', column: 'archived', def: 'INTEGER DEFAULT 0' },
        { table: 'coaches', column: 'archived', def: 'INTEGER DEFAULT 0' },
        { table: 'payments', column: 'status', def: "TEXT DEFAULT 'completed'" },
        { table: 'payments', column: 'note', def: 'TEXT DEFAULT NULL' },
      ]
      for (const c of cols) {
        try {
          db!.exec(`ALTER TABLE ${c.table} ADD COLUMN ${c.column} ${c.def}`)
        } catch {
          // column exists
        }
      }
      db!.pragma('user_version = 1')
      logMain('info', 'DB migration to v1 applied')
    }
    if (current < 2) {
      // v2: allow the new 'daily' plan type. SQLite can't ALTER a CHECK
      // constraint, so rebuild the plans table when the old constraint is baked
      // in (fresh installs get the updated CREATE TABLE above instead).
      let migrated = false
      try {
        const plansSql = db!.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plans'").get() as any
        if (plansSql && !plansSql.sql.includes("'daily'")) {
          db!.pragma('foreign_keys = OFF')
          try {
            db!.exec(`
              BEGIN;
              CREATE TABLE plans_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                type TEXT NOT NULL CHECK(type IN ('monthly', 'quarterly', 'annual', 'session_pack', 'family', 'daily')),
                duration_days INTEGER,
                sessions INTEGER,
                price REAL NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
              );
              INSERT INTO plans_new (id, name, type, duration_days, sessions, price, created_at)
                SELECT id, name, type, duration_days, sessions, price, created_at FROM plans;
              DROP TABLE plans;
              ALTER TABLE plans_new RENAME TO plans;
              COMMIT;
            `)
          } catch (error: any) {
            // Roll back any open transaction before restoring FK enforcement
            try { db!.exec('ROLLBACK') } catch { /* no open transaction */ }
            throw error
          } finally {
            db!.pragma('foreign_keys = ON')
          }
          logMain('info', 'DB migration to v2 applied (daily plan type)')
        }
        migrated = true
      } catch (error: any) {
        logMain('warn', 'Plans table migration skipped', { error: error.message })
      }
      // Only mark v2 as applied when it succeeded or wasn't needed — a failed
      // rebuild is retried on the next launch instead of being silently skipped.
      if (migrated) db!.pragma('user_version = 2')
    }
  }
  runMigrations()

  // Day passes (1-session per-session plans) don't consume sessions — reset any
  // stale sessions_used left by earlier builds so the members table reads cleanly.
  // Idempotent: only touches counts > 0 for 1-session plans.
  try {
    db!.prepare(`
      UPDATE members SET sessions_used = 0
      WHERE sessions_used > 0 AND plan_id IN (SELECT id FROM plans WHERE type = 'session_pack' AND sessions = 1)
    `).run()
  } catch (error: any) {
    logMain('warn', 'Day-pass sessions_used reset skipped', { error: error.message })
  }

  // One-time cleanup: purge legacy fingerprint templates that aren't valid
  // ANSI-378 FMDs (old builds stored Windows Hello WebAuthn credential IDs as
  // 32-byte blobs). One malformed entry makes dpfj_identify fail the entire 1:N
  // call, so the kiosk could never match anyone. Idempotent: only removes rows
  // that fail the format check.
  try {
    const allTpl = db!.prepare('SELECT id, template FROM fingerprint_templates').all() as any[]
    const bad = allTpl.filter((r) => !isValidFmd(r.template))
    if (bad.length > 0) {
      const del = db!.prepare('DELETE FROM fingerprint_templates WHERE id = ?')
      for (const r of bad) del.run(r.id)
      logMain('warn', `Purged ${bad.length} legacy non-ANSI-378 fingerprint template(s)`, { ids: bad.map((r) => r.id) })
    }
  } catch (error: any) {
    logMain('warn', 'Fingerprint template cleanup skipped', { error: error.message })
  }

  // One-time hardening: encrypt any legacy plaintext secret settings at startup so
  // existing databases are protected immediately (not only after the next Save).
  if (safeStorage.isEncryptionAvailable()) {
    SECRET_KEYS.forEach((key) => {
      try {
        const row = db!.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
        if (row?.value && typeof row.value === 'string' && !row.value.startsWith(SECRET_PREFIX)) {
          const encrypted = encryptSecret(row.value)
          if (encrypted.startsWith(SECRET_PREFIX)) {
            db!.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encrypted, key)
            logMain('info', 'Encrypted legacy secret setting', { key })
          }
        }
      } catch (error: any) {
        logMain('error', 'Failed to encrypt legacy secret setting', { key, error: (error as Error).message })
      }
    })
  }

  return db
}

// ── Member photos on disk (P1 4.5) ──
// Photos are written to userData/photos/ and referenced via a repcheck-photo:// URL,
// so the SQLite DB no longer grows with base64 blobs. Legacy base64 values are
// migrated at startup (initDatabase) and again after a restore.
const PHOTO_PROTOCOL = 'repcheck-photo'

// Register the custom scheme as standard + secure so repcheck-photo:// URLs are
// parsed with the filename in the path and are allowed to load in <img> tags.
// Must be called at module scope (before the app 'ready' event).
protocol.registerSchemesAsPrivileged([
  { scheme: PHOTO_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

function photoDir(): string {
  return path.join(app.getPath('userData'), 'photos')
}

function ensurePhotoDir() {
  fs.mkdirSync(photoDir(), { recursive: true })
}

// Save a base64 data-URL photo to disk and return a repcheck-photo:// URL.
// Non-data values (already URLs, empty, null) are returned unchanged.
function savePhotoToDisk(photo: string | null | undefined): string | null {
  if (!photo) return null
  if (!photo.startsWith('data:')) return photo
  try {
    ensurePhotoDir()
    const match = photo.match(/^data:image\/([a-zA-Z+]+);base64,([\s\S]+)$/)
    if (!match) return photo
    const rawExt = match[1].toLowerCase()
    const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'svg+xml' ? 'svg' : rawExt.replace('+', '-')
    const buf = Buffer.from(match[2], 'base64')
    const filename = `member-${Date.now()}-${Math.round(Math.random() * 1e6)}.${ext}`
    fs.writeFileSync(path.join(photoDir(), filename), buf)
    return `${PHOTO_PROTOCOL}://${filename}`
  } catch (error: any) {
    logMain('error', 'Failed to save photo to disk', { error: error.message })
    return photo // fall back to the base64 value so nothing breaks
  }
}

// Migrate legacy base64 member photos to disk (also re-run after a restore).
function migratePhotosToDisk() {
  try {
    const rows = db!.prepare("SELECT id, photo FROM members WHERE photo IS NOT NULL AND photo LIKE 'data:%'").all() as any[]
    let migrated = 0
    for (const row of rows) {
      const url = savePhotoToDisk(row.photo)
      if (url && url !== row.photo) {
        db!.prepare('UPDATE members SET photo = ? WHERE id = ?').run(url, row.id)
        migrated++
      }
    }
    if (migrated > 0) logMain('info', 'Migrated member photos to disk', { count: migrated })
  } catch (error: any) {
    logMain('error', 'Photo migration failed', { error: error.message })
  }
}

// Serve repcheck-photo://<filename> from the photos dir (path-traversal safe).
function registerPhotoProtocol() {
  protocol.handle(PHOTO_PROTOCOL, (request) => {
    try {
      const url = new URL(request.url)
      // Accept both repcheck-photo://photo/<file> (path-style) and the host-style
      // repcheck-photo://<file> written by older saves.
      const raw = url.pathname && url.pathname !== '/' ? url.pathname : url.hostname
      const filename = path.basename(decodeURIComponent(raw))
      const filePath = path.join(photoDir(), filename)
      // Guard: resolved path must stay inside the photos dir
      if (!filePath.startsWith(path.join(photoDir(), ''))) {
        return new Response('Not found', { status: 404 })
      }
      if (!fs.existsSync(filePath)) {
        return new Response('Not found', { status: 404 })
      }
      return net.fetch(pathToFileURL(filePath).toString())
    } catch {
      return new Response('Bad request', { status: 400 })
    }
  })
}

// ── Utility: Generate a unique machine ID ──
function getMachineId(): string {
  const raw = `${os.hostname()}-${os.platform()}-${app.getPath('userData')}`
  let hash = 0
  for (let i = 0; i < raw.length; i++) {
    hash = ((hash << 5) - hash) + raw.charCodeAt(i)
    hash = hash & hash
  }
  return `${Math.abs(hash).toString(16).padStart(8, '0')}-${os.hostname().slice(0, 8).padEnd(8, '_')}`
}

// ── Local renderer HTTP server (WebAuthn origin fix) ──
// Windows Hello fingerprint (WebAuthn) is only available on HTTPS, localhost, or
// extension origins. Production previously loaded the UI via file://, which
// Chromium rejects — fingerprint enrollment threw "only available to HTTPS
// origins with valid certificates...". Serving the same built files over
// http://localhost:<port> gives the app an eligible origin. 'localhost' is also
// the WebAuthn RP ID the renderer already uses, so no registration or
// verification changes are needed.
const RENDERER_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
}

function rendererContentType(filePath: string): string {
  return RENDERER_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
}

// Serve the built renderer from disk over a loopback HTTP server. Binds to
// 'localhost' on an ephemeral port so the origin host is exactly 'localhost'
// (matching the app's WebAuthn RP ID).
function startRendererServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        let pathname: string
        try {
          pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname)
        } catch {
          pathname = '/'
        }
        if (pathname === '/' || pathname === '') pathname = '/index.html'

        const root = path.join(RENDERER_DIST, '')
        // Normalize and strip any leading ../ segments before joining
        const clean = path.normalize(pathname).replace(/^(?:\.\.[/\\])+/, '')
        const filePath = path.join(root, clean)
        // Path-traversal guard: resolved path must stay inside the dist folder
        if (!filePath.startsWith(root)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' })
          res.end('Forbidden')
          return
        }

        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const data = fs.readFileSync(filePath)
          res.writeHead(200, {
            'Content-Type': rendererContentType(filePath),
            'Content-Length': data.length,
            'Cache-Control': 'no-store',
          })
          res.end(data)
        } else {
          // Unknown path → 404. The app has no client-side routing (all
          // navigation is state-based), so only '/' and /assets/* are ever hit.
          res.writeHead(404, { 'Content-Type': 'text/plain' })
          res.end('Not found')
        }
      } catch (error: any) {
        logMain('warn', 'Renderer server request failed', { url: req.url, error: error.message })
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('Internal error')
      }
    })
    server.on('error', reject)
    server.listen(0, 'localhost', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (!port) {
        server.close()
        reject(new Error('Renderer server bound without a port'))
        return
      }
      rendererServer = server
      resolve(port)
    })
  })
}

// Resolve the renderer URL for the given window. Dev uses the Vite dev server;
// production uses the local renderer server so WebAuthn works. If the server
// failed to start, fall back to file:// (the app still runs, fingerprint
// features just stay unavailable).
function getRendererUrl(query?: string): string {
  if (process.env.VITE_DEV_SERVER_URL) {
    return query ? `${process.env.VITE_DEV_SERVER_URL}?${query}` : process.env.VITE_DEV_SERVER_URL
  }
  if (rendererPort > 0) {
    return `http://localhost:${rendererPort}${query ? `?${query}` : ''}`
  }
  const filePath = path.join(RENDERER_DIST, 'index.html').replace(/\\/g, '/')
  return `file://${filePath}${query ? `?${query}` : ''}`
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1200,
    minHeight: 700,
    title: 'REPCHECK',
    icon: appIconPath(),
    backgroundColor: '#101215',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    frame: false,
    titleBarStyle: 'hidden',
  })

  // Auto-updater setup
  setupAutoUpdater()

  mainWindow.loadURL(getRendererUrl())

  // If the main window closes, also close the kiosk window
  mainWindow.on('closed', () => {
    if (kioskWindow && !kioskWindow.isDestroyed()) {
      kioskWindow.close()
      kioskWindow = null
    }
    mainWindow = null
  })
}

// ── Kiosk Window (external monitor) ──
function createKioskWindow() {
  // If already open, just focus it
  if (kioskWindow && !kioskWindow.isDestroyed()) {
    kioskWindow.focus()
    return
  }

  // Find the best display for the kiosk
  // We look for a display NOT at x:0 (the primary/original display is always at x=0)
  const displays = screen.getAllDisplays()
  console.log('Available displays:', displays.length, displays.map(d => ({ bounds: d.bounds })))
  const secondaryDisplay = displays.find(d => d.bounds.x !== 0) || displays[0]
  console.log('Target display for kiosk:', secondaryDisplay.bounds)

  kioskWindow = new BrowserWindow({
    title: 'REPCHECK Kiosk',
    frame: false,
    resizable: false,
    alwaysOnTop: false,
    icon: appIconPath(),
    backgroundColor: '#101215',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  })

  // Load the app with kiosk mode query param
  kioskWindow.loadURL(getRendererUrl('mode=kiosk'))

  // Once ready, position on the secondary display and show
  kioskWindow.once('ready-to-show', () => {
    const currentDisplays = screen.getAllDisplays()
    const target = currentDisplays.find(d => d.bounds.x !== 0) || currentDisplays[0]
    console.log('Moving kiosk to display:', target.bounds)
    kioskWindow?.setBounds(target.bounds)
    kioskWindow?.show()
  })

  kioskWindow.on('closed', () => {
    kioskWindow = null
    broadcastKioskStatus()
  })

  // A new kiosk window was created — tell every window it's now open
  broadcastKioskStatus()
}

// ── Kiosk Auto-Launch ──
function setupKioskAutoLaunch() {
  // Check for secondary display on startup (look for display NOT at x:0)
  const checkAndLaunch = () => {
    const displays = screen.getAllDisplays()
    const hasSecondary = displays.some(d => d.bounds.x !== 0)
    if (hasSecondary && mainWindow && !mainWindow.isDestroyed()) {
      createKioskWindow()
    }
  }

  // Check immediately on startup (with a small delay to let the main window settle)
  setTimeout(checkAndLaunch, 1500)

  // Listen for new displays being added (monitor plugged in)
  screen.on('display-added', () => {
    console.log('Display added — auto-launching kiosk window')
    createKioskWindow()
  })

  // Listen for displays being removed (monitor unplugged)
  screen.on('display-removed', () => {
    const displays = screen.getAllDisplays()
    const hasSecondary = displays.some(d => d.bounds.x !== 0)
    if (!hasSecondary && kioskWindow && !kioskWindow.isDestroyed()) {
      console.log('Secondary display removed — closing kiosk window')
      kioskWindow.close()
      kioskWindow = null
    }
  })
}

// ── Auto-renewal (P2 5.2): members flagged auto_renew are renewed automatically ──
// When a member's plan lapses and they have auto-renew enabled + a plan with a duration,
// a renewal payment is recorded and the plan_end is extended. Runs inside autoExpireMembers.
function processAutoRenewals() {
  const due = db?.prepare(`
    SELECT m.id, m.member_id, m.name, m.plan_end, p.duration_days, p.price, p.id as plan_id
    FROM members m
    LEFT JOIN plans p ON m.plan_id = p.id
    WHERE m.auto_renew = 1 AND m.status = 'active' AND m.archived = 0
      AND m.plan_end IS NOT NULL AND m.plan_end != '' AND m.plan_end < date('now', 'localtime')
      AND p.duration_days IS NOT NULL AND p.duration_days > 0
  `).all() as any[] || []
  for (const m of due) {
    try {
      const start = m.plan_end
      const end = addDays(start, m.duration_days)
      // Record the renewal payment (method 'auto') and extend the plan
      const pres = db?.prepare(`INSERT INTO payments (member_id, amount, type, plan_id, payment_method, status, note)
        VALUES (?, ?, 'renewal', ?, 'auto', 'completed', ?)`)
        .run(m.id, m.price, m.plan_id, `Auto-renewed from ${start}`)
      db?.prepare(`UPDATE members SET plan_start = ?, plan_end = ?, sessions_used = 0, status = 'active' WHERE id = ?`)
        .run(start, end, m.id)
      db?.prepare(`INSERT INTO activity_logs (action, entity_type, entity_id, details, user)
        VALUES ('auto_renewal', 'member', ?, ?, 'system')`)
        .run(m.id, JSON.stringify({ member_name: m.name, plan_end: end, amount: m.price }))
      logMain('info', 'Auto-renewed member', { id: m.id, name: m.name, newEnd: end })
      // Payment receipts for auto-renewals too (email + SMS, both channel-gated)
      if (pres?.lastInsertRowid) {
        sendPaymentReceiptNotifications(Number(pres.lastInsertRowid)).catch(() => {})
      }
    } catch (error: any) {
      logMain('error', 'Auto-renewal failed', { id: m.id, error: error.message })
    }
  }
}

// Auto-expire members whose plan_end has passed (local-time aware)
function autoExpireMembers() {
  // Renew auto-renew members first so they stay active (P2 5.2)
  processAutoRenewals()
  // Resume frozen plans whose freeze period has ended (P3)
  resumeExpiredFreezes()
  db?.prepare(`
    UPDATE members SET status = 'expired'
    WHERE plan_end IS NOT NULL AND plan_end < date('now', 'localtime') AND status = 'active' AND archived = 0
      AND (auto_renew IS NULL OR auto_renew = 0)
  `).run()
}

// Resume frozen plans whose freeze period has ended (P3: Plan Freeze feature)
// When the freeze_end date passes, extend plan_end by the original freeze_days
// and clear all freeze-related columns. Called automatically inside autoExpireMembers.
// Returns the number of members whose plans were resumed.
function resumeExpiredFreezes(): number {
  const today = todayLocal()
  const frozenMembers = db?.prepare(
    'SELECT id, name, plan_end, freeze_days FROM members WHERE frozen = 1 AND archived = 0 AND freeze_end IS NOT NULL AND freeze_end <= ?'
  ).all(today) as any[] || []

  let resumed = 0
  for (const member of frozenMembers) {
    try {
      if (member.plan_end) {
        const newPlanEnd = addDays(member.plan_end, member.freeze_days || 0)
        db?.prepare('UPDATE members SET plan_end = ?, frozen = 0, freeze_reason = NULL, freeze_days = 0, freeze_start = NULL, freeze_end = NULL, freeze_attachment = NULL WHERE id = ?')
          .run(newPlanEnd, member.id)
      } else {
        db?.prepare('UPDATE members SET frozen = 0, freeze_reason = NULL, freeze_days = 0, freeze_start = NULL, freeze_end = NULL, freeze_attachment = NULL WHERE id = ?')
          .run(member.id)
      }
      db?.prepare(
        `INSERT INTO activity_logs (action, entity_type, entity_id, details, user)
         VALUES ('auto_unfreeze', 'member', ?, ?, 'system')`
      ).run(member.id, JSON.stringify({ member_name: member.name, freeze_days: member.freeze_days }))
      resumed++
    } catch (error: any) {
      logMain('error', 'Auto-resume frozen plan failed', { id: member.id, error: error.message })
    }
  }
  return resumed
}

// ── SMTP Email (module scope — shared by manual sends and the auto daily report) ──
function createSmtpTransport() {
  const host = db?.prepare('SELECT value FROM settings WHERE key = ?').get('smtpHost') as any
  const port = db?.prepare('SELECT value FROM settings WHERE key = ?').get('smtpPort') as any
  const user = db?.prepare('SELECT value FROM settings WHERE key = ?').get('smtpUser') as any
  const pass = db?.prepare('SELECT value FROM settings WHERE key = ?').get('smtpPass') as any
  const fromEmail = db?.prepare('SELECT value FROM settings WHERE key = ?').get('smtpFromEmail') as any

  if (!host?.value) throw new Error('SMTP not configured. Go to Settings to set up email.')

  const username = user?.value || ''
  const password = pass?.value ? decryptSecret(pass.value) : ''

  // Nodemailer throws the cryptic "Missing credentials for PLAIN" error when
  // `auth` is present but empty. Surface a clear, actionable message instead
  // when a username is set but the password can't be decrypted (e.g. the
  // stored secret came from another machine/user and DPAPI can't unlock it).
  if (username && !password) {
    throw new Error('SMTP password is missing or could not be decrypted (Windows security). Open Settings → Email and re-enter or set your SMTP password.')
  }

  // Only pass auth when a username is configured — otherwise nodemailer tries
  // PLAIN auth with empty credentials and fails on servers that request it.
  const auth = username ? { user: username, pass: password } : undefined

  return {
    transport: nodemailer.createTransport({
      host: host.value,
      port: port?.value ? parseInt(port.value, 10) : 587,
      secure: port?.value ? parseInt(port.value, 10) === 465 : false,
      ...(auth ? { auth } : {}),
    }),
    fromEmail: fromEmail?.value || username,
  }
}

// Build the daily report payload (shared by the IPC handler and the auto-send scheduler)
// Revenue split by the paying member's plan type: monthly vs daily vs other.
// Used by the daily + monthly reports (page, XLS, PDF, email).
function getPaymentsByMemberType(where: string, param: string) {
  const rows = (db?.prepare(`
    SELECT
      CASE WHEN pl.type = 'monthly' THEN 'monthly'
           WHEN pl.type = 'daily' THEN 'daily'
           ELSE 'other' END as bucket,
      COUNT(*) as count,
      COALESCE(SUM(p.amount), 0) as total
    FROM payments p
    JOIN members m ON p.member_id = m.id
    LEFT JOIN plans pl ON m.plan_id = pl.id
    WHERE ${where} AND p.status = 'completed'
    GROUP BY bucket
  `).all(param) as any[]) || []
  const byBucket: Record<string, { bucket: string; count: number; total: number }> = {}
  for (const b of ['monthly', 'daily', 'other']) byBucket[b] = { bucket: b, count: 0, total: 0 }
  for (const r of rows) byBucket[r.bucket] = { bucket: r.bucket, count: r.count, total: r.total }
  return [byBucket.monthly, byBucket.daily, byBucket.other]
}

function getDailyReportData(date: string) {
  const today = date || todayLocal()

  const totalRevenueRow = db?.prepare(`
    SELECT COALESCE(SUM(amount), 0) as total
    FROM payments WHERE DATE(created_at, 'localtime') = ? AND status = 'completed'
  `).get(today) as any

  const byType = (db?.prepare(`
    SELECT type, COUNT(*) as count, COALESCE(SUM(amount), 0) as total
    FROM payments WHERE DATE(created_at, 'localtime') = ? AND status = 'completed'
    GROUP BY type
  `).all(today) as any[]) || []

  const byMethod = (db?.prepare(`
    SELECT payment_method, COUNT(*) as count, COALESCE(SUM(amount), 0) as total
    FROM payments WHERE DATE(created_at, 'localtime') = ? AND status = 'completed'
    GROUP BY payment_method
  `).all(today) as any[]) || []

  const byMemberType = getPaymentsByMemberType("DATE(p.created_at, 'localtime') = ?", today)

  const transactions = (db?.prepare(`
    SELECT p.*, m.name as member_name, m.member_id as member_code, pl.name as plan_name
    FROM payments p
    JOIN members m ON p.member_id = m.id
    LEFT JOIN plans pl ON p.plan_id = pl.id
    WHERE DATE(p.created_at, 'localtime') = ?
    ORDER BY p.created_at DESC
  `).all(today) as any[]) || []

  const newMembersRow = db?.prepare(`
    SELECT COUNT(*) as count FROM members WHERE DATE(created_at, 'localtime') = ?
  `).get(today) as any

  const renewalsRow = db?.prepare(`
    SELECT COUNT(*) as count FROM payments
    WHERE type = 'renewal' AND DATE(created_at, 'localtime') = ?
  `).get(today) as any

  const outstanding = (db?.prepare(`
    SELECT DISTINCT m.id, m.member_id, m.name, m.balance
    FROM members m
    JOIN checkins c ON c.member_id = m.id
    WHERE DATE(c.timestamp, 'localtime') = ? AND m.balance > 0 AND m.archived = 0
    ORDER BY m.balance DESC
  `).all(today) as any[]) || []

  // Coach Report — per-coach summary scoped to the selected day (P3)
  // Included inside the daily report so there is no separate coach tab/export.
  // Only coaches with at least one enrollment (coach fee payment) that day are
  // included; if none qualify the whole Coach Report section is omitted.
  const coaches = (db?.prepare(`
    SELECT c.id as coach_id, c.name as coach_name, c.specialty,
      (SELECT COUNT(*) FROM members m WHERE m.coach_id = c.id AND m.archived = 0) as totalMembers,
      (SELECT COUNT(*) FROM members m WHERE m.coach_id = c.id AND m.archived = 0 AND m.status = 'active') as activeMembers,
      (SELECT COALESCE(SUM(cfp.amount), 0) FROM coach_fee_payments cfp WHERE cfp.coach_id = c.id AND DATE(cfp.created_at, 'localtime') = ?) as periodCollected,
      (SELECT COALESCE(SUM(cfp.amount), 0) FROM coach_fee_payments cfp WHERE cfp.coach_id = c.id) as totalCollected
    FROM coaches c
    WHERE c.archived = 0
      AND EXISTS (
        SELECT 1 FROM coach_fee_payments cfp
        WHERE cfp.coach_id = c.id AND DATE(cfp.created_at, 'localtime') = ?
      )
    ORDER BY c.name ASC
  `).all(today, today) as any[]) || []

  return {
    date: today,
    totalRevenue: totalRevenueRow?.total || 0,
    byType,
    byMethod,
    transactions,
    byMemberType,
    newMembers: newMembersRow?.count || 0,
    renewals: renewalsRow?.count || 0,
    outstandingCount: outstanding.length,
    outstanding,
    coaches,
  }
}

// Build a styled HTML email body for the daily sales report.
// generatedBy is the staff member who triggered/owns the report (e.g. the last
// logged-in user) — shown in the footer so recipients know who generated it.
function buildDailyReportEmailHtml(appName: string, r: ReturnType<typeof getDailyReportData>, generatedBy?: string | null): string {
  const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const fmt = (n: number) => `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const methodLabel = (m: string) => (m || 'cash').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
  const typeLabel = (t: string) => t === 'new_plan' ? 'New' : t === 'renewal' ? 'Renewal' : 'Top Up'
  const timeFmt = (ts: string) => new Date(ts.replace(' ', 'T') + 'Z').toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
  const dateLabel = new Date(r.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })

  const methodRows = r.byMethod.map(m =>
    `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(methodLabel(m.payment_method))}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right">${m.count}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right"><strong>${fmt(m.total)}</strong></td></tr>`
  ).join('')

  const txnRows = r.transactions.map(t =>
    `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(t.member_name || 'Unknown')}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(t.member_code || '')}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(t.plan_name || '—')}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${typeLabel(t.type)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(methodLabel(t.payment_method || ''))}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(t.status || 'completed')}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right">${fmt(t.amount)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${timeFmt(t.created_at)}</td></tr>`
  ).join('')

  const outstandingRows = r.outstanding.map(o =>
    `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(o.name)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${esc(o.member_id)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right;color:#c62828">${fmt(o.balance)}</td></tr>`
  ).join('')

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${esc(appName)} Daily Report</title></head><body style="margin:0;padding:0;background:#f4f5f7;font-family:'Segoe UI',Arial,sans-serif;color:#222">
<div style="max-width:720px;margin:0 auto;padding:24px">
  <div style="background:#1a1a2e;color:#fff;border-radius:10px 10px 0 0;padding:20px 24px">
    <h1 style="margin:0;font-size:20px">${esc(appName)} — Daily Sales Report</h1>
    <p style="margin:4px 0 0;color:#aab;font-size:13px">${esc(dateLabel)}</p>
  </div>
  <div style="background:#fff;border:1px solid #e3e6ea;border-top:none;border-radius:0 0 10px 10px;padding:24px">
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
      <tr>
        <td style="width:25%;text-align:center;padding:14px 8px;background:#f0fdf4;border-radius:8px"><div style="font-size:20px;font-weight:700;color:#2e7d32">${fmt(r.totalRevenue)}</div><div style="font-size:10px;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-top:2px">Total Revenue</div></td>
        <td style="width:25%;text-align:center;padding:14px 8px;background:#eef4fd;border-radius:8px"><div style="font-size:20px;font-weight:700;color:#1565c0">${r.newMembers}</div><div style="font-size:10px;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-top:2px">New Enrollments</div></td>
        <td style="width:25%;text-align:center;padding:14px 8px;background:#fff7ed;border-radius:8px"><div style="font-size:20px;font-weight:700;color:#e65100">${r.renewals}</div><div style="font-size:10px;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-top:2px">Renewals</div></td>
        <td style="width:25%;text-align:center;padding:14px 8px;background:#fef2f2;border-radius:8px"><div style="font-size:20px;font-weight:700;color:#c62828">${r.outstandingCount}</div><div style="font-size:10px;color:#888;text-transform:uppercase;letter-spacing:.5px;margin-top:2px">Outstanding</div></td>
      </tr>
    </table>

    <h2 style="font-size:14px;color:#1a1a2e;margin:0 0 8px;padding-bottom:6px;border-bottom:2px solid #1a1a2e">Revenue by Payment Method</h2>
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
      <thead><tr><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Method</th><th style="padding:6px 10px;text-align:right;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Transactions</th><th style="padding:6px 10px;text-align:right;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Total</th></tr></thead>
      <tbody>${methodRows || '<tr><td colspan="3" style="padding:10px;color:#999">No payments today</td></tr>'}</tbody>
    </table>

    <h2 style="font-size:14px;color:#1a1a2e;margin:0 0 8px;padding-bottom:6px;border-bottom:2px solid #1a1a2e">Transaction Details</h2>
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
      <thead><tr><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Member</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">ID</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Plan</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Type</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Method</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Status</th><th style="padding:6px 10px;text-align:right;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Amount</th><th style="padding:6px 10px;text-align:left;background:#1a1a2e;color:#fff;font-size:10px;text-transform:uppercase">Time</th></tr></thead>
      <tbody>${txnRows || '<tr><td colspan="8" style="padding:10px;color:#999">No transactions today</td></tr>'}</tbody>
    </table>

    ${r.outstanding.length > 0 ? `
    <h2 style="font-size:14px;color:#c62828;margin:0 0 8px;padding-bottom:6px;border-bottom:2px solid #c62828">Outstanding Balances</h2>
    <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
      <thead><tr><th style="padding:6px 10px;text-align:left;background:#c62828;color:#fff;font-size:10px;text-transform:uppercase">Member</th><th style="padding:6px 10px;text-align:left;background:#c62828;color:#fff;font-size:10px;text-transform:uppercase">ID</th><th style="padding:6px 10px;text-align:right;background:#c62828;color:#fff;font-size:10px;text-transform:uppercase">Balance</th></tr></thead>
      <tbody>${outstandingRows}</tbody>
    </table>` : ''}

    <p style="color:#999;font-size:11px;border-top:1px solid #eee;padding-top:12px;margin:0">This is an automated end-of-day report generated by ${esc(appName)}${generatedBy ? ` — Generated by ${esc(generatedBy)}` : ''}.</p>
  </div>
</div>
</body></html>`
}

// Send the end-of-day report email to the configured owner address (once per day)
async function sendAutoDailyReport() {
  const enabled = db?.prepare("SELECT value FROM settings WHERE key = 'autoReportEnabled'").get() as any
  if (enabled?.value !== 'true') return
  const hourRow = db?.prepare("SELECT value FROM settings WHERE key = 'autoReportHour'").get() as any
  const hour = clampNumber(hourRow?.value, 0, 23, 23)
  if (new Date().getHours() !== hour) return
  const lastRow = db?.prepare("SELECT value FROM settings WHERE key = 'lastAutoReport'").get() as any
  if (lastRow?.value === todayLocal()) return
  const ownerRow = db?.prepare("SELECT value FROM settings WHERE key = 'reportOwnerEmail'").get() as any
  const ownerEmail = ownerRow?.value ? decryptSecret(ownerRow.value) : ''
  if (!ownerEmail) return

  try {
    const { transport, fromEmail } = createSmtpTransport()
    const appNameRow = db?.prepare("SELECT value FROM settings WHERE key = 'appName'").get() as any
    const appName = appNameRow?.value || 'REPCHECK'
    const report = getDailyReportData(todayLocal())
    // Attribute the automated report to whoever was last logged in (if anyone).
    const generatedBy = lastLoggedInUser
      ? `${lastLoggedInUser.role === 'admin' ? 'Admin' : 'Staff'} · ${lastLoggedInUser.display_name || lastLoggedInUser.username}`
      : null
    const html = buildDailyReportEmailHtml(appName, report, generatedBy)
    await transport.sendMail({
      from: `"${appName}" <${fromEmail}>`,
      to: ownerEmail,
      subject: `${appName} — Daily Sales Report (${todayLocal()})`,
      html,
    })
    transport.close()
    db?.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastAutoReport', ?)").run(todayLocal())
    logMain('info', 'Auto daily report email sent', { to: ownerEmail })
  } catch (error: any) {
    logMain('error', 'Auto daily report email failed', { error: error.message })
  }
}

// ── P2 5.5: Welcome + receipt email templates ──
// Setting-gated (welcomeEmailEnabled / receiptEmailEnabled). SMTP must be configured.
function emailTemplateShell(appName: string, title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escHtml(appName)}</title></head><body style="margin:0;padding:0;background:#f4f5f7;font-family:'Segoe UI',Arial,sans-serif;color:#222">
<div style="max-width:560px;margin:0 auto;padding:24px">
  <div style="background:#1a1a2e;color:#fff;border-radius:10px 10px 0 0;padding:18px 22px">
    <h1 style="margin:0;font-size:18px">${escHtml(title)}</h1>
  </div>
  <div style="background:#fff;border:1px solid #e3e6ea;border-top:none;border-radius:0 0 10px 10px;padding:22px">
    ${bodyHtml}
    <p style="color:#999;font-size:11px;border-top:1px solid #eee;padding-top:12px;margin:16px 0 0">Sent by ${escHtml(appName)}</p>
  </div>
</div>
</body></html>`
}

function escHtml(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function sendWelcomeEmail(memberId: number) {
  try {
    const enabled = db?.prepare("SELECT value FROM settings WHERE key = 'welcomeEmailEnabled'").get() as any
    if (enabled?.value !== 'true') return
    const member = db?.prepare(`
      SELECT m.*, p.name as plan_name FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      WHERE m.id = ?
    `).get(memberId) as any
    if (!member?.email) return
    const { transport, fromEmail } = createSmtpTransport()
    const appNameRow = db?.prepare("SELECT value FROM settings WHERE key = 'appName'").get() as any
    const appName = appNameRow?.value || 'REPCHECK'
    const planName = member.plan_name || 'a membership plan'
    const body = `
      <p style="font-size:15px;margin:0 0 14px">Hi <strong>${escHtml(member.name)}</strong>,</p>
      <p style="margin:0 0 14px;line-height:1.6">Welcome to <strong>${escHtml(appName)}</strong>! We're thrilled to have you on board.</p>
      <div style="background:#f0fdf4;border:1px solid #d0e8d4;border-radius:8px;padding:14px 16px;margin:0 0 16px">
        <strong style="color:#2e7d32">${escHtml(planName)}</strong><br/>
        ${member.plan_start ? `<span style="color:#555;font-size:13px">Start: ${escHtml(member.plan_start)}</span><br/>` : ''}
        ${member.plan_end ? `<span style="color:#555;font-size:13px">Valid until: ${escHtml(member.plan_end)}</span>` : ''}
      </div>
      <p style="margin:0 0 14px;line-height:1.6">Your member ID is <strong style="font-family:monospace">${escHtml(member.member_id)}</strong>. Keep it handy for check-in and renewals.</p>
      <p style="margin:0;line-height:1.6">See you at the gym! 💪</p>`
    await transport.sendMail({
      from: `"${appName}" <${fromEmail}>`,
      to: member.email,
      subject: `Welcome to ${appName}, ${member.name}!`,
      html: emailTemplateShell(appName, `Welcome to ${appName}`, body),
    })
    transport.close()
    logMain('info', 'Welcome email sent', { memberId, to: member.email })
  } catch (error: any) {
    logMain('warn', 'Welcome email not sent (SMTP unconfigured or failed)', { memberId, error: error.message })
  }
}

// Shared payment lookup for receipt notifications (email + SMS) — pulls the
// member's name / email / phone and the plan name for the receipt templates.
function getPaymentReceiptRow(paymentId: number): any {
  return db?.prepare(`
    SELECT p.*, m.name as member_name, m.email as member_email, m.phone as member_phone,
           m.member_id as member_code, pl.name as plan_name
    FROM payments p
    JOIN members m ON p.member_id = m.id
    LEFT JOIN plans pl ON p.plan_id = pl.id
    WHERE p.id = ?
  `).get(paymentId)
}

async function sendReceiptEmail(paymentId: number) {
  try {
    const enabled = db?.prepare("SELECT value FROM settings WHERE key = 'receiptEmailEnabled'").get() as any
    if (enabled?.value !== 'true') return
    const payment = getPaymentReceiptRow(paymentId)
    if (!payment?.member_email) return
    const { transport, fromEmail } = createSmtpTransport()
    const appNameRow = db?.prepare("SELECT value FROM settings WHERE key = 'appName'").get() as any
    const appName = appNameRow?.value || 'REPCHECK'
    const methodLabel = (payment.payment_method || 'cash').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
    const typeLabel = payment.type === 'new_plan' ? 'New Plan' : payment.type === 'renewal' ? 'Renewal' : 'Top Up'
    const body = `
      <p style="font-size:15px;margin:0 0 14px">Hi <strong>${escHtml(payment.member_name)}</strong>,</p>
      <p style="margin:0 0 14px">Thank you! Here's your receipt for your recent payment:</p>
      <table style="width:100%;border-collapse:collapse;margin:0 0 16px">
        <tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Transaction #</td><td style="padding:8px 10px;border:1px solid #e3e6ea;font-family:monospace">#${payment.id}</td></tr>
        <tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Date</td><td style="padding:8px 10px;border:1px solid #e3e6ea">${new Date(payment.created_at.replace(' ', 'T') + 'Z').toLocaleString()}</td></tr>
        <tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Type</td><td style="padding:8px 10px;border:1px solid #e3e6ea">${typeLabel}</td></tr>
        ${payment.plan_name ? `<tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Plan</td><td style="padding:8px 10px;border:1px solid #e3e6ea">${escHtml(payment.plan_name)}</td></tr>` : ''}
        <tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Payment Method</td><td style="padding:8px 10px;border:1px solid #e3e6ea">${methodLabel}</td></tr>
        <tr><td style="padding:8px 10px;border:1px solid #e3e6ea">Amount</td><td style="padding:8px 10px;border:1px solid #e3e6ea"><strong>₱${Number(payment.amount).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></td></tr>
      </table>
      <p style="margin:0;line-height:1.6">If you have any questions, just ask at the front desk.</p>`
    await transport.sendMail({
      from: `"${appName}" <${fromEmail}>`,
      to: payment.member_email,
      subject: `${appName} — Payment Receipt (#${payment.id})`,
      html: emailTemplateShell(appName, 'Payment Receipt', body),
    })
    transport.close()
    logMain('info', 'Receipt email sent', { paymentId, to: payment.member_email })
  } catch (error: any) {
    logMain('warn', 'Receipt email not sent (SMTP unconfigured or failed)', { paymentId, error: error.message })
  }
}

// Fire the payment-receipt notifications after a payment is recorded:
//   • Email — SMTP-setting-gated (Settings → Email → Receipt Email)
//   • SMS — queued through the same worker as renewal reminders, gated on the
//     SMS delivery channel (Settings → SMS). Never throws; failures are logged.
async function sendPaymentReceiptNotifications(paymentId: number) {
  await sendReceiptEmail(paymentId)
  try {
    const row = getPaymentReceiptRow(paymentId)
    if (row) sms.queuePaymentReceiptSms(row)
  } catch (error: any) {
    logMain('warn', 'Receipt SMS queue failed', { paymentId, error: error.message })
  }
}

// ── Backup helpers (module scope — used by manual, safety, and scheduled backups) ──
// Build the JSON payload for a full backup (Buffer fields base64-encoded)
function buildBackupJson(): string {
  if (!db) throw new Error('Database not initialized')
  const backupData: Record<string, any[]> = {
    members: db.prepare('SELECT * FROM members').all() as any[],
    plans: db.prepare('SELECT * FROM plans').all() as any[],
    checkins: db.prepare('SELECT * FROM checkins').all() as any[],
    fingerprint_templates: db.prepare('SELECT * FROM fingerprint_templates').all() as any[],
    payments: db.prepare('SELECT * FROM payments').all() as any[],
    coaches: db.prepare('SELECT * FROM coaches').all() as any[],
    coach_fee_payments: db.prepare('SELECT * FROM coach_fee_payments').all() as any[],
    staff: db.prepare('SELECT * FROM staff').all() as any[],
    staff_fingerprints: db.prepare('SELECT * FROM staff_fingerprints').all() as any[],
    activity_logs: db.prepare('SELECT * FROM activity_logs').all() as any[],
    reminders: db.prepare('SELECT * FROM reminders').all() as any[],
    guest_checkins: db.prepare('SELECT * FROM guest_checkins').all() as any[],
    sms_logs: db.prepare('SELECT * FROM sms_logs').all() as any[],
    settings: db.prepare('SELECT * FROM settings').all() as any[],
  }
  const serialize = (data: any[]): any[] =>
    data.map(row => {
      const obj: any = {}
      for (const [key, value] of Object.entries(row)) {
        if (value instanceof Buffer) {
          obj[key] = { __type: 'Buffer', data: value.toString('base64') }
        } else {
          obj[key] = value
        }
      }
      return obj
    })
  const serialized: Record<string, any[]> = {}
  for (const [table, rows] of Object.entries(backupData)) {
    serialized[table] = serialize(rows)
  }
  return JSON.stringify(serialized, null, 2)
}

// ── Backup encryption (P1 3.6): optional AES-256-GCM when a backup password is set ──
function backupPasswordSetting(): string | null {
  const row = db?.prepare("SELECT value FROM settings WHERE key = 'backupPassword'").get() as any
  if (!row?.value) return null
  return decryptSecret(row.value)
}

// Write a full backup ZIP to the given path (used by manual + safety + scheduled backups)
function writeBackupZip(targetPath: string) {
  const zip = new AdmZip()
  const json = Buffer.from(buildBackupJson(), 'utf-8')
  const encRow = db?.prepare("SELECT value FROM settings WHERE key = 'backupEncryptionEnabled'").get() as any
  const password = encRow?.value === 'true' ? backupPasswordSetting() : null
  if (password) {
    // AES-256-GCM with a scrypt-derived key; salt/iv/authTag stored in backup.meta
    const salt = crypto.randomBytes(16)
    const iv = crypto.randomBytes(12)
    const key = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(json), cipher.final()])
    const authTag = cipher.getAuthTag()
    zip.addFile('data.enc', ciphertext)
    zip.addFile('backup.meta', Buffer.from(JSON.stringify({
      version: 1, kdf: 'scrypt', N: 16384, r: 8, p: 1,
      salt: salt.toString('base64'), iv: iv.toString('base64'), authTag: authTag.toString('base64'),
    })))
  } else {
    zip.addFile('data.json', json)
  }
  // P1 4.5: include the on-disk member photos folder so backups stay complete
  try {
    const photos = photoDir()
    if (fs.existsSync(photos)) {
      for (const f of fs.readdirSync(photos)) {
        zip.addFile(`photos/${f}`, fs.readFileSync(path.join(photos, f)))
      }
    }
  } catch (error: any) {
    logMain('warn', 'Failed to include photos in backup', { error: error.message })
  }
  zip.writeZip(targetPath)
  db?.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_backup', ?)")
    .run(new Date().toISOString())
}

// IPC Handlers
function setupIPC() {
  // Members
  ipcMain.handle('get-members', async () => {
    try {
      autoExpireMembers()
      return db?.prepare(`
        SELECT m.*, p.name as plan_name, c.name as coach_name, p.type as plan_type, p.sessions as plan_sessions
        FROM members m
        LEFT JOIN plans p ON m.plan_id = p.id
        LEFT JOIN coaches c ON m.coach_id = c.id
        WHERE m.archived = 0
        ORDER BY m.name ASC
      `).all() || []
    } catch (error) {
      console.error('get-members error:', error)
      throw error
    }
  })

  ipcMain.handle('get-member', (_, id: number) => {
    autoExpireMembers()
    return db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name, p.type as plan_type, p.sessions as plan_sessions
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      WHERE m.id = ? AND m.archived = 0
    `).get(id)
  })

  ipcMain.handle('check-member-id-exists', (_, memberId: string) => {
    const existing = db?.prepare('SELECT id, name FROM members WHERE member_id = ? AND archived = 0').get(memberId) as any
    return existing || null
  })

  // Last manually-entered numeric member ID, so the UI can suggest the next ID
  ipcMain.handle('get-last-member-id', () => {
    const rows = db?.prepare('SELECT member_id FROM members WHERE archived = 0').all() as any[] || []
    let last = 0
    for (const r of rows) {
      const id = String(r.member_id || '').trim()
      // Only consider purely-numeric IDs (the staff-entered sequence); ignore auto-generated MEM- ids
      if (/^\d+$/.test(id)) {
        const n = parseInt(id, 10)
        if (n > last) last = n
      }
    }
    return { last, next: last + 1 }
  })

  ipcMain.handle('create-member', (event, member) => {
    const err = validateMember(member)
    if (err) throw new Error(err)
    // P1 4.5: persist a base64 photo to disk, store the repcheck-photo:// URL in the DB
    const photoUrl = savePhotoToDisk(member.photo)
    const res = db?.prepare(`
      INSERT INTO members (member_id, name, email, phone, photo, emergency_contact, emergency_phone, plan_id, plan_start, plan_end, height, weight, birthday, coach_id, coaching_start, coaching_end, coach_fee_type, balance, waiver_agreed_at, waiver_template_id, auto_renew, referrer_id, is_member)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      member.member_id,
      member.name,
      member.email,
      member.phone,
      photoUrl || null,
      member.emergency_contact,
      member.emergency_phone,
      member.plan_id,
      member.plan_start,
      member.plan_end,
      member.height ?? null,
      member.weight ?? null,
      member.birthday || null,
      member.coach_id || null,
      member.coaching_start || null,
      member.coaching_end || null,
      member.coach_fee_type || 'monthly',
      member.balance,
      member.waiver_agreed_at || null,
      member.waiver_template_id ?? null,
      member.auto_renew ? 1 : 0,
      member.referrer_id || null,
      member.is_member ? 1 : 0
    )

    // P2 5.8: referral reward — the referring member earns points when their
    // referral actually joins. Only awarded when the referrer still exists.
    let referralRewarded = false
    if (res?.lastInsertRowid && member.referrer_id) {
      const referrerId = Number(member.referrer_id)
      if (referrerId > 0) {
        const referrer = db?.prepare('SELECT id FROM members WHERE id = ? AND archived = 0').get(referrerId) as any
        if (referrer) {
          db?.prepare('UPDATE members SET points = points + ? WHERE id = ?').run(REFERRAL_POINTS, referrerId)
          referralRewarded = true
        }
      }
    }

    // P2 5.5: fire-and-forget welcome email on enrollment (setting-gated, SMTP optional)
    if (res?.lastInsertRowid) {
      sendWelcomeEmail(Number(res.lastInsertRowid)).catch(() => {})
    }
    broadcastDataChanged(event.sender)
    return { ...res, referralRewarded }
  })

  // P2 5.8: redeem reward points for 1 month of free membership at the kiosk.
  // Deducts 100 points and extends plan_end by 30 days (from today if the plan
  // is already expired — never backwards).
  ipcMain.handle('redeem-free-month', (event, memberId: number) => {
    try {
      const member = db?.prepare('SELECT * FROM members WHERE id = ? AND archived = 0').get(memberId) as any
      if (!member) return { success: false, message: 'Member not found.' }
      const points = member.points || 0
      if (points < FREE_MONTH_POINTS) {
        return {
          success: false,
          message: `Not enough points to redeem. You need ${FREE_MONTH_POINTS} points for a free month (current balance: ${points}).`,
        }
      }
      const today = todayLocal()
      // Extend from the later of today / current plan end so an expired member
      // restarts from today and an active member gets +30 days on top.
      const base = member.plan_end && member.plan_end > today ? member.plan_end : today
      const newEnd = addDays(base, FREE_MONTH_DAYS)
      db?.prepare("UPDATE members SET points = points - ?, plan_end = ?, status = 'active' WHERE id = ?")
        .run(FREE_MONTH_POINTS, newEnd, memberId)
      broadcastDataChanged(event.sender)
      return {
        success: true,
        message: `Redeemed ${FREE_MONTH_POINTS} points for 1 month of free membership!`,
        planEnd: newEnd,
        points: points - FREE_MONTH_POINTS,
      }
    } catch (error: any) {
      console.error('redeem-free-month error:', error)
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('update-member', (event, id: number, member) => {
    const err = validateMember(member)
    if (err) throw new Error(err)
    // P1 4.5: persist a base64 photo to disk, store the repcheck-photo:// URL in the DB
    const photoUrl = savePhotoToDisk(member.photo)
    const res = db?.prepare(`
      UPDATE members SET name = ?, email = ?, phone = ?, photo = ?, emergency_contact = ?, emergency_phone = ?, plan_id = ?, plan_start = ?, plan_end = ?, height = ?, weight = ?, birthday = ?, coach_id = ?, coaching_start = ?, coaching_end = ?, coach_fee_type = COALESCE(?, coach_fee_type), balance = ?, status = ?, waiver_agreed_at = COALESCE(?, waiver_agreed_at), waiver_template_id = COALESCE(?, waiver_template_id), sessions_used = COALESCE(?, sessions_used), auto_renew = COALESCE(?, auto_renew), is_member = COALESCE(?, is_member)
      WHERE id = ?
    `).run(
      member.name,
      member.email,
      member.phone,
      photoUrl || null,
      member.emergency_contact,
      member.emergency_phone,
      member.plan_id,
      member.plan_start,
      member.plan_end,
      member.height ?? null,
      member.weight ?? null,
      member.birthday || null,
      member.coach_id || null,
      member.coaching_start || null,
      member.coaching_end,
      member.coach_fee_type || undefined,
      member.balance,
      member.status,
      member.waiver_agreed_at || null,
      member.waiver_template_id ?? undefined,
      member.sessions_used ?? undefined,
      member.auto_renew === undefined ? undefined : (member.auto_renew ? 1 : 0),
      // P4: membership registration flag (undefined = unchanged in edit mode)
      member.is_member === undefined ? undefined : (member.is_member ? 1 : 0),
      id
    )
    broadcastDataChanged(event.sender)
    return res
  })

  // Soft delete: mark archived so check-ins / payments / templates are preserved (P1 3.4)
  ipcMain.handle('delete-member', (event, id: number) => {
    const res = db?.prepare('UPDATE members SET archived = 1 WHERE id = ?').run(id)
    broadcastDataChanged(event.sender)
    return res
  })

  // P3: Freeze member plan — admin-only feature
  // Saves the freeze request with reason, attachment, and duration.
  // The plan_end is extended by the freeze days when the freeze ends.
  ipcMain.handle('freeze-member', (event, id: number, freezeData: {
    reason: string,
    custom_reason?: string,
    days: number,
    attachment?: string
  }) => {
    try {
      const member = db?.prepare('SELECT * FROM members WHERE id = ? AND archived = 0').get(id) as any
      if (!member) return { success: false, message: 'Member not found.' }
      if (member.frozen) return { success: false, message: 'Member plan is already frozen.' }

      const today = todayLocal()
      const freezeEnd = addDays(today, freezeData.days)
      
      // Save attachment if provided
      let attachmentUrl = null
      if (freezeData.attachment) {
        attachmentUrl = savePhotoToDisk(freezeData.attachment)
      }

      // Update member with freeze info
      db?.prepare(`
        UPDATE members SET 
          frozen = 1,
          freeze_reason = ?,
          freeze_days = ?,
          freeze_start = ?,
          freeze_end = ?,
          freeze_attachment = ?
        WHERE id = ?
      `).run(
        freezeData.reason === 'other' ? freezeData.custom_reason : freezeData.reason,
        freezeData.days,
        today,
        freezeEnd,
        attachmentUrl,
        id
      )

      // Log the action
      db?.prepare(`
        INSERT INTO activity_logs (action, entity_type, entity_id, details, user)
        VALUES ('freeze_plan', 'member', ?, ?, ?)
      `).run(id, JSON.stringify({
        member_name: member.name,
        reason: freezeData.reason === 'other' ? freezeData.custom_reason : freezeData.reason,
        days: freezeData.days,
        freeze_end: freezeEnd
      }), logActorLabel(null))

      broadcastDataChanged(event.sender)
      return { success: true, message: `Plan frozen for ${freezeData.days} days until ${freezeEnd}.` }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  // Unfreeze member plan — admin-only feature
  ipcMain.handle('unfreeze-member', (event, id: number) => {
    try {
      const member = db?.prepare('SELECT * FROM members WHERE id = ? AND archived = 0').get(id) as any
      if (!member) return { success: false, message: 'Member not found.' }
      if (!member.frozen) return { success: false, message: 'Member plan is not frozen.' }

      const today = todayLocal()
      
      // Extend plan_end by the remaining freeze days
      if (member.plan_end && member.freeze_end) {
        const freezeEnd = new Date(member.freeze_end)
        const todayDate = new Date(today)
        if (freezeEnd > todayDate) {
          const remainingDays = Math.ceil((freezeEnd.getTime() - todayDate.getTime()) / (1000 * 60 * 60 * 24))
          const newPlanEnd = addDays(member.plan_end, remainingDays)
          db?.prepare('UPDATE members SET plan_end = ?, frozen = 0, freeze_reason = NULL, freeze_days = 0, freeze_start = NULL, freeze_end = NULL, freeze_attachment = NULL WHERE id = ?')
            .run(newPlanEnd, id)
        } else {
          // Freeze has ended, just unfreeze
          db?.prepare('UPDATE members SET frozen = 0, freeze_reason = NULL, freeze_days = 0, freeze_start = NULL, freeze_end = NULL, freeze_attachment = NULL WHERE id = ?')
            .run(id)
        }
      } else {
        db?.prepare('UPDATE members SET frozen = 0, freeze_reason = NULL, freeze_days = 0, freeze_start = NULL, freeze_end = NULL, freeze_attachment = NULL WHERE id = ?')
          .run(id)
      }

      // Log the action
      db?.prepare(`
        INSERT INTO activity_logs (action, entity_type, entity_id, details, user)
        VALUES ('unfreeze_plan', 'member', ?, ?, ?)
      `).run(id, JSON.stringify({ member_name: member.name }), logActorLabel(null))

      broadcastDataChanged(event.sender)
      return { success: true, message: 'Plan unfrozen successfully.' }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  // Auto-resume frozen plans that have expired (delegates to shared resumeExpiredFreezes)
  ipcMain.handle('auto-resume-frozen-plans', () => {
    const count = resumeExpiredFreezes()
    return { resumed: count }
  })

  ipcMain.handle('search-members', (_, query: string) => {
    autoExpireMembers()
    const like = `%${escapeLike(query)}%`
    return db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name, p.type as plan_type, p.sessions as plan_sessions
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      WHERE m.archived = 0 AND (m.name LIKE ? OR m.member_id LIKE ? OR m.email LIKE ?)
    `).all(like, like, like)
  })

  // P1 4.2: server-side paginated members list (with optional search)
  ipcMain.handle('get-members-page', (_, opts?: { offset?: number; limit?: number; search?: string }) => {
    autoExpireMembers()
    const offset = clampNumber(opts?.offset, 0, 100000, 0)
    const limit = clampNumber(opts?.limit, 1, 500, 50)
    const search = (opts?.search || '').trim()
    let where = 'WHERE m.archived = 0'
    const params: any[] = []
    if (search) {
      where += ' AND (m.name LIKE ? OR m.member_id LIKE ? OR m.email LIKE ?)'
      const like = `%${escapeLike(search)}%`
      params.push(like, like, like)
    }
    const totalRow = db?.prepare(`SELECT COUNT(*) as count FROM members m ${where}`).get(...params) as any
    const rows = db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name, p.type as plan_type, p.sessions as plan_sessions
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      ${where}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) || []
    return { rows, total: totalRow?.count || 0, offset, limit }
  })

  // ── Guest / trial check-ins (P2 5.1) ──
  ipcMain.handle('create-guest-checkin', (event, guest: { name?: string; phone?: string; type?: string }) => {
    if (!isNonEmptyString(guest?.name)) throw new Error('Guest name is required.')
    const type = guest.type === 'trial' ? 'trial' : 'guest'
    const res = db?.prepare('INSERT INTO guest_checkins (name, phone, type) VALUES (?, ?, ?)')
      .run(guest.name.trim(), guest.phone?.trim() || null, type)
    broadcastDataChanged(event.sender)
    return res
  })

  ipcMain.handle('get-guest-checkins', (_, date?: string) => {
    const day = date || todayLocal()
    return db?.prepare(`
      SELECT * FROM guest_checkins WHERE DATE(created_at, 'localtime') = ? ORDER BY created_at DESC
    `).all(day) || []
  })

  // Check a guest out — marks when they left (only for still-checked-in guests).
  // Stored in UTC (matching created_at) so the renderer's '+Z' parsing shows the
  // correct local time.
  ipcMain.handle('checkout-guest', (event, id: number) => {
    const now = nowUtc()
    const res = db?.prepare('UPDATE guest_checkins SET checked_out_at = ? WHERE id = ? AND checked_out_at IS NULL')
      .run(now, id)
    broadcastDataChanged(event.sender)
    return { success: !!(res && res.changes > 0) }
  })

  ipcMain.handle('get-guest-checkins-count', (_, date?: string) => {
    const day = date || todayLocal()
    const row = db?.prepare(`SELECT COUNT(*) as count FROM guest_checkins WHERE DATE(created_at, 'localtime') = ?`).get(day) as any
    return row?.count || 0
  })

  // Plans
  ipcMain.handle('get-plans', () => {
    return db?.prepare('SELECT * FROM plans').all()
  })

  ipcMain.handle('create-plan', (_, plan) => {
    const err = validatePlan(modelPlan(plan))
    if (err) throw new Error(err)
    const p = modelPlan(plan)
    return db?.prepare(`
      INSERT INTO plans (name, type, duration_days, sessions, price, members_only, promo_price)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(p.name, p.type, p.duration_days, p.sessions, p.price, p.members_only, p.promo_price)
  })

  ipcMain.handle('update-plan', (_, id: number, plan) => {
    const err = validatePlan(modelPlan(plan))
    if (err) throw new Error(err)
    const p = modelPlan(plan)
    return db?.prepare(`
      UPDATE plans SET name = ?, type = ?, duration_days = ?, sessions = ?, price = ?, members_only = ?, promo_price = ?
      WHERE id = ?
    `).run(p.name, p.type, p.duration_days, p.sessions, p.price, p.members_only, p.promo_price, id)
  })

  ipcMain.handle('delete-plan', (_, id: number) => {
    // Unset references first so foreign_keys=ON doesn't block the delete (P1 3.4)
    db?.prepare('UPDATE members SET plan_id = NULL WHERE plan_id = ?').run(id)
    db?.prepare('UPDATE payments SET plan_id = NULL WHERE plan_id = ?').run(id)
    return db?.prepare('DELETE FROM plans WHERE id = ?').run(id)
  })

  // Check-ins
  ipcMain.handle('get-checkins', (_, date?: string, opts?: { offset?: number; limit?: number }) => {
    const offset = clampNumber(opts?.offset, 0, 100000, 0)
    const limit = clampNumber(opts?.limit, 1, 500, 100)
    if (date) {
      return db?.prepare(`
        SELECT c.*, m.name, m.member_id as member_code, m.photo as member_photo
        FROM checkins c
        JOIN members m ON c.member_id = m.id
        WHERE DATE(c.timestamp, 'localtime') = ?
        ORDER BY c.timestamp DESC
        LIMIT ? OFFSET ?
      `).all(date, limit, offset)
    }
    return db?.prepare(`
      SELECT c.*, m.name, m.member_id as member_code, m.photo as member_photo
      FROM checkins c
      JOIN members m ON c.member_id = m.id
      ORDER BY c.timestamp DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset)
  })

  // Total check-in count for a given date (used for pagination UI)
  ipcMain.handle('get-checkins-count', (_, date?: string) => {
    if (date) {
      const row = db?.prepare(`SELECT COUNT(*) as count FROM checkins WHERE DATE(timestamp, 'localtime') = ?`).get(date) as any
      return row?.count || 0
    }
    const row = db?.prepare('SELECT COUNT(*) as count FROM checkins').get() as any
    return row?.count || 0
  })

  // Member Information modal: full check-in history for one member (newest first)
  ipcMain.handle('get-member-checkins', (_, memberId: number, limit?: number) => {
    const cap = clampNumber(limit, 1, 500, 100)
    return db?.prepare(`
      SELECT id, member_id, timestamp, method, checked_out_at, status
      FROM checkins
      WHERE member_id = ?
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    `).all(memberId, cap) || []
  })

  ipcMain.handle('get-active-checkins', () => {
    const today = todayLocal()
    return db?.prepare(`
      SELECT c.*, m.name, m.member_id as member_code, m.photo as member_photo, m.balance
      FROM checkins c
      JOIN members m ON c.member_id = m.id
      WHERE DATE(c.timestamp, 'localtime') = ? AND c.checked_out_at IS NULL
      ORDER BY c.timestamp DESC, c.id DESC
    `).all(today) || []
  })

  ipcMain.handle('checkout-member', (event, checkinId: number) => {
    // UTC (matches the check-in timestamp convention) so the renderer's '+Z'
    // parsing displays the correct local checkout time.
    const now = nowUtc()
    db?.prepare('UPDATE checkins SET checked_out_at = ? WHERE id = ?').run(now, checkinId)
    broadcastDataChanged(event.sender)
    return { success: true }
  })

  ipcMain.handle('create-checkin', (event, checkin) => {
    try {
      const err = validateCheckin(checkin)
      if (err) return { success: false, reason: 'invalid', message: err }

      const member = db?.prepare(`
        SELECT m.*, p.type as plan_type, p.sessions as plan_sessions
        FROM members m
        LEFT JOIN plans p ON m.plan_id = p.id
        WHERE m.id = ? AND m.archived = 0
      `).get(checkin.member_id) as any

      if (!member) return { success: false, reason: 'not_found', message: 'Member not found.' }

      // A 1-session "per session" plan is a day pass — it's time-gated
      // (plan_end/status) with unlimited same-day re-entry, so it never
      // consumes or enforces the remaining-session count.
      const isDayPass = member.plan_type === 'session_pack' && Number(member.plan_sessions) === 1

      // Manual override entries always go through (explicit staff override)
      if (checkin.status !== 'override') {
        // Balance dunning: block check-in when the outstanding balance exceeds the threshold (setting, 0 = off)
        const blockRow = db?.prepare(
          `SELECT value FROM settings WHERE key = 'balanceBlockThreshold'`
        ).get() as any
        const threshold = Number(blockRow?.value || 0)
        if (threshold > 0 && (member.balance || 0) > threshold) {
          return {
            success: false,
            reason: 'balance_due',
            message: `${member.name} has an outstanding balance of ₱${(member.balance || 0).toFixed(2)}, above the allowed limit. Please settle the balance at the front desk.`,
          }
        }

        // Session-pack enforcement: block when no sessions remain (day passes
        // are time-gated by plan_end/status, so only multi-session packs enforce)
        if (!isDayPass && member.plan_type === 'session_pack' && typeof member.plan_sessions === 'number') {
          const remaining = member.plan_sessions - (member.sessions_used || 0)
          if (remaining <= 0) {
            return {
              success: false,
              reason: 'no_sessions',
              message: `${member.name} has no remaining sessions in their per-session plan.`,
            }
          }
        }

        // Duplicate check-in prevention (configurable via settings: allowMultipleDailyCheckins)
        // Blocks only while the member is currently checked in (not checked out) — re-entry after
        // checking out is allowed. Override bypasses this entirely.
        const allowMultiple = db?.prepare(
          `SELECT value FROM settings WHERE key = 'allowMultipleDailyCheckins'`
        ).get() as any
        const allowMultipleDaily = allowMultiple?.value === 'true'
        if (!allowMultipleDaily) {
          const today = todayLocal()
          const active = db?.prepare(`
            SELECT COUNT(*) as count FROM checkins
            WHERE member_id = ? AND DATE(timestamp, 'localtime') = ? AND status = 'success' AND checked_out_at IS NULL
          `).get(checkin.member_id, today) as any
          if (active?.count > 0) {
            return {
              success: false,
              reason: 'already_checked_in',
              message: `${member.name} is already checked in.`,
            }
          }
        }
      }

      const res = db?.prepare(`
        INSERT INTO checkins (member_id, method, match_confidence, status)
        VALUES (?, ?, ?, ?)
      `).run(checkin.member_id, checkin.method, checkin.match_confidence, checkin.status)

      // Consume a session for multi-session pack plans (day passes are
      // unlimited while the pass is still valid — no session to consume)
      if (member.plan_type === 'session_pack' && !isDayPass) {
        db?.prepare('UPDATE members SET sessions_used = sessions_used + 1 WHERE id = ?')
          .run(checkin.member_id)
      }

      broadcastDataChanged(event.sender)

      return { success: true, id: res?.lastInsertRowid }
    } catch (error: any) {
      console.error('create-checkin error:', error)
      return { success: false, reason: 'error', message: error.message }
    }
  })

  ipcMain.handle('get-today-stats', () => {
    autoExpireMembers()
    const today = todayLocal()
    const totalCheckins = db?.prepare(`
      SELECT COUNT(*) as count FROM checkins WHERE DATE(timestamp, 'localtime') = ?
    `).get(today) as any

    const activeMembers = db?.prepare(`
      SELECT COUNT(*) as count FROM members WHERE status = 'active' AND archived = 0
    `).get() as any

    const expiredMembers = db?.prepare(`
      SELECT COUNT(*) as count FROM members WHERE status = 'expired' AND archived = 0
    `).get() as any

    const expiringThisWeek = db?.prepare(`
      SELECT COUNT(*) as count FROM members 
      WHERE plan_end BETWEEN ? AND date(?, '+7 days')
      AND status = 'active' AND archived = 0
    `).get(today, today) as any

    return {
      totalCheckins: totalCheckins?.count || 0,
      activeMembers: activeMembers?.count || 0,
      expiredMembers: expiredMembers?.count || 0,
      expiringThisWeek: expiringThisWeek?.count || 0,
    }
  })

  ipcMain.handle('get-expiring-soon', () => {
    autoExpireMembers()
    const today = todayLocal()
    return db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      WHERE m.plan_end BETWEEN ? AND date(?, '+7 days')
      AND m.status = 'active' AND m.archived = 0
      ORDER BY m.plan_end ASC
    `).all(today, today)
  })

  // Fingerprint templates. template is the base64 ANSI-378 FMD produced by the
  // native U.are.U SDK path (legacy WebAuthn hex credential IDs are also valid
  // base64 of the raw bytes, so this stays compatible).


  // Replace a member's fingerprint templates in one call (3-finger
  // enrollment). Deletes the member's existing templates, then inserts the new
  // list — so re-enrolling replaces old fingers instead of accumulating rows.
  // Each entry: { fmdBase64: string, quality?: number }.
  ipcMain.handle('replace-fingerprints', (event, memberId: number, fingerprints: { fmdBase64?: string; quality?: number }[]) => {
    if (!memberId || !Array.isArray(fingerprints)) return { success: false }
    // Atomic replace: delete + insert inside one transaction so a mid-way
    // failure can never leave a member with zero templates.
    try {
      const replace = db!.transaction(() => {
        db!.prepare('DELETE FROM fingerprint_templates WHERE member_id = ?').run(memberId)
        const ins = db!.prepare('INSERT INTO fingerprint_templates (member_id, template, quality) VALUES (?, ?, ?)')
        for (const fp of fingerprints) {
          if (!fp?.fmdBase64) continue
          ins.run(memberId, Buffer.from(String(fp.fmdBase64), 'base64'), Number(fp.quality) || 0)
        }
      })
      replace()
    } catch (error: any) {
      logMain('error', 'replace-fingerprints failed', { memberId, error: error.message })
      return { success: false }
    }
    broadcastDataChanged(event.sender)
    return { success: true }
  })

  // ── Staff / Admin fingerprint templates (P2 6.9) ──
  // Same ANSI-378 FMD pipeline as member enrollment, but for staff accounts so
  // admin/staff can sign in by fingerprint and trigger the kiosk executive view.
  ipcMain.handle('replace-staff-fingerprints', (event, staffId: number, fingerprints: { fmdBase64?: string; quality?: number }[]) => {
    if (!staffId || !Array.isArray(fingerprints)) return { success: false }
    try {
      const replace = db!.transaction(() => {
        db!.prepare('DELETE FROM staff_fingerprints WHERE staff_id = ?').run(staffId)
        const ins = db!.prepare('INSERT INTO staff_fingerprints (staff_id, template, quality) VALUES (?, ?, ?)')
        for (const fp of fingerprints) {
          if (!fp?.fmdBase64) continue
          ins.run(staffId, Buffer.from(String(fp.fmdBase64), 'base64'), Number(fp.quality) || 0)
        }
      })
      replace()
    } catch (error: any) {
      logMain('error', 'replace-staff-fingerprints failed', { staffId, error: error.message })
      return { success: false }
    }
    broadcastDataChanged(event.sender)
    return { success: true }
  })

  ipcMain.handle('get-all-staff-fingerprint-templates', () => {
    const rows = (db?.prepare(`
      SELECT sf.staff_id, sf.template, s.username, s.display_name, s.role
      FROM staff_fingerprints sf
      JOIN staff s ON s.id = sf.staff_id
      ORDER BY s.username ASC
    `).all() as any[]) || []
    // Same ANSI-378 guard as member templates — skip malformed legacy blobs.
    return rows
      .filter((r) => isValidFmd(r.template))
      .map((r) => ({
        staff_id: r.staff_id,
        username: r.username,
        display_name: r.display_name,
        role: r.role,
        fmdBase64: Buffer.from(r.template).toString('base64'),
      }))
  })

  // Payments
  ipcMain.handle('get-payments', (_, memberId?: number, opts?: { offset?: number; limit?: number }) => {
    const offset = clampNumber(opts?.offset, 0, 100000, 0)
    const limit = clampNumber(opts?.limit, 1, 500, 100)
    if (memberId) {
      return db?.prepare(`
        SELECT p.*, pl.name as plan_name
        FROM payments p
        LEFT JOIN plans pl ON p.plan_id = pl.id
        WHERE p.member_id = ?
        ORDER BY p.created_at DESC
      `).all(memberId)
    }
    return db?.prepare(`
      SELECT p.*, m.name, pl.name as plan_name
      FROM payments p
      JOIN members m ON p.member_id = m.id
      LEFT JOIN plans pl ON p.plan_id = pl.id
      ORDER BY p.created_at DESC
      LIMIT ? OFFSET ?
    `).all(limit, offset)
  })

  // Total payment count (for pagination UI)
  ipcMain.handle('get-payments-count', (_, memberId?: number) => {
    if (memberId) {
      const row = db?.prepare('SELECT COUNT(*) as count FROM payments WHERE member_id = ?').get(memberId) as any
      return row?.count || 0
    }
    const row = db?.prepare('SELECT COUNT(*) as count FROM payments').get() as any
    return row?.count || 0
  })

  ipcMain.handle('create-payment', (event, payment) => {
    const err = validatePayment(payment)
    if (err) throw new Error(err)
    const res = db?.prepare(`
      INSERT INTO payments (member_id, amount, type, plan_id, payment_method, transaction_ref, staff_id, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'completed')
    `).run(
      payment.member_id,
      payment.amount,
      payment.type,
      payment.plan_id,
      payment.payment_method || 'cash',
      payment.transaction_ref || null,
      payment.staff_id || null
    )
    // Payment receipts — email (SMTP-setting-gated) + SMS (queued via the SMS
    // worker; gated on the delivery channel in Settings → SMS)
    if (res?.lastInsertRowid) {
      sendPaymentReceiptNotifications(Number(res.lastInsertRowid)).catch(() => {})
    }
    broadcastDataChanged(event.sender)
    return res
  })

  // Void or refund a payment (P2 5.2) — marks status + note; audit-logged
  ipcMain.handle('update-payment-status', (_, id: number, status: string, note?: string) => {
    try {
      if (!['completed', 'refunded', 'voided'].includes(status)) {
        return { success: false, message: 'Invalid payment status.' }
      }
      const payment = db?.prepare('SELECT * FROM payments WHERE id = ?').get(id) as any
      if (!payment) return { success: false, message: 'Payment not found.' }
      db?.prepare('UPDATE payments SET status = ?, note = ? WHERE id = ?').run(status, note || null, id)
      const member = db?.prepare('SELECT name FROM members WHERE id = ?').get(payment.member_id) as any
      db?.prepare(
        `INSERT INTO activity_logs (action, entity_type, entity_id, details, user) VALUES (?, ?, ?, ?, ?)`
      ).run(
        status === 'voided' ? 'payment_voided' : status === 'refunded' ? 'payment_refunded' : 'payment_completed',
        'payment',
        id,
        JSON.stringify({ member_name: member?.name || null, amount: payment.amount, note: note || null }),
        'staff'
      )
      return { success: true }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  // Coaches
  ipcMain.handle('get-coaches', () => {
    return db?.prepare('SELECT * FROM coaches WHERE archived = 0 ORDER BY name ASC').all()
  })

  ipcMain.handle('get-coach', (_, id: number) => {
    return db?.prepare('SELECT * FROM coaches WHERE id = ? AND archived = 0').get(id)
  })

  ipcMain.handle('create-coach', (_, coach) => {
    const err = validateCoach(coach)
    if (err) throw new Error(err)
    return db?.prepare(`
      INSERT INTO coaches (name, email, phone, specialty, professional_fee, professional_fee_daily)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(coach.name, coach.email || null, coach.phone || null, coach.specialty || null, coach.professional_fee ?? 0, coach.professional_fee_daily ?? 0)
  })

  ipcMain.handle('update-coach', (_, id: number, coach) => {
    const err = validateCoach(coach)
    if (err) throw new Error(err)
    return db?.prepare(`
      UPDATE coaches SET name = ?, email = ?, phone = ?, specialty = ?, professional_fee = ?, professional_fee_daily = ?
      WHERE id = ?
    `).run(coach.name, coach.email || null, coach.phone || null, coach.specialty || null, coach.professional_fee ?? 0, coach.professional_fee_daily ?? 0, id)
  })

  ipcMain.handle('delete-coach', (_, id: number) => {
    // Soft-delete: unassign members first (also clearing their coaching dates so
    // unassigned members don't show stale start/end), then archive the coach
    db?.prepare('UPDATE members SET coach_id = NULL, coaching_start = NULL, coaching_end = NULL WHERE coach_id = ?').run(id)
    return db?.prepare('UPDATE coaches SET archived = 1 WHERE id = ?').run(id)
  })

  ipcMain.handle('get-coach-members', (_, coachId: number) => {
    autoExpireMembers()
    return db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      WHERE m.coach_id = ? AND m.archived = 0
      ORDER BY m.name ASC
    `).all(coachId)
  })

  // Coach Fee Payments
  ipcMain.handle('get-coach-fee-payments', (_, coachId: number) => {
    return db?.prepare(`
      SELECT cfp.*, m.name as member_name, m.member_id as member_code, m.coach_fee_type, c.name as coach_name
      FROM coach_fee_payments cfp
      JOIN members m ON cfp.member_id = m.id
      JOIN coaches c ON cfp.coach_id = c.id
      WHERE cfp.coach_id = ?
      ORDER BY cfp.created_at DESC
    `).all(coachId)
  })

  ipcMain.handle('create-coach-fee-payment', (_, payment) => {
    return db?.prepare(`
      INSERT INTO coach_fee_payments (coach_id, member_id, amount, notes)
      VALUES (?, ?, ?, ?)
    `).run(payment.coach_id, payment.member_id, payment.amount, payment.notes || null)
  })

  ipcMain.handle('get-coach-fee-collected', (_, coachId: number) => {
    const result = db?.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM coach_fee_payments
      WHERE coach_id = ?
    `).get(coachId) as any
    return result?.total || 0
  })

  // Coach Payment Tracking
  ipcMain.handle('get-coach-payments-by-date', (_, coachId: number, date: string) => {
    const payments = db?.prepare(`
      SELECT cfp.*, m.name as member_name, m.member_id as member_code, m.coach_fee_type
      FROM coach_fee_payments cfp
      JOIN members m ON cfp.member_id = m.id
      WHERE cfp.coach_id = ? AND DATE(cfp.created_at) = ?
      ORDER BY cfp.created_at DESC
    `    ).all(coachId, date) as any[]

    const totalRow = db?.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM coach_fee_payments
      WHERE coach_id = ? AND DATE(created_at) = ?
    `).get(coachId, date) as any

    return {
      payments: payments || [],
      dailyTotal: totalRow?.total || 0,
    }
  })

  ipcMain.handle('get-coach-monthly-total', (_, coachId: number, date: string) => {
    const result = db?.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM coach_fee_payments
      WHERE coach_id = ? AND strftime('%Y-%m', created_at) = strftime('%Y-%m', ?)
    `).get(coachId, date) as any
    return result?.total || 0
  })

  ipcMain.handle('get-coach-monthly-payments', (_, coachId: number, date: string) => {
    return db?.prepare(`
      SELECT cfp.*, m.name as member_name, m.member_id as member_code, m.coach_fee_type
      FROM coach_fee_payments cfp
      JOIN members m ON cfp.member_id = m.id
      WHERE cfp.coach_id = ? AND strftime('%Y-%m', cfp.created_at) = strftime('%Y-%m', ?)
      ORDER BY cfp.created_at DESC
    `).all(coachId, date) || []
  })

  // Settings
  ipcMain.handle('get-settings', () => {
    const rows = db?.prepare('SELECT * FROM settings').all() as any[] || []
    const settings: Record<string, string> = {}
    rows.forEach(row => {
      settings[row.key] = isSecretSetting(row.key) ? decryptSecret(row.value) : row.value
    })
    return settings
  })

  ipcMain.handle('get-setting', (_, key: string) => {
    const row = db?.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    if (!row?.value) return null
    return isSecretSetting(key) ? decryptSecret(row.value) : row.value
  })

  // Diagnose a stored secret: whether a value exists and whether it can be
  // decrypted on THIS machine. Lets the Settings UI warn when a saved SMTP
  // password (or owner email) survives but can't be unlocked (e.g. restored
  // from a backup made on another machine/user, so DPAPI can't decrypt it).
  ipcMain.handle('get-secret-status', (_, key: string) => {
    if (!isSecretSetting(key)) return { stored: false, decrypted: false }
    const row = db?.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
    if (!row?.value) return { stored: false, decrypted: false }
    // decryptSecret never throws — it returns '' on failure and logs internally.
    return { stored: true, decrypted: decryptSecret(row.value) !== '' }
  })

  // App version (used by the login screen footer so it always matches package.json)
  ipcMain.handle('get-version', () => app.getVersion())

  ipcMain.handle('save-setting', (_, key: string, value: string) => {
    // Same keep-existing guard as save-settings: an empty secret field in the UI
    // means "keep the saved one", so we never wipe a stored credential.
    if (isSecretSetting(key) && !value) {
      const existing = db?.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
      if (existing?.value) return { kept: true }
    }
    const stored = isSecretSetting(key) ? encryptSecret(value) : value
    return db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, stored)
  })

  ipcMain.handle('save-settings', (_, settings: Record<string, string>) => {
    const stmt = db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    const insertMany = db?.transaction((entries: [string, string][]) => {
      entries.forEach(([key, value]) => {
        // Secret fields are masked in the UI — an empty value means "keep the
        // saved one". This prevents a blank password field (e.g. when the stored
        // secret couldn't be decrypted after a restore) from wiping the stored
        // credential on save, which caused "Missing credentials for PLAIN".
        if (isSecretSetting(key) && !value) {
          const existing = db?.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any
          if (existing?.value) return // keep existing secret, don't overwrite
        }
        const stored = isSecretSetting(key) ? encryptSecret(value) : value
        stmt?.run(key, stored)
      })
    })
    insertMany(Object.entries(settings))
  })

  // ── Cloud SMS (PhilSMS — PHILSMS_SETUP_GUIDE.md) ──
  ipcMain.handle('verify-sms', async () => {
    try {
      return await sms.refreshSmsStatus()
    } catch (error: any) {
      return { verified: false, kind: 'error', balance: null, message: error.message, checkedAt: Date.now() }
    }
  })

  ipcMain.handle('get-sms-status', () => sms.getCurrentSmsStatus())

  ipcMain.handle('send-test-sms', async (_, recipient: string) => {
    try {
      return await sms.sendTestSms(String(recipient || ''))
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('get-sms-logs', (_, limit?: number) => sms.getSmsLogs(limit || 50))

  ipcMain.handle('retry-sms', (_, id: number) => {
    sms.retrySmsLog(Number(id))
    return { success: true }
  })

  ipcMain.handle('create-backup', async () => {
    try {
      if (!db) throw new Error('Database not initialized')

      const defaultName = `repcheck-backup-${todayLocal()}.zip`
      const backupDialogOptions = {
        title: 'Save Backup',
        defaultPath: defaultName,
        filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
      }
      const result = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showSaveDialog(mainWindow, backupDialogOptions)
        : await dialog.showSaveDialog(backupDialogOptions)

      if (result.canceled || !result.filePath) return { success: false, reason: 'cancelled' }

      writeBackupZip(result.filePath)
      logMain('info', 'Backup created', { path: result.filePath })
      return { success: true, path: result.filePath }
    } catch (error: any) {
      console.error('Backup error:', error)
      return { success: false, reason: error.message }
    }
  })

ipcMain.handle('restore-backup', async (event, passwordArg?: string) => {
    try {
      if (!db) throw new Error('Database not initialized')

      // Show open dialog (guard against a closed main window)
      const openDialogOptions: Electron.OpenDialogOptions = {
        title: 'Select Backup File',
        filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
        properties: ['openFile'],
      }
      const result = mainWindow && !mainWindow.isDestroyed()
        ? await dialog.showOpenDialog(mainWindow, openDialogOptions)
        : await dialog.showOpenDialog(openDialogOptions)

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, reason: 'cancelled' }
      }

      const zipPath = result.filePaths[0]

      // Read and parse the zip
      const zip = new AdmZip(zipPath)
      const zipEntries = zip.getEntries()

      const dataEntry = zipEntries.find(e => e.entryName === 'data.json')
      const encEntry = zipEntries.find(e => e.entryName === 'data.enc')
      const metaEntry = zipEntries.find(e => e.entryName === 'backup.meta')

      let jsonData: string
      if (dataEntry) {
        jsonData = dataEntry.getData().toString('utf-8')
      } else if (encEntry && metaEntry) {
        // Encrypted backup (P1 3.6) — need the passphrase
        const password = passwordArg || backupPasswordSetting()
        if (!password) {
          return { success: false, reason: 'needs_password', message: 'This backup is encrypted. Enter the backup password.' }
        }
        try {
          const meta = JSON.parse(metaEntry.getData().toString('utf-8'))
          const key = crypto.scryptSync(password, Buffer.from(meta.salt, 'base64'), 32, {
            N: meta.N || 16384, r: meta.r || 8, p: meta.p || 1,
          })
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(meta.iv, 'base64'))
          decipher.setAuthTag(Buffer.from(meta.authTag, 'base64'))
          jsonData = Buffer.concat([decipher.update(encEntry.getData()), decipher.final()]).toString('utf-8')
        } catch {
          return { success: false, reason: 'wrong_password', message: 'Incorrect backup password. The backup could not be decrypted.' }
        }
      } else {
        return { success: false, reason: 'Invalid backup file: data.json not found' }
      }

      let backupData: Record<string, any[]>
      try {
        backupData = JSON.parse(jsonData)
      } catch {
        return { success: false, reason: 'Invalid backup file: corrupt JSON' }
      }

      // Validate the backup schema before touching the live database (P1 4.4)
      const requiredTables = ['members', 'plans', 'checkins', 'payments', 'coaches', 'settings']
      const missingTables = requiredTables.filter(t => !Array.isArray(backupData[t]))
      if (missingTables.length > 0) {
        return { success: false, reason: `Invalid backup file: missing table(s) ${missingTables.join(', ')}` }
      }

      // Safety net: create an automatic pre-restore backup so nothing is lost (P1 4.4)
      try {
        const safetyDir = path.join(app.getPath('userData'), 'backups')
        fs.mkdirSync(safetyDir, { recursive: true })
        const safetyPath = path.join(safetyDir, `pre-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`)
        writeBackupZip(safetyPath)
        logMain('info', 'Pre-restore safety backup created', { path: safetyPath })
      } catch (e: any) {
        logMain('error', 'Failed to create pre-restore safety backup', { error: e.message })
      }

      // Deserialize Buffer fields
      const deserialize = (rows: any[]): any[] =>
        rows.map(row => {
          const obj: any = {}
          for (const [key, value] of Object.entries(row)) {
            if (value && typeof value === 'object' && (value as any).__type === 'Buffer') {
              obj[key] = Buffer.from((value as any).data, 'base64')
            } else {
              obj[key] = value
            }
          }
          return obj
        })

      const deserialized: Record<string, any[]> = {}
      for (const [table, rows] of Object.entries(backupData)) {
        deserialized[table] = deserialize(rows)
      }

// Restore within a transaction.
      // NOTE: PRAGMA foreign_keys is a NO-OP inside a transaction in SQLite, so it
      // must be toggled BEFORE the transaction begins (better-sqlite3's
      // db.transaction() wraps the callback in BEGIN/COMMIT). The DELETE order below
      // is also written child-first so it never violates FK constraints even if
      // foreign_keys were still ON.
      db!.pragma('foreign_keys = OFF')
      const restoreAll = db.transaction(() => {
// Clear existing data (order matters due to foreign keys — children before parents)
        db!.exec('DELETE FROM staff_fingerprints')
        db!.exec('DELETE FROM fingerprint_templates')
        db!.exec('DELETE FROM checkins')
        db!.exec('DELETE FROM payments')
        db!.exec('DELETE FROM coach_fee_payments')
        db!.exec('DELETE FROM reminders')
        db!.exec('DELETE FROM activity_logs')
        db!.exec('DELETE FROM guest_checkins')
        db!.exec('DELETE FROM sms_logs')
        db!.exec('DELETE FROM members')
        db!.exec('DELETE FROM plans')
        db!.exec('DELETE FROM coaches')
        db!.exec('DELETE FROM staff')
        db!.exec('DELETE FROM settings')

        // Helper to insert rows dynamically (preserves original IDs)
        const insertRows = (table: string, rows: any[]) => {
          if (rows.length === 0) return
          const columns = Object.keys(rows[0])
          const placeholders = columns.map(() => '?').join(',')
          const colNames = columns.join(',')
          const stmt = db!.prepare(`INSERT INTO ${table} (${colNames}) VALUES (${placeholders})`)
          for (const row of rows) {
            stmt.run(...columns.map(c => row[c]))
          }
        }

        // Restore: insert in order respecting FK constraints
        if (deserialized.plans) insertRows('plans', deserialized.plans)
        if (deserialized.coaches) insertRows('coaches', deserialized.coaches)
        if (deserialized.members) insertRows('members', deserialized.members)
        if (deserialized.coach_fee_payments) insertRows('coach_fee_payments', deserialized.coach_fee_payments)
        if (deserialized.checkins) insertRows('checkins', deserialized.checkins)
        if (deserialized.fingerprint_templates) insertRows('fingerprint_templates', deserialized.fingerprint_templates)
if (deserialized.payments) insertRows('payments', deserialized.payments)
        if (deserialized.staff) insertRows('staff', deserialized.staff)
        if (deserialized.staff_fingerprints) insertRows('staff_fingerprints', deserialized.staff_fingerprints)
        if (deserialized.activity_logs) insertRows('activity_logs', deserialized.activity_logs)
        if (deserialized.reminders) insertRows('reminders', deserialized.reminders)
        if (deserialized.guest_checkins) insertRows('guest_checkins', deserialized.guest_checkins)
        if (deserialized.sms_logs) insertRows('sms_logs', deserialized.sms_logs)
        if (deserialized.settings) insertRows('settings', deserialized.settings)
      })

      restoreAll()

      // Re-enable foreign key checks AFTER the transaction commits (a PRAGMA
      // inside a transaction is a no-op in SQLite).
      db!.pragma('foreign_keys = ON')

      // P1 4.5: extract the on-disk photos folder from the backup (if present)
      const photoEntries = zipEntries.filter(e => e.entryName.startsWith('photos/'))
      if (photoEntries.length > 0) {
        ensurePhotoDir()
        for (const entry of photoEntries) {
          try {
            const filename = path.basename(entry.entryName)
            fs.writeFileSync(path.join(photoDir(), filename), entry.getData())
          } catch (e: any) {
            logMain('warn', 'Failed to extract photo from backup', { entry: entry.entryName, error: e.message })
          }
        }
      }
// Re-run photo migration in case the backup stored legacy base64 photos
      migratePhotosToDisk()

      // Notify every other window (and force this window to re-fetch) that the
      // data changed, so the dashboard/lists refresh with the restored data
      // instead of showing stale stats.
      broadcastDataChanged(event.sender)

      return { success: true }
    } catch (error: any) {
      console.error('Restore error:', error)
      return { success: false, reason: error.message }
    }
  })

  // ─── Reports ────────────────────────────────────────

  ipcMain.handle('get-daily-report', (_, date: string) => {
    try {
      return getDailyReportData(date || todayLocal())
    } catch (error) {
      console.error('get-daily-report error:', error)
      throw error
    }
  })

  ipcMain.handle('get-monthly-report', (_, yearMonth: string) => {
    try {
      // yearMonth format: 'YYYY-MM'
      const ym = yearMonth || todayLocal().slice(0, 7)

      // Parse the month boundaries
      const [y, m] = ym.split('-').map(Number)
      const monthStart = `${ym}-01`
      const nextMonth = m === 12 ? `${y + 1}-01` : `${ym.slice(0, 5)}${String(m + 1).padStart(2, '0')}-01`

      // Previous month for comparison
      const prevMonth = m === 1
        ? `${y - 1}-${String(12).padStart(2, '0')}`
        : `${ym.slice(0, 5)}${String(m - 1).padStart(2, '0')}`

      // Total revenue this month (completed payments only)
      const revenueRow = db?.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM payments WHERE strftime('%Y-%m', created_at, 'localtime') = ? AND status = 'completed'
      `).get(ym) as any

      // Total revenue last month
      const prevRevenueRow = db?.prepare(`
        SELECT COALESCE(SUM(amount), 0) as total
        FROM payments WHERE strftime('%Y-%m', created_at, 'localtime') = ? AND status = 'completed'
      `).get(prevMonth) as any

      // Weekly revenue breakdown (weeks 1-4)
      const weekly = db?.prepare(`
        SELECT
          CASE
            WHEN CAST(strftime('%d', created_at, 'localtime') AS INTEGER) <= 7 THEN 'Week 1'
            WHEN CAST(strftime('%d', created_at, 'localtime') AS INTEGER) <= 14 THEN 'Week 2'
            WHEN CAST(strftime('%d', created_at, 'localtime') AS INTEGER) <= 21 THEN 'Week 3'
            ELSE 'Week 4'
          END as week,
          COALESCE(SUM(amount), 0) as total,
          COUNT(*) as count
        FROM payments WHERE strftime('%Y-%m', created_at, 'localtime') = ? AND status = 'completed'
        GROUP BY week ORDER BY week
      `).all(ym) || []

      // Revenue by plan type (join via plan_id)
      const byPlanType = db?.prepare(`
        SELECT
          CASE
            WHEN pl.type IS NULL THEN 'no_plan'
            ELSE pl.type
          END as plan_type,
          COUNT(*) as count,
          COALESCE(SUM(p.amount), 0) as total
        FROM payments p
        LEFT JOIN plans pl ON p.plan_id = pl.id
        WHERE strftime('%Y-%m', p.created_at, 'localtime') = ? AND p.status = 'completed'
        GROUP BY plan_type ORDER BY total DESC
      `).all(ym) || []

      // Revenue by payment method
      const byMethod = db?.prepare(`
        SELECT payment_method, COUNT(*) as count, COALESCE(SUM(amount), 0) as total
        FROM payments WHERE strftime('%Y-%m', created_at, 'localtime') = ? AND status = 'completed'
        GROUP BY payment_method
      `).all(ym) || []

      // New members this month
      const newMembersRow = db?.prepare(`
        SELECT COUNT(*) as count FROM members
        WHERE DATE(created_at, 'localtime') >= ? AND DATE(created_at, 'localtime') < ?
      `).get(monthStart, nextMonth) as any

      // Renewals this month
      const renewalsRow = db?.prepare(`
        SELECT COUNT(*) as count FROM payments
        WHERE type = 'renewal' AND strftime('%Y-%m', created_at, 'localtime') = ?
      `).get(ym) as any

      // Churned members (plan ended this month)
      const churnedRow = db?.prepare(`
        SELECT COUNT(*) as count FROM members
        WHERE DATE(plan_end) >= ? AND DATE(plan_end) < ? AND status = 'inactive' AND archived = 0
      `).get(monthStart, nextMonth) as any

      // Members with outstanding balance as of month-end
      const outstanding = db?.prepare(`
        SELECT id, member_id, name, balance
        FROM members WHERE balance > 0 AND archived = 0
        ORDER BY balance DESC LIMIT 50
      `).all() || []

      // Average revenue per active member
      const activeCountRow = db?.prepare(`
        SELECT COUNT(*) as count FROM members WHERE status = 'active' AND archived = 0
      `).get() as any

      // Revenue split: payments from monthly vs daily members this month
      const byMemberType = getPaymentsByMemberType("strftime('%Y-%m', p.created_at, 'localtime') = ?", ym)

      // New members this month — full list (matches the newMembers count above)
      const newMemberList = db?.prepare(`
        SELECT m.id, m.member_id, m.name, m.created_at, p.name as plan_name
        FROM members m
        LEFT JOIN plans p ON m.plan_id = p.id
        WHERE DATE(m.created_at, 'localtime') >= ? AND DATE(m.created_at, 'localtime') < ?
        ORDER BY m.created_at ASC, m.id ASC
      `).all(monthStart, nextMonth) || []

      // Renewed members this month — full list (matches the renewals count above)
      const renewedList = db?.prepare(`
        SELECT pay.id as payment_id, m.id, m.member_id, m.name, p.name as plan_name, pay.amount, pay.created_at
        FROM payments pay
        JOIN members m ON m.id = pay.member_id
        LEFT JOIN plans p ON pay.plan_id = p.id
        WHERE pay.type = 'renewal' AND strftime('%Y-%m', pay.created_at, 'localtime') = ?
        ORDER BY pay.created_at ASC, pay.id ASC
      `).all(ym) || []

      // Coaching availments this month — one row per member/coach pair that paid
      // this month, grouped by coach + fee type. "New" = the member's first-ever
      // payment to that coach happened this month; "Renewed" = paid before.
      const coachAvailmentRows = db?.prepare(`
        SELECT cfp.coach_id, c.name as coach_name, c.professional_fee, c.professional_fee_daily,
          CASE WHEN m.coach_fee_type = 'daily' THEN 'daily' ELSE 'monthly' END as fee_type,
          MIN(DATE(cfp.created_at, 'localtime')) as first_paid_date,
          SUM(CASE WHEN strftime('%Y-%m', cfp.created_at, 'localtime') = ? THEN 1 ELSE 0 END) as paid_this_month
        FROM coach_fee_payments cfp
        JOIN coaches c ON c.id = cfp.coach_id AND c.archived = 0
        JOIN members m ON m.id = cfp.member_id
        GROUP BY cfp.coach_id, cfp.member_id
        HAVING paid_this_month > 0
      `).all(ym) as any[] || []

      const availmentAgg = new Map<string, { coach_id: number; coach_name: string; fee_type: 'monthly' | 'daily'; fee: number; new_count: number; renewed_count: number }>()
      for (const row of coachAvailmentRows) {
        const feeType: 'monthly' | 'daily' = row.fee_type === 'daily' ? 'daily' : 'monthly'
        const fee = feeType === 'daily' ? (row.professional_fee_daily || 0) : (row.professional_fee || 0)
        const isNew = row.first_paid_date >= monthStart && row.first_paid_date < nextMonth
        const key = `${row.coach_id}|${feeType}`
        const entry = availmentAgg.get(key) || {
          coach_id: row.coach_id,
          coach_name: row.coach_name,
          fee_type: feeType,
          fee,
          new_count: 0,
          renewed_count: 0,
        }
        if (isNew) entry.new_count += 1
        else entry.renewed_count += 1
        availmentAgg.set(key, entry)
      }
      const coachAvailments = Array.from(availmentAgg.values())
        .sort((a, b) => (a.fee_type === b.fee_type
          ? a.coach_name.localeCompare(b.coach_name)
          : a.fee_type === 'monthly' ? -1 : 1))

      // Coach Report — per-coach summary scoped to the selected month (P3)
      // Included inside the monthly report so there is no separate coach tab/export.
      // Only coaches with at least one enrollment (coach fee payment) that month
      // are included; if none qualify the whole Coach Report section is omitted.
      const coaches = db?.prepare(`
        SELECT c.id as coach_id, c.name as coach_name, c.specialty,
          (SELECT COUNT(*) FROM members m WHERE m.coach_id = c.id AND m.archived = 0) as totalMembers,
          (SELECT COUNT(*) FROM members m WHERE m.coach_id = c.id AND m.archived = 0 AND m.status = 'active') as activeMembers,
          (SELECT COALESCE(SUM(cfp.amount), 0) FROM coach_fee_payments cfp WHERE cfp.coach_id = c.id AND strftime('%Y-%m', cfp.created_at, 'localtime') = ?) as periodCollected,
          (SELECT COALESCE(SUM(cfp.amount), 0) FROM coach_fee_payments cfp WHERE cfp.coach_id = c.id) as totalCollected
        FROM coaches c
        WHERE c.archived = 0
          AND EXISTS (
            SELECT 1 FROM coach_fee_payments cfp
            WHERE cfp.coach_id = c.id AND strftime('%Y-%m', cfp.created_at, 'localtime') = ?
          )
        ORDER BY c.name ASC
      `).all(ym, ym) as any[] || []

      const totalRevenue = revenueRow?.total || 0
      const activeCount = activeCountRow?.count || 1

      return {
        yearMonth: ym,
        totalRevenue,
        previousMonthRevenue: prevRevenueRow?.total || 0,
        percentChange: prevRevenueRow?.total
          ? ((totalRevenue - (prevRevenueRow?.total || 0)) / (prevRevenueRow?.total || 1)) * 100
          : 0,
        weekly,
        byPlanType,
        byMethod,
        newMembers: newMembersRow?.count || 0,
        renewals: renewalsRow?.count || 0,
        churned: churnedRow?.count || 0,
        outstanding,
        outstandingCount: outstanding.length,
        activeMemberCount: activeCount,
        avgRevenuePerMember: activeCount > 0 ? totalRevenue / activeCount : 0,
        newMemberList,
        renewedList,
        coachAvailments,
        byMemberType,
        coaches,
      }
    } catch (error) {
      console.error('get-monthly-report error:', error)
      throw error
    }
  })

// New members enrolled within a date range (used by the clickable
  // "New Enrollments"/"New Members" stat cards on the Reports page).
  ipcMain.handle('get-new-members', (_, range: { from: string; to: string }) => {
    if (!range?.from || !range?.to) return []
    return db?.prepare(`
      SELECT m.*, p.name as plan_name, c.name as coach_name, p.type as plan_type, p.sessions as plan_sessions
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      LEFT JOIN coaches c ON m.coach_id = c.id
      WHERE m.archived = 0 AND DATE(m.created_at, 'localtime') >= ? AND DATE(m.created_at, 'localtime') <= ?
      ORDER BY m.created_at DESC
    `).all(range.from, range.to) || []
  })

  // Activity Logs
  ipcMain.handle('create-activity-log', (_, log) => {
    if (!log || !isNonEmptyString(log.action)) throw new Error('Invalid activity log')
    return db?.prepare(`
      INSERT INTO activity_logs (action, entity_type, entity_id, details, user)
      VALUES (?, ?, ?, ?, ?)
    `).run(log.action, log.entity_type || 'general', log.entity_id || null, log.details || null, log.user || 'staff')
  })

  // Filterable activity logs (P2 5.6): optional user + action filters
  ipcMain.handle('get-activity-logs', (_, opts?: { limit?: number; user?: string; action?: string; offset?: number }) => {
    const limit = clampNumber(opts?.limit, 1, 1000, 100)
    const offset = clampNumber(opts?.offset, 0, 1000000, 0)
    let sql = 'SELECT * FROM activity_logs WHERE 1=1'
    const params: any[] = []
    if (opts?.user && opts.user !== 'all') {
      sql += ' AND user = ?'
      params.push(opts.user)
    }
    if (opts?.action && opts.action !== 'all') {
      sql += ' AND action = ?'
      params.push(opts.action)
    }
    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?'
    params.push(limit, offset)
    return db?.prepare(sql).all(...params) || []
  })

  // Native fingerprint (U.R.U. 4500 / DigitalPersona U.are.U SDK) — replaces the
  // Windows Hello WebAuthn flow so unlimited members can be enrolled and matched.
  // All heavy lifting happens in the fingerprint worker thread.
  ipcMain.handle('fingerprint-status', async () => {
    try {
      return await fpCall('status')
    } catch (error: any) {
      return { available: false, readerName: '', steps: [{ name: 'Worker', ok: false, message: error?.message || String(error) }] }
    }
  })

  // Blocking capture with an optional timeout (ms). Returns a single good sample
  // or a failure reason (unavailable/device/timeout/cancelled).
  ipcMain.handle('fingerprint-capture', async (_event, timeoutMs?: number) => {
    try {
      return await fpCall('capture', { timeoutMs: timeoutMs || 30000 })
    } catch (error: any) {
      // The worker replies with the bare reason string for non-device failures and
      // a human message for device errors — normalize to the typed reason union so
      // renderers can branch on capture.reason reliably.
      const raw = error?.message || 'device'
      const reason = (['timeout', 'cancelled', 'unavailable', 'device'] as const).includes(raw)
        ? raw
        : 'device'
      return { ok: false, reason, message: raw }
    }
  })

  ipcMain.handle('fingerprint-stop-capture', async () => {
    try {
      await fpCall('cancel')
    } catch {
      // worker may be gone — nothing to cancel
    }
  })

  ipcMain.handle('fingerprint-create-fmd', async (_event, imageBase64: string) => {
    try {
      return await fpCall('create-fmd', { imageBase64 })
    } catch (error: any) {
      return { error: error?.message || String(error) }
    }
  })

  ipcMain.handle('fingerprint-identify', async (_event, fmdBase64: string, templates: { fmdBase64: string }[]) => {
    try {
      return await fpCall('identify', { fmdBase64, templates })
    } catch (error: any) {
      return { error: error?.message || String(error) }
    }
  })

  // All enrolled fingerprint templates (for 1:N kiosk matching).
  ipcMain.handle('get-all-fingerprint-templates', () => {
    const rows = (db?.prepare(`
      SELECT ft.member_id, ft.template, m.name as member_name, m.status, m.archived
      FROM fingerprint_templates ft
      JOIN members m ON m.id = ft.member_id
      WHERE m.archived = 0
      ORDER BY m.name ASC
    `).all() as any[]) || []
    // Only ANSI-378 FMDs are matchable — skip any legacy WebAuthn credential
    // blobs still in the DB so dpfj_identify never fails on malformed data.
    return rows
      .filter((r) => isValidFmd(r.template))
      .map((r) => ({
        member_id: r.member_id,
        member_name: r.member_name,
        status: r.status,
        fmdBase64: Buffer.isBuffer(r.template) ? r.template.toString('base64') : String(r.template || ''),
      }))
  })

  // Kiosk window
  ipcMain.handle('get-kiosk-status', () => ({
    open: !!(kioskWindow && !kioskWindow.isDestroyed()),
  }))

  ipcMain.handle('open-kiosk-window', () => {
    createKioskWindow()
  })

  ipcMain.handle('close-kiosk-window', () => {
    if (kioskWindow && !kioskWindow.isDestroyed()) {
      kioskWindow.close()
      kioskWindow = null
    }
  })

  // Auto-updater
  ipcMain.handle('check-for-updates', async () => {
    try {
      autoUpdater.checkForUpdates()
      return { status: 'checking' }
    } catch (error: any) {
      return { status: 'error', message: error.message }
    }
  })

  ipcMain.handle('restart-app', () => {
    autoUpdater.quitAndInstall()
  })

  // Require a backup before applying an app update: silently write a backup to the
  // app's backup folder, then quit & install. If the backup fails, the update is aborted.
  ipcMain.handle('restart-app-with-backup', async () => {
    try {
      if (!db) throw new Error('Database not initialized')
      const dir = path.join(app.getPath('userData'), 'backups')
      fs.mkdirSync(dir, { recursive: true })
      const target = path.join(dir, `pre-update-${todayLocal()}-${Date.now()}.zip`)
      writeBackupZip(target)
      logMain('info', 'Pre-update backup created', { path: target })
      autoUpdater.quitAndInstall()
      return { success: true, path: target }
    } catch (error: any) {
      logMain('error', 'Pre-update backup failed — update aborted', { error: error.message })
      return { success: false, message: `Backup failed: ${error.message}. Update aborted.` }
    }
  })

  // ── License Activation ──
  // How long an activated app may run without reaching the license server.
  const OFFLINE_GRACE_DAYS = 7
  const OFFLINE_GRACE_MS = OFFLINE_GRACE_DAYS * 24 * 60 * 60 * 1000

  const LICENSE_SERVER_URL = 'https://dtr-license-server.jencendencia.workers.dev/validate'

  // Ask the license server whether this key may run on this machine. A failed
  // request is retried once: the app checks the license at launch, which is
  // often before Windows has reconnected Wi-Fi, and a single miss would
  // otherwise count as a day without validation.
  async function requestLicenseValidation(
    key: string,
    machineId: string
  ): Promise<{ ok: true; data: { valid?: boolean; message?: string } } | { ok: false; reason: string }> {
    let reason = 'unknown error'
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      try {
        const response = await fetch(LICENSE_SERVER_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, machineId }),
          signal: controller.signal,
        })
        return { ok: true, data: await response.json() as { valid?: boolean; message?: string } }
      } catch (error: any) {
        reason = error?.name === 'AbortError' ? 'request timed out' : (error?.message || String(error))
        // Only spend a second attempt when the OS believes it is online — an
        // offline PC should fall straight through to the grace-period path.
        if (attempt === 0 && net.isOnline()) {
          await new Promise((resolve) => setTimeout(resolve, 1000))
        } else {
          break
        }
      } finally {
        clearTimeout(timer)
      }
    }
    // Logged so a locked-out client can be diagnosed from its log file.
    logMain('warn', 'License server unreachable', { reason })
    return { ok: false, reason }
  }

  ipcMain.handle('validate-license', async (_, licenseKey: string) => {
    try {
      const machineId = getMachineId()

      const result = await requestLicenseValidation(licenseKey, machineId)
      if (!result.ok) {
        return { valid: false, message: 'Could not connect to license server. Check your internet connection.' }
      }

      const data = result.data

      if (data.valid) {
        // Save license info to settings
        const now = new Date().toISOString()
        db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('license_key', licenseKey)
        db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('machine_id', machineId)
        db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('activated_at', now)
        db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('last_validated_at', now)
        return { valid: true, message: data.message || 'License activated successfully!' }
      }

      return { valid: false, message: data.message || 'Invalid license key.' }
    } catch (error: any) {
      console.error('License validation error:', error)
      return { valid: false, message: 'Could not connect to license server. Check your internet connection.' }
    }
  })

  ipcMain.handle('get-license-info', async () => {
    try {
      const keyRow = db?.prepare('SELECT value FROM settings WHERE key = ?').get('license_key') as any
      const machineRow = db?.prepare('SELECT value FROM settings WHERE key = ?').get('machine_id') as any

      const currentMachineId = getMachineId()

      // No license stored, or this machine isn't the one the key was activated on
      if (!keyRow?.value || machineRow?.value !== currentMachineId) {
        return {
          activated: false,
          hasStoredLicense: false,
          machineId: currentMachineId,
          storedMachineId: machineRow?.value || null,
        }
      }

      // Re-validate the key on every launch so revoked keys lock the app out.
      const result = await requestLicenseValidation(keyRow.value, machineRow.value)

      if (result.ok) {
        if (result.data.valid) {
          // Refresh the offline-grace timestamp so paying clients stay unlocked.
          db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('last_validated_at', new Date().toISOString())
          return { activated: true, hasStoredLicense: true, machineId: currentMachineId, storedMachineId: machineRow.value }
        }
        // Server reached and rejected this key (revoked / expired / over device limit)
        return {
          activated: false,
          hasStoredLicense: true,
          machineId: currentMachineId,
          storedMachineId: machineRow.value,
          message: result.data.message || 'This license key is no longer valid.',
        }
      }

      // No server response (offline / timed out): allow within the grace period.
      const lastRow = db?.prepare('SELECT value FROM settings WHERE key = ?').get('last_validated_at') as any
      const parsedLast = lastRow?.value ? new Date(lastRow.value).getTime() : NaN
      const lastValidated = Number.isFinite(parsedLast) ? parsedLast : Date.now()
      if (Date.now() - lastValidated < OFFLINE_GRACE_MS) {
        // Stamp once only when the reference is missing or unreadable (first
        // launch after the app update, or a backup restore) so existing clients
        // are never locked out on the spot. Otherwise the grace window would
        // slide forever for clients who open the app offline regularly, and they'd
        // never be locked out.
        if (!Number.isFinite(parsedLast)) {
          db?.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('last_validated_at', new Date().toISOString())
        }
        return { activated: true, hasStoredLicense: true, machineId: currentMachineId, storedMachineId: machineRow.value }
      }
      return {
        activated: false,
        hasStoredLicense: true,
        machineId: currentMachineId,
        storedMachineId: machineRow.value,
        message: 'Cannot reach the activation server and the offline grace period has expired. Please check your internet connection.',
      }
    } catch (error: any) {
      logMain('error', 'License check failed', { error: error?.message || String(error) })
      return { activated: false, hasStoredLicense: false, machineId: null, storedMachineId: null }
    }
  })

  // ── Auth / Staff ──
  ipcMain.handle('login', async (_, username: string, password: string) => {
    try {
      // Rate limiting: lock out the username after repeated failures
      const lockMs = isLoginLocked(username)
      if (lockMs > 0) {
        const mins = Math.ceil(lockMs / 60000)
        return {
          success: false,
          message: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
        }
      }

      const user = db?.prepare(
        'SELECT id, username, role, photo, display_name, password_hash FROM staff WHERE username = ?'
      ).get(username) as any

      if (!user || !verifyPassword(password, user.password_hash)) {
        recordFailedLogin(username)
        db?.prepare(
          'INSERT INTO activity_logs (action, entity_type, entity_id, details, user) VALUES (?, ?, ?, ?, ?)'
        ).run('login_failed', 'staff', user?.id ?? null, JSON.stringify({ username }), user ? logActorLabel(user) : username)
        return { success: false, message: 'Invalid username or password' }
      }

      // Success — clear any failed-attempt counter
      loginAttempts.delete(username.toLowerCase())

      // Upgrade legacy SHA-256 hashes to scrypt on successful login
      if (!user.password_hash.startsWith(SCRYPT_PREFIX)) {
        db?.prepare('UPDATE staff SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id)
      }

      db?.prepare(
        'INSERT INTO activity_logs (action, entity_type, entity_id, details, user) VALUES (?, ?, ?, ?, ?)'
      ).run('login_success', 'staff', user.id, JSON.stringify({ username }), logActorLabel(user))

      // Remember who's logged in so background reports (auto daily email) can
      // attribute themselves to the real person instead of a generic label.
      lastLoggedInUser = { display_name: user.display_name, username: user.username, role: user.role }

      return {
        success: true,
        user: { id: user.id, username: user.username, role: user.role, photo: user.photo, display_name: user.display_name },
      }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('get-users', async () => {
    try {
      return db?.prepare('SELECT id, username, role, photo, display_name, created_at FROM staff ORDER BY username ASC').all() || []
    } catch (error: any) {
      throw error
    }
  })

  ipcMain.handle('create-user', async (_, user: { username: string; password: string; role: string; display_name?: string; photo?: string }) => {
    try {
      const err = validateUser(user, true)
      if (err) return { success: false, message: err }
      // Check if username already exists
      const existing = db?.prepare('SELECT id FROM staff WHERE username = ?').get(user.username) as any
      if (existing) {
        return { success: false, message: 'Username already exists' }
      }
      const hash = hashPassword(user.password)
      const res = db?.prepare('INSERT INTO staff (username, password_hash, role, photo, display_name) VALUES (?, ?, ?, ?, ?)')
        .run(user.username, hash, user.role || 'staff', user.photo || null, user.display_name || null)
      return { success: true, id: Number(res?.lastInsertRowid) || 0 }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('update-user', async (_, id: number, user: { username?: string; password?: string; role?: string; display_name?: string; photo?: string }) => {
    try {
      const err = validateUser(user, false)
      if (err) return { success: false, message: err }
      if (user.password) {
        const hash = hashPassword(user.password)
        db?.prepare('UPDATE staff SET username=?, password_hash=?, role=?, photo=?, display_name=? WHERE id=?')
          .run(user.username, hash, user.role, user.photo || null, user.display_name || null, id)
      } else {
        db?.prepare('UPDATE staff SET username=?, role=?, photo=?, display_name=? WHERE id=?')
          .run(user.username, user.role, user.photo || null, user.display_name || null, id)
      }
      return { success: true }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('delete-user', async (_, id: number) => {
    try {
      // Don't allow deleting the last admin
      const adminCount = db?.prepare("SELECT COUNT(*) as count FROM staff WHERE role = 'admin'").get() as any
      const target = db?.prepare('SELECT role FROM staff WHERE id = ?').get(id) as any
      if (target?.role === 'admin' && adminCount?.count <= 1) {
        return { success: false, message: 'Cannot delete the last admin account' }
      }
      db?.prepare('DELETE FROM staff WHERE id = ?').run(id)
      return { success: true }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  // ── SMTP Email ──
  ipcMain.handle('test-smtp', async () => {
    try {
      const { transport } = createSmtpTransport()
      await transport.verify()
      transport.close()
      return { success: true, message: 'SMTP connection successful!' }
    } catch (error: any) {
      return { success: false, message: error.message }
    }
  })

  ipcMain.handle('send-report-email', async (_, data: { html: string; recipient: string; appName: string; filename: string }) => {
    try {
      const { transport, fromEmail } = createSmtpTransport()

      const info = await transport.sendMail({
        from: `"${data.appName}" <${fromEmail}>`,
        to: data.recipient,
        subject: `Report from ${data.appName}`,
        html: data.html,
      })

      transport.close()
      return { success: true, message: `Email sent! Message ID: ${info.messageId}` }
    } catch (error: any) {
      console.error('send-report-email error:', error)
      return { success: false, message: error.message }
    }
  })

  // ── At-Risk Members (retention panel) ──
  // Flags active members whose attendance dropped significantly or who have gone quiet
  ipcMain.handle('get-at-risk-members', () => {
    autoExpireMembers()
    const rows = db?.prepare(`
      SELECT m.id, m.member_id, m.name, m.email, m.plan_end, p.name as plan_name,
        (SELECT COUNT(*) FROM checkins c WHERE c.member_id = m.id AND c.timestamp >= datetime('now', '-30 days')) as checkins_recent,
        (SELECT COUNT(*) FROM checkins c WHERE c.member_id = m.id AND c.timestamp >= datetime('now', '-60 days') AND c.timestamp < datetime('now', '-30 days')) as checkins_prev,
        (SELECT MAX(c.timestamp) FROM checkins c WHERE c.member_id = m.id) as last_checkin
      FROM members m
      LEFT JOIN plans p ON m.plan_id = p.id
      WHERE m.status = 'active' AND m.archived = 0
    `).all() as any[] || []

    const now = Date.now()
    const atRisk = rows
      .filter(m => {
        const recent = m.checkins_recent || 0
        const prev = m.checkins_prev || 0
        const last = m.last_checkin
          ? Math.floor((now - new Date(String(m.last_checkin).replace(' ', 'T') + 'Z').getTime()) / 86400000)
          : Infinity
        // Only flag 'gone quiet' for members who have actually checked in before
        // (a brand-new member with zero check-ins shouldn't be flagged as at-risk)
        const dropped = prev >= 2 && recent < prev * 0.5
        const goneQuiet = m.last_checkin && last >= 14
        return dropped || !!goneQuiet
      })
      .map(m => {
        const prev = m.checkins_prev || 0
        const recent = m.checkins_recent || 0
        const daysSinceLast = m.last_checkin
          ? Math.floor((now - new Date(String(m.last_checkin).replace(' ', 'T') + 'Z').getTime()) / 86400000)
          : null
        const dropPct = prev > 0 ? Math.round(((prev - recent) / prev) * 100) : 0
        return {
          id: m.id,
          member_id: m.member_id,
          name: m.name,
          email: m.email || null,
          plan_name: m.plan_name || null,
          plan_end: m.plan_end || null,
          checkins_recent: recent,
          checkins_prev: prev,
          drop_pct: Math.max(0, dropPct),
          days_since_last_checkin: daysSinceLast,
        }
      })
      .sort((a, b) => (b.drop_pct || b.days_since_last_checkin || 0) - (a.drop_pct || a.days_since_last_checkin || 0))
      .slice(0, 12)

    return atRisk
  })

  // ── Renewal reminders (deduplicated per channel via reminders table) ──
  // Email goes to members expiring within 7 days; SMS (PhilSMS) to members
  // expiring within 3 days. Each channel has its own dedup (reminders table),
  // so a member who already got an email can still get an SMS and vice versa.
  // Implementation shared with the automatic daily scheduler (below).
  ipcMain.handle('send-renewal-reminders', async () => {
    return runRenewalReminders()
  })

  // ── P2 5.1: Printable member ID card (opens a print dialog) ──
  ipcMain.handle('print-id-card', async (_, html: string) => {
    try {
      const win = new BrowserWindow({
        width: 420,
        height: 620,
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      })
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
      await new Promise((resolve) => setTimeout(resolve, 400))
      const data = await win.webContents.print({ silent: false, printBackground: true })
      win.destroy()
      return { success: data } as any
    } catch (error: any) {
      console.error('print-id-card error:', error)
      return { success: false, message: error.message }
    }
  })

  // Window controls
  ipcMain.handle('minimize-window', () => mainWindow?.minimize())
  ipcMain.handle('maximize-window', () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow?.maximize()
    }
  })
  ipcMain.handle('close-window', () => mainWindow?.close())
}

// ── Auto-Updater ──
function setupAutoUpdater() {
  // Configure autoUpdater
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = false

  // Listen for events
  autoUpdater.on('checking-for-update', () => {
    mainWindow?.webContents.send('update-status', { status: 'checking', message: 'Checking for updates...' })
  })

  autoUpdater.on('update-available', (info) => {
    mainWindow?.webContents.send('update-status', {
      status: 'available',
      message: `Version ${info.version} is available`,
      version: info.version,
      info,
    })
  })

  autoUpdater.on('update-not-available', (info) => {
    mainWindow?.webContents.send('update-status', {
      status: 'up-to-date',
      message: 'You\'re on the latest version!',
      info,
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    const pct = Math.round(progress.percent)
    mainWindow?.webContents.send('update-status', {
      status: 'downloading',
      message: `Downloading update... ${pct}%`,
      percent: pct,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    })
  })

  autoUpdater.on('error', (error) => {
    mainWindow?.webContents.send('update-status', {
      status: 'error',
      message: `Update error: ${error.message}`,
      error: error.message,
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    mainWindow?.webContents.send('update-status', {
      status: 'downloaded',
      message: 'Update ready to install. Restart to apply?',
      version: info.version,
      info,
    })
  })
}

// ── Renewal reminders — single implementation shared by the manual Reports
// button and the automatic daily scheduler ──
// Email goes to members expiring within 7 days; SMS (PhilSMS) to members
// expiring within 3 days. Each channel has its own dedup (reminders table),
// so a member who already got an email can still get an SMS and vice versa.
// SMS is queued through the same worker as payment receipts, so the
// simulator + outbox retry apply automatically.
async function runRenewalReminders() {
  try {
    const today = todayLocal()
    const appNameRow = db?.prepare("SELECT value FROM settings WHERE key = 'appName'").get() as any
    const appDisplayName = appNameRow?.value || 'REPCHECK'

    const results: { member_id: number; name: string; channel: string; sent: boolean; message: string }[] = []

    // ── Email pass (SMTP optional — skipped when not configured) ──
    let emailSent = 0
    let emailSkipped = 0
    let transport: ReturnType<typeof createSmtpTransport>['transport'] | null = null
    let sender = ''
    try {
      const smtp = createSmtpTransport()
      transport = smtp.transport
      sender = smtp.fromEmail
    } catch {
      transport = null // SMTP not configured — email pass is skipped
    }

    if (transport) {

      // Active members with an email expiring in the next 7 days
      const expiring = db?.prepare(`
        SELECT m.id, m.name, m.email, m.plan_end, p.name as plan_name
        FROM members m
        LEFT JOIN plans p ON m.plan_id = p.id
        WHERE m.status = 'active' AND m.archived = 0 AND m.email IS NOT NULL AND m.email != ''
          AND m.plan_end IS NOT NULL AND m.plan_end != ''
          AND m.plan_end BETWEEN ? AND date(?, '+7 days')
      `).all(today, today) as any[] || []

      for (const member of expiring) {
        // Dedupe per channel: skip if an EMAIL reminder was sent in the last 7 days
        const recent = db?.prepare(`
          SELECT COUNT(*) as count FROM reminders
          WHERE member_id = ? AND type = 'renewal_reminder' AND channel = 'email' AND sent_at >= datetime('now', '-7 days')
        `).get(member.id) as any
        if (recent?.count > 0) {
          results.push({ member_id: member.id, name: member.name, channel: 'email', sent: false, message: 'Email reminder already sent recently' })
          emailSkipped++
          continue
        }

        const daysLeft = Math.max(0, Math.ceil((new Date(member.plan_end + 'T00:00:00').getTime() - Date.now()) / 86400000))
        const endLabel = new Date(member.plan_end + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
        const html = `
          <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:520px;margin:0 auto;color:#222">
            <h2 style="color:#1a1a2e;margin:0 0 4px">Hi ${member.name},</h2>
            <p>Your <strong>${member.plan_name || 'membership'}</strong> plan at <strong>${appDisplayName}</strong> expires on <strong>${endLabel}</strong> (${daysLeft} day${daysLeft === 1 ? '' : 's'} left).</p>
            <p>Renew at the front desk to keep your membership active without interruption.</p>
            <p style="color:#888;font-size:12px;margin-top:24px">— ${appDisplayName} · This is an automated reminder.</p>
          </div>`

        // Per-member try/catch: one rejected recipient must not abort the
        // whole run — the SMS pass below should still go out.
        try {
          await transport.sendMail({
            from: `"${appDisplayName}" <${sender}>`,
            to: member.email,
            subject: `Your ${appDisplayName} membership expires soon`,
            html,
          })
        } catch (error: any) {
          results.push({ member_id: member.id, name: member.name, channel: 'email', sent: false, message: `Send failed: ${error.message}` })
          emailSkipped++
          continue
        }

        db?.prepare('INSERT INTO reminders (member_id, type, channel) VALUES (?, ?, ?)')
          .run(member.id, 'renewal_reminder', 'email')
        results.push({ member_id: member.id, name: member.name, channel: 'email', sent: true, message: 'Sent' })
        emailSent++
      }
      transport.close()
    }

    // ── SMS pass (PhilSMS — gated on the delivery channel) ──
    let smsSent = 0
    let smsSkipped = 0
    if (sms.getSmsConfig().channel !== 'off') {
      // Active members with a phone expiring within 3 days (3/1-day window)
      const expiringSms = db?.prepare(`
        SELECT m.id, m.name, m.phone, m.plan_end, p.name as plan_name
        FROM members m
        LEFT JOIN plans p ON m.plan_id = p.id
        WHERE m.status = 'active' AND m.archived = 0 AND m.phone IS NOT NULL AND m.phone != ''
          AND m.plan_end IS NOT NULL AND m.plan_end != ''
          AND m.plan_end BETWEEN ? AND date(?, '+3 days')
      `).all(today, today) as any[] || []

      for (const member of expiringSms) {
        const recipient = sms.normalizePhPhone(member.phone)
        if (!recipient) {
          results.push({ member_id: member.id, name: member.name, channel: 'sms', sent: false, message: 'Invalid phone number' })
          smsSkipped++
          continue
        }
        // Dedupe per channel: skip if an SMS reminder was queued in the last
        // 7 days. NOTE: the row is recorded at QUEUE time — if the worker later
        // flags the message FAILED (no credits, sender ID unapproved), retry it
        // from the SMS outbox in Settings; it won't be re-queued automatically
        // until the 7-day window passes.
        const recent = db?.prepare(`
          SELECT COUNT(*) as count FROM reminders
          WHERE member_id = ? AND type = 'renewal_reminder' AND channel = 'sms' AND sent_at >= datetime('now', '-7 days')
        `).get(member.id) as any
        if (recent?.count > 0) {
          results.push({ member_id: member.id, name: member.name, channel: 'sms', sent: false, message: 'SMS reminder already queued recently' })
          smsSkipped++
          continue
        }

        const daysLeft = Math.max(0, Math.ceil((new Date(member.plan_end + 'T00:00:00').getTime() - Date.now()) / 86400000))
        const id = sms.queueRenewalSms(member, member.plan_name || 'membership', daysLeft)
        if (id) {
          db?.prepare('INSERT INTO reminders (member_id, type, channel) VALUES (?, ?, ?)')
            .run(member.id, 'renewal_reminder', 'sms')
          results.push({ member_id: member.id, name: member.name, channel: 'sms', sent: true, message: 'Queued for delivery' })
          smsSent++
        } else {
          results.push({ member_id: member.id, name: member.name, channel: 'sms', sent: false, message: 'SMS delivery off or template empty' })
          smsSkipped++
        }
      }
    }

    const anyConfigured = transport !== null || sms.getSmsConfig().channel !== 'off'
    if (!anyConfigured) {
      return { success: false, message: 'No delivery channel configured — set up SMTP (email) or enable SMS in Settings.', sent: 0, skipped: 0, smsSent: 0, smsSkipped: 0, results }
    }
    return {
      success: true,
      sent: emailSent,
      skipped: emailSkipped,
      smsSent,
      smsSkipped,
      results,
    }
  } catch (error: any) {
    console.error('send-renewal-reminders error:', error)
    return { success: false, message: error.message, sent: 0, skipped: 0, smsSent: 0, smsSkipped: 0, results: [] }
  }
}

// ── Automated renewal reminders (daily at reminderHour) ──
// Settings: autoRemindersEnabled ('true'), reminderHour (0-23). Reuses the
// same deduplicated email + SMS pass as the manual Reports button and runs at
// most once per day while the app is open (like the auto report + backups).
// Re-entrancy guard: the 60s tick can overlap a long run (sequential SMTP
// sends), so skip if a run is already in flight — mirrors sms.ts tickRunning.
let reminderRunInProgress = false

async function sendAutoRenewalReminders() {
  if (reminderRunInProgress) return
  reminderRunInProgress = true
  try {
    const enabled = db?.prepare("SELECT value FROM settings WHERE key = 'autoRemindersEnabled'").get() as any
    if (enabled?.value !== 'true') return
    const hourRow = db?.prepare("SELECT value FROM settings WHERE key = 'reminderHour'").get() as any
    const hour = clampNumber(hourRow?.value, 0, 23, 9)
    if (new Date().getHours() !== hour) return
    const lastRow = db?.prepare("SELECT value FROM settings WHERE key = 'lastAutoReminders'").get() as any
    if (lastRow?.value === todayLocal()) return

    const result = await runRenewalReminders()
    // Mark the day done only when at least one channel is configured; otherwise
    // retry on the next tick so a mid-day setup still fires today.
    if (result.success) {
      db?.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastAutoReminders', ?)").run(todayLocal())
    }
    logMain('info', 'Auto renewal reminders run', {
      emailSent: result.sent,
      emailSkipped: result.skipped,
      smsSent: result.smsSent,
      smsSkipped: result.smsSkipped,
    })
  } catch (error: any) {
    logMain('error', 'Auto renewal reminders failed', { error: error.message })
  } finally {
    reminderRunInProgress = false
  }
}

function setupAutoRenewalReminders() {
  const run = () => {
    try {
      sendAutoRenewalReminders()
    } catch (error: any) {
      logMain('error', 'Auto reminder tick failed', { error: error.message })
    }
  }
  // Check every minute so no timer alignment is needed
  setInterval(run, 60 * 1000)
  // Also run once shortly after startup (in case the app was opened at the scheduled hour)
  setTimeout(run, 10 * 1000)
}

// ── Automated end-of-day report email ──
// Settings: autoReportEnabled ('true'), autoReportHour (0-23), reportOwnerEmail.
function setupAutoReport() {
  const run = () => {
    try {
      sendAutoDailyReport()
    } catch (error: any) {
      logMain('error', 'Auto report tick failed', { error: error.message })
    }
  }
  // Check every minute so no timer alignment is needed
  setInterval(run, 60 * 1000)
  // Also run once shortly after startup (in case the app was opened at the scheduled hour)
  setTimeout(run, 10 * 1000)
}

// ── Automated scheduled backups (P1 4.3) ──
// Settings: backup_enabled ('true'), backup_hour (0-23), backup_keep (count).
function setupAutoBackup() {
  const runScheduledBackup = () => {
    try {
      const enabledRow = db?.prepare("SELECT value FROM settings WHERE key = 'backup_enabled'").get() as any
      if (enabledRow?.value !== 'true') return
      const hourRow = db?.prepare("SELECT value FROM settings WHERE key = 'backup_hour'").get() as any
      const keepRow = db?.prepare("SELECT value FROM settings WHERE key = 'backup_keep'").get() as any
      const hour = clampNumber(hourRow?.value, 0, 23, 23)
      const keep = clampNumber(keepRow?.value, 1, 60, 7)
      const nowHour = new Date().getHours()
      if (nowHour !== hour) return
      // Only back up once per day
      const lastRow = db?.prepare("SELECT value FROM settings WHERE key = 'last_auto_backup'").get() as any
      if (lastRow?.value === todayLocal()) return

      const dir = path.join(app.getPath('userData'), 'backups')
      fs.mkdirSync(dir, { recursive: true })
      const target = path.join(dir, `auto-${todayLocal()}.zip`)
      writeBackupZip(target)
      db?.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_auto_backup', ?)").run(todayLocal())
      logMain('info', 'Automated backup completed', { path: target })

      // Prune old auto backups, keeping the newest N
      try {
        const files = fs.readdirSync(dir).filter(f => f.startsWith('auto-') && f.endsWith('.zip')).sort()
        while (files.length > keep) {
          const old = files.shift()
          if (old) fs.unlinkSync(path.join(dir, old))
        }
      } catch { /* non-fatal */ }
    } catch (error: any) {
      logMain('error', 'Automated backup failed', { error: error.message })
    }
  }

  // Check every minute so no timer alignment is needed
  setInterval(runScheduledBackup, 60 * 1000)
}

app.whenReady().then(async () => {
  try {
    console.log('Starting REPCHECK...')
    initDatabase()
    console.log('Database initialized successfully')
    // P1 4.5: serve member photos from disk (must be registered before windows load)
    registerPhotoProtocol()
    autoExpireMembers()
    setupIPC()
    console.log('IPC handlers set up')

    // WebAuthn origin fix: in production the built renderer is served over
    // http://localhost so the Windows Hello fingerprint API is available
    // (file:// origins are rejected by Chromium). If the server fails to start,
    // fall back to file:// so the app still runs.
    if (!process.env.VITE_DEV_SERVER_URL) {
      try {
        rendererPort = await startRendererServer()
        console.log(`Renderer server started on http://localhost:${rendererPort}`)
      } catch (error: any) {
        logMain('error', 'Renderer server failed to start — falling back to file:// (fingerprint unavailable)', { error: error.message })
        console.error('Renderer server failed to start:', error)
      }
    }

    // Allow camera (QR check-in scanning) and desktop notifications in the renderer
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(permission === 'media' || permission === 'notifications')
    })

    createWindow()
    console.log('Window created')
    setupKioskAutoLaunch()
    console.log('Kiosk auto-launch configured')
    setupAutoBackup()
    console.log('Auto-backup scheduler started')
    setupAutoReport()
    console.log('Auto-report scheduler started')
    setupAutoRenewalReminders()
    console.log('Auto-renewal-reminder scheduler started')
    // Cloud SMS (PhilSMS): delivery queue worker + periodic gateway verification
    if (db) {
      sms.startSmsQueueWorker(db)
      sms.startSmsVerifier(db)
      console.log('SMS queue worker + verifier started')
    }
  } catch (error) {
    console.error('Failed to start app:', error)
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  db?.close()
  shutdownFpWorker()
  if (rendererServer) {
    rendererServer.close()
    rendererServer = null
  }
})
