// ── SMS (text alerts) — GSM modem with a SIM card (SIMCom A7670E) ──
//
// Deliveries are queued in the `sms_logs` table as PENDING and picked up by the
// queue worker every 1s. The worker sends each message through the modem on the
// configured COM port (see electron/gsm-modem.ts) with retries (5 attempts,
// 800ms backoff), then flips to FAILED (retryable from the UI). When the
// delivery channel is 'simulator', messages are marked SENT without touching
// the modem so the app can be tested without a SIM.
//
// Settings keys (all stored in the `settings` table):
//   smsChannel          'off' | 'simulator' | 'modem'
//   gsmPort             COM port of the modem, e.g. 'COM3'
//   gsmBaud             baud rate, '115200' for the SIMCom A7670E
//   renewalSmsTemplate  Renewal-reminder template ({{gym}} {{name}} {{plan}}
//                       {{date}} {{days}})
//   receiptSmsTemplate  Payment-receipt template ({{gym}} {{name}} {{amount}}
//                       {{method}} {{type}} {{plan}} {{date}} {{ref}})
//
// Phone numbers are normalized automatically: 09171234567 → 639171234567.

import { BrowserWindow } from 'electron'
import type Database from 'better-sqlite3'
import { clearModemPortCache, findModemPort, listModemPorts, modemDriverError, probeModem, sendSmsModem, type ModemPortInfo, type ModemProbe } from './gsm-modem'

const MAX_ATTEMPTS = 5
const POLL_MS = 1000
const RETRY_DELAY_MS = 800
const VERIFY_INTERVAL_MS = 60 * 1000
const VERIFY_FIRST_DELAY_MS = 3000

export const DEFAULT_GSM_BAUD = 115200

// Renewal-reminder SMS (manual run from Reports). Placeholders: {{gym}} {{name}}
// {{plan}} {{date}} {{days}}.
export const SMS_RENEWAL_DEFAULT_TEMPLATE = 'Hi {{name}}, your {{plan}} membership at {{gym}} expires on {{date}} ({{days}} days left). Renew to keep your workouts going!'
// Payment-receipt SMS (queued automatically after every payment — Settings →
// SMS → Payment Receipt SMS Template). Placeholders: {{gym}} {{name}} {{amount}}
// {{method}} {{type}} {{plan}} {{date}} {{ref}}.
export const SMS_RECEIPT_DEFAULT_TEMPLATE = 'Hi {{name}}, payment received: {{amount}} ({{method}}). Thank you! - {{gym}}'

export interface SmsLogRow {
  id: number
  recipient: string
  sender_id: string
  message: string
  type: 'plain' | 'unicode'
  status: 'PENDING' | 'SENT' | 'FAILED'
  attempts: number
  last_error: string | null
  created_at: string
  sent_at: string | null
}

export type SmsStatusKind =
  | 'off'
  | 'simulator'
  | 'not_configured'
  | 'ok'
  | 'no_port'
  | 'busy'
  | 'no_response'
  | 'no_sim'
  | 'pin_locked'
  | 'no_network'
  | 'no_signal'
  | 'timeout'
  | 'error'
  | 'unknown'

export interface SmsStatus {
  verified: boolean
  kind: SmsStatusKind
  message: string
  checkedAt: number
}

export interface SmsPort {
  path: string
  label: string
}

interface SmsConfig {
  channel: 'off' | 'simulator' | 'modem'
  port: string
  baud: number
}

let dbRef: Database.Database | null = null
let workerStarted = false
let verifierStarted = false

let lastStatus: SmsStatus = {
  verified: false,
  kind: 'unknown',
  message: 'SMS not configured',
  checkedAt: 0,
}

/** Attach the DB handle (called from main.ts after initDatabase). */
export function initSms(db: Database.Database) {
  dbRef = db
}

function getSetting(key: string): string {
  if (!dbRef) return ''
  const row = dbRef.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
  return row?.value || ''
}

/** Current SMS delivery config, resolved from settings. */
export function getSmsConfig(): SmsConfig {
  const channel = getSetting('smsChannel')
  const channelNorm = channel === 'simulator' ? 'simulator' : channel === 'modem' ? 'modem' : 'off'
  const baud = Number(getSetting('gsmBaud')) || DEFAULT_GSM_BAUD
  return {
    channel: channelNorm,
    port: (getSetting('gsmPort') || '').trim(),
    baud,
  }
}

/** COM ports the OS reports — Settings → SMS → Modem COM Port. */
export async function listSmsPorts(): Promise<SmsPort[]> {
  const ports: ModemPortInfo[] = await listModemPorts()
  return ports.map((p) => ({ path: p.path, label: p.label }))
}

// ── Phone normalization ──
// Accepts 09xxxxxxxxx (11-digit PH mobile), 639xxxxxxxxx, +639xxxxxxxxx and the
// bare 10-digit form. Returns 639xxxxxxxxx or null when the number is unusable.
export function normalizePhPhone(raw: string | null | undefined): string | null {
  if (!raw) return null
  let digits = String(raw).replace(/[^\d+]/g, '')
  if (digits.startsWith('+')) digits = digits.slice(1)
  if (digits.startsWith('63') && digits.length === 12) return digits
  if (digits.startsWith('0') && digits.length === 11) return '63' + digits.slice(1)
  if (digits.length === 10) return '63' + digits
  return null
}

// ── SMS type selection ──
// plain = GSM alphabet, unicode = UCS2 (used for characters outside GSM).
export function chooseSmsType(message: string): 'plain' | 'unicode' {
  return /^[\x00-\x7F]*$/.test(message) ? 'plain' : 'unicode'
}

// ── Template rendering ──
// Placeholders: {{gym}} {{name}} {{section}} {{action}} {{time}} {{flag}}
// {{plan}} {{date}} {{days}}. {{gym}} is the app/gym name from Settings;
// {{school}} is kept as an alias for templates saved before the rename.
// Unknown placeholders are left as-is; empty flags render as empty strings.
export function renderSmsTemplate(template: string, vars: Record<string, string>): string {
  const tokens: Record<string, string> = {
    '{{gym}}': vars.school ?? '',
    '{{school}}': vars.school ?? '',
    '{{name}}': vars.name ?? '',
    '{{section}}': vars.section ?? '',
    '{{action}}': vars.action ?? '',
    '{{time}}': vars.time ?? '',
    '{{flag}}': vars.flag ?? '',
    '{{plan}}': vars.plan ?? '',
    '{{date}}': vars.date ?? '',
    '{{days}}': vars.days ?? '',
    '{{amount}}': vars.amount ?? '',
    '{{method}}': vars.method ?? '',
    '{{type}}': vars.type ?? '',
    '{{ref}}': vars.ref ?? '',
  }
  let out = template
  for (const [token, value] of Object.entries(tokens)) {
    out = out.split(token).join(value)
  }
  return out.trim()
}

// ── Status mapping ──
function statusFromProbe(probe: ModemProbe): SmsStatus {
  const checkedAt = Date.now()
  if (probe.ok) {
    return { verified: true, kind: 'ok', message: probe.message, checkedAt }
  }
  const kind: SmsStatusKind = probe.code
  return { verified: false, kind, message: probe.message, checkedAt }
}

/** Check the modem: port open, SIM ready, network registered, signal. */
export async function verifySmsConnection(): Promise<SmsStatus> {
  const cfg = getSmsConfig()
  const checkedAt = Date.now()
  if (cfg.channel === 'off' || !cfg.channel) {
    return { verified: false, kind: 'off', message: 'SMS delivery is off — turn it on in Settings → SMS', checkedAt }
  }
  if (cfg.channel === 'simulator') {
    return { verified: false, kind: 'simulator', message: 'Simulator mode — messages are logged, not sent', checkedAt }
  }
  // An empty port means auto-detect: find the modem each time it is needed.
  const port = cfg.port || (await findModemPort(cfg.baud))
  if (!port) {
    const driver = await modemDriverError()
    return {
      verified: false,
      kind: 'no_port',
      message: driver || 'No SMS modem found — plug in the SIMCom A7670E and check the USB cable',
      checkedAt,
    }
  }
  const probe = await probeModem(port, cfg.baud)
  if (!probe.ok) clearModemPortCache()
  return statusFromProbe(probe)
}

/**
 * Send one SMS synchronously (used by the queue worker, the Settings test
 * button, and manual retries). Returns the modem result.
 */
export async function sendSmsNow(
  recipient: string,
  message: string,
  opts?: { channel?: SmsConfig['channel'] }
): Promise<{ ok: boolean; error?: string }> {
  const cfg = getSmsConfig()
  const channel = opts?.channel ?? cfg.channel

  if (channel === 'simulator') {
    // Simulate a successful send with a tiny delay so the queue shows SENT.
    await new Promise((r) => setTimeout(r, 150))
    return { ok: true }
  }
  const port = cfg.port || (await findModemPort(cfg.baud))
  if (!port) {
    const driver = await modemDriverError()
    return { ok: false, error: driver || 'No SMS modem found — plug in the SIMCom A7670E and check the USB cable' }
  }

  const result = await sendSmsModem({ port, baud: cfg.baud }, recipient, message)
  if (!result.ok) clearModemPortCache()
  return result.ok ? { ok: true } : { ok: false, error: result.error || 'SMS sending failed' }
}

/** Insert a message into sms_logs with the given status (used by queue + tests). */
function insertSmsLog(payload: {
  recipient: string
  message: string
  status?: 'PENDING' | 'SENT' | 'FAILED'
  attempts?: number
  lastError?: string | null
}): number | null {
  if (!dbRef) return null
  const type = chooseSmsType(payload.message)
  const status = payload.status || 'PENDING'
  const attempts = payload.attempts ?? 0
  const sentAt = status === 'SENT' ? new Date().toISOString() : null
  const res = dbRef.prepare(
    `INSERT INTO sms_logs (recipient, sender_id, message, type, status, attempts, last_error, created_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(payload.recipient, 'GSM-SIM', payload.message, type, status, attempts, payload.lastError ?? null, new Date().toISOString(), sentAt)
  return Number(res.lastInsertRowid)
}

/** Insert a PENDING message into sms_logs (fire-and-forget, worker sends it). */
export function queueSms(payload: { recipient: string; message: string; senderId?: string }): number | null {
  return insertSmsLog({ ...payload, status: 'PENDING', attempts: 0 })
}

/**
 * Queue a renewal-reminder SMS for a member (manual run from Reports →
 * "Send Reminders"). Targets members expiring within 3 days (the 3/1-day
 * escalation window); the actual send happens via the queue worker, so
 * retries, the simulator, and the outbox all behave like the SMS queue.
 * Gated on the delivery channel; returns the sms_logs id or null when
 * skipped (no phone / channel off / empty message).
 */
export function queueRenewalSms(
  member: { id: number; name: string; phone?: string | null; plan_end?: string | null },
  planName: string,
  daysLeft: number
): number | null {
  if (!dbRef) return null
  const cfg = getSmsConfig()
  if (cfg.channel === 'off') return null
  const recipient = normalizePhPhone(member.phone)
  if (!recipient) return null
  const school = getSetting('appName') || 'REPCHECK'
  const template = getSetting('renewalSmsTemplate') || SMS_RENEWAL_DEFAULT_TEMPLATE
  const dateLabel = member.plan_end
    ? new Date(member.plan_end + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
    : ''
  const message = renderSmsTemplate(template, {
    school,
    name: member.name,
    plan: planName || 'membership',
    date: dateLabel,
    days: String(Math.max(0, Math.round(daysLeft))),
  })
  if (!message) return null
  return queueSms({ recipient, message })
}

/**
 * Queue a payment-receipt SMS for a member (automatic — fired right after a
 * payment is recorded: new plan, renewal and top-up). Gated on the delivery
 * channel; the actual send happens via the queue worker, so retries, the
 * simulator, and the outbox all behave like the SMS queue. Returns the
 * sms_logs id or null when skipped (no phone / channel off / empty message).
 * Amount/method are pre-formatted; the member row is expected to carry `name` /
 * `phone` / `plan_name` (see getPaymentReceiptRow in main).
 */
export function queuePaymentReceiptSms(payment: {
  amount?: number
  type?: string
  payment_method?: string | null
  transaction_ref?: string | null
  plan_name?: string | null
  member_name?: string | null
  member_phone?: string | null
}): number | null {
  if (!dbRef) return null
  const cfg = getSmsConfig()
  if (cfg.channel === 'off') return null
  // Fields come from getPaymentReceiptRow in main (member columns aliased as
  // member_name / member_phone), matching sendReceiptEmail's row shape.
  const recipient = normalizePhPhone(payment.member_phone)
  if (!recipient) return null
  const school = getSetting('appName') || 'REPCHECK'
  const template = getSetting('receiptSmsTemplate') || SMS_RECEIPT_DEFAULT_TEMPLATE
  const amountLabel = Number(payment.amount || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const methodLabel = (payment.payment_method || 'cash').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
  const typeLabel = payment.type === 'new_plan' ? 'New Plan' : payment.type === 'renewal' ? 'Renewal' : 'Top Up'
  const dateLabel = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
  const message = renderSmsTemplate(template, {
    school,
    name: payment.member_name || '',
    amount: amountLabel,
    method: methodLabel,
    type: typeLabel,
    plan: payment.plan_name || '',
    date: dateLabel,
    ref: payment.transaction_ref || '',
  })
  if (!message) return null
  return queueSms({ recipient, message })
}

// ── Queue worker (1s poll, retry up to 5× with 800ms backoff, then FAILED) ──
function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

// Re-entrancy guard: a tick can take far longer than the 1s interval (up to
// 5 attempts × (a whole AT session + 800ms backoff) per message), so without
// this the next setInterval tick would start concurrently, re-select the same
// PENDING rows, and double-send every message.
let tickRunning = false

async function processQueueTick() {
  if (!dbRef || tickRunning) return
  tickRunning = true
  try {
    const cfg = getSmsConfig()
    if (cfg.channel === 'off') return

    const rows = dbRef.prepare(
      `SELECT * FROM sms_logs WHERE status = 'PENDING' ORDER BY id ASC LIMIT 10`
    ).all() as SmsLogRow[]

    let changed = false
    for (const row of rows) {
      if (cfg.channel === 'simulator') {
        dbRef.prepare(
          `UPDATE sms_logs SET status = 'SENT', attempts = attempts + 1, sent_at = ?, last_error = NULL WHERE id = ?`
        ).run(new Date().toISOString(), row.id)
        changed = true
        continue
      }
      let lastError = ''
      let ok = false
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const result = await sendSmsNow(row.recipient, row.message)
        if (result.ok) {
          ok = true
          break
        }
        lastError = result.error || 'Unknown error'
        if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS)
      }

      if (ok) {
        dbRef.prepare(
          `UPDATE sms_logs SET status = 'SENT', attempts = attempts + 1, sent_at = ?, last_error = NULL WHERE id = ?`
        ).run(new Date().toISOString(), row.id)
      } else {
        dbRef.prepare(
          `UPDATE sms_logs SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE id = ?`
        ).run(lastError.slice(0, 500), row.id)
      }
      changed = true
    }
    if (changed) broadcastSmsStatus()
  } finally {
    tickRunning = false
  }
}

export function startSmsQueueWorker(db: Database.Database) {
  initSms(db)
  if (workerStarted) return
  workerStarted = true
  setInterval(() => {
    processQueueTick().catch((error: any) => {
      // never let a queue error crash the main process
      console.error('SMS queue tick error:', error)
    })
  }, POLL_MS)
}

// ── Status broadcast (kiosk header dot, Settings card, …) ──
export function broadcastSmsStatus() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed()) {
      win.webContents.send('sms-status', lastStatus)
    }
  }
}

/** Re-run the modem check and broadcast the fresh status to every window. */
export async function refreshSmsStatus(): Promise<SmsStatus> {
  lastStatus = await verifySmsConnection()
  broadcastSmsStatus()
  return lastStatus
}

export function getCurrentSmsStatus(): SmsStatus {
  return { ...lastStatus }
}

/** Periodic verifier: shortly after boot, then every 60s. */
export function startSmsVerifier(db: Database.Database) {
  initSms(db)
  if (verifierStarted) return
  verifierStarted = true
  setTimeout(() => {
    refreshSmsStatus().catch(() => {})
  }, VERIFY_FIRST_DELAY_MS)
  setInterval(() => {
    refreshSmsStatus().catch(() => {})
  }, VERIFY_INTERVAL_MS)
}

// ── Manual retry (SMS Outbox / Settings) ──
export function retrySmsLog(id: number): void {
  if (!dbRef) return
  dbRef.prepare(
    `UPDATE sms_logs SET status = 'PENDING', attempts = 0, last_error = NULL WHERE id = ?`
  ).run(id)
}

export function getSmsLogs(limit = 50): SmsLogRow[] {
  if (!dbRef) return []
  return dbRef.prepare(`SELECT * FROM sms_logs ORDER BY id DESC LIMIT ?`).all(limit) as SmsLogRow[]
}

/** Send a one-off test SMS and record it in sms_logs (used by Settings). */
export async function sendTestSms(recipientRaw: string): Promise<{ success: boolean; message: string; id?: number }> {
  const recipient = normalizePhPhone(recipientRaw)
  if (!recipient) {
    return { success: false, message: 'Invalid recipient — use a Philippine mobile number like 09171234567' }
  }
  const cfg = getSmsConfig()
  if (cfg.channel === 'off') {
    return { success: false, message: 'SMS delivery is off — turn on GSM modem or Simulator first' }
  }
  const school = getSetting('appName') || 'REPCHECK'
  // Fixed test message — SMS is used for renewal reminders and payment receipts
  // only, so the check does not depend on any message template.
  const message = `This is a test SMS from ${school}. Your SMS modem is working!`
  // Send synchronously, then log the row with its FINAL status (never re-queued,
  // so a successful test isn't sent twice by the worker).
  const result = await sendSmsNow(recipient, message)
  const id = insertSmsLog({
    recipient,
    message,
    status: result.ok ? 'SENT' : 'FAILED',
    attempts: 1,
    lastError: result.ok ? null : result.error || 'unknown error',
  })
  if (result.ok) {
    return {
      success: true,
      id: id ?? undefined,
      message: cfg.channel === 'simulator'
        ? 'Test SMS sent (simulator) — logged as SENT without using the modem'
        : 'Test SMS sent through the GSM modem',
    }
  }
  return { success: false, id: id ?? undefined, message: `Test SMS failed: ${result.error || 'unknown error'}` }
}
