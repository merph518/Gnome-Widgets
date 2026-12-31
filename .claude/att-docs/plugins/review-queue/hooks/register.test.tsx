import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { CLOSE_POLL_MS, GH_DELAY_MS, MERGE_DELAY_MS, REFRESH_MS, SWITCH_MS } from './register'

const START = Date.parse('2026-11-18T12:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE

type Answer = { exitCode: number; stdout?: string; stderr?: string } | 'reject' | 'timeout'

type Setup = {
  // What `gh pr list` answers, by repository name.
  repos?: Record<string, Answer>
  // What the consumers.json read answers.
  consumers?: Answer
  files?: Record<string, string>
  store?: Record<string, unknown>
  env?: Record<string, string>
  // What xdg-open exits with.
  openExit?: number
}

function pr(number: number, title: string, opened: number, checks: unknown[] = [], isDraft = false) {
  return {
    number,
    title,
    url: `https://github.com/merph518/x/pull/${number}`,
    createdAt: new Date(opened).toISOString(),
    isDraft,
    mergeable: 'MERGEABLE',
    statusCheckRollup: checks,
  }
}

const ok = (prs: unknown[]): Answer => ({ exitCode: 0, stdout: JSON.stringify(prs) })
const CONSUMERS: Answer = { exitCode: 0, stdout: JSON.stringify({ consumers: ['Laundry-Bot'] }) }

// Stands in for the engine beneath the plugin, and records the gh calls.
function engine(on: On, setup: Setup = {}) {
  const files: Record<string, string> = { ...setup.files }
  const stamps: Record<string, number> = {}
  const seen = {
    runs: [] as string[][],
    toasts: [] as string[],
    store: { ...setup.store } as Record<string, unknown>,
    lists: [] as string[],
  }
  // What a Bash call answers on stdout.
  const tool = { stdout: 'ran' }
  const repos: Record<string, Answer> = { 'Overmind-Mod': ok([]), ...setup.repos }
  let gate: Promise<void> | null = null
  mock.env(on, { HOME: '/home/me', ...setup.env })
  const clock = mock.clock(on, { now: START })
  on('store.get', (_, e) => ({ value: seen.store[e.key] }))
  on('store.set', (_, e) => {
    seen.store[e.key] = e.value
    return { value: undefined }
  })
  on('store.keys', () => ({ value: Object.keys(seen.store) }))
  on('store.delete', (_, e) => {
    delete seen.store[e.key]
    return { value: undefined }
  })
  // `root` holds a write of this session's entry until it settles.
  const session = { id: 'me', status: 'busy', root: Promise.resolve(), reads: 0 }
  on('session.id', () => ({ value: session.id }))
  on('session.root', async () => {
    session.reads += 1
    await session.root
    return { value: '/code/Overmind-Mod' }
  })
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: session.status } } }) as never)
  on('session.end', () => ({ sessionId: 'me' }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('fs.read', (_, e) => {
    const text = files[e.path]
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  on('fs.list', (_, e) => {
    seen.lists.push(e.path)
    const prefix = `${e.path}/`
    const isInside = (path: string) =>
      path.startsWith(prefix) && !path.slice(prefix.length).includes('/')
    const names = Object.keys(files).filter(isInside)
    if (names.length === 0) return { deny: 'ENOENT' }
    return {
      value: names.map(path => ({
        name: path.slice(prefix.length),
        kind: 'file',
        size: (files[path] ?? '').length,
        mtimeMs: stamps[path] ?? 0,
        isLink: false,
      })) as never,
    }
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(String((e as { text?: unknown }).text))
    return { value: undefined } as never
  })
  on('process.run', async (_, e) => {
    seen.runs.push([...e.argv])
    if (e.argv.includes('xdg-open')) {
      return { value: { exitCode: setup.openExit ?? 0, stdout: '', stderr: '' } as never }
    }
    if (gate !== null) await gate
    const answer = e.argv[1] === 'api' ? (setup.consumers ?? CONSUMERS) : repos[e.argv[4]?.split('/')[1] ?? '']
    if (answer === undefined) return { value: { exitCode: 0, stdout: '[]', stderr: '' } as never }
    if (answer === 'reject') return { deny: 'spawn gh ENOENT' }
    if (answer === 'timeout') return { deny: 'gh is still running after 20000 ms' }
    return { value: { exitCode: answer.exitCode, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' } as never }
  })
  // Each open question, by tool call id, waiting for the test to answer it.
  const questions: Record<string, { answer: () => void; fail: () => void }> = {}
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) =>
    new Promise((resolve, reject) => {
      questions[e.tool_use_id] = {
        answer: () => resolve({ result: { answers: {} } } as never),
        fail: () => reject(new Error('stopped')),
      }
    }) as never)
  on('tool.call', () => ({ result: { stdout: tool.stdout } }) as never)
  // What the engine draws when the plugin draws nothing of its own.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  return {
    seen,
    clock,
    session,
    questions,
    files,
    repos,
    tool,
    // Writes a file as catchup.py would, with a new change time.
    write(path: string, text: string) {
      files[path] = text
      stamps[path] = (stamps[path] ?? 0) + 1
    },
    hold() {
      let open = () => {}
      gate = new Promise<void>(resolve => {
        open = resolve
      })
      return () => {
        gate = null
        open()
      }
    },
  }
}

async function start($: Engine, clock: { settle: () => Promise<void> }) {
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await clock.settle()
}

const BAND = (surface: 'terminal' | 'desktop') =>
  ({
    plugin: 'review-queue',
    surface,
    component: 'AbovePrompt',
    requestId: 'band',
    props: { hasSurvey: false, bodyColumns: 100 },
  }) as never

async function band($: Engine, surface: 'terminal' | 'desktop' = 'terminal') {
  const ui = await $.ui.mount(BAND(surface))
  const found = await ui.find({ type: 'Text' })
  await ui.unmount()
  return found?.text ?? ''
}

const lists = (runs: string[][]) => runs.filter(argv => argv[1] === 'pr')

test('a labeled pull request shows in the band, and the list shows its link, CI state and age', async ($, on) => {
  const { clock } = engine(on, {
    repos: {
      'Laundry-Bot': ok([
        pr(12, 'fix: dryer slot', START - 3 * HOUR, [{ status: 'COMPLETED', conclusion: 'FAILURE' }]),
      ]),
      'Overmind-Mod': ok([pr(5, 'feat: band', START - 2 * 24 * HOUR, [{ status: 'IN_PROGRESS' }], true)]),
    },
  })
  await start($, clock)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(BAND(surface))
    expect((await ui.find({ type: 'Text' }))?.text).toMatch(/^2 waiting for review/)
    const links = await ui.findAll({ type: 'Link' })
    expect(links.map(link => (link.props as { href?: string }).href)).toEqual([
      'https://github.com/merph518/x/pull/5',
      'https://github.com/merph518/x/pull/12',
    ])
    expect((await ui.find({ type: 'Text', text: /running · mergeable · 2d · draft/ }))).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /failing · mergeable · 3h/ }))).toBeDefined()
    // Shown with no button pressed: every button is a row's Dismiss.
    const buttons = await ui.findAll({ type: 'Button' })
    const labels = buttons.map(button => (button.props as { label?: string }).label)
    expect(labels).toEqual(['Dismiss', 'Dismiss'])
    await ui.unmount()
  }
})

const merging = (number: number, mergeable: string, isDraft = false) =>
  ({ ...pr(number, `pr ${number}`, START - HOUR, [], isDraft), mergeable })

test('a row with conflicts says so and is red, link included; the other rows are not', async ($, on) => {
  const { clock } = engine(on, {
    repos: {
      'Overmind-Mod': ok([merging(1, 'MERGEABLE'), merging(2, 'CONFLICTING', true), merging(3, 'UNKNOWN')]),
    },
  })
  await start($, clock)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount(BAND(surface))
    const texts = await ui.findAll({ type: 'Text' })
    const red = texts.filter(text => (text.props as { color?: string }).color === 'red').map(text => text.text)
    // The row, then the link's own text inside it.
    expect(red).toHaveLength(2)
    expect(red[0]).toMatch(/Overmind-Mod#2 pr 2 · no checks · conflicts · 1h · draft $/)
    expect(red[1]).toBe('Overmind-Mod#2 pr 2')
    expect(await ui.find({ type: 'Text', text: /pr 1 · no checks · mergeable · 1h/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /pr 3 · no checks · merge unknown · 1h/ })).toBeDefined()
    const links = await ui.findAll({ type: 'Link' })
    expect(links.map(link => (link.props as { href?: string }).href)[1]).toBe('https://github.com/merph518/x/pull/2')
    await ui.unmount()
  }
})

test('an unknown merge state is read once more soon after, and not again until a refresh', async ($, on) => {
  const { seen, clock, repos } = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([merging(1, 'UNKNOWN')]) },
  })
  await start($, clock)
  expect(lists(seen.runs)).toHaveLength(1)
  await clock.advance(MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(2)
  await clock.advance(10 * MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(2)
  // The backstop refresh asks for its own second read.
  await clock.advance(REFRESH_MS - 11 * MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(3)
  repos['Overmind-Mod'] = ok([merging(1, 'CONFLICTING')])
  await clock.advance(MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(4)
  const ui = await $.ui.mount(BAND('terminal'))
  expect(await ui.find({ type: 'Text', text: /conflicts/ })).toBeDefined()
  await ui.unmount()
})

test('a known merge state, or a dismissed row with an unknown one, asks for no second read', async ($, on) => {
  const { seen, clock } = engine(on, {
    store: { repos: { list: [], at: START }, dismissed: ['Overmind-Mod#2'] },
    repos: { 'Overmind-Mod': ok([merging(1, 'MERGEABLE'), merging(2, 'UNKNOWN')]) },
  })
  await start($, clock)
  await clock.advance(MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(1)
})

test('hidden before the second read is due, gh is not run', async ($, on) => {
  const { seen, clock, write } = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([merging(1, 'UNKNOWN')]) },
  })
  await start($, clock)
  write('/home/me/.claude/mods/switches.json', '{"review-queue:hidden": true}')
  await clock.advance(MERGE_DELAY_MS)
  await clock.settle()
  expect(lists(seen.runs)).toHaveLength(1)
  expect(await band($)).toBe('engine')
})

test('with no labeled pull request there is no band', async ($, on) => {
  const { clock } = engine(on)
  await start($, clock)
  expect(await band($)).toBe('engine')
})

test('the watched repositories are this one and the ones consumers.json names', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($, clock)
  expect(lists(seen.runs).map(argv => argv[4])).toEqual(['merph518/Overmind-Mod', 'merph518/Laundry-Bot'])
  expect((seen.store['repos'] as { list: string[] }).list).toEqual(['Laundry-Bot'])
})

test('consumers.json is read again only after an hour', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($, clock)
  await clock.advance(REFRESH_MS)
  await clock.settle()
  expect(seen.runs.filter(argv => argv[1] === 'api')).toHaveLength(1)
  await clock.advance(HOUR)
  await clock.settle()
  expect(seen.runs.filter(argv => argv[1] === 'api')).toHaveLength(2)
})

test('when consumers.json cannot be read, the kept list is used, else this repository alone', async ($, on) => {
  const { seen, clock } = engine(on, {
    consumers: { exitCode: 1, stderr: 'HTTP 404' },
    store: { repos: { list: ['Gnome-Widgets'], at: START - 2 * HOUR } },
  })
  await start($, clock)
  expect(lists(seen.runs).map(argv => argv[4])).toEqual(['merph518/Overmind-Mod', 'merph518/Gnome-Widgets'])
})

test('with no kept list and no consumers.json, only this repository is read', async ($, on) => {
  const { seen, clock } = engine(on, { consumers: { exitCode: 1, stderr: 'HTTP 404' } })
  await start($, clock)
  expect(lists(seen.runs).map(argv => argv[4])).toEqual(['merph518/Overmind-Mod'])
})

test('gh signed out shows one quiet line that stays the same, with no toast', async ($, on) => {
  const { seen, clock } = engine(on, {
    consumers: { exitCode: 4, stderr: 'gh auth login' },
    repos: { 'Overmind-Mod': { exitCode: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' } },
  })
  await start($, clock)
  expect(await band($)).toMatch(/^Review queue: gh is signed out/)
  await clock.advance(2 * REFRESH_MS)
  await clock.settle()
  expect(await band($)).toMatch(/^Review queue: gh is signed out/)
  expect(seen.toasts).toEqual([])
  // One repository is tried per refresh: signed out holds for all of them.
  expect(lists(seen.runs)).toHaveLength(3)
})

test('gh missing shows one quiet line', async ($, on) => {
  const { clock } = engine(on, { consumers: 'reject', repos: { 'Overmind-Mod': 'reject' } })
  await start($, clock)
  expect(await band($)).toBe('Review queue: gh is not installed')
})

test('offline shows one quiet line', async ($, on) => {
  const offline: Answer = { exitCode: 1, stderr: 'error connecting to api.github.com' }
  const { clock } = engine(on, { consumers: offline, repos: { 'Overmind-Mod': offline } })
  await start($, clock)
  expect(await band($)).toBe('Review queue: GitHub cannot be reached')
})

test('one repository that cannot be read leaves the others shown, with a note', async ($, on) => {
  const { clock } = engine(on, {
    repos: {
      'Overmind-Mod': ok([pr(1, 'a', START - MINUTE)]),
      'Laundry-Bot': { exitCode: 1, stderr: 'GraphQL: Could not resolve to a Repository' },
    },
  })
  await start($, clock)
  expect(await band($)).toMatch(/^1 waiting for review · 1 repository could not be read/)
})

test('a good refresh replaces the failure line', async ($, on) => {
  const { clock, repos } = engine(on, {
    consumers: { exitCode: 1, stderr: 'error connecting' },
    repos: { 'Overmind-Mod': { exitCode: 1, stderr: 'error connecting to api.github.com' } },
  })
  await start($, clock)
  expect(await band($)).toMatch(/cannot be reached/)
  repos['Overmind-Mod'] = ok([pr(1, 'a', START)])
  await clock.advance(REFRESH_MS)
  await clock.settle()
  expect(await band($)).toMatch(/^1 waiting for review/)
})

test('a refresh asked for while one runs waits for it, then runs once', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  expect(lists(made.seen.runs)).toHaveLength(1)
  const release = made.hold()
  await made.clock.advance(REFRESH_MS)
  expect(lists(made.seen.runs)).toHaveLength(2)
  await $.tool.call({ tool: 'Bash', command: 'gh pr edit 3 --add-label x' } as never)
  await made.clock.advance(REFRESH_MS)
  // Still the one run held open: nothing overlaps it.
  expect(lists(made.seen.runs)).toHaveLength(2)
  release()
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(3)
})

test('a gh pr command refreshes a few seconds later without holding the call; other commands do not', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  const release = made.hold()
  await $.tool.call({ tool: 'Bash', command: 'ls -la' } as never)
  await made.clock.advance(5000)
  expect(lists(made.seen.runs)).toHaveLength(1)
  const result = await $.tool.call({ tool: 'Bash', command: 'gh pr edit 3 --add-label x' } as never)
  expect(result).toBeDefined()
  expect(lists(made.seen.runs)).toHaveLength(1)
  await made.clock.advance(3000)
  expect(lists(made.seen.runs)).toHaveLength(2)
  release()
  await made.clock.settle()
})

test('switched off, gh is not run and there is no band; switched on again, it refreshes', async ($, on) => {
  const SWITCHES = '/home/me/.claude/mods/switches.json'
  const made = engine(on, {
    files: { [SWITCHES]: '{"review-queue": false}' },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START)]) },
  })
  await start($, made.clock)
  await made.clock.advance(10 * MINUTE)
  await made.clock.settle()
  expect(made.seen.runs).toEqual([])
  expect(await band($)).toBe('engine')
  made.files[SWITCHES] = '{}'
  await made.clock.advance(15_000)
  await made.clock.settle()
  expect(await band($)).toMatch(/^1 waiting for review/)
})

test('hidden, there is no band', async ($, on) => {
  const { clock } = engine(on, {
    files: { '/home/me/.claude/mods/switches.json': '{"review-queue:hidden": true}' },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START)]) },
  })
  await start($, clock)
  expect(await band($)).toBe('engine')
})

test('more pull requests than the list holds are counted', async ($, on) => {
  const many = Array.from({ length: 11 }, (_, i) => pr(i + 1, `pr ${i + 1}`, START - (i + 1) * MINUTE))
  const { clock } = engine(on, { repos: { 'Overmind-Mod': ok(many) } })
  await start($, clock)
  const ui = await $.ui.mount(BAND('desktop'))
  expect(await ui.findAll({ type: 'Link' })).toHaveLength(8)
  expect((await ui.find({ type: 'Text', text: /and 3 more/ }))?.text).toBe('and 3 more')
  await ui.unmount()
})

test('with the question dialog up there is no band', async ($, on) => {
  const { clock } = engine(on, { repos: { 'Overmind-Mod': ok([pr(1, 'a', START)]) } })
  await start($, clock)
  const ui = await $.ui.mount({
    plugin: 'review-queue',
    surface: 'terminal',
    component: 'AbovePrompt',
    requestId: 'band',
    props: { hasSurvey: true, bodyColumns: 100 },
  } as never)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('a second session.start, as a reload runs, leaves one timer refreshing', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, clock)
  await start($, clock)
  const before = lists(seen.runs).length
  await clock.advance(REFRESH_MS)
  await clock.settle()
  expect(lists(seen.runs).length - before).toBe(1)
})

test('hidden then shown, the band waits for a fresh list', async ($, on) => {
  const SWITCHES = '/home/me/.claude/mods/switches.json'
  const made = engine(on, { repos: { 'Overmind-Mod': ok([pr(1, 'a', START)]) } })
  await start($, made.clock)
  expect(await band($)).toMatch(/^1 waiting/)
  made.files[SWITCHES] = '{"review-queue:hidden": true}'
  await made.clock.advance(15_000)
  await made.clock.settle()
  made.files[SWITCHES] = '{}'
  const release = made.hold()
  await made.clock.advance(15_000)
  // The refresh is still running: the list from before the band was hidden is gone.
  expect(await band($)).toBe('engine')
  release()
  await made.clock.settle()
  expect(await band($)).toMatch(/^1 waiting/)
})

test('one repository timing out does not stop the others being read', async ($, on) => {
  const { clock } = engine(on, {
    repos: { 'Overmind-Mod': 'timeout', 'Laundry-Bot': ok([pr(4, 'b', START - MINUTE)]) },
  })
  await start($, clock)
  expect(await band($)).toMatch(/^1 waiting for review · 1 repository could not be read/)
})

test('hidden while a refresh runs, its list is not kept', async ($, on) => {
  const SWITCHES = '/home/me/.claude/mods/switches.json'
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  const release = made.hold()
  made.repos['Overmind-Mod'] = ok([pr(1, 'a', START)])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await made.clock.advance(0)
  made.files[SWITCHES] = '{"review-queue:hidden": true}'
  await made.clock.advance(15_000)
  release()
  await made.clock.settle()
  made.files[SWITCHES] = '{}'
  const shown = made.hold()
  await made.clock.advance(15_000)
  // Shown again with the next refresh still running: nothing from before is drawn.
  expect(await band($)).toBe('engine')
  shown()
  await made.clock.settle()
  expect(lists(made.seen.runs).length).toBe(2)
  expect(await band($)).toMatch(/^1 waiting/)
})

const EVENTS = '/home/me/.cache/catchup/merph518__Overmind-Mod/events.jsonl'
const iso = (ms: number) => new Date(ms).toISOString()
const closeLine = (number: number, at: number) => {
  const run = `pr:${number}`
  const time = iso(at)
  const line = { event: 'pr', run, action: 'closed', state: 'merged', closed_at: time, at: time }
  return `${JSON.stringify(line)}\n`
}

async function rows($: Engine) {
  const ui = await $.ui.mount(BAND('desktop'))
  const links = await ui.findAll({ type: 'Link' })
  await ui.unmount()
  return links.map(link => (link.props as { label?: string }).label?.split(' ')[0])
}

test('a close catchup writes drops its row within one poll, with no gh call', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR), pr(2, 'b', START - HOUR)]) },
  })
  await start($, made.clock)
  expect(await rows($)).toEqual(['Overmind-Mod#1', 'Overmind-Mod#2'])
  const before = made.seen.runs.length
  made.write(EVENTS, '{"event": "run", "run": "9", "action": "completed"}\n')
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual(['Overmind-Mod#1', 'Overmind-Mod#2'])
  made.write(EVENTS, `${made.files[EVENTS]}${closeLine(2, START + 30_000)}`)
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual(['Overmind-Mod#1'])
  expect(await band($)).toMatch(/^1 waiting for review/)
  expect(made.seen.runs.length).toBe(before)
})

test('a close in the renamed events file still drops the row', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR), pr(2, 'b', START - HOUR)]) },
  })
  await start($, made.clock)
  const before = made.seen.runs.length
  made.write(EVENTS, '')
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual(['Overmind-Mod#1', 'Overmind-Mod#2'])
  made.write(`${EVENTS}.old`, closeLine(1, START + 10_000))
  made.write(EVENTS, closeLine(2, START + 11_000))
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual([])
  expect(await band($)).toBe('engine')
  expect(made.seen.runs.length).toBe(before)
})

test('a close from before the pull request was listed again is ignored', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    files: { [EVENTS]: closeLine(1, START - 2 * HOUR) },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - 3 * HOUR)]) },
  })
  await start($, made.clock)
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual(['Overmind-Mod#1'])
})

test('with no catchup folder, the backstop refresh still clears a merged row', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR)]) },
  })
  await start($, made.clock)
  await made.clock.advance(10 * CLOSE_POLL_MS)
  await made.clock.settle()
  expect(made.seen.lists.length).toBeGreaterThan(0)
  expect(lists(made.seen.runs)).toHaveLength(1)
  expect(await rows($)).toEqual(['Overmind-Mod#1'])
  made.repos['Overmind-Mod'] = ok([])
  await made.clock.advance(REFRESH_MS)
  await made.clock.settle()
  expect(await band($)).toBe('engine')
})

test('a refresh still listing a just-closed pull request keeps its row out', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR)]) },
  })
  await start($, made.clock)
  made.write(EVENTS, closeLine(1, START + 2000))
  await made.clock.advance(CLOSE_POLL_MS)
  await made.clock.settle()
  expect(await band($)).toBe('engine')
  await $.tool.call({ tool: 'Bash', command: 'gh pr view 1' } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
  expect(await band($)).toBe('engine')
})

test('a dismissed row leaves the band, is stored, and can be restored', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR), pr(2, 'b', START - HOUR)]) },
  })
  await start($, made.clock)
  const ui = await $.ui.mount(BAND('desktop'))
  await ui.press({ key: 'dismiss:Overmind-Mod#1' })
  await ui.press({ key: 'dismiss:Overmind-Mod#1' }).catch(() => undefined)
  await ui.unmount()
  expect(made.seen.store['dismissed']).toEqual(['Overmind-Mod#1'])
  expect(await band($)).toMatch(/^1 waiting for review · 1 dismissed/)
  expect(await rows($)).toEqual(['Overmind-Mod#2'])
  const shown = await $.ui.mount(BAND('desktop'))
  await shown.press({ key: 'dismissed' })
  const links = await shown.findAll({ type: 'Link' })
  const labels = links.map(link => (link.props as { label?: string }).label)
  expect(labels).toEqual(['Overmind-Mod#2 b', 'Overmind-Mod#1 a'])
  await shown.press({ key: 'restore:Overmind-Mod#1' })
  await shown.unmount()
  expect(made.seen.store['dismissed']).toEqual([])
  expect(await band($)).toMatch(/^2 waiting for review $/)
})

test('with every row dismissed, one quiet line keeps them reachable', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START }, dismissed: ['Overmind-Mod#1'] },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR)]) },
  })
  await start($, made.clock)
  expect(await band($)).toBe('1 dismissed ')
  expect(await rows($)).toEqual([])
})

test('a dismissal made in another chat shows within one poll, no gh call', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START - HOUR), pr(2, 'b', START - HOUR)]) },
  })
  await start($, made.clock)
  const before = made.seen.runs.length
  made.seen.store['dismissed'] = ['Overmind-Mod#2']
  await made.clock.advance(SWITCH_MS)
  await made.clock.settle()
  expect(await rows($)).toEqual(['Overmind-Mod#1'])
  expect(made.seen.runs.length).toBe(before)
})

test('a refresh without a dismissed row prunes it; an unread one keeps it', async ($, on) => {
  const made = engine(on, {
    store: {
      repos: { list: ['Laundry-Bot'], at: START },
      dismissed: ['Overmind-Mod#1', 'Laundry-Bot#4'],
    },
    repos: {
      'Overmind-Mod': ok([pr(1, 'a', START - HOUR)]),
      'Laundry-Bot': { exitCode: 1, stderr: 'GraphQL: Could not resolve to a Repository' },
    },
  })
  await start($, made.clock)
  expect(made.seen.store['dismissed']).toEqual(['Overmind-Mod#1', 'Laundry-Bot#4'])
  made.repos['Overmind-Mod'] = ok([])
  await made.clock.advance(REFRESH_MS)
  await made.clock.settle()
  expect(made.seen.store['dismissed']).toEqual(['Laundry-Bot#4'])
})

const LABELS_3 = 'repos/merph518/Overmind-Mod/issues/3/labels'
const LABEL_ADD = `gh api ${LABELS_3} -f "labels[]=Manual Review Needed"`

test('adding the review label through gh api refreshes soon and stamps', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  made.tool.stdout = '[{"name":"In Progress"}]'
  const other = LABEL_ADD.replace('Manual Review Needed', 'In Progress')
  await $.tool.call({ tool: 'Bash', command: other } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(1)
  made.tool.stdout = '[{"name":"Manual Review Needed"}]'
  await $.tool.call({ tool: 'Bash', command: LABEL_ADD } as never)
  await made.clock.advance(GH_DELAY_MS - 1)
  expect(lists(made.seen.runs)).toHaveLength(1)
  await made.clock.advance(1)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
  expect(made.seen.store['labeledAt']).toBe(START + 2 * GH_DELAY_MS)
  // Its own stamp does not call a second refresh here.
  await made.clock.advance(2 * SWITCH_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
})

test('removing the review label through gh api refreshes; a read does not', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  made.tool.stdout = '[{"name":"Manual Review Needed"}]'
  await $.tool.call({ tool: 'Bash', command: `gh api ${LABELS_3}` } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(1)
  made.tool.stdout = ''
  await $.tool.call({
    tool: 'Bash',
    command: `gh api -X DELETE ${LABELS_3}/Manual%20Review%20Needed`,
  } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
})

test('a stamp from another chat refreshes this one at its next poll, once', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': ok([]) },
  })
  await start($, made.clock)
  made.repos['Overmind-Mod'] = ok([pr(3, 'c', START)])
  made.seen.store['labeledAt'] = START + 1000
  await made.clock.advance(SWITCH_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
  expect(await band($)).toMatch(/^1 waiting for review/)
  await made.clock.advance(SWITCH_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
})

test('a dismissal in a repository that hit the list limit is kept', async ($, on) => {
  const full = Array.from({ length: 50 }, (_, i) => pr(i + 1, `pr ${i + 1}`, START - HOUR))
  const made = engine(on, {
    store: { repos: { list: [], at: START }, dismissed: ['Overmind-Mod#77'] },
    repos: { 'Overmind-Mod': ok(full) },
  })
  await start($, made.clock)
  expect(made.seen.store['dismissed']).toEqual(['Overmind-Mod#77'])
  made.repos['Overmind-Mod'] = ok(full.slice(0, 3))
  await made.clock.advance(REFRESH_MS)
  await made.clock.settle()
  expect(made.seen.store['dismissed']).toEqual([])
})

test('the backstop refresh runs every 15 minutes', () => {
  expect(REFRESH_MS).toBe(15 * MINUTE)
})

test('a gh pr read chained with a label add still stamps the store', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  made.tool.stdout = '[{"name":"Manual Review Needed"}]'
  await $.tool.call({ tool: 'Bash', command: `gh pr checks 3 && ${LABEL_ADD}` } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
  expect(made.seen.store['labeledAt']).toBe(START + GH_DELAY_MS)
})

test('a gh pr read refreshes this chat only; a gh pr change stamps the store', async ($, on) => {
  const made = engine(on, { store: { repos: { list: [], at: START } } })
  await start($, made.clock)
  await $.tool.call({ tool: 'Bash', command: 'gh pr checks 3' } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(2)
  expect(made.seen.store['labeledAt']).toBeUndefined()
  const edit = 'gh pr edit 3 --remove-label "Manual Review Needed"'
  await $.tool.call({ tool: 'Bash', command: edit } as never)
  await made.clock.advance(GH_DELAY_MS)
  await made.clock.settle()
  expect(lists(made.seen.runs)).toHaveLength(3)
  expect(made.seen.store['labeledAt']).toBe(START + 2 * GH_DELAY_MS)
})

test('a stamp that arrives while the list is not read yet still refreshes', async ($, on) => {
  const made = engine(on, {
    store: { repos: { list: [], at: START } },
    repos: { 'Overmind-Mod': { exitCode: 1, stderr: 'error connecting to api.github.com' } },
  })
  await start($, made.clock)
  made.repos['Overmind-Mod'] = ok([pr(3, 'c', START)])
  made.seen.store['labeledAt'] = START + 1000
  await made.clock.advance(SWITCH_MS)
  await made.clock.settle()
  expect(await band($)).toMatch(/^1 waiting for review/)
})

// Another session's entry in the shared store.
const waitingEntry = (change: Record<string, unknown> = {}) => ({
  name: 'Fix the dryer',
  folder: 'Laundry-Bot',
  hostId: 'local_abc-1',
  since: START - 5 * MINUTE,
  seenAt: START,
  ...change,
})

const NO_REPOS = { list: [], at: START }

async function texts($: Engine) {
  const ui = await $.ui.mount(BAND('desktop'))
  const found = (await ui.findAll({ type: 'Text' })).map(one => one.text)
  const buttons = (await ui.findAll({ type: 'Button' })).map(one => (one.props as { label?: string }).label)
  await ui.unmount()
  return { all: found.join('\n'), first: found[0] ?? '', buttons }
}

type Clock = { settle: () => Promise<void> }

async function ask($: Engine, clock: Clock, id = 'q1') {
  const call = $.tool.call({ tool: 'AskUserQuestion', tool_use_id: id, questions: [] } as never).catch(() => undefined)
  await clock.settle()
  return call
}

// Asks without waiting for the answer.
async function asked($: Engine, clock: Clock, id = 'q1') {
  const call = ask($, clock, id)
  await clock.settle()
  await clock.settle()
  return { call }
}

test('a session waiting on an answer is listed with its name, folder and wait, and Open', async ($, on) => {
  const { clock } = engine(on, { store: { repos: NO_REPOS, 'asking:other': waitingEntry() } })
  await start($, clock)
  const band = await texts($)
  expect(band.first).toMatch(/^1 session waiting on you/)
  expect(band.all).toMatch(/Fix the dryer · Laundry-Bot · 5m/)
  expect(band.buttons).toEqual(['Open'])
})

test('pull requests and sessions share one count line', async ($, on) => {
  const { clock } = engine(on, {
    repos: { 'Overmind-Mod': ok([pr(1, 'a', START), pr(2, 'b', START)]) },
    store: { repos: NO_REPOS, 'asking:a': waitingEntry(), 'asking:b': waitingEntry({ since: START - HOUR }) },
  })
  await start($, clock)
  const band = await texts($)
  expect(band.first.trim()).toBe('2 waiting for review · 2 sessions waiting on you')
  expect(band.buttons).toEqual(['Open', 'Open', 'Dismiss', 'Dismiss'])
  // Longest wait first.
  expect(band.all.indexOf('· 1h')).toBeLessThan(band.all.indexOf('· 5m'))
})

test('sessions are listed before the first refresh ends and while gh fails', async ($, on) => {
  const made = engine(on, {
    repos: { 'Overmind-Mod': { exitCode: 4, stderr: 'gh auth login' } },
    store: { repos: NO_REPOS, 'asking:other': waitingEntry() },
  })
  const release = made.hold()
  await start($, made.clock)
  expect((await texts($)).first).toMatch(/^1 session waiting on you/)
  release()
  await made.clock.settle()
  const band = await texts($)
  expect(band.all).toMatch(/Fix the dryer/)
  expect(band.all).toMatch(/signed out|gh auth login/)
})

test('an entry removed by its session leaves the band at the next poll', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS, 'asking:other': waitingEntry() } })
  await start($, clock)
  delete seen.store['asking:other']
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(await band($)).toBe('engine')
})

test('an entry no longer renewed is hidden, then deleted', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS, 'asking:other': waitingEntry() } })
  await start($, clock)
  await clock.advance(4 * SWITCH_MS)
  await clock.settle()
  expect(await band($)).toBe('engine')
  expect(seen.store['asking:other']).toBeDefined()
  await clock.advance(10 * MINUTE)
  await clock.settle()
  expect(seen.store['asking:other']).toBeUndefined()
})

test('the wait shown goes up as minutes pass', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS, 'asking:other': waitingEntry() } })
  await start($, clock)
  for (let i = 1; i <= 4; i += 1) {
    seen.store['asking:other'] = waitingEntry({ seenAt: START + i * SWITCH_MS })
    await clock.advance(SWITCH_MS)
  }
  await clock.settle()
  expect((await texts($)).all).toMatch(/· 6m/)
})

test('asking writes an entry with the session name, answering removes it, and it is not listed here', async ($, on) => {
  const { seen, clock, questions } = engine(on, {
    store: { repos: NO_REPOS },
    files: {
      '/home/me/.claude/sessions/1.json': JSON.stringify({ sessionId: 'other', name: 'Not this' }),
      '/home/me/.claude/sessions/2.json': JSON.stringify({ sessionId: 'me', name: 'Review panel', hostSessionId: 'local_me-1' }),
      '/home/me/.claude/sessions/2.abc.key': 'secret',
    },
  })
  await start($, clock)
  const { call } = await asked($, clock)
  expect(seen.store['asking:me']).toEqual({
    name: 'Review panel',
    folder: 'Overmind-Mod',
    hostId: 'local_me-1',
    since: START,
    seenAt: START,
  })
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect((seen.store['asking:me'] as { seenAt: number }).seenAt).toBe(START + SWITCH_MS)
  expect(await band($)).toBe('engine')
  questions['q1']?.answer()
  await call
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
})

test('a question that fails removes the entry; an app id only in the environment is not used', async ($, on) => {
  const { seen, clock, questions } = engine(on, {
    store: { repos: NO_REPOS },
    env: { CLAUDE_CODE_HOST_SESSION_ID: 'local_parent' },
    files: { '/home/me/.claude/sessions/1.json': JSON.stringify({ sessionId: 'me' }) },
  })
  await start($, clock)
  const { call } = await asked($, clock)
  expect(seen.store['asking:me']).toMatchObject({ name: 'Overmind-Mod', hostId: null })
  questions['q1']?.fail()
  await call
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
})

test('with two questions open, answering one keeps the entry', async ($, on) => {
  const { seen, clock, questions } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  const one = await asked($, clock, 'q1')
  const two = await asked($, clock, 'q2')
  questions['q1']?.answer()
  await one.call
  await clock.settle()
  expect(seen.store['asking:me']).toBeDefined()
  questions['q2']?.answer()
  await two.call
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
})

test('the end of the session removes the entry', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  await asked($, clock)
  expect(seen.store['asking:me']).toBeDefined()
  await $.session.end({ reason: 'clear', sessionId: 'me' } as never)
  expect(seen.store['asking:me']).toBeUndefined()
})

test('a session that ends while its answered entry is still being written leaves none', async ($, on) => {
  const { seen, clock, questions, session } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  let release = () => {}
  session.root = new Promise<void>(resolve => {
    release = resolve
  })
  const { call } = await asked($, clock)
  questions['q1']?.answer()
  await call
  const end = $.session.end({ reason: 'clear', sessionId: 'me' } as never)
  await clock.settle()
  release()
  await end
  session.id = 'next'
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
  expect(await band($)).toBe('engine')
})

test('a question asked while the session still reads as idle is listed', async ($, on) => {
  const { seen, clock, session } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  session.status = 'idle'
  await asked($, clock)
  expect(seen.store['asking:me']).toBeDefined()
  session.status = 'waiting'
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toMatchObject({ seenAt: START + SWITCH_MS })
})

test('an idle session drops a question whose end was never seen', async ($, on) => {
  const { seen, clock, session } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  await asked($, clock)
  session.status = 'idle'
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
})

test('hidden, a waiting session is not listed; shown again, it is, with its first time', async ($, on) => {
  const { seen, clock, files } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  await asked($, clock)
  files['/home/me/.claude/mods/switches.json'] = '{"review-queue:hidden": true}'
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
  files['/home/me/.claude/mods/switches.json'] = '{}'
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toMatchObject({ since: START, seenAt: START + 2 * SWITCH_MS })
})

test('a second session.start while a question is open keeps renewing the entry', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  await asked($, clock)
  await start($, clock)
  await clock.advance(SWITCH_MS)
  await clock.settle()
  expect(seen.store['asking:me']).toMatchObject({ since: START, seenAt: START + SWITCH_MS })
})

test('an answer while the entry is being renewed leaves no entry', async ($, on) => {
  const { seen, clock, questions, session } = engine(on, { store: { repos: NO_REPOS } })
  await start($, clock)
  const { call } = await asked($, clock)
  let release = () => {}
  session.root = new Promise<void>(resolve => {
    release = resolve
  })
  const before = session.reads
  await clock.advance(SWITCH_MS)
  expect(session.reads).toBe(before + 1)
  questions['q1']?.answer()
  await call
  release()
  await clock.settle()
  await clock.settle()
  expect(seen.store['asking:me']).toBeUndefined()
})

test('Open runs the link for that session, and says when it cannot', async ($, on) => {
  const { seen, clock } = engine(on, { store: { repos: NO_REPOS, 'asking:other': waitingEntry() }, openExit: 127 })
  await start($, clock)
  const ui = await $.ui.mount(BAND('desktop'))
  await ui.press({ key: 'open:asking:other' })
  await clock.settle()
  expect(seen.runs.at(-1)).toEqual([
    'sh',
    '-c',
    'exec "$@" >/dev/null 2>&1',
    'sh',
    'xdg-open',
    'claude://code/continue?session=local_abc-1',
  ])
  expect(seen.toasts.at(-1)).toMatch(/install xdg-utils/)
  await ui.unmount()
})

test('a session in a terminal has no Open, and more than the list holds are counted', async ($, on) => {
  const store: Record<string, unknown> = { repos: NO_REPOS }
  for (let i = 0; i < 9; i += 1) store[`asking:s${i}`] = waitingEntry({ hostId: null })
  const { clock } = engine(on, { store })
  await start($, clock)
  const band = await texts($)
  expect(band.first).toMatch(/^9 sessions waiting on you/)
  expect(band.all).toMatch(/in a terminal/)
  expect(band.all).toMatch(/and 1 more session$/m)
  expect(band.buttons).toEqual([])
})
