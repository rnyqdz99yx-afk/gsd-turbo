// Harness tests of the mod shell: run locally with `claude plugin test mod` (never in CI; node --test skips .tsx).
import { expect, mock, test } from 'claude-code/testing'

const VIEW = {
  v: 1,
  at: '2026-01-01T11:00:00.000Z',
  supervisor: { running: true, pid: 4242, finished: false, halted: false, failingSince: null, updatedAt: '2026-01-01T10:59:40.000Z' },
  range: { from: '32', to: '34' },
  lanes: [{
    phase: '32', step: 'execute', done: [], notes: {}, status: 'running', reason: '', sessionId: '1a2b3c4d', mode: 'full',
    launchedAt: '2026-01-01T09:48:00.000Z', elapsedMs: 4320000, transcript: null, lastAt: '2026-01-01T10:59:58.000Z', quiet: false,
    agents: [{ agentId: 'a1', type: 'gsd-executor', description: 'Execute plan 07 of phase 32', plan: '32-07', task: '2', model: 'opus', worktreeBranch: null, state: 'running', action: { tool: 'Edit', detail: 'lib/x.mjs' }, startedAt: '2026-01-01T10:54:00.000Z', lastAt: '2026-01-01T10:59:50.000Z', elapsedMs: 360000, tokens: 166000, sessionId: 's', transcript: 't' }],
    push: { outcome: 'pushed', sha: 'a1b2c3d', at: '2026-01-01T10:50:00.000Z', ci: 'green' },
  }],
  questions: [{ id: 'q1', phase: '32', plan: '32-09', task: '3', kind: 'decision', header: 'Deploy', question: 'Deploy after green CI?', options: [{ label: 'Yes, by the gate' }, { label: 'Stop' }], allowOther: true, state: 'open', rev: 1 }],
  commits: [{ sha: 'a1b2c3d', subject: 'fix: lane record keeps the reason' }],
  ui: { lang: 'en', refreshSeconds: 3, utcOffsetMinutes: 0 },
}
const BIN = '/home/dev/.claude/turbo/bin/turbo-run.mjs'
const BAND = { plugin: 'turbo-view', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 3, bodyColumns: 100, scroll: { offset: 0, bodyRows: 3 }, view: {} } } as const
const PANE = { plugin: 'turbo-view', surface: 'terminal', component: 'Pane', requestId: 'turbo-view', props: { title: 'turbo', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as const

type Run = { exitCode: number; stdout: string; stderr: string }

const NODE = '/usr/bin/node'

// A session in /work: .planning/turbo/ exists unless turbo is false; views[i] answers the i-th view read; surfaces
// is what $.session.surfaces() reports (none: a background session nobody is attached to). PATH holds a relative
// entry and a directory without node before /usr/bin; the project itself has a node that must never run.
function stub(on, { turbo = true, views = [VIEW] as unknown[], answer = { exitCode: 0, stdout: 'answered q1 (pane)\n', stderr: '' } as Run, answerDelayMs = 0, surfaces = ['terminal'], binExists = true, pathVar = '.:relative/bin:/opt/none:/usr/bin', openFails = false, surfacesFail = 0, binChecks = Infinity, placed = [true] as boolean[], panes = [] as unknown[] } = {}) {
  const calls: string[][] = []
  const inits: { cwd?: string }[] = []
  const toasts: string[] = []
  const probed: string[] = []
  const opens: unknown[] = []
  let binLeft = binChecks
  let reads = 0
  const clock = mock.clock(on)
  mock.env(on, { CLAUDE_CONFIG_DIR: '/home/dev/.claude', PATH: pathVar })
  on('session.start', () => ({ cwd: '/work' }))
  on('session.cwd', () => ({ value: '/work' }))
  // a stub answers a failing call with { deny } (the call rejects in the mod)
  let surfacesLeft = surfacesFail
  on('session.surfaces', () => (surfacesLeft-- > 0 ? { deny: 'surfaces unavailable' } : { value: surfaces }))
  // the kit hands fs paths over absolute, in the platform's form (C:\work\.planning on Windows)
  on('fs.exists', (_$, e) => {
    probed.push(e.path)
    if (/[\\/]home[\\/]dev[\\/]\.claude[\\/]turbo[\\/]bin[\\/]turbo-run\.mjs$/.test(e.path)) return { value: binExists && binLeft-- > 0 }
    if (/[\\/]usr[\\/]bin[\\/]node$/.test(e.path) || /[\\/]work[\\/]node(\.exe)?$/.test(e.path) || /relative[\\/]bin[\\/]node$/.test(e.path)) return { value: true }
    return { value: turbo && /[\\/]work[\\/]\.planning([\\/]turbo)?$/.test(e.path) }
  })
  on('command.register', () => ({ value: undefined }))
  // placed[i] answers the i-th open: false is the host's "waits undrawn" (an open nobody asked for, under 144 columns)
  on('ui.open', (_$, e) => {
    opens.push(e)
    if (openFails) return { deny: 'no room for a pane' } as never
    const isPlaced = placed[Math.min(opens.length - 1, placed.length - 1)]
    return { value: isPlaced ? { isPlaced: true } : { isPlaced: false, reason: 'the terminal is 100 columns; a pane opened unasked needs 144' } } as never
  })
  on('ui.panes', () => ({ value: panes }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }) as never)
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['drawn by Claude Code'] }))
  on('process.run', async (_$, e) => {
    calls.push([...e.argv])
    inits.push({ ...e.init })
    if (e.argv[2] === 'answer') {
      if (answerDelayMs) await clock.sleep(answerDelayMs)
      return { value: answer }
    }
    const v = views[Math.min(reads++, views.length - 1)] as { deny?: string }
    // { deny } stands for a turbo-run that could not be started
    if (v && typeof v === 'object' && v.deny) return { deny: v.deny }
    return { value: typeof v === 'string' ? { exitCode: 1, stdout: '', stderr: v } : { exitCode: 0, stdout: JSON.stringify(v), stderr: '' } }
  })
  return { calls, toasts, clock, probed, inits, opens }
}

const start = ($, isInteractive = true) => $.session.start({ cwd: '/work', surface: isInteractive ? 'terminal' : null, isInteractive })

// The session as the owner meets it: started, then the band drawn once. The mod spawns nothing before a draw or a
// command (session.start may come before the folder is trusted).
async function begin($, clock) {
  await start($)
  const band = await $.ui.mount(BAND)
  await band.unmount()
  await clock.settle()
}

test('in a turbo project the band and the pane show the view, and an option button answers through turbo-run', async ($, on) => {
  const { calls, clock, inits } = stub(on)
  await begin($, clock)
  expect(calls[0]).toEqual([NODE, BIN, 'view', '--project', '/work', '--json', '--watchdog'])
  // turbo-run runs in its install directory: a node shim (Volta, asdf, mise) never reads the project's pin
  expect(inits[0].cwd).toMatch(/[\\/]home[\\/]dev[\\/]\.claude[\\/]turbo$/)
  const band = await $.ui.mount(BAND)
  // the band in words, in the verdict's colour (an answer waits: amber)
  const line = await band.find({ type: 'Text', text: 'turbo · phase 32: running plans · ❓ 1 question waits for you · CI ✓' })
  expect(line.props.color).toBe('warning')
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^Phase 32 — running plans · 1h 12m · needs your answer \(1\)$/ })).toBeDefined()
  // the question cannot hold the phase (none is stopped): it can be answered ahead, said in its card
  expect(await pane.find({ type: 'Text', text: 'you can answer ahead — the phase is not waiting' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /^Executor · plan 32-07, task 2 · editing lib\/x\.mjs · 6m$/ })).toBeDefined()
  // the question bold and wrapped in its card, each option's button carrying its number and text
  const ask = await pane.find({ type: 'Text', text: /^Deploy after green CI\? \(plan 32-09, task 3\)$/ })
  expect([ask.props.wrap, ask.props.bold]).toEqual(['wrap', true])
  expect((await pane.find({ key: 'q:32:q1:1:2' })).props.label).toBe('2. Stop')
  expect((await pane.find({ key: 'q:32:q1:1:other' })).props.label).toBe('Your own answer…')
  await pane.press({ key: 'q:32:q1:1:1' })
  await clock.settle()
  expect(calls.find((c) => c[2] === 'answer')).toEqual([NODE, BIN, 'answer', '--project', '/work', '32', 'q1', '--option', '1', '--by', 'pane', '--rev', '1'])
})

test('Other… opens a field whose text reaches turbo-run answer as one argument; an empty field sends nothing', async ($, on) => {
  const { calls, clock } = stub(on)
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: '   ' })
  expect(calls.some((c) => c[2] === 'answer')).toBe(false)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: '-x "y"; да 👍' })
  await clock.settle()
  expect(calls.find((c) => c[2] === 'answer')).toEqual([NODE, BIN, 'answer', '--project', '/work', '32', 'q1', '--by', 'pane', '--rev', '1', '--text', '-x "y"; да 👍'])
})

test('a double press sends one answer while the first is on its way', async ($, on) => {
  const { calls, clock } = stub(on, { answerDelayMs: 1000 })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:1' })
  await pane.press({ key: 'q:32:q1:1:2' })
  await clock.advance(1000)
  expect(calls.filter((c) => c[2] === 'answer')).toHaveLength(1)
})

// review of 2026-12-24: two lanes that each ask their first question both show a card ask-1
test('two phases with a card ask-1 each: a press on the second goes out while the first answer is on its way, and own words go to the card they were typed in', async ($, on) => {
  const ask = (phase: string) => ({ id: 'ask-1', phase, plan: null, task: null, kind: 'decision', header: '', question: `Phase ${phase}: which one?`, options: [{ label: 'Yes' }, { label: 'No' }], allowOther: true, state: 'open', rev: 1 })
  const { calls, clock } = stub(on, { views: [{ ...VIEW, questions: [ask('34'), ask('35')] }], answerDelayMs: 1000 })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:34:ask-1:1:1' })
  await pane.press({ key: 'q:35:ask-1:1:1' })
  await clock.advance(1000)
  const sent = () => calls.filter((c) => c[2] === 'answer').map((c) => [c[5], c[6], c.at(-1)])
  expect(calls.filter((c) => c[2] === 'answer').map((c) => [c[5], c[6], c[8]])).toEqual([['34', 'ask-1', '1'], ['35', 'ask-1', '1']])
  await pane.press({ key: 'q:35:ask-1:1:other' })
  expect(await pane.find({ key: 'q:34:ask-1:1:text' })).toBeUndefined()
  await pane.input({ key: 'q:35:ask-1:1:text', text: 'only signed-in people' })
  await clock.advance(1000)
  expect(sent().at(-1)).toEqual(['35', 'ask-1', 'only signed-in people'])
})

test('node runs from an absolute PATH directory: never a node in the project, never a relative PATH entry', async ($, on) => {
  const { calls, clock, probed } = stub(on)
  await begin($, clock)
  expect(calls[0][0]).toBe(NODE)
  expect(probed.some((p) => /[\\/]work[\\/]node(\.exe)?$/.test(p) || /relative[\\/]bin[\\/]node$/.test(p))).toBe(false)
})

test('without node in PATH the band says so and nothing runs', async ($, on) => {
  const { calls, clock } = stub(on, { pathVar: '.:/opt/none' })
  await begin($, clock)
  expect(calls).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: 'turbo · ⚠️ node not found in PATH' })).toBeDefined()
})

test('a missing turbo-run shows where it was looked for, and nothing is spawned', async ($, on) => {
  const { calls, clock } = stub(on, { binExists: false })
  await begin($, clock)
  expect(calls).toEqual([])
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: `turbo · ⚠️ turbo-run not found at ${BIN}` })).toBeDefined()
})

test('a failing turbo-run view shows one line in the band, keeps reading, and recovers', async ($, on) => {
  const { calls, clock } = stub(on, { views: ['invalid turbo config /work/.planning/turbo/config.json: Unexpected end of JSON input\n    at loadConfig (x.mjs:1:1)\n', VIEW] })
  await begin($, clock)
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: 'turbo · ⚠️ invalid turbo config /work/.planning/turbo/config.json: Unexpected end of JSON input' })).toBeDefined()
  await band.unmount()
  await clock.advance(15000)
  expect(calls.filter((c) => c[2] === 'view').length).toBeGreaterThan(1)
  const again = await $.ui.mount(BAND)
  expect(await again.find({ type: 'Text', text: /^turbo · phase 32: running plans/ })).toBeDefined()
})

test('a new question between two reads raises a toast', async ($, on) => {
  const q2 = { id: 'q2', phase: '32', plan: '32-10', task: '1', kind: 'verify', header: 'Check', question: 'Looks right?', options: [], allowOther: true, state: 'open' }
  const { toasts, clock } = stub(on, { views: [VIEW, { ...VIEW, questions: [...VIEW.questions, q2] }] })
  await begin($, clock)
  expect(toasts).toEqual([])
  await clock.advance(3000)
  expect(toasts).toEqual(['New question (phase 32): “Looks right?”'])
})

test('a lane the supervisor cleared between two reads toasts phase done once, and the next phase that arrives stopped toasts too', async ($, on) => {
  const next = { ...VIEW, lanes: [{ ...VIEW.lanes[0], phase: '33', status: 'needs-owner', reason: 'checkpoint 33-01', push: null }] }
  const { toasts, clock } = stub(on, { views: [VIEW, next] })
  await begin($, clock)
  await clock.advance(3000)
  expect(toasts).toEqual(['Phase 32 done', 'Phase 33 stopped — needs your answer: checkpoint 33-01'])
  await clock.advance(3000)
  expect(toasts).toHaveLength(2)
})

test('toasts remember lanes across reads: a red CI run toasted before its lane left is not toasted again when it comes back', async ($, on) => {
  const lane = { ...VIEW.lanes[0], push: { outcome: 'pushed', sha: 'b2c3d4e', at: '2026-01-01T10:50:00.000Z', ci: 'red' } }
  const sup = { ...VIEW.supervisor, pid: 5151 }
  const views = [{ ...VIEW, lanes: [lane] }, { ...VIEW, supervisor: sup, lanes: [{ ...lane, phase: '40', push: null }] }, { ...VIEW, supervisor: sup, lanes: [lane] }]
  const { toasts, clock } = stub(on, { views })
  await begin($, clock)
  await clock.advance(6000)
  expect(toasts).toEqual(['Phase 40 done'])
})

test('/turbo-view whose pane cannot open says why in a toast instead of failing', async ($, on) => {
  const { toasts, clock } = stub(on, { openFails: true })
  await begin($, clock)
  const answer = await $.command.run({ command: 'turbo-view', args: '' })
  await clock.settle()
  expect(answer).toEqual({})
  expect(toasts).toEqual(['turbo-view: pane not opened: $.ui.open: no room for a pane'])
})

const viewReads = (calls: string[][]) => calls.filter((c) => c[2] === 'view').length

test('surfaces that cannot be read still start the clock (as the foreground)', async ($, on) => {
  const { calls, clock } = stub(on, { surfacesFail: 1 })
  await begin($, clock)
  await clock.advance(3000)
  expect(viewReads(calls)).toBe(2)
})

test('outside a turbo project nothing runs, and /turbo-view says why', async ($, on) => {
  const { calls, clock } = stub(on, { turbo: false })
  await begin($, clock)
  await clock.advance(30000)
  expect(calls).toEqual([])
  const answer = await $.command.run({ command: 'turbo-view', args: '' })
  expect(answer.text).toBe('turbo-view: no .planning/turbo/ in this directory or above it')
})

test('a -p run starts nothing', async ($, on) => {
  const { calls, clock } = stub(on)
  await start($, false)
  const band = await $.ui.mount(BAND)
  await band.unmount()
  await clock.advance(30000)
  expect(calls).toEqual([])
})

test('session.start alone spawns nothing (it may come before the folder is trusted); the first band draw starts the reads', async ($, on) => {
  const { calls, clock, probed } = stub(on)
  await start($)
  await clock.advance(30000)
  expect([calls, probed]).toEqual([[], []])
  const band = await $.ui.mount(BAND)
  await band.unmount()
  await clock.settle()
  expect(calls[0][2]).toBe('view')
})

// Gap 1: claude --resume after a crash: no supervisor runs, the lane is still recorded; classic SessionStart (raised
// only in a trusted folder) reads the run and opens the pane by itself, with no band draw and no /turbo-view
test('a session that resumes in a terminal reads the run and opens the pane by itself (classic SessionStart)', async ($, on) => {
  const crashed = { ...VIEW, supervisor: { ...VIEW.supervisor, running: false, pid: null }, questions: [] }
  const { calls, clock, opens } = stub(on, { views: [crashed] })
  on('classic.SessionStart', () => ({}) as never)
  await start($)
  await $.classic.SessionStart({ source: 'resume' })
  await clock.settle()
  // (v0.10.0: beside the read, the session's model gets turbo's page, sessionBrief; which of the two starts first is nobody's concern)
  expect(calls.find((c) => c[2] === 'view')).toEqual([NODE, BIN, 'view', '--project', '/work', '--json', '--watchdog'])
  expect(calls.filter((c) => c[2] === 'brief')).toEqual([[NODE, BIN, 'brief', '--session-start', '--project', '/work']])
  expect(opens).toHaveLength(1)
})

test('/turbo-view starts the reads too', async ($, on) => {
  const { calls, clock } = stub(on)
  await start($)
  await $.command.run({ command: 'turbo-view', args: '' })
  await clock.settle()
  expect(calls[0][2]).toBe('view')
})

test('a session no surface is attached to reads every 15 s, not every 3 s', async ($, on) => {
  const { calls, clock } = stub(on, { surfaces: [] })
  await begin($, clock)
  await clock.advance(14000)
  expect(calls.filter((c) => c[2] === 'view')).toHaveLength(1)
  await clock.advance(1000)
  expect(calls.filter((c) => c[2] === 'view')).toHaveLength(2)
})

test('a session no surface is attached to (a background lane) opens no pane and shows no toasts', async ($, on) => {
  const q2 = { id: 'q2', phase: '32', plan: '32-10', task: '1', kind: 'verify', header: 'Check', question: 'Looks right?', options: [], allowOther: true, state: 'open' }
  const { calls, clock, toasts, opens } = stub(on, { surfaces: [], views: [VIEW, { ...VIEW, questions: [...VIEW.questions, q2] }] })
  await begin($, clock)
  await clock.advance(15000)
  expect(calls.filter((c) => c[2] === 'view')).toHaveLength(2)
  expect([toasts, opens]).toEqual([[], []])
})

test('a press after a failed read finds node again and answers', async ($, on) => {
  const { calls, clock } = stub(on, { views: [VIEW, { deny: 'spawn failed' }] })
  await begin($, clock)
  await clock.advance(3000)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:1' })
  await clock.settle()
  expect(calls.find((c) => c[2] === 'answer')?.slice(0, 3)).toEqual([NODE, BIN, 'answer'])
})

test('a press that cannot reach turbo-run says why in a toast, never silently', async ($, on) => {
  const { calls, clock, toasts } = stub(on, { views: [VIEW, { deny: 'spawn failed' }], binChecks: 2 })
  await begin($, clock)
  await clock.advance(3000)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:1' })
  await clock.settle()
  expect(calls.some((c) => c[2] === 'answer')).toBe(false)
  expect(toasts).toEqual([`Answer not sent: turbo-run not found at ${BIN}`])
})

test('what is typed into the Other… field survives the next read, which redraws the pane', async ($, on) => {
  const { clock } = stub(on)
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: 'полу', kind: 'change' })
  await clock.advance(3000)
  expect((await pane.find({ key: 'q:32:q1:1:text' })).props.value).toBe('полу')
})

test('an answer already given elsewhere (exit 3): the toast says what, where and when in words, and the field closes', async ($, on) => {
  const { toasts, clock } = stub(on, { answer: { exitCode: 3, stdout: 'already answered: Stop, telegram, 2026-01-01T10:58:00.000Z\n', stderr: '' } })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: 'go on' })
  await clock.settle()
  expect(toasts).toEqual(['Already answered (in Telegram, 10:58): “Stop”'])
  expect(await pane.find({ key: 'q:32:q1:1:text' })).toBeUndefined()
})

test('a question that changed since it was drawn (exit 4): the toast says so, the pane reads again at once, the field closes and keeps the text', async ($, on) => {
  const line = 'changed: question q1 changed since it was shown (now rev 2, shown rev 1); read it again and answer the new version'
  const { calls, toasts, clock } = stub(on, { answer: { exitCode: 4, stdout: `${line}\n`, stderr: '' } })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: 'go on' })
  await clock.settle()
  expect(toasts).toEqual(['The question changed — the pane now shows the new one; answer again'])
  expect(calls.filter((c) => c[2] === 'view')).toHaveLength(2)
  expect(await pane.find({ key: 'q:32:q1:1:text' })).toBeUndefined()
  await pane.press({ key: 'q:32:q1:1:other' })
  expect((await pane.find({ key: 'q:32:q1:1:text' })).props.value).toBe('go on')
})

test('a refused answer (exit 1): the toast says why in words, and the field stays open with the text to rephrase', async ($, on) => {
  const line = 'refused: the answer matches a secret pattern (GitHub token); say it without the value'
  const { toasts, clock } = stub(on, { answer: { exitCode: 1, stdout: `${line}\n`, stderr: '' } })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: 'token is abc' })
  await clock.settle()
  expect(toasts).toEqual(['Not recorded: the answer looks like it holds a secret — say it without'])
  expect((await pane.find({ key: 'q:32:q1:1:text' })).props.value).toBe('token is abc')
})

test('a recorded answer (exit 0): the toast names the option or the own words and the local time, never the question id or the channel', async ($, on) => {
  const { toasts, clock } = stub(on, { answer: { exitCode: 0, stdout: 'answered q1: Yes, by the gate, pane, 2026-01-01T10:58:00.000Z\n', stderr: '' } })
  await begin($, clock)
  const pane = await $.ui.mount(PANE)
  await pane.press({ key: 'q:32:q1:1:1' })
  await clock.settle()
  await pane.press({ key: 'q:32:q1:1:other' })
  await pane.input({ key: 'q:32:q1:1:text', text: 'go on, да 👍' })
  await clock.settle()
  expect(toasts).toHaveLength(2)
  expect(toasts[0]).toMatch(/^Answer recorded: “Yes, by the gate” · \d\d:\d\d$/)
  expect(toasts[1]).toMatch(/^Answer recorded: “go on, да 👍” · \d\d:\d\d$/)
})

test('in Russian the pane, the band and the toasts speak Russian', async ($, on) => {
  const ru = { ...VIEW, ui: { ...VIEW.ui, lang: 'ru' } }
  const { toasts, clock } = stub(on, { views: [ru], answer: { exitCode: 3, stdout: 'already answered: Стоп, telegram, 2026-01-01T10:58:00.000Z\n', stderr: '' } })
  await begin($, clock)
  const band = await $.ui.mount(BAND)
  expect(await band.find({ type: 'Text', text: 'turbo · фаза 32: выполняются планы · ❓ 1 вопрос ждёт вас · CI ✓' })).toBeDefined()
  const pane = await $.ui.mount(PANE)
  expect(await pane.find({ type: 'Text', text: /^Исполнитель · план 32-07, задача 2 · правит lib\/x\.mjs · 6 мин$/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Нужен ваш ответ (1):' })).toBeDefined()
  expect((await pane.find({ key: 'q:32:q1:1:other' })).props.label).toBe('Свой ответ…')
  await pane.press({ key: 'q:32:q1:1:2' })
  await clock.settle()
  expect(toasts).toEqual(['Уже отвечено (в Telegram, 10:58): «Стоп»'])
})

// whether the band ends with the hint
const hinted = async ($) => {
  const band = await $.ui.mount(BAND)
  const found = await band.findAll({ type: 'Text', text: /^turbo · .* · open the pane: \/turbo-view$/ })
  await band.unmount()
  return found.length > 0
}

test('w1: a pane the mod opens in a narrow terminal waits; the band says how to open it, and the next prompt of the owner opens it and goes on unchanged', async ($, on) => {
  const { clock, opens } = stub(on, { placed: [false, true] })
  await begin($, clock)
  expect(opens.length).toBe(1)
  // a background task's notification is no request of the owner's: nothing opens
  await $.prompt.submit({ text: 'task done', origin: { kind: 'task-notification' } } as never)
  expect(opens.length).toBe(1)
  expect(await hinted($)).toBe(true)
  const sent = await $.prompt.submit({ text: 'how is phase 32 going?', origin: { kind: 'composer' } } as never)
  await clock.settle()
  expect((sent as { text: string }).text).toBe('how is phase 32 going?')
  expect(opens.length).toBe(2)
  expect(await hinted($)).toBe(false)
  // once placed, later prompts open nothing
  await $.prompt.submit({ text: 'and now?', origin: { kind: 'composer' } } as never)
  expect(opens.length).toBe(2)
})

// w1: a pane the owner closed by hand (ui.close, origin person) is driven in plain Node: test/view-model.test.mjs

test('w1: the hint goes once the terminal widens and the host places the waiting pane', async ($, on) => {
  const { clock } = stub(on, { placed: [false], panes: [{ id: 'turbo-view', title: 'turbo', isShown: true, isFocused: false, isPlaced: true }] })
  await begin($, clock)
  expect(await hinted($)).toBe(true)
  await clock.advance(3000)
  expect(await hinted($)).toBe(false)
})

// review r1 M1: the host stamps a close's origin as an object, { kind }; a plugin's own $.ui.close is kind 'plugin',
// never the owner's, so the hint (and the next prompt's open) stay
test('a close the host stamps as a plugin close (origin { kind: "plugin" }) is not the owner closing the pane', {
  plugins: [{ name: 'closer', register: (on) => {
    on('session.start', async ($, e, next) => {
      await $.command.register({ name: 'shut', description: 'close the turbo pane' })
      return next(e)
    })
    on('command.run', { command: 'shut' }, async ($) => {
      await $.ui.close({ id: 'turbo-view' })
      return {}
    })
  } }],
}, async ($, on) => {
  const seen: unknown[] = []
  const { clock, opens } = stub(on, { placed: [false, true] })
  on('ui.close', (_$, e) => (seen.push(e.origin), { value: undefined }) as never)
  await begin($, clock)
  await $.command.run({ command: 'shut', args: '' })
  expect(seen).toEqual([{ kind: 'plugin' }])
  await $.prompt.submit({ text: 'hi', origin: { kind: 'composer' } } as never)
  expect(opens.length).toBe(2)
})
