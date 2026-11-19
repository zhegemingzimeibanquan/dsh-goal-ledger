// Objective-version + phase-aware scoring tests.
//
// The bug these guard: a goal edited mid-session was judged against the
// ORIGINAL wording forever, so every post-edit turn ranked as drifted. Real
// logs emit create / edit / pause / resume / complete (verified on this
// machine), and the reader used to handle only create and complete.
//
// Also guarded here: turn attribution across multiple goals in one session.
// The old reader attached every turn to the LAST goal, so an earlier completed
// goal got no turns at all and vanished from the ledger — with it, its failures
// vanished from clustering.
//
// Offline: synthetic events, and a fake embeddings endpoint built from two
// orthogonal topics so distances are exactly 0 or 1 and nothing is ambiguous.
//
// Run: node test/goal-versions.mjs
let failed = false
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failed = true
}

import { buildSession, applyGoalChange, activeVersionAt, isPausedAt, collectGoals } from '../src/session-reader.js'
import { scoreGoals, goalVersions } from '../src/distance.js'
import { LiveScorer } from '../src/correction.js'

const T = (base, min) => base + min * 60_000
const BASE = 1_792_800_000_000

const header = { type: 'session', id: 's1', cwd: 'C:/x', createdAt: BASE }
const gchange = (operation, objective, revision, phase, at, id = 'goal-1') => ({
  type: 'goal/change', time: at, data: { operation, goal: { id, objective, revision, phase } }
})
/** One turn: user ask + assistant prose + tool call, bracketed by start/end. */
function turn(at, n, replyText, toolFailures = 0) {
  const evs = [
    { type: 'turn/start', time: at, data: { turn: n } },
    { type: 'user/message', time: at + 1000, data: { content: [{ type: 'text', text: `用户第 ${n} 轮` }] } },
    { type: 'assistant/message', time: at + 2000, data: { message: { content: [{ type: 'text', text: replyText }] } } }
  ]
  for (let i = 0; i < toolFailures; i++) {
    const cid = `c${n}-${i}`
    evs.push({ type: 'tool/call', time: at + 3000, data: { callId: cid, name: 'pwsh' } })
    evs.push({ type: 'tool/result', time: at + 4000, data: { toolCallId: cid, error: { message: 'boom' } } })
  }
  evs.push({ type: 'turn/end', time: at + 5000, data: { turn: n } })
  return evs
}

// ---------------------------------------------------------------------------
// Case 1 — the edit case, which is the whole reason for this change.
// ---------------------------------------------------------------------------
{
  const events = [
    header,
    gchange('create', '把报表导出做完', 1, 'active', T(BASE, 0)),
    ...turn(T(BASE, 1), 1, '导出分页已实现'),
    ...turn(T(BASE, 2), 2, '导出筛选已实现'),
    gchange('edit', '只做后端接口，前端不做了', 5, 'active', T(BASE, 3)),
    // Post-edit work: matches the NEW wording only.
    ...turn(T(BASE, 4), 3, '后端接口和 SQL 已完成'),
    gchange('complete', '只做后端接口，前端不做了', 6, 'complete', T(BASE, 6))
  ]
  const built = buildSession(events)
  const [g] = built.goals
  check('edited goal keeps both wordings', g.versions.length === 2,
    `${g.versions.length}: ${g.versions.map(v => v.objective).join(' | ')}`)
  check('final objective is the edited one', g.objective === '只做后端接口，前端不做了')
  check('turn 1 belongs to version 0', g.turns[0].versionIndex === 0)
  check('post-edit turn belongs to version 1', g.turns[2].versionIndex === 1)
  check('all turns attributed', g.turns.length === 3)
  check('nothing excluded here', g.turns.every(t => !t.excluded))

  // An edit that does not change the text is a revision bump, not a new anchor.
  const same = buildSession([
    header,
    gchange('create', '目标 A', 1, 'active', T(BASE, 0)),
    gchange('edit', '目标 A', 2, 'active', T(BASE, 1))
  ])
  check('no-op edit does not fake a segment', same.goals[0].versions.length === 1,
    JSON.stringify(same.goals[0].versions.map(v => v.revision)))
}

// ---------------------------------------------------------------------------
// Case 2 — pause: the goal is not being served, so its turns cannot drift.
// ---------------------------------------------------------------------------
{
  const events = [
    header,
    gchange('create', '原始目标', 1, 'active', T(BASE, 0)),
    gchange('pause', '原始目标', 2, 'paused', T(BASE, 1)),
    // Work done while the goal is parked.
    ...turn(T(BASE, 2), 1, '顺手修了别的东西'),
    gchange('resume', '原始目标', 3, 'active', T(BASE, 3)),
    ...turn(T(BASE, 4), 2, '继续原始目标'),
    gchange('complete', '原始目标', 4, 'complete', T(BASE, 6)),
    // And after completion.
    ...turn(T(BASE, 7), 3, '收尾闲聊')
  ]
  const [g] = buildSession(events).goals
  check('paused turn excluded', g.turns[0].excluded === 'paused')
  check('resumed turn scored', g.turns[1].excluded === null)
  check('post-complete turn excluded', g.turns[2].excluded === 'post-complete')
  check('excluded turns still carry their failures', (() => {
    const withFail = buildSession([
      header,
      gchange('create', 'o', 1, 'active', T(BASE, 0)),
      gchange('pause', 'o', 2, 'paused', T(BASE, 1)),
      ...turn(T(BASE, 2), 1, 'x', 2),
      gchange('resume', 'o', 3, 'active', T(BASE, 5))
    ]).goals[0]
    return withFail.turns[0].failed === 2 && withFail.turns[0].excluded === 'paused'
  })())
  check('paused window closed on complete', (() => {
    const open = buildSession([
      header,
      gchange('create', 'o', 1, 'active', T(BASE, 0)),
      gchange('pause', 'o', 2, 'paused', T(BASE, 1)),
      gchange('complete', 'o', 3, 'complete', T(BASE, 2))
    ]).goals[0]
    return open.pauseWindows.every(w => w.to !== null)
  })())
}

// ---------------------------------------------------------------------------
// Case 3 — two goals in one session: the earlier one must not lose its turns.
// ---------------------------------------------------------------------------
{
  const events = [
    header,
    gchange('create', '第一个目标', 1, 'active', T(BASE, 0), 'goal-A'),
    ...turn(T(BASE, 1), 1, 'A 的工作', 3),
    ...turn(T(BASE, 2), 2, 'A 的工作 2'),
    gchange('complete', '第一个目标', 2, 'complete', T(BASE, 3), 'goal-A'),
    // Real logs give every create a distinct goal id (verified: two creates in
    // one session carried two different ids).
    gchange('create', '第二个目标', 1, 'active', T(BASE, 4), 'goal-B'),
    ...turn(T(BASE, 5), 3, 'B 的工作', 1)
  ]
  const built = buildSession(events)
  check('both goals returned', built.goals.length === 2, `${built.goals.length}`)
  check('first goal kept its turns', built.goals[0].turns.length === 2,
    `${built.goals[0].turns.length} (was 0 before: turns went to the last goal only)`)
  check('second goal kept its turns', built.goals[1].turns.length === 1)
  check('failures stay with the goal that had them',
    built.goals[0].turns.reduce((s, t) => s + t.failed, 0) === 3 &&
    built.goals[1].turns.reduce((s, t) => s + t.failed, 0) === 1)
  check('first goal marked completed', built.goals[0].completedAt !== null)
  check('second goal not completed', built.goals[1].completedAt === null)

  // Scored rows must carry the turn's GLOBAL identity, not its position within
  // this goal's array: the live fallback looks turns up by number, and each
  // goal's array restarts at 0. Position-as-identity silently finds nothing.
  check('turn identity is the global index',
    built.goals[0].turns.map(t => t.index).join(',') === '1,2' &&
    built.goals[1].turns.map(t => t.index).join(',') === '3',
    `${built.goals[0].turns.map(t => t.index)} / ${built.goals[1].turns.map(t => t.index)}`)

  // A `create` replayed for a goal already seen is a re-emission, not a second
  // goal: fold its objective as an edit rather than minting a phantom goal.
  const dup = buildSession([
    header,
    gchange('create', '目标', 1, 'active', T(BASE, 0), 'goal-A'),
    gchange('create', '目标（重放）', 2, 'active', T(BASE, 1), 'goal-A')
  ])
  check('duplicate create does not fork a goal', dup.goals.length === 1, `${dup.goals.length}`)
  check('duplicate create adopts the newer wording', dup.goals[0].objective === '目标（重放）')

  // Turns before ANY goal existed are attributed to the first goal but not
  // scored against it — work that predates an objective cannot drift from it.
  const pre = buildSession([
    header,
    ...turn(T(BASE, 0), 1, '开局闲聊'),
    gchange('create', 'o', 1, 'active', T(BASE, 3)),
    ...turn(T(BASE, 4), 2, 'o 的工作')
  ])
  check('pre-goal turn attributed but excluded', pre.goals[0].turns[0].excluded === 'pre-goal')
  check('post-goal turn scored', pre.goals[0].turns[1].excluded === null)

  // The turn that CREATES the goal starts before the create event but ENDS
  // after it — real logs: session-7481 turn 3 started 1792751868229 and the
  // goal was created 1792751880075, twelve seconds later, while the turn was
  // still running. Excluding by start time alone would drop the very work that
  // established the objective. `turn()` ends 5s after it starts, so a create at
  // +2s overlaps it and a create at +9s does not.
  const creator = buildSession([
    header,
    ...turn(BASE, 1, '先把导出方案定下来'),           // start BASE, end BASE+5000
    gchange('create', 'o', 1, 'active', BASE + 2000),
    ...turn(T(BASE, 2), 2, '按 o 实施')
  ])
  check('creating turn is scored, not excluded', creator.goals[0].turns[0].excluded === null,
    String(creator.goals[0].turns[0].excluded))
  check('creating turn anchors at version 0', creator.goals[0].turns[0].versionIndex === 0)

  const tooEarly = buildSession([
    header,
    ...turn(BASE, 1, '与目标无关的旧工作'),           // end BASE+5000
    gchange('create', 'o', 1, 'active', BASE + 9000), // no overlap at all
    ...turn(T(BASE, 2), 2, '按 o 实施')
  ])
  check('turn ending before the objective is still excluded',
    tooEarly.goals[0].turns[0].excluded === 'pre-goal')
}

// ---------------------------------------------------------------------------
// Case 4 — scoring: post-edit turns are compared to the NEW wording.
// ---------------------------------------------------------------------------
{
  // Two orthogonal topics, as the other wiring tests do: cosine distance is
  // then exactly 0 or 1, so a wrong anchor cannot hide inside a gray band.
  const vec = t => (/报表|导出|分页/.test(String(t)) ? [1, 0] : /后端|SQL|接口/.test(String(t)) ? [0, 1] : [0.5, 0.5])
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init?.body ?? '{}')
    return {
      ok: true, status: 200,
      json: async () => ({ data: (body.input ?? []).map((t, i) => ({ index: i, embedding: vec(t) })) })
    }
  }
  const events = [
    header,
    gchange('create', '把报表导出做完', 1, 'active', T(BASE, 0)),
    ...turn(T(BASE, 1), 1, '导出分页已完成'),
    gchange('edit', '只做后端接口', 5, 'active', T(BASE, 2)),
    ...turn(T(BASE, 3), 2, '后端接口和 SQL 已完成')
  ]
  const [g] = buildSession(events).goals
  const items = [{
    goalId: g.id, objective: g.objective, versions: g.versions, source: 'explicit',
    completed: false, createdAt: g.createdAt, completedAt: null, sessionId: 's1', cwd: 'C:/x',
    turnCount: g.turns.length, excludedTurns: 0, failedCalls: 0, totalCalls: 0, turns: g.turns
  }]
  const scored = await scoreGoals(items, { key: 'k' })
  const row = scored.items[0]
  check('both versions embedded', row.versions.length === 2)
  check('pre-edit turn scores 0 against its own wording', row.turns[0].distance === 0,
    String(row.turns[0].distance))
  check('post-edit turn scores 0 against the EDITED wording', row.turns[1].distance === 0,
    String(row.turns[1].distance))
  // The regression itself: against the original wording this turn is 1.0.
  check('scoring follows the edit, not the original', row.turns[1].objectiveVersion === 1)
  check('per-segment means reported separately',
    row.versions[0].meanDistance === 0 && row.versions[1].meanDistance === 0)
  check('goal flagged as edited', row.edited === true)
  check('links use the final wording', Array.isArray(scored.links))
  // Row identity is the turn's GLOBAL index. Case 4 numbers its turns 1 and 2,
  // so the rows must say 1 and 2 — not their array positions (0 and 1), which
  // is what the live cache lookup would fail to find.
  check('scored rows carry the global turn index',
    row.turns.map(t => t.turn).join(',') === '1,2', row.turns.map(t => t.turn).join(','))
  const withIndex = await scoreGoals([{
    goalId: 'gi', objective: '把报表导出做完', versions: [{ objective: '把报表导出做完', at: BASE }],
    source: 'explicit', completed: false, turns: [
      { index: 7, assistant: ['导出分页已完成'], started: BASE },
      { index: 9, assistant: ['导出筛选已完成'], started: BASE }
    ]
  }], { key: 'k' })
  check('explicit identity survives hand-built items',
    withIndex.items[0].turns.map(t => t.turn).join(',') === '7,9',
    withIndex.items[0].turns.map(t => t.turn).join(','))
  const noIndex = await scoreGoals([{
    goalId: 'gn', objective: '把报表导出做完', source: 'derived', completed: false,
    turns: [{ assistant: ['导出分页已完成'], started: BASE }]
  }], { key: 'k' })
  check('position used as a fallback when no index exists', noIndex.items[0].turns[0].turn === 0)

  // An item from before versions existed still scores (single implicit anchor).
  const legacy = await scoreGoals([{
    goalId: 'old', objective: '把报表导出做完', source: 'derived', completed: false,
    turns: [{ assistant: ['导出分页已完成'], tools: [], calls: 0, failed: 0, started: BASE }]
  }], { key: 'k' })
  check('legacy item without versions[] still scores', legacy.items[0].turns[0].distance === 0)
  check('goalVersions falls back to one version', goalVersions({ objective: 'x' }).length === 1)

  // Paused turns are excluded from the mean entirely.
  const pausedEvents = [
    header,
    gchange('create', '把报表导出做完', 1, 'active', T(BASE, 0)),
    ...turn(T(BASE, 1), 1, '导出分页已完成'),
    gchange('pause', '把报表导出做完', 2, 'paused', T(BASE, 2)),
    ...turn(T(BASE, 3), 2, '后端接口和 SQL 已完成'),
    gchange('resume', '把报表导出做完', 3, 'active', T(BASE, 4))
  ]
  const [pg] = buildSession(pausedEvents).goals
  const ps = await scoreGoals([{
    goalId: pg.id, objective: pg.objective, versions: pg.versions, source: 'explicit',
    completed: false, createdAt: pg.createdAt, completedAt: null, sessionId: 's1', cwd: 'C:/x',
    turnCount: pg.turns.length, excludedTurns: 1, failedCalls: 0, totalCalls: 0, turns: pg.turns
  }], { key: 'k' })
  check('paused turn has no distance', ps.items[0].turns[1].distance === null && ps.items[0].turns[1].scorable === false)
  check('paused turn marked excluded', ps.items[0].turns[1].excluded === 'paused')
  check('mean ignores the paused turn', ps.items[0].meanDistance === 0 && ps.items[0].scorableTurns === 1)
  check('unscored turns counted out loud', ps.items[0].excludedTurns === 1)
}

// ---------------------------------------------------------------------------
// Case 5 — live path: the same edit must move the live anchor too.
// ---------------------------------------------------------------------------
{
  const vec = t => (/报表|导出/.test(String(t)) ? [1, 0] : [0, 1])
  const embed = async texts => texts.map(vec)
  const sc = new LiveScorer({ embed })
  sc.setObjective('把报表导出做完')
  check('first anchor sticks', sc.objectiveText === '把报表导出做完')
  sc.setObjective('随便一条用户消息')
  check('a user message never re-anchors', sc.objectiveText === '把报表导出做完')

  await sc.observe({ type: 'goal/change', data: { operation: 'edit', goal: { objective: '只做后端接口' } } })
  check('an explicit edit re-anchors', sc.objectiveText === '只做后端接口')
  check('edit invalidates the cached vector', sc.objectiveVec === null && sc.objectivePromise === null)

  // Scoring after the edit must use the new anchor: turn text about the NEW
  // objective scores 0 now, and would have scored 1 against the old one.
  const d = await sc.scoreTurn(7, '后端接口')
  check('post-edit turn scored against new anchor', d === 0, String(d))

  // pause silences correction; complete does too; resume brings it back.
  const sc2 = new LiveScorer({ embed })
  sc2.setObjective('把报表导出做完')
  await sc2.observe({ type: 'goal/change', data: { operation: 'pause', goal: {} } })
  sc2.current = { turn: 1, texts: ['随便什么文字'] }
  const paused = await sc2.observe({ type: 'turn/end', data: { turn: 1 } })
  check('paused goal produces no live distance', paused === null && sc2.scores.get(1).scorable === false)

  const sc3 = new LiveScorer({ embed })
  sc3.setObjective('把报表导出做完')
  await sc3.observe({ type: 'goal/change', data: { operation: 'complete', goal: {} } })
  sc3.current = { turn: 1, texts: ['随便什么文字'] }
  check('completed goal produces no live distance',
    await sc3.observe({ type: 'turn/end', data: { turn: 1 } }) === null)

  // seed() replays goal/change, so attaching mid-session recovers the CURRENT
  // wording and the current phase, not the create-time one.
  const sc4 = new LiveScorer({ embed })
  sc4.seed([
    { type: 'goal/change', data: { operation: 'create', goal: { objective: '最初目标' } } },
    { type: 'goal/change', data: { operation: 'edit', goal: { objective: '改后目标' } } },
    { type: 'goal/change', data: { operation: 'pause', goal: { objective: '改后目标' } } }
  ])
  check('seed recovers the edited anchor', sc4.objectiveText === '改后目标', sc4.objectiveText)
  check('seed recovers paused state', sc4.paused === true && sc4.completed === false)
}

// ---------------------------------------------------------------------------
// Case 6 — helper semantics on their own, plus a real-log round trip.
// ---------------------------------------------------------------------------
{
  const goal = {
    versions: [
      { objective: 'a', revision: 1, at: 100 },
      { objective: 'b', revision: 5, at: 200 }
    ],
    pauseWindows: [{ from: 300, to: 400 }]
  }
  check('version 0 before the edit', activeVersionAt(goal, 150) === 0)
  check('version 1 after the edit', activeVersionAt(goal, 250) === 1)
  check('untimed falls back to version 0', activeVersionAt(goal, undefined) === 0)
  check('inside a paused window', isPausedAt(goal, 350) === true)
  check('outside it', isPausedAt(goal, 450) === false)
  check('open-ended window stays open', isPausedAt({ pauseWindows: [{ from: 1, to: null }] }, 9) === true)
  check('applyGoalChange tolerates a missing goal', (() => {
    const g = { versions: [{ objective: 'x', revision: 1, at: 0 }], pauseWindows: [] }
    applyGoalChange(g, 'resume', {}, 5) // no open window: no throw
    return true
  })())
}

{
  // Real logs: the collector must not lose an earlier goal of a two-goal
  // session, and edited goals must surface more than one version.
  const home = process.env.DSH_HOME || `${process.env.USERPROFILE}/.dsh`
  const collected = await collectGoals(`${home}/sessions`)
  const edited = collected.items.filter(g => (g.versions?.length ?? 0) > 1)
  const twoGoal = collected.items.filter(g => String(g.goalId).startsWith('goal-'))
  console.log(`\nreal logs: ${collected.items.length} goals, `
    + `${edited.length} edited (multi-version), ${twoGoal.length} explicit, `
    + `${collected.items.reduce((s, g) => s + (g.excludedTurns ?? 0), 0)} excluded turns`)

  // Attribution completeness: no goal may come back with zero turns while its
  // session had turns (that is how the earlier goal of a session used to vanish).
  const empty = collected.items.filter(g => !g.turns.length)
  check('no goal collected with empty turns', empty.length === 0, `${empty.length} empty`)
  const attributed = collected.items.reduce((s, g) => s + g.turnCount, 0)
  check('attribution preserved', attributed >= collected.items.length, `${attributed} turns across ${collected.items.length} goals`)

  // Every scored turn of every item references a version that exists.
  const bad = collected.items.filter(g => g.turns.some(t =>
    typeof t.versionIndex === 'number' && t.versionIndex >= (g.versions?.length ?? 1)))
  check('version indices in range', bad.length === 0)
  if (edited.length) {
    const [first] = edited
    check('edited goal has per-version timestamps',
      first.versions.every(v => typeof v.at === 'number' || v.at === null),
      JSON.stringify(first.versions.map(v => v.revision)))
  } else {
    console.log('SKIP  no edited goal present in these logs (shape still exercised by cases 1–4)')
  }
}

console.log(failed ? '\nFAILED' : '\nALL PASS')
process.exit(failed ? 1 : 0)
