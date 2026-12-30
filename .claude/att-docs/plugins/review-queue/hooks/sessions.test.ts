import { expect, test } from 'claude-code/testing'

import {
  FORGET_MS,
  STALE_MS,
  baseName,
  countLine,
  isForgotten,
  isFresh,
  openArgv,
  parseAsking,
  parseHostId,
  parseRecord,
  toWaiting,
} from './sessions'

const entry = { name: 'A', folder: 'repo', hostId: null, since: 1000, seenAt: 100_000 }

test('only a desktop session id is taken as one', () => {
  expect(parseHostId('local_1a-2b')).toBe('local_1a-2b')
  for (const bad of ['1a-2b', 'local_', 'local_a&x=1', 'local_a b', `local_${'a'.repeat(65)}`, 7, undefined]) {
    expect(parseHostId(bad)).toBeNull()
  }
})

test('an entry with no times is refused, and its text is made one line', () => {
  expect(parseAsking(null)).toBeNull()
  expect(parseAsking('x')).toBeNull()
  expect(parseAsking({ name: 'A', since: 1 })).toBeNull()
  expect(parseAsking({ name: 'A\n\u001b[31m b', folder: 'repo', since: 1, seenAt: 2 })).toEqual({
    name: 'A [31m b',
    folder: 'repo',
    hostId: null,
    since: 1,
    seenAt: 2,
  })
  expect(parseAsking({ since: 1, seenAt: 2 })?.name).toBe('session')
})

test('an entry is fresh only near its last renewal, on either side', () => {
  expect(isFresh(entry, 100_000 + STALE_MS)).toBe(true)
  expect(isFresh(entry, 100_001 + STALE_MS)).toBe(false)
  expect(isFresh(entry, 99_999 - STALE_MS)).toBe(false)
  expect(isForgotten(entry, 100_000 + FORGET_MS)).toBe(false)
  expect(isForgotten(entry, 100_001 + FORGET_MS)).toBe(true)
})

test('a wait is counted in whole minutes and never below none', () => {
  expect(toWaiting('k', entry, 1000 + 119_000).minutes).toBe(1)
  expect(toWaiting('k', entry, 0).minutes).toBe(0)
})

test('a name and an app id are read only from the record of the session itself', () => {
  const text = '{"sessionId":"me","name":"Title","hostSessionId":"local_a"}'
  expect(parseRecord(text, 'me')).toEqual({ name: 'Title', hostId: 'local_a' })
  expect(parseRecord(text, 'you')).toBeNull()
  expect(parseRecord('{"sessionId":"me"}', 'me')).toEqual({ name: null, hostId: null })
  expect(parseRecord('{', 'me')).toBeNull()
  expect(parseRecord('null', 'me')).toBeNull()
})

test('the count line names what waits', () => {
  expect(countLine(0, 0)).toBe('')
  expect(countLine(2, 0)).toBe('2 waiting for review')
  expect(countLine(0, 1)).toBe('1 session waiting on you')
  expect(countLine(2, 3)).toBe('2 waiting for review · 3 sessions waiting on you')
})

test('a folder is named by the last part of its path, and a session opens by its link', () => {
  expect(baseName('/code/repo/')).toBe('repo')
  expect(openArgv('local_a').at(-1)).toBe('claude://code/continue?session=local_a')
})
