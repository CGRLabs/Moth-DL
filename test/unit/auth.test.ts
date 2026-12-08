import { describe, expect, it } from 'vitest'
import { basicAuthHeader, mergeAuthHeaders } from '@shared/auth.js'

describe('basicAuthHeader', () => {
  it('returns null when both username and password are empty', () => {
    expect(basicAuthHeader('', '')).toBeNull()
    expect(basicAuthHeader('   ', '')).toBeNull()
  })

  it('encodes username:password as Basic base64', () => {
    const header = basicAuthHeader('alice', 'secret')
    expect(header).toBe(`Basic ${btoa('alice:secret')}`)
  })

  it('supports password-only and username-only credentials', () => {
    expect(basicAuthHeader('', 'secret')).toBe(`Basic ${btoa(':secret')}`)
    expect(basicAuthHeader('alice', '')).toBe(`Basic ${btoa('alice:')}`)
  })

  it('encodes non-ASCII credentials as UTF-8', () => {
    const header = basicAuthHeader('u', 'päss')
    expect(header).toBe(`Basic ${btoa(unescape(encodeURIComponent('u:päss')))}`)
  })
})

describe('mergeAuthHeaders', () => {
  it('returns the original headers unchanged when auth is null', () => {
    const headers = { 'X-Foo': 'bar' }
    expect(mergeAuthHeaders(headers, null)).toBe(headers)
  })

  it('returns undefined when both are absent', () => {
    expect(mergeAuthHeaders(undefined, null)).toBeUndefined()
  })

  it('adds an Authorization header without mutating the input', () => {
    const headers = { 'X-Foo': 'bar' }
    const merged = mergeAuthHeaders(headers, 'Basic abc')
    expect(merged).toEqual({ 'X-Foo': 'bar', Authorization: 'Basic abc' })
    expect(headers).toEqual({ 'X-Foo': 'bar' })
  })

  it('overrides an existing Authorization header', () => {
    const merged = mergeAuthHeaders({ Authorization: 'Bearer old' }, 'Basic new')
    expect(merged).toEqual({ Authorization: 'Basic new' })
  })

  it('creates a headers object when none existed', () => {
    expect(mergeAuthHeaders(undefined, 'Basic abc')).toEqual({ Authorization: 'Basic abc' })
  })
})
