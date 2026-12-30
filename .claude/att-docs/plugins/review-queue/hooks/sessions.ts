// The parts of the waiting sessions that need no engine: the entry each session
// keeps in the shared store while it waits on an answer, which entries are still
// good, the session's name, the count line and the command that opens a session.

import type { OpenQuestion, WaitingSession } from '../types'

// The start of each entry's key in the store; the session's id follows it.
export const ASKING_PREFIX = 'asking:'
// An entry is renewed about every 15 seconds. One not renewed for this long is from
// a session that stopped without removing it, and is not shown.
export const STALE_MS = 45_000
// An entry not renewed for this long is deleted. When a computer wakes from sleep, a
// session still waiting writes its entry again at its next poll.
export const FORGET_MS = 10 * 60_000

const MINUTE_MS = 60_000
const HOST_ID = /^local_[A-Za-z0-9-]{1,64}$/

// What a session writes about itself while it waits.
export type Asking = {
  name: string
  // The name of the folder the session works in.
  folder: string
  // The desktop app's id for the session, or null for a session in a terminal.
  hostId: string | null
  // When the oldest open question was asked, and when the entry was last renewed.
  since: number
  seenAt: number
}

export function askingKey(sessionId: string): string {
  return `${ASKING_PREFIX}${sessionId}`
}

// The desktop app's session id, or null when the value is not one.
export function parseHostId(value: unknown): string | null {
  return typeof value === 'string' && HOST_ID.test(value) ? value : null
}

// One line of plain text, with control characters and runs of spaces made one space.
function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim() : ''
}

export function parseAsking(value: unknown): Asking | null {
  if (value === null || typeof value !== 'object') return null
  const { name, folder, hostId, since, seenAt } = value as Record<string, unknown>
  if (typeof since !== 'number' || typeof seenAt !== 'number') return null
  const place = oneLine(folder)
  return { name: oneLine(name) || place || 'session', folder: place, hostId: parseHostId(hostId), since, seenAt }
}

// True while the entry was renewed lately. One from the future, left by a clock
// that was set back, counts as old.
export function isFresh(entry: Asking, now: number): boolean {
  return Math.abs(now - entry.seenAt) <= STALE_MS
}

export function isForgotten(entry: Asking, now: number): boolean {
  return Math.abs(now - entry.seenAt) > FORGET_MS
}

// The row for an entry. It holds the wait in whole minutes, so the list changes, and
// the band is drawn again, as each minute passes.
export function toWaiting(key: string, entry: Asking, now: number): WaitingSession {
  const { name, folder, hostId, since } = entry
  return { key, name, folder, hostId, since, minutes: Math.max(0, Math.floor((now - since) / MINUTE_MS)) }
}

export function sortLongestFirst(list: readonly WaitingSession[]): WaitingSession[] {
  return [...list].sort((a, b) => a.since - b.since || a.key.localeCompare(b.key))
}

export function oldestQuestion(questions: readonly OpenQuestion[]): number {
  return Math.min(...questions.map(one => one.since))
}

// The last part of a path.
export function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() ?? ''
}

export type SessionRecord = { name: string | null; hostId: string | null }

// The name and the desktop app's id in a session's record file, or null when the
// record is another session's. The id is read here and not from the environment,
// because a `claude` started inside a desktop session inherits that session's id.
export function parseRecord(text: string, sessionId: string): SessionRecord | null {
  try {
    const record = JSON.parse(text) as { sessionId?: unknown; name?: unknown; hostSessionId?: unknown } | null
    if (record?.sessionId !== sessionId) return null
    return { name: oneLine(record.name) || null, hostId: parseHostId(record.hostSessionId) }
  } catch {
    return null
  }
}

// The counts at the head of the band; empty when nothing waits.
export function countLine(reviews: number, sessions: number): string {
  const parts: string[] = []
  if (reviews > 0) parts.push(`${reviews} waiting for review`)
  if (sessions > 0) parts.push(`${sessions} ${sessions === 1 ? 'session' : 'sessions'} waiting on you`)
  return parts.join(' · ')
}

// Brings the session up in the desktop app. The shell throws the output away, so an
// opener that stays running does not hold the call, and exits 127 when xdg-open is
// not installed.
export function openArgv(hostId: string): string[] {
  const link = `claude://code/continue?session=${hostId}`
  return ['sh', '-c', 'exec "$@" >/dev/null 2>&1', 'sh', 'xdg-open', link]
}

export function openFailure(exitCode: number): string {
  return exitCode === 127
    ? 'Could not open the session: install xdg-utils (sudo apt install xdg-utils).'
    : `Could not open the session: xdg-open exited with status ${exitCode}.`
}
