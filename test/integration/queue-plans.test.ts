import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { DownloadEngine } from '../../src/main/core/engine.js'
import type { Download } from '../../src/shared/types.js'
import { closeAgents } from '../../src/main/net/httpClient.js'
import { createHarness, waitFor, type TestHarness } from '../helpers/harness.js'

let harness: TestHarness | null = null
let engines: DownloadEngine[] = []
let server: Server | null = null

afterEach(async () => {
  for (const engine of engines.reverse()) await engine.shutdown()
  engines = []
  await harness?.cleanup()
  harness = null
  if (server) {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = null
  }
  closeAgents()
})

describe('queue plans', () => {
  it('persists a future plan across restart and runs selected downloads smallest-first', async () => {
    const files = new Map([
      ['/small.bin', Buffer.alloc(24 * 1024, 0x31)],
      ['/large.bin', Buffer.alloc(192 * 1024, 0x72)]
    ])
    server = createServer((request, response) => {
      const body = files.get(request.url ?? '')
      if (!body) {
        response.writeHead(404).end()
        return
      }
      const common = {
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
        etag: `"${request.url}"`,
        'content-length': String(body.length)
      }
      if (request.method === 'HEAD') {
        response.writeHead(200, common).end()
        return
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
      if (!range) {
        response.writeHead(400).end()
        return
      }
      const start = Number(range[1])
      const end = Math.min(Number(range[2]), body.length - 1)
      const payload = body.subarray(start, end + 1)
      response.writeHead(206, {
        ...common,
        'content-length': String(payload.length),
        'content-range': `bytes ${start}-${end}/${body.length}`
      }).end(payload)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    harness = await createHarness({
      autoStartDownloads: false,
      maxConcurrentDownloads: 1,
      defaultConnections: 1
    })
    const firstEngine = new DownloadEngine(harness.repos, harness.settings, harness.db)
    engines.push(firstEngine)
    const large = await firstEngine.add({ url: `http://127.0.0.1:${port}/large.bin` })
    const small = await firstEngine.add({ url: `http://127.0.0.1:${port}/small.bin` })
    const plan = firstEngine.createQueuePlan({
      name: 'Night run',
      downloadIds: [large.id, small.id],
      startsAt: Date.now() + 300,
      durationMinutes: 2,
      mode: 'window',
      strategy: 'smallest-first',
      endAction: 'continue'
    })[0]
    expect(plan?.status).toBe('scheduled')
    expect(harness.repos.downloads.get(large.id)?.status).toBe('queued')

    await firstEngine.shutdown()
    engines = []
    const resumedEngine = new DownloadEngine(harness.repos, harness.settings, harness.db)
    engines.push(resumedEngine)
    const completionOrder: string[] = []
    resumedEngine.on('finished', ({ id }) => completionOrder.push(id))
    await resumedEngine.start()

    await waitFor(
      () => harness?.repos.queuePlans.get(plan!.id)?.status === 'completed',
      { timeoutMs: 10_000, message: 'the restarted engine did not finish its queue plan' }
    )
    expect(completionOrder).toEqual([small.id, large.id])
    expect(harness.repos.downloads.get(small.id)?.status).toBe('completed')
    expect(harness.repos.downloads.get(large.id)?.status).toBe('completed')
  })

  it('allows overlapping window plans with disjoint downloads but rejects a focus conflict', async () => {
    harness = await createHarness({ autoStartDownloads: false })
    const engine = new DownloadEngine(harness.repos, harness.settings, harness.db)
    engines.push(engine)
    const makeDownload = (id: string): Download => ({
      id,
      url: `https://example.com/${id}.bin`,
      finalUrl: null,
      filename: `${id}.bin`,
      tempPath: `${id}.mothpart`,
      finalPath: null,
      fileSize: 1024,
      acceptRanges: true,
      etag: `"${id}"`,
      lastModified: null,
      contentType: 'application/octet-stream',
      category: 'other',
      status: 'queued',
      downloadedBytes: 0,
      expectedChecksum: null,
      computedChecksum: null,
      priority: 0,
      retryCount: 0,
      maxRetries: 5,
      errorCode: null,
      errorMessage: null,
      speedLimit: null,
      quotaBytes: null,
      scheduledStartAt: null,
      connections: 1,
      headers: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
      startedAt: null,
      completedAt: null
    })
    for (const id of ['a', 'b', 'c']) harness.repos.downloads.insert(makeDownload(id))

    const now = Date.now()
    const base = {
      startsAt: now + 60_000,
      durationMinutes: 60,
      strategy: 'queue-order' as const,
      endAction: 'continue' as const
    }
    expect(() => engine.createQueuePlan({ ...base, name: 'A', downloadIds: ['a'], mode: 'window' })).not.toThrow()
    expect(() => engine.createQueuePlan({ ...base, name: 'B', downloadIds: ['b'], mode: 'window' })).not.toThrow()
    expect(() => engine.createQueuePlan({ ...base, name: 'C', downloadIds: ['c'], mode: 'focus' }))
      .toThrow(/conflicts/)
  })

  it('holds other queued downloads during a focus session and releases them on cancel', async () => {
    const files = new Map([
      ['/focused.bin', Buffer.alloc(32 * 1024, 0x41)],
      ['/held.bin', Buffer.alloc(32 * 1024, 0x42)]
    ])
    server = createServer(async (request, response) => {
      const body = files.get(request.url ?? '')
      if (!body) {
        response.writeHead(404).end()
        return
      }
      if (request.url === '/focused.bin') {
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
      const headers = {
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
        etag: `"${request.url}"`,
        'content-length': String(body.length)
      }
      if (request.method === 'HEAD') {
        response.writeHead(200, headers).end()
        return
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
      if (!range) {
        response.writeHead(400).end()
        return
      }
      const start = Number(range[1])
      const end = Math.min(Number(range[2]), body.length - 1)
      const payload = body.subarray(start, end + 1)
      response.writeHead(206, {
        ...headers,
        'content-length': String(payload.length),
        'content-range': `bytes ${start}-${end}/${body.length}`
      }).end(payload)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    harness = await createHarness({
      autoStartDownloads: false,
      maxConcurrentDownloads: 1,
      defaultConnections: 1
    })
    const engine = new DownloadEngine(harness.repos, harness.settings, harness.db)
    engines.push(engine)
    const focused = await engine.add({ url: `http://127.0.0.1:${port}/focused.bin` })
    const held = await engine.add({ url: `http://127.0.0.1:${port}/held.bin` })
    const plan = engine.createQueuePlan({
      name: 'Quick focus',
      downloadIds: [focused.id],
      startsAt: Date.now() + 1500,
      durationMinutes: 60,
      mode: 'focus',
      strategy: 'queue-order',
      endAction: 'continue'
    })[0]
    expect(plan?.status).toBe('scheduled')

    await engine.start()
    await waitFor(
      () => harness?.repos.downloads.get(focused.id)?.status === 'downloading' &&
        harness.repos.queuePlans.get(plan!.id)?.status === 'running',
      { timeoutMs: 10_000, message: 'the focus plan did not start the selected download' }
    )
    // Recovery pauses unfinished rows on startup. Resume one after the plan is
    // active so the test exercises focus gating, not the recovery pause.
    expect(harness.repos.downloads.get(held.id)?.status).toBe('paused')
    await engine.resume(held.id)
    expect(harness.repos.downloads.get(held.id)?.status).toBe('queued')

    engine.cancelQueuePlan(plan!.id)
    await waitFor(
      () => harness?.repos.downloads.get(held.id)?.status === 'completed' &&
        harness.repos.downloads.get(focused.id)?.status === 'completed',
      { timeoutMs: 10_000, message: 'canceling the focus plan did not release the held download' }
    )
  })

  it.each([
    ['pause', 'paused'],
    ['continue', 'completed']
  ] as const)('applies the %s end action when a plan window has expired', async (endAction, expectedStatus) => {
    const body = Buffer.alloc(16 * 1024, 0x5c)
    server = createServer((request, response) => {
      const headers = {
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
        etag: '"end-action-test"',
        'content-length': String(body.length)
      }
      if (request.method === 'HEAD') {
        response.writeHead(200, headers).end()
        return
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
      if (!range) {
        response.writeHead(400).end()
        return
      }
      const start = Number(range[1])
      const end = Math.min(Number(range[2]), body.length - 1)
      const payload = body.subarray(start, end + 1)
      response.writeHead(206, {
        ...headers,
        'content-length': String(payload.length),
        'content-range': `bytes ${start}-${end}/${body.length}`
      }).end(payload)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    harness = await createHarness({ autoStartDownloads: false, maxConcurrentDownloads: 1 })
    const currentEngine = new DownloadEngine(harness.repos, harness.settings, harness.db)
    engines.push(currentEngine)
    const download = await currentEngine.add({ url: `http://127.0.0.1:${port}/end-action.bin` })
    harness.repos.queuePlans.insert({
      id: `expired-${endAction}`,
      name: 'Expired plan',
      downloadIds: [download.id],
      startsAt: Date.now() - 60_000,
      durationMinutes: 1,
      mode: 'window',
      strategy: 'queue-order',
      endAction,
      status: 'running',
      createdAt: Date.now() - 60_000,
      endedAt: null
    })

    await currentEngine.start()
    await waitFor(
      () => harness?.repos.downloads.get(download.id)?.status === expectedStatus,
      { timeoutMs: 8000, message: `the plan did not apply its ${endAction} end action` }
    )
    expect(harness.repos.queuePlans.get(`expired-${endAction}`)?.status).toBe('completed')
  })
})
