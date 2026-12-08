/**
 * Hugging Face metadata inspection.
 *
 * This layer fetches only repository metadata — never file bytes. All remote
 * fields are treated as untrusted: paths are validated before they are used,
 * sizes are coerced, and the response is capped so a huge repository cannot
 * stall the renderer or the agent API.
 */

import type {
  HuggingFaceFile,
  HuggingFaceFolder,
  HuggingFaceInspection
} from '@shared/huggingFace.js'
import {
  huggingFaceApiBase,
  huggingFaceFileUrl,
  huggingFaceRepoUrl,
  inferQuantization,
  inferShard,
  parseHuggingFaceUrl
} from '@shared/huggingFace.js'
import type { AddDownloadRequest } from '@shared/types.js'
import { EngineError } from '../util/errors.js'
import { getLogger } from '../util/logger.js'

const log = getLogger('huggingface')
const TIMEOUT_MS = 15_000
const MAX_ENTRIES = 5_000

interface TreeEntry {
  type?: unknown
  path?: unknown
  size?: unknown
  oid?: unknown
  lfs?: { oid?: unknown; size?: unknown } | null
  xetHash?: unknown
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asSize(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.floor(value)
  if (typeof value === 'bigint') return Number(value)
  return 0
}

function isGated(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false
}

function safePath(value: unknown): string | null {
  const path = asString(value)
  if (!path) return null
  const parts = path.split('/').filter(Boolean)
  if (parts.length === 0) return null
  if (parts.some((part) => part === '..' || part === '.' || part.includes('\\') || part.includes('\0'))) return null
  return parts.join('/')
}

async function fetchJson(url: string, token?: string | null): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      'user-agent': 'MothDownloadManager/1.0',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!response.ok) return { status: response.status, body: null }
  return { status: response.status, body: await response.json().catch(() => null) }
}

/** Inspects one folder of a repo. Recursive browsing is done by navigating folders. */
export async function inspectHuggingFace(
  rawUrl: string,
  token?: string | null
): Promise<HuggingFaceInspection> {
  const ref = parseHuggingFaceUrl(rawUrl)
  if (!ref) {
    throw new EngineError({
      code: 'PRECONDITION_FAILED',
      message: 'Not a Hugging Face model or dataset URL',
      retryable: false
    })
  }

  const apiBase = huggingFaceApiBase(ref)
  const meta = await fetchJson(apiBase, token)
  let gated = isGated(
    meta.body && typeof meta.body === 'object' ? (meta.body as Record<string, unknown>)['gated'] : undefined
  )
  if (meta.status === 401 || meta.status === 403) gated = true
  if (meta.status === 404) {
    throw new EngineError({
      code: 'PRECONDITION_FAILED',
      message: 'Hugging Face repository not found',
      retryable: false
    })
  }

  const revision = encodeURIComponent(ref.revision)
  const folderPath = ref.treePath
    ? `/${ref.treePath.split('/').map(encodeURIComponent).join('/')}`
    : ''
  const tree = await fetchJson(`${apiBase}/tree/${revision}${folderPath}`, token)
  if (tree.status === 401 || tree.status === 403) gated = true
  const entries = Array.isArray(tree.body) ? (tree.body as TreeEntry[]) : []
  const truncated = entries.length > MAX_ENTRIES

  const files: HuggingFaceFile[] = []
  const folders: HuggingFaceFolder[] = []
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    const path = safePath(entry.path)
    if (!path) continue
    const name = path.split('/').at(-1) ?? path
    if (entry.type === 'directory') {
      folders.push({ path, name })
      continue
    }
    if (entry.type !== 'file') continue
    const lfsOid = asString(entry.lfs?.oid)
    const xetHash = asString(entry.xetHash)
    const dot = name.lastIndexOf('.')
    files.push({
      path,
      name,
      size: asSize(entry.lfs?.size ?? entry.size),
      extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : '',
      storage: xetHash ? 'xet' : lfsOid ? 'lfs' : 'git',
      lfsOid: lfsOid && /^[a-f0-9]{64}$/i.test(lfsOid) ? lfsOid : null,
      xetHash,
      quantization: inferQuantization(name),
      shard: inferShard(path)
    })
  }

  log.info('Inspected Hugging Face repository', {
    repo: `${ref.owner}/${ref.repo}`,
    kind: ref.kind,
    path: ref.treePath || '/',
    files: files.length,
    folders: folders.length,
    gated
  })

  return {
    ref,
    title: `${ref.owner}/${ref.repo}`,
    gated,
    files,
    folders,
    truncated,
    totalSize: files.reduce((sum, file) => sum + file.size, 0),
    fetchedAt: Date.now(),
    note: gated
      ? 'Metadata is visible. Accept the conditions on Hugging Face, then hand off with the browser extension so Moth can use your access.'
      : truncated
        ? `Showing the first ${MAX_ENTRIES.toLocaleString()} entries. Open a folder to narrow the list.`
        : null
  }
}

/**
 * Checks one file before staging a whole batch. This distinguishes "gated but
 * not accepted" from "token missing" and avoids creating hundreds of doomed
 * download rows from a single repository-level permission failure.
 */
export async function preflightHuggingFaceFile(url: string, token?: string | null): Promise<void> {
  const response = await fetch(url, {
    headers: {
      accept: '*/*',
      range: 'bytes=0-0',
      'user-agent': 'MothDownloadManager/1.0',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  await response.body?.cancel()
  if (response.status === 401 || response.status === 403) {
    throw new EngineError({
      code: 'PRECONDITION_FAILED',
      message: token
        ? 'Hugging Face denied access. Accept this repository on the website with the same account, then recheck.'
        : 'This Hugging Face repository is gated or private. Connect an account that has accepted access.',
      retryable: false
    })
  }
  if (response.status === 404) {
    throw new EngineError({ code: 'PRECONDITION_FAILED', message: 'Hugging Face file not found', retryable: false })
  }
  if (!response.ok && response.status !== 206) {
    throw new EngineError({
      code: 'HTTP_CLIENT_ERROR',
      message: `Hugging Face returned HTTP ${response.status} for the selected file`,
      retryable: false
    })
  }
}

/** Builds canonical, revision-pinned download requests for selected files. */
export function huggingFaceDownloadRequests(
  inspection: HuggingFaceInspection,
  paths: readonly string[]
): AddDownloadRequest[] {
  const known = new Map(inspection.files.map((file) => [file.path, file]))
  return paths.map((path) => {
    const file = known.get(path)
    if (!file) {
      throw new EngineError({
        code: 'PRECONDITION_FAILED',
        message: `Unknown Hugging Face file: ${path}`,
        retryable: false
      })
    }
    return {
      url: huggingFaceFileUrl(inspection.ref, file.path),
      filename: file.name,
      headers: { Referer: huggingFaceRepoUrl(inspection.ref) },
      ...(file.lfsOid ? { expectedChecksum: file.lfsOid, checksumAlgorithm: 'sha256' as const } : {})
    }
  })
}
