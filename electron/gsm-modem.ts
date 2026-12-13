// ── GSM SMS modem (SIM card) — SIMCom A7670E ──
//
// The app sends text alerts through a GSM modem that holds a SIM card, using
// AT commands over a serial (COM) port. No internet and no SMS credits are
// needed — the SIM's text load pays for each message.
//
// Default port settings for the SIMCom A7670E: 115200 baud, 8-N-1.
//
// AT flow used here:
//   ATE0                echo off
//   AT+CGMM             modem model
//   AT+CPIN?            SIM present / PIN state
//   AT+CSQ              signal quality (0-31, 99 = unknown)
//   AT+CREG?            network registration (1 = home, 5 = roaming)
//   AT+CMGF=1           text mode
//   AT+CSCS="GSM"       ASCII alphabet (or "UCS2" for non-ASCII messages)
//   AT+CMGS="+63..."    send; the modem answers with ">", then text + Ctrl-Z
//                       and reports "+CMGS: <ref>" on success
//
// Only one AT session runs at a time (the queue worker, the Settings check and
// the test button share the port), so every call goes through a serial queue.

import type { SerialPort as SerialPortInstance } from 'serialport'

// Loaded on first use, not at startup: when the native part of the serial port
// module is missing (blocked or removed by antivirus, broken install) the app
// still starts and Settings shows a clear message instead of a crash.
type SerialPortCtor = typeof import('serialport').SerialPort
let serialCtor: SerialPortCtor | null = null

const DRIVER_MESSAGE =
  'The modem driver is missing from this install. Install REPCHECK again from the setup file.'

async function getSerialPort(): Promise<SerialPortCtor> {
  if (serialCtor) return serialCtor
  try {
    // Plain require(): it also resolves inside the packaged app.asar archive.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('serialport') as typeof import('serialport')
    serialCtor = mod.SerialPort
    return serialCtor
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${DRIVER_MESSAGE} (${detail})`)
  }
}

/** Null when the serial port driver is available, else a message for the UI. */
export async function modemDriverError(): Promise<string | null> {
  try {
    await getSerialPort()
    return null
  } catch (error) {
    return error instanceof Error ? error.message : DRIVER_MESSAGE
  }
}

const AT_TIMEOUT_MS = 5000
const SEND_TIMEOUT_MS = 45000

export type ModemCode =
  | 'ok'
  | 'no_port'
  | 'busy'
  | 'no_response'
  | 'no_sim'
  | 'pin_locked'
  | 'no_network'
  | 'no_signal'
  | 'error'

export interface ModemPortInfo {
  path: string
  label: string
  manufacturer: string
  serialNumber: string
}

export interface ModemProbe {
  ok: boolean
  code: ModemCode
  message: string
  port: string
  model: string | null
  signal: number | null
  registered: boolean
  simReady: boolean
}

/** Serial ports the OS reports — used by Settings → SMS → COM port. */
export async function listModemPorts(): Promise<ModemPortInfo[]> {
  try {
    const SerialPort = await getSerialPort()
    const ports = await SerialPort.list()
    return ports
      .map((p: any) => {
        // friendlyName looks like "SimTech HS-USB AT Port 9011 (COM11)" — keep
        // the useful part and drop the repeated port name.
        const friendly = String(p.friendlyName || '').replace(/\s*\(COM\d+\)\s*$/i, '').trim()
        return {
          path: p.path,
          label: [p.path, friendly || p.manufacturer || ''].filter(Boolean).join(' — '),
          manufacturer: p.manufacturer || '',
          serialNumber: p.serialNumber || '',
        }
      })
      .sort((a: ModemPortInfo, b: ModemPortInfo) => a.path.localeCompare(b.path, undefined, { numeric: true }))
  } catch {
    return []
  }
}

// ── AT session ──
interface ExpectResult {
  matched: string
  text: string
}

const CMD_END_RE = /(OK|ERROR|\+CME ERROR: \d+)\r?\n/

class AtSession {
  private buffer = ''
  private pending: {
    re: RegExp
    resolve: (r: ExpectResult) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  private constructor(private port: SerialPortInstance) {}

  static async open(path: string, baud: number): Promise<AtSession> {
    const SerialPort = await getSerialPort()
    const port = new SerialPort({ path, baudRate: baud, autoOpen: false })
    await new Promise<void>((resolve, reject) => {
      port.open((error) => (error ? reject(error) : resolve()))
    })
    const session = new AtSession(port)
    port.on('data', (chunk: Buffer) => session.onData(chunk))
    // Let the line settle after open — a command sent too early can be lost.
    await new Promise((r) => setTimeout(r, 120))
    return session
  }

  private onData(chunk: Buffer) {
    this.buffer += chunk.toString('latin1')
    if (!this.pending) return
    const match = this.buffer.match(this.pending.re)
    if (!match) return
    const { resolve, timer } = this.pending
    const text = this.buffer
    clearTimeout(timer)
    this.pending = null
    this.buffer = ''
    resolve({ matched: match[0], text })
  }

  private expect(re: RegExp, timeoutMs: number): Promise<ExpectResult> {
    if (this.pending) return Promise.reject(new Error('AT session busy'))
    return new Promise<ExpectResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null
        reject(new Error('The modem did not answer in time'))
      }, timeoutMs)
      this.pending = { re, resolve, reject, timer }
      if (this.buffer.match(re)) {
        clearTimeout(timer)
        const match = this.buffer.match(re)!
        const text = this.buffer
        this.pending = null
        this.buffer = ''
        resolve({ matched: match[0], text })
      }
    })
  }

  private write(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.port.write(data, (error) => (error ? reject(error) : resolve()))
    })
  }

  async command(cmd: string, timeoutMs = AT_TIMEOUT_MS): Promise<{ ok: boolean; text: string; error: string | null }> {
    // Drop anything left over from a previous (unsolicited) report.
    this.buffer = ''
    await this.write(cmd + '\r')
    try {
      const { matched, text } = await this.expect(CMD_END_RE, timeoutMs)
      const ok = matched.startsWith('OK')
      return { ok, text, error: ok ? null : matched.trim() }
    } catch (error: any) {
      return { ok: false, text: '', error: error?.message || 'No answer from the modem' }
    }
  }

  async sendText(number: string, message: string): Promise<{ ok: boolean; error: string | null }> {
    this.buffer = ''
    await this.write(`AT+CMGS="${number}"\r`)
    let prompt: ExpectResult
    try {
      prompt = await this.expect(/>|ERROR\r?\n|\+CME ERROR: \d+/, AT_TIMEOUT_MS)
    } catch (error: any) {
      return { ok: false, error: error?.message || 'The modem did not accept the message' }
    }
    if (prompt.matched !== '>') {
      return { ok: false, error: describeAtError('ERROR') }
    }
    await this.write(message + '\x1a')
    try {
      const { matched } = await this.expect(/\+CMGS: \d+|\+CMS ERROR: \d+|ERROR|\+CME ERROR: \d+/, SEND_TIMEOUT_MS)
      if (matched.startsWith('+CMGS')) return { ok: true, error: null }
      return { ok: false, error: describeAtError(matched) }
    } catch (error: any) {
      return { ok: false, error: error?.message || 'No delivery report from the modem' }
    }
  }

  async close(): Promise<void> {
    if (this.pending) {
      clearTimeout(this.pending.timer)
      this.pending = null
    }
    if (!this.port.isOpen) return
    await new Promise<void>((resolve) => {
      this.port.close(() => resolve())
    })
  }
}

// ── +CMS / +CME error text ──
const CMS_ERRORS: Record<number, string> = {
  1: 'unassigned phone number',
  8: 'operator determined barring',
  10: 'SIM not inserted',
  11: 'SIM PIN required',
  13: 'SIM failure',
  14: 'SIM busy',
  15: 'SIM wrong',
  20: 'message memory full',
  21: 'invalid memory index',
  27: 'destination out of service',
  28: 'unidentified subscriber',
  30: 'SIM already busy',
  38: 'network not allowed — emergency calls only',
  41: 'memory failure',
  50: 'invalid or missing parameters',
  95: 'message too long',
  300: 'phone failure',
  301: 'no network service',
  302: 'network timeout',
  303: 'network did not acknowledge the message',
  304: 'input too long',
  305: 'invalid character',
  310: 'no SIM card',
  311: 'SIM PIN required',
  313: 'SIM failure',
  314: 'SIM busy',
  315: 'SIM wrong',
  320: 'memory failure',
  330: 'SMSC address unknown',
  331: 'no network service',
  332: 'network timeout',
  500: 'unknown error',
  512: 'send was aborted',
  513: 'message could not be stored',
  515: 'modem busy',
}

function describeAtError(raw: string): string {
  const trimmed = (raw || '').trim()
  const cms = trimmed.match(/\+CMS ERROR:\s*(.+)/i)
  if (cms) {
    const detail = cms[1].trim()
    const code = Number(detail)
    if (Number.isFinite(code)) {
      return CMS_ERRORS[code] ? `SMS not sent — ${CMS_ERRORS[code]} (code ${code})` : `SMS not sent (code ${code})`
    }
    // Some firmware answers with words instead of a number,
    // e.g. "+CMS ERROR: Network timeout".
    return `SMS not sent — ${detail.replace(/^network timeout$/i, 'network timeout — the SIM is not registered on the network')}`
  }
  const cme = trimmed.match(/\+CME ERROR: (\d+)/)
  if (cme) return `Modem error (code ${cme[1]})`
  return 'SMS not sent — the modem reported an error'
}

function describeOpenError(error: any, port: string): { code: ModemCode; message: string } {
  const text = String(error?.message || error || '')
  if (/cannot open|access denied|busy|EBUSY|resource/i.test(text)) {
    return { code: 'busy', message: `COM port ${port} is busy — close the program that uses it and try again` }
  }
  if (/file not found|cannot find|ENOENT/i.test(text)) {
    return { code: 'no_port', message: `COM port ${port} not found — plug in the modem or pick the right port` }
  }
  return { code: 'error', message: `Could not open COM port ${port}: ${text || 'unknown error'}` }
}

function parseRegister(text: string): { stat: number | null; text: string } {
  // +CREG: <n>,<stat>  or  +CREG: <stat>
  const m = text.match(/\+CREG:\s*(?:\d+\s*,\s*)?(\d+)/)
  if (!m) return { stat: null, text: text.trim() }
  return { stat: Number(m[1]), text: text.trim() }
}

function parseSignal(text: string): number | null {
  const m = text.match(/\+CSQ:\s*(\d+)/)
  if (!m) return null
  const value = Number(m[1])
  if (!Number.isFinite(value) || value === 99) return null
  return value
}

// ── One probe: open, ask the modem about itself, close ──
async function runProbe(port: string, baud: number): Promise<ModemProbe> {
  const base: ModemProbe = {
    ok: false,
    code: 'error',
    message: 'Modem check failed',
    port,
    model: null,
    signal: null,
    registered: false,
    simReady: false,
  }

  let session: AtSession
  try {
    session = await AtSession.open(port, baud)
  } catch (error: any) {
    const info = describeOpenError(error, port)
    return { ...base, ...info }
  }

  try {
    // Wake the modem; the first AT may land during its own startup.
    let ready = await session.command('AT')
    if (!ready.ok) {
      await new Promise((r) => setTimeout(r, 800))
      ready = await session.command('AT')
    }
    if (!ready.ok) {
      return { ...base, code: 'no_response', message: `The modem on ${port} did not answer AT commands — check the port and the ${baud} baud rate` }
    }

    await session.command('ATE0')

    const modelRes = await session.command('AT+CGMM')
    const model = modelRes.ok ? (modelRes.text.replace(/AT\+CGMM/gi, '').replace(/OK/g, '').trim().split(/\r?\n/)[0] || null) : null

    // SIM + PIN
    const pinRes = await session.command('AT+CPIN?')
    const simReady = /\+CPIN:\s*READY/i.test(pinRes.text)
    const pinLocked = /\+CPIN:\s*SIM PIN/i.test(pinRes.text)
    if (pinLocked) {
      return { ...base, model, code: 'pin_locked', message: 'The SIM has a PIN lock — remove the PIN in a phone, then try again' }
    }
    if (!simReady) {
      return { ...base, model, code: 'no_sim', message: 'No SIM card detected — insert the SIM into the modem and power-cycle it' }
    }

    // Signal
    const csqRes = await session.command('AT+CSQ')
    const signal = parseSignal(csqRes.text)

    // Network registration — the modem can need a few seconds after start-up,
    // so poll for up to 15s before reporting "not registered".
    let registered = false
    for (let attempt = 0; attempt < 10; attempt++) {
      const regRes = await session.command('AT+CREG?')
      const { stat } = parseRegister(regRes.text)
      if (stat === 1 || stat === 5) {
        registered = true
        break
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
    if (!registered) {
      return {
        ...base,
        model,
        signal,
        simReady: true,
        code: 'no_network',
        message: 'The SIM is not registered on the network — check the antenna, the SIM load and that the SIM is not expired',
      }
    }

    if (signal === null || signal === 0) {
      return {
        ...base,
        model,
        signal,
        simReady: true,
        registered: true,
        code: 'no_signal',
        message: 'No cell signal — move the modem or antenna to a spot with signal',
      }
    }

    // Make sure text mode works before reporting OK.
    const cmgf = await session.command('AT+CMGF=1')
    if (!cmgf.ok) {
      return { ...base, model, signal, simReady: true, registered: true, code: 'error', message: 'The modem did not accept text mode (AT+CMGF=1) — check that it is a SIMCom A7670E' }
    }

    const name = model ? model.replace(/\s+/g, ' ').slice(0, 30) : 'GSM modem'
    const percent = Math.min(100, Math.round((signal / 31) * 100))
    return {
      ok: true,
      code: 'ok',
      message: `${name} ready on ${port} — signal ${percent}% (${signal}/31)`,
      port,
      model,
      signal,
      registered: true,
      simReady: true,
    }
  } catch (error: any) {
    return { ...base, code: 'error', message: error?.message || 'Modem check failed' }
  } finally {
    await session.close().catch(() => {})
  }
}

// ── Serial queue: one AT session at a time ──
let chain: Promise<unknown> = Promise.resolve()

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task)
  chain = run.catch(() => {})
  return run
}

export function probeModem(port: string, baud: number): Promise<ModemProbe> {
  return serialize(() => runProbe(port, baud))
}

// ── Auto-detect the modem port ──
// Windows gives the A7670E several ports (AT port, diagnostics, data). Only the
// AT port answers "AT", so each candidate is asked for its model. A hit is
// cached for a while — a scan costs about a second per port — and the cache is
// dropped when a send fails, so a re-plugged modem is found again.
const AUTO_CACHE_MS = 5 * 60_000
let autoCache: { port: string; at: number } | null = null

export function clearModemPortCache() {
  autoCache = null
}

export function getCachedModemPort(): string | null {
  if (autoCache && Date.now() - autoCache.at < AUTO_CACHE_MS) return autoCache.port
  return null
}

async function answersAt(port: string, baud: number): Promise<boolean> {
  let session: AtSession
  try {
    session = await AtSession.open(port, baud)
  } catch {
    return false
  }
  try {
    // Short timeout: a port that is not the AT port must not slow the scan.
    let ready = await session.command('AT', 1500)
    for (let attempt = 0; attempt < 2 && !ready.ok; attempt++) {
      await new Promise((r) => setTimeout(r, 400))
      ready = await session.command('AT', 1500)
    }
    if (!ready.ok) return false
    await session.command('ATE0', 1500)
    const model = await session.command('AT+CGMM', 1500)
    return model.ok && model.text.replace(/AT\+CGMM/gi, '').replace(/OK/g, '').trim().length > 0
  } catch {
    return false
  } finally {
    await session.close().catch(() => {})
  }
}

/**
 * Find the COM port of the attached modem. Returns null when no port answers
 * AT commands. The likely AT port ("AT Port", SimTech/SIMCom/Quectel in the
 * name) is tried first.
 */
export function findModemPort(baud: number): Promise<string | null> {
  return serialize(async () => {
    const cached = getCachedModemPort()
    if (cached) return cached

    const ports = await listModemPorts()
    // The AT port answers first in most cases; other modem ports (diagnostics,
    // data) are tried after it, unknown ports last.
    const rank = (label: string) =>
      /AT Port/i.test(label) ? 0 : /SimTech|SIMCom|A7670|Quectel|Modem/i.test(label) ? 1 : 2
    const ordered = [...ports].sort((a, b) => rank(a.label) - rank(b.label))

    for (const port of ordered) {
      if (await answersAt(port.path, baud)) {
        autoCache = { port: port.path, at: Date.now() }
        return port.path
      }
    }
    autoCache = null
    return null
  })
}

// ── Message encoding ──
// GSM 03.38 base alphabet (plus CR/LF). Anything else is sent as UCS2.
const GSM_SAFE_RE = /^[A-Za-z0-9 \r\n.,;:!?'"()\-+*/&%#@=<>_$]*$/

export function isGsmSafe(message: string): boolean {
  return GSM_SAFE_RE.test(message)
}

function toUcs2Hex(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    out += value.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

async function runSend(port: string, baud: number, number: string, message: string): Promise<{ ok: boolean; error: string | null }> {
  let session: AtSession
  try {
    session = await AtSession.open(port, baud)
  } catch (error: any) {
    const info = describeOpenError(error, port)
    return { ok: false, error: info.message }
  }

  try {
    let ready = await session.command('AT')
    if (!ready.ok) {
      await new Promise((r) => setTimeout(r, 800))
      ready = await session.command('AT')
    }
    if (!ready.ok) {
      return { ok: false, error: `The modem on ${port} did not answer — check the USB cable and the COM port in Settings` }
    }
    await session.command('ATE0')

    const pin = await session.command('AT+CPIN?')
    if (/\+CPIN:\s*SIM PIN/i.test(pin.text)) {
      return { ok: false, error: 'The SIM has a PIN lock — remove the PIN in a phone first' }
    }
    if (!/\+CPIN:\s*READY/i.test(pin.text)) {
      return { ok: false, error: 'No SIM card detected in the modem' }
    }

    const reg = await session.command('AT+CREG?')
    const { stat } = parseRegister(reg.text)
    if (stat !== 1 && stat !== 5) {
      return { ok: false, error: 'The SIM is not registered on the network — check the antenna and SIM load' }
    }

    const cmgf = await session.command('AT+CMGF=1')
    if (!cmgf.ok) return { ok: false, error: 'The modem did not accept text mode' }
    await session.command('AT+CSCS="GSM"')

    const gsmSafe = isGsmSafe(message)
    let body = message
    let target = number
    if (!gsmSafe) {
      const ucs = await session.command('AT+CSCS="UCS2"')
      if (!ucs.ok) return { ok: false, error: 'The modem did not accept the UCS2 alphabet for this message' }
      body = toUcs2Hex(message)
      target = toUcs2Hex(number)
    }

    return await session.sendText(target, body)
  } catch (error: any) {
    return { ok: false, error: error?.message || 'SMS sending failed' }
  } finally {
    await session.close().catch(() => {})
  }
}

/** Send one SMS through the modem. `number` must be digits, e.g. 639171234567. */
export function sendSmsModem(opts: { port: string; baud: number }, number: string, message: string): Promise<{ ok: boolean; error: string | null }> {
  return serialize(() => runSend(opts.port, opts.baud, number, message))
}
