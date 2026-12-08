/**
 * Hugging Face token vault.
 *
 * The token is kept in the main process only. When Electron's OS credential
 * storage is available the file contains ciphertext; otherwise the token lives
 * in memory for this session and the UI says it will not survive a restart.
 * It is never written to the download database, logs, or renderer.
 */

import { safeStorage } from 'electron'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HuggingFaceAuthStatus } from '@shared/huggingFace.js'
import { EngineError } from '../util/errors.js'
import { getLogger } from '../util/logger.js'

const log = getLogger('huggingface.auth')
const AUTH_FILE = 'huggingface-auth.json'
const TIMEOUT_MS = 15_000

interface StoredAuth {
  encrypted: string
  username: string
  tokenType: string
  validatedAt: number
}

function isToken(value: string): boolean {
  return value.length >= 8 && value.length <= 512 && !/\s/.test(value)
}

async function validateToken(token: string): Promise<{ username: string; tokenType: string }> {
  const response = await fetch('https://huggingface.co/api/whoami-v2', {
    headers: { authorization: `Bearer ${token}`, 'user-agent': 'MothDownloadManager/1.0' },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new EngineError({
      code: 'PRECONDITION_FAILED',
      message: response.status === 401 ? 'Hugging Face rejected this token' : `Hugging Face returned HTTP ${response.status}`,
      retryable: false
    })
  }
  const body = await response.json().catch(() => null) as Record<string, unknown> | null
  const name = body?.['name'] ?? body?.['preferred_username'] ?? body?.['user']
  const username = typeof name === 'string' ? name : null
  if (!username) {
    throw new EngineError({ code: 'PRECONDITION_FAILED', message: 'Hugging Face token has no account name', retryable: false })
  }
  const auth = body?.['auth']
  const accessToken = auth && typeof auth === 'object' ? (auth as Record<string, unknown>)['accessToken'] : null
  const role = accessToken && typeof accessToken === 'object'
    ? (accessToken as Record<string, unknown>)['role']
    : null
  const tokenType = typeof role === 'string'
    ? role
    : typeof body?.['type'] === 'string'
      ? String(body['type'])
      : 'unknown'
  return { username, tokenType }
}

export class HuggingFaceAuthStore {
  private token: string | null = null
  private username: string | null = null
  private tokenType: string | null = null
  private validatedAt: number | null = null
  private persisted = false
  private readonly filePath: string

  constructor(userDataDir: string) {
    this.filePath = join(userDataDir, AUTH_FILE)
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const stored = JSON.parse(raw) as Partial<StoredAuth>
      if (typeof stored.encrypted !== 'string' || !safeStorage.isEncryptionAvailable()) return
      this.token = safeStorage.decryptString(Buffer.from(stored.encrypted, 'base64'))
      this.username = typeof stored.username === 'string' ? stored.username : null
      this.tokenType = typeof stored.tokenType === 'string' ? stored.tokenType : null
      this.validatedAt = typeof stored.validatedAt === 'number' ? stored.validatedAt : null
      this.persisted = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') log.warn('Could not load Hugging Face token', { error })
    }
  }

  getToken(): string | null {
    return this.token
  }

  status(): HuggingFaceAuthStatus {
    return {
      connected: this.token !== null,
      username: this.username,
      tokenType: this.tokenType,
      validatedAt: this.validatedAt,
      persisted: this.persisted,
      message: this.token === null
        ? null
        : this.persisted
          ? null
          : 'OS credential storage is unavailable; this token lasts for this session only.'
    }
  }

  async connect(rawToken: string): Promise<HuggingFaceAuthStatus> {
    const token = rawToken.trim()
    if (!isToken(token)) {
      throw new EngineError({ code: 'PRECONDITION_FAILED', message: 'Paste a valid Hugging Face access token', retryable: false })
    }
    const identity = await validateToken(token)
    this.token = token
    this.username = identity.username
    this.tokenType = identity.tokenType
    this.validatedAt = Date.now()
    this.persisted = safeStorage.isEncryptionAvailable()
    if (this.persisted) {
      const stored: StoredAuth = {
        encrypted: safeStorage.encryptString(token).toString('base64'),
        username: this.username,
        tokenType: this.tokenType,
        validatedAt: this.validatedAt
      }
      await writeFile(this.filePath, JSON.stringify(stored), { mode: 0o600 })
    }
    log.info('Connected Hugging Face account', { username: this.username, tokenType: this.tokenType, persisted: this.persisted })
    return this.status()
  }

  async disconnect(): Promise<HuggingFaceAuthStatus> {
    this.token = null
    this.username = null
    this.tokenType = null
    this.validatedAt = null
    this.persisted = false
    await rm(this.filePath, { force: true }).catch(() => undefined)
    return this.status()
  }

  /** Authorization header for a Hugging Face request, or null. */
  authHeaders(url: string): Record<string, string> | null {
    if (!this.token) return null
    try {
      const host = new URL(url).hostname.toLowerCase()
      if (host !== 'huggingface.co' && host !== 'www.huggingface.co') return null
    } catch {
      return null
    }
    return { authorization: `Bearer ${this.token}` }
  }
}
