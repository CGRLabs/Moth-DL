import { describe, expect, it } from 'vitest'
import {
  huggingFaceFileUrl,
  inferQuantization,
  inferShard,
  matchesHuggingFacePreset,
  parseHuggingFaceUrl,
  type HuggingFaceFile,
  type HuggingFaceInspection
} from '@shared/huggingFace.js'
import { huggingFaceDownloadRequests } from '../../src/main/huggingFace/service.js'

function file(overrides: Partial<HuggingFaceFile> = {}): HuggingFaceFile {
  return {
    path: 'model.safetensors',
    name: 'model.safetensors',
    size: 1024,
    extension: 'safetensors',
    storage: 'lfs',
    lfsOid: null,
    xetHash: null,
    quantization: null,
    shard: null,
    ...overrides
  }
}

describe('Hugging Face URL parsing', () => {
  it('parses dataset and model repository URLs', () => {
    expect(parseHuggingFaceUrl('https://huggingface.co/datasets/Vyber07/cyber-security')).toMatchObject({
      kind: 'dataset',
      owner: 'Vyber07',
      repo: 'cyber-security',
      revision: 'main',
      treePath: ''
    })
    expect(parseHuggingFaceUrl('https://huggingface.co/openbmb/MiniCPM5-2B-GGUF')).toMatchObject({
      kind: 'model',
      owner: 'openbmb',
      repo: 'MiniCPM5-2B-GGUF'
    })
  })

  it('keeps the revision and folder path from a tree URL', () => {
    expect(parseHuggingFaceUrl('https://huggingface.co/datasets/a/b/tree/dev/nested/folder')).toMatchObject({
      revision: 'dev',
      treePath: 'nested/folder'
    })
  })

  it('rejects non-Hugging Face and traversal URLs', () => {
    expect(parseHuggingFaceUrl('https://example.com/a/b')).toBeNull()
    expect(parseHuggingFaceUrl('https://huggingface.co/a/b/tree/main/../../etc')).toBeNull()
  })

  it('builds a revision-pinned resolve URL', () => {
    const ref = parseHuggingFaceUrl('https://huggingface.co/datasets/a/b/tree/dev/folder')
    expect(ref).not.toBeNull()
    expect(huggingFaceFileUrl(ref!, 'folder/file name.jsonl')).toBe(
      'https://huggingface.co/datasets/a/b/resolve/dev/folder/file%20name.jsonl'
    )
  })
})

describe('Hugging Face file inference', () => {
  it('reads quantization and shard markers from the filename', () => {
    expect(inferQuantization('Spark-X2.6-4B-Q8_0.gguf')).toBe('Q8_0')
    expect(inferShard('model-00002-of-00008.safetensors')).toEqual({ index: 2, total: 8 })
    expect(inferShard('model.safetensors')).toBeNull()
  })

  it('matches presets by extension and size', () => {
    expect(matchesHuggingFacePreset('weights', file())).toBe(true)
    expect(matchesHuggingFacePreset('configs', file({ path: 'config.json', extension: 'json' }))).toBe(true)
    expect(matchesHuggingFacePreset('data', file({ path: 'data.parquet', extension: 'parquet' }))).toBe(true)
    expect(matchesHuggingFacePreset('small', file({ size: 200 * 1024 * 1024 }))).toBe(false)
  })
})

describe('Hugging Face download requests', () => {
  it('uses the LFS OID as a SHA-256 expectation', () => {
    const inspection: HuggingFaceInspection = {
      ref: parseHuggingFaceUrl('https://huggingface.co/datasets/a/b')!,
      title: 'a/b',
      gated: true,
      files: [file({ path: 'folder/data.jsonl', name: 'data.jsonl', lfsOid: 'a'.repeat(64) })],
      folders: [],
      truncated: false,
      totalSize: 1024,
      fetchedAt: Date.now(),
      note: null
    }
    expect(huggingFaceDownloadRequests(inspection, ['folder/data.jsonl'])[0]).toMatchObject({
      url: 'https://huggingface.co/datasets/a/b/resolve/main/folder/data.jsonl',
      filename: 'data.jsonl',
      expectedChecksum: 'a'.repeat(64),
      checksumAlgorithm: 'sha256'
    })
  })

  it('rejects paths that were not in the inspected folder', () => {
    const inspection: HuggingFaceInspection = {
      ref: parseHuggingFaceUrl('https://huggingface.co/datasets/a/b')!,
      title: 'a/b',
      gated: false,
      files: [file()],
      folders: [],
      truncated: false,
      totalSize: 1024,
      fetchedAt: Date.now(),
      note: null
    }
    expect(() => huggingFaceDownloadRequests(inspection, ['other.bin'])).toThrow(/Unknown Hugging Face file/)
  })
})
