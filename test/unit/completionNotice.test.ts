import { describe, expect, it } from 'vitest'
import {
  describeTerminalCounts,
  emptyTerminalCounts,
  type TerminalCounts
} from '@shared/completionNotice.js'

function counts(overrides: Partial<TerminalCounts> = {}): TerminalCounts {
  return { ...emptyTerminalCounts(), ...overrides }
}

describe('completion notices', () => {
  it('names a single completed download', () => {
    expect(describeTerminalCounts(counts({ completed: 1, firstCompleted: 'model.gguf' }))).toEqual({
      kind: 'success',
      title: 'Download complete',
      message: 'model.gguf finished downloading'
    })
  })

  it('uses the failure detail for a single failed download', () => {
    expect(describeTerminalCounts(counts({ failed: 1, firstFailure: 'RANGE_UNSUPPORTED' }))).toEqual({
      kind: 'error',
      title: 'Download failed',
      message: 'RANGE_UNSUPPORTED'
    })
  })

  it('summarises several completions', () => {
    expect(describeTerminalCounts(counts({ completed: 3 }))).toEqual({
      kind: 'success',
      title: 'Downloads complete',
      message: '3 downloads finished'
    })
  })

  it('uses an error tone when failures are mixed with completions', () => {
    expect(describeTerminalCounts(counts({ completed: 2, failed: 1, firstFailure: 'disk full' }))).toEqual({
      kind: 'error',
      title: 'Downloads finished',
      message: '2 completed, 1 failed. Check Moth for details.'
    })
  })
})
