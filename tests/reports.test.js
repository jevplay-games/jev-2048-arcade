/** Reports API and model: scoped access, honest numbers, the per-turn Jev log and the evidence allowlist. Fixtures only; no provider is contacted. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fixture} from './http-fixture.js';
import {fakeResponse} from './provider-fixture.js';
import {handleApi} from '../server/app.js';
import {getLegalActions} from '../public/core/rules.js';
import {PROVIDER_ROUNDING, verifyBundle} from '../public/core/audit.js';
import {sha256} from '../public/core/crypto.js';
import {validateResponse} from '../server/jev.js';
import {applyFilters, decisionSections, explore, flagEvidence, overview, parseFilters, players, rate, safeVersion, scrub, streaks, trend, wilson} from '../public/report-core.js';
import {SPEC, buildEvidence, compactTurn, groupTurns, turnDetail} from '../public/report-model.js';
const answer = async (_url, options) => Response.json(fakeResponse(JSON.parse(options.body)));
const setup = async (t, extra = {}) => { const f = await fixture({TYPESAFE_API_KEY: 'fixture', FETCH: answer, TEST_MOVE_LIMIT: '4', ...extra}); t.after(() => f.DB.close()); return f; };
const get = async (f, path) => { const r = await f.call('/api/reports/' + path); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
let serial = 0;
async function play(f, {rounds = 4, difficulty = 'easy', mode = 'jev', ranked = false} = {}) {
  let m = (await f.call('/api/matches', 'POST', {difficulty, mode, ranked})).body.match; assert.ok(m);
  for (let i = 0; i < rounds; i++) {
    const r = await f.call(`/api/matches/${m.id}/step`, 'POST', {requestId: `report-request-${++serial}`, expectedRevision: m.state.revision, humanAction: getLegalActions(m.state.human)[0] ?? null});
    assert.equal(r.status, 200, JSON.stringify(r.body)); m = r.body.match;
  }
  return m;
}
const A = '223344556677889900', B = '998877665544332211';
async function signIn(f, id = A, name = 'Player A', context = null) {
  await f.DB.prepare('INSERT OR IGNORE INTO users(id,display_name,created_at,last_seen_at) VALUES(?,?,1,1)').bind(id, name).run();
  await f.DB.prepare('UPDATE sessions SET user_id=?,context_json=?').bind(id, context && JSON.stringify({...context, subject: id, expiresAt: Date.now() + 60000})).run();
}
async function stranger(f) {
  const res = await handleApi(new Request('http://localhost/api/me'), f.env), cookie = res.headers.get('set-cookie').split(';')[0];
  return async path => { const r = await handleApi(new Request('http://localhost' + path, {headers: {cookie}}), f.env); return {status: r.status, body: await r.json()}; };
}
const turnsOf = (f, id) => get(f, `matches/${id}/turns`);

test('my record counts only the caller’s matches, with denominators, and an empty history is an honest zero', async t => {
  const f = await setup(t), empty = await get(f, 'overview');
  assert.equal(empty.sample.matches, 0); assert.equal(empty.kpis[1].value, null, 'no win rate is claimed from nothing'); assert.equal(empty.trend.points.length, 0); assert.deepEqual(empty.decisions.turns, 0);
  const done = await play(f); await f.call('/api/matches', 'POST', {difficulty: 'hard', mode: 'local', ranked: false});
  const r = await get(f, 'overview'), result = {human: 'wins', jev: 'losses', draw: 'draws'}[done.state.winner];
  assert.equal(r.sample.matches, 2); assert.equal(r.outcomes.decided, 1); assert.equal(r.outcomes.unfinished, 1); assert.equal(r.outcomes[result], 1); assert.equal(r.kpis[1].value.n, 1);
  assert.equal(r.trend.points.length, 1); assert.deepEqual(r.sections[0].rows.map(x => x.group), ['easy', 'hard']);
  assert.equal((await get(f, 'overview?difficulty=easy')).sample.matches, 1); assert.equal((await get(f, 'overview?opponent=local')).sample.matches, 1); assert.equal((await get(f, 'overview?outcome=unfinished')).sample.matches, 1);
  const other = await stranger(f); assert.equal((await other('/api/reports/overview')).body.sample.matches, 0);
});
test('decision figures use Jev’s own moves, and forced moves are counted but never judged', async t => {
  const f = await setup(t), m = await play(f), log = await turnsOf(f, m.id), r = await get(f, 'overview');
  const jev = log.turns.filter(x => x.source === 'jev'), sources = r.decisions.sections.find(s => s.id === 'sources').rows, bands = r.decisions.sections.find(s => s.id === 'by-confidence').rows;
  assert.ok(jev.length); assert.equal(sources.find(x => x.group === 'Jev').n, jev.length); assert.equal(bands.reduce((n, x) => n + x.decisions, 0), jev.length); assert.equal(bands.at(-1).agree.n, jev.length);
  // The SQL sample and the event-by-event log must describe the same turns.
  const close = (a, b) => a === null ? assert.equal(b, null) : assert.ok(Math.abs(a - b) < 1e-9, `${a} ${b}`), avg = list => list.reduce((s, v) => s + v, 0) / list.length;
  close(bands.at(-1).gap, avg(jev.map(x => x.gap))); assert.equal(bands.at(-1).agree.k, jev.filter(x => x.agree).length);
  const phases = r.decisions.sections.find(s => s.id === 'by-phase').rows; for (const p of phases) assert.equal(p.decisions, jev.filter(x => x.phase === p.group).length);
  const forced = decisionSections([{status: 'committed', source: 'forced', agree: false, gap: 9, confidence: null, attempts: 0, errors: []}], SPEC);
  assert.equal(forced[0].rows[0].n, 1); assert.equal(forced[1].rows.length, 0, 'a forced move is never held against Jev');
});
test('the scoped totals and the turn log agree on ties, near-ties and gaps that need every digit', async t => {
  const f = await setup(t, {TEST_MOVE_LIMIT: '8'}), m = await play(f, {rounds: 8, mode: 'local'}), rows = (await f.DB.prepare("SELECT seq,event_json FROM events WHERE match_id=? AND type='round_committed' ORDER BY seq").bind(m.id).all()).results;
  // Fixed candidates, so the result cannot depend on which boards the seed dealt. Each value has more than 15 digits.
  const long = 2.9895833333333335, cases = [[long, long, true, 0], [long, long + Number.EPSILON * 2, true, 0], [long, long - 1, true, 0], [long, 3.2395833333333335, false, .25], [1 / 3 + 2.7, 1 / 3 + 2.7, true, 0], [.1 + .2, .1 + .2 + 1e-6, false, 1e-6], [-10, -10, true, 0], [long, null, true, 0]];
  for (const [i, [played, other]] of cases.entries()) {
    const e = JSON.parse(rows[i].event_json), c = (action, name, baselineUtility) => ({action, name, baselineUtility, features: {emptyCount: 10}, lookahead: {value: 0}, dimensions: {}, rubricUtility: .5, utility: .5, mergeGain: 0});
    Object.assign(e.data.decision, {source: 'jev', action: 1, confidence: .9, candidates: [c(1, 'RIGHT', played), c(3, 'LEFT', other)]}); await f.DB.prepare('UPDATE events SET event_json=? WHERE match_id=? AND seq=?').bind(JSON.stringify(e), m.id, rows[i].seq).run();
  }
  const {turns} = await turnsOf(f, m.id), band = (await get(f, 'overview')).decisions.sections.find(s => s.id === 'by-confidence').rows.at(-1);
  assert.deepEqual(turns.map(x => x.agree), cases.map(c => c[2])); for (const [i, x] of turns.entries()) assert.ok(Math.abs(x.gap - cases[i][3]) < 1e-9, `turn ${i + 1}`);
  assert.deepEqual(band.agree, {k: 6, n: 8}); assert.ok(Math.abs(band.gap - (.25 + 1e-6) / 8) < 1e-12);
});
test('no public response holds another player’s ID, plain or encoded', async t => {
  const f = await setup(t), ids = []; await signIn(f, A, 'Player A', {guildId: '711100411', channelId: '822200522'}); ids.push(A, (await play(f, {ranked: true})).id);
  await signIn(f, B, 'Player B', {guildId: '711100411', channelId: '822200522'}); const own = (await play(f, {ranked: true})).id, sessions = (await f.DB.prepare('SELECT id FROM sessions').bind().all()).results.map(s => s.id), seen = [];
  await f.DB.prepare("UPDATE results SET partition_key=replace(partition_key,'|4','|2048')").bind().run(); // the leaderboard lists full-length matches only
  for (const scope of ['world', 'server', 'channel']) { for (const view of ['overview', 'players', 'matches']) seen.push(await get(f, `${view}?scope=${scope}`)); const board = await f.call(`/api/leaderboards?difficulty=easy&scope=${scope}&limit=1`); assert.equal(board.status, 200); assert.ok(board.body.entries.length); seen.push(board.body); }
  const strings = v => typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
  for (const text of seen.flatMap(strings)) for (const form of [text, Buffer.from(text, 'base64').toString('latin1'), Buffer.from(text, 'hex').toString('latin1')]) for (const id of [...ids, ...sessions, B, '711100411', '822200522']) assert.ok(!form.includes(id), `a response holds ${id}`);
  const keys = v => v && typeof v === 'object' ? [...Object.keys(v), ...Object.values(v).flatMap(keys)] : []; assert.ok(!seen.flatMap(keys).some(k => /^(ref|player|user.*|cursor)$/i.test(k)), 'players are listed without any reference to filter by');
  assert.deepEqual([...new Set(seen.flatMap(s => s.rows ?? []).map(r => r.id).filter(Boolean))], [own], 'only the caller’s own match can be opened');
});
test('the turn log and evidence are private to the match owner', async t => {
  const f = await setup(t), m = await play(f), {turns} = await turnsOf(f, m.id), other = await stranger(f), key = turns[0].key;
  for (const path of ['turns', `turns/${key}`, `turns/${key}/evidence`]) {
    const r = await other(`/api/reports/matches/${m.id}/${path}`), missing = await other(`/api/reports/matches/${'0'.repeat(32)}/${path}`);
    assert.equal(r.status, 404); assert.equal(r.body.error, missing.body.error, 'a private match looks exactly like one that does not exist');
  }
  const anonymous = await handleApi(new Request(`http://localhost/api/reports/matches/${m.id}/turns`), f.env); assert.equal(anonymous.status, 401);
  assert.equal((await f.call(`/api/reports/matches/${m.id}/turns/${key + 1}`)).status, 404, 'a cursor inside a turn is not a turn'); assert.equal((await f.call('/api/reports/overview', 'POST', {})).status, 404);
});
test('community scopes hold verified ranked results only, name players and never identify their matches', async t => {
  const f = await setup(t); await signIn(f, A, 'Player A', {guildId: '711100411', channelId: '822200522'});
  await play(f, {ranked: true}); await play(f); // the unranked match must not appear
  const mine = await get(f, 'matches?scope=world'); assert.equal(mine.total, 1); assert.equal(mine.rows[0].own, true); assert.match(mine.rows[0].id, /^[a-f0-9]{32}$/);
  await signIn(f, B, 'Player B', {guildId: '711100411', channelId: '777123456'}); await play(f, {ranked: true});
  const world = await get(f, 'players?scope=world'); assert.deepEqual(world.rows.map(r => r.name).sort(), ['Player A', 'Player B']); assert.equal(world.rows.find(r => r.name === 'Player B').you, true); assert.equal(world.rows[0].detail.recent.length, 1);
  const rows = (await get(f, 'matches?scope=world')).rows; assert.equal(rows.length, 2); assert.equal(rows.find(r => r.name === 'Player A').id, undefined, 'another player’s match has no ID to open');
  assert.equal((await get(f, 'players?scope=server')).total, 2); assert.deepEqual((await get(f, 'players?scope=channel')).rows.map(r => r.name), ['Player B']); assert.equal((await get(f, 'overview?scope=channel')).sample.matches, 1);
  for (const view of ['overview', 'players', 'matches']) { const text = JSON.stringify(await get(f, `${view}?scope=world`)); for (const secret of [A, B, '711100411', '822200522', '777123456', 'guild', 'user_id', 'session', 'partition']) assert.ok(!text.includes(secret), `${view} leaks ${secret}`); }
  assert.equal((await get(f, 'matches?scope=world&opponent=local&ranked=unranked')).total, 2, 'filters cannot widen a community scope');
  assert.equal((await f.call(`/api/reports/matches/${mine.rows[0].id}/turns`)).status, 404, 'even with the ID, another player’s log stays closed');
});
test('server and channel need a live launch context, and bad filters are refused', async t => {
  const f = await setup(t);
  for (const scope of ['server', 'channel']) { const r = await f.call(`/api/reports/overview?scope=${scope}`); assert.equal(r.status, 403); assert.equal(r.body.code, 'context_required'); }
  await signIn(f, A, 'Player A', {guildId: '711100411', channelId: '822200522'}); assert.equal((await f.call('/api/reports/overview?scope=server')).status, 200);
  await f.DB.prepare("UPDATE sessions SET context_json=json_set(context_json,'$.expiresAt',1)").bind().run(); assert.equal((await f.call('/api/reports/overview?scope=server')).status, 403);
  for (const q of ['scope=guild', 'difficulty=__proto__', 'period=1d', 'offset=-1', 'offset=x', 'model=a%27b', 'sort=score', 'outcome=lost']) assert.equal((await f.call('/api/reports/matches?' + q)).status, 400, q);
  assert.equal((await f.call('/api/reports/players?scope=mine')).status, 400);
});
test('a Jev turn shows the position, ordered moves, questions, probabilities, proposal and timing', async t => {
  const f = await setup(t), m = await play(f, {difficulty: 'hard'}), {turns} = await turnsOf(f, m.id), row = turns.find(x => x.source === 'jev');
  const {turn} = await get(f, `matches/${m.id}/turns/${row.key}`);
  assert.equal(turns.length, 4); assert.deepEqual(turns.map(x => x.turn), [1, 2, 3, 4]); assert.equal(turn.position.cells.length, 16); assert.equal(turn.model, 'jev-1.13.0'); assert.ok(turn.versions.Rules);
  assert.deepEqual(turn.candidates.map(c => c.order), turn.candidates.map((_, i) => i + 1)); assert.equal(turn.candidates.filter(c => c.chosen).length, 1); assert.equal(turn.questions.length, turn.candidates.length * 3);
  const q = turn.questions[0]; assert.equal(q.criteria.length, 5); assert.equal(q.answer.probabilities.length, 5); assert.equal(q.answer.confidence, 1); assert.ok(turn.proposalMove.basis); assert.ok(turn.actualMove); assert.equal(typeof turn.override.applied, 'boolean');
  assert.equal(turn.attemptLog.length, 1); assert.equal(turn.attemptLog[0].httpStatus, 200); assert.ok(turn.timing[0].value >= 0); assert.deepEqual(turn.missing, []); assert.equal(turn.attribution.jev, true);
  assert.ok(turn.outcome.some(o => o.label === 'Match result' && /won|draw/.test(o.value)));
});
test('the dead-end penalty is reported as the game’s override, not as Jev’s choice', () => {
  const c = (action, name, rubricUtility, utility) => ({action, name, rubricUtility, utility, baselineUtility: utility, features: {}, lookahead: {}, dimensions: {}});
  const commit = {seq: 5, type: 'round_committed', data: {state: {round: 1, jev: {cells: Array(16).fill(1), score: 0}, human: {score: 0}}, details: {}, decision: {source: 'jev', action: 1, candidates: [c(1, 'RIGHT', .5, .5), c(0, 'UP', .9, .1)]}}};
  const d = turnDetail({key: 5, events: [commit], commit, before: null}, {});
  assert.equal(d.proposalMove.id, 'UP'); assert.equal(d.actualMove.id, 'RIGHT'); assert.equal(d.override.applied, true); assert.match(d.override.text, /penalty/); assert.ok(d.missing.includes('The position before the move'));
});
test('failed answers show as errors on a turn without a move, then as retries once it resolves', async t => {
  let bad = true; const f = await setup(t, {FETCH: async (u, o) => bad ? Response.json({error: 'secret-provider-text'}, {status: 401}) : answer(u, o)});
  const m = (await f.call('/api/matches', 'POST', {difficulty: 'easy', mode: 'jev', ranked: false})).body.match, body = {requestId: 'report-retry-1', expectedRevision: 0, humanAction: getLegalActions(m.state.human)[0]};
  assert.equal((await f.call(`/api/matches/${m.id}/step`, 'POST', body)).status, 503);
  const {turns: [open]} = await turnsOf(f, m.id); assert.equal(open.status, 'unresolved'); assert.deepEqual(open.errors, ['http_401']); assert.equal(open.flaggable, false);
  const detail = (await get(f, `matches/${m.id}/turns/${open.key}`)).turn; assert.equal(detail.attribution.jev, false); assert.ok(!JSON.stringify(detail).includes('secret-provider-text')); assert.ok(detail.candidates.length > 1, 'the moves on offer are still listed');
  assert.equal((await f.call(`/api/reports/matches/${m.id}/turns/${open.key}/evidence`)).status, 422);
  const errors = (await get(f, 'overview')).decisions.sections.find(s => s.id === 'errors'); assert.equal(errors.rows[0].group, 'HTTP 401 from Jev'); assert.deepEqual(errors.rows[0].share, {k: 1, n: 1});
  bad = false; assert.equal((await f.call(`/api/matches/${m.id}/step`, 'POST', body)).status, 200);
  const {turns: [done]} = await turnsOf(f, m.id); assert.equal(done.status, 'committed'); assert.equal(done.attempts, 2); assert.deepEqual(done.errors, ['http_401']); assert.equal((await get(f, `matches/${m.id}/turns/${done.key}`)).turn.retries, 1);
});
test('local, forced and finished turns are labeled and cannot be flagged', async t => {
  const f = await setup(t), m = await play(f, {mode: 'local'}), {turns} = await turnsOf(f, m.id);
  assert.ok(turns.every(x => !x.flaggable && x.source !== 'jev'));
  const r = await f.call(`/api/reports/matches/${m.id}/turns/${turns[0].key}/evidence`); assert.equal(r.status, 422); assert.equal(r.body.code, 'not_a_jev_decision');
  const {turn} = await get(f, `matches/${m.id}/turns/${turns[0].key}`); assert.match(turn.attribution.text, /not a Jev decision/); assert.equal(turn.proposalMove, null); assert.deepEqual(turn.questions, []); assert.deepEqual(turn.missing, []);
});
test('evidence is an allowlist: planted secrets, Discord details, other boards and future tiles never leave', async t => {
  const f = await setup(t, {TEST_MOVE_LIMIT: '50'}); await signIn(f, A, 'Player A', {guildId: '111111111111', channelId: '222222222222'});
  const m = await play(f, {rounds: 4, difficulty: 'hard', ranked: true}), {turns} = await turnsOf(f, m.id), row = turns.find(x => x.source === 'jev');
  // Hostile copies of every recorded event: unknown keys at each level, and secrets inside text fields the evidence does carry.
  const planted = {userId: A, displayName: 'PLANTED-NAME', guild_id: '111111111111', sessionToken: 'PLANTED-SESSION', authorization: 'Bearer PLANTED-BEARER', seed: 'PLANTED-SEED', futureSpawns: ['PLANTED-FUTURE'], raw: {provider: 'PLANTED-DUMP'}};
  const infect = (v, depth = 0) => Array.isArray(v) ? v.map(x => infect(x, depth + 1)) : v && typeof v === 'object' ? {...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, infect(x, depth + 1)])), ...planted} : v;
  for (const e of await f.DB.prepare('SELECT seq,type,event_json FROM events WHERE match_id=?').bind(m.id).all().then(r => r.results)) {
    const event = JSON.parse(e.event_json); if (e.type === 'match_started') continue;
    const data = infect(event.data);
    if (data.decision) { delete data.decision.candidates[0].dimensions.userId; data.decision.policyVersion = 'sk-PLANTED-KEY-1234567890'; data.decision.usage = {input_tokens: 'PLANTED-USAGE', output_tokens: 1}; }
    if (data.request) for (const q of Object.values(data.request.questions)) if (q?.instructions) q.instructions += ` Ask <@${A}> at planted@example.com or https://discord.com/channels/111111111111/222222222222 with Bearer PLANTED-BEARER`;
    await f.DB.prepare('UPDATE events SET event_json=? WHERE match_id=? AND seq=?').bind(JSON.stringify({...event, ...planted, type: event.type, data}), m.id, e.seq).run();
  }
  const {evidence} = await get(f, `matches/${m.id}/turns/${row.key}/evidence`), text = JSON.stringify(evidence), detail = JSON.stringify((await get(f, `matches/${m.id}/turns/${row.key}`)).turn);
  for (const [name, body] of [['evidence', text], ['turn log', detail]]) for (const secret of ['PLANTED', 'planted@', A, 'Player A', '111111111111', '222222222222', 'discord.com', 'session', 'csrf', 'seed"', 'spawnEvent', 'legend', 'monotonicMs', 'clockId']) assert.ok(!body.includes(secret), `${name} leaks ${secret}`);
  for (const secret of [m.id, m.commitment, 'human', 'spawn"', 'requestId']) assert.ok(!text.includes(secret), `evidence leaks ${secret}`);
  assert.equal(evidence.label, 'Jagged'); assert.equal(evidence.audience, 'TypeSafe'); assert.equal(evidence.report, null, 'the server never fills in a report'); assert.match(evidence.questions[0].instructions, /\[removed\]/); assert.equal(evidence.position.board.length, 16); assert.match(evidence.evidenceId, /^[a-f0-9]{16}$/); assert.match(evidence.decision.decidedAt, /T\d\d:\d\dZ$/);
  assert.deepEqual(Object.keys(evidence), ['format', 'label', 'audience', 'game', 'decision', 'position', 'legalCandidates', 'questions', 'scoring', 'result', 'timing', 'outcome', 'missing', 'privacy', 'reasoning', 'report', 'evidenceId']);
});
test('a flag needs a different legal move and a reason, and scrubs what the player types', async t => {
  const f = await setup(t), m = await play(f), {turns} = await turnsOf(f, m.id), row = turns.find(x => x.source === 'jev'), {evidence} = await get(f, `matches/${m.id}/turns/${row.key}/evidence`);
  const other = evidence.legalCandidates.find(c => c.id !== evidence.result.actualMove.id), reason = 'It keeps 1024 512 256 in order. Mail me@example.com or @some_user, ID 223344556677889900.';
  const done = flagEvidence(evidence, {expected: other.id, reason}); assert.equal(done.report.label, 'Jagged'); assert.equal(done.report.expectedMove.id, other.id); assert.match(done.report.reason, /1024 512 256/); assert.ok(!/me@|some_user|2233/.test(done.report.reason));
  assert.equal(evidence.report, null, 'the original is untouched'); assert.throws(() => flagEvidence(evidence, {expected: evidence.result.actualMove.id, reason}), /other than/); assert.throws(() => flagEvidence(evidence, {expected: 'SIDEWAYS', reason}), /legal move/); assert.throws(() => flagEvidence(evidence, {expected: other.id, reason: 'x@y.com'}), /few words/);
  assert.throws(() => flagEvidence({...evidence, decision: {chosenBy: 'forced'}}, {expected: other.id, reason}), /Only a decision Jev made/);
});
test('older journals stay readable: missing fields are named, not guessed', async () => {
  const bundle = JSON.parse(await readFile(new URL('../examples/mock-provider/audit.json', import.meta.url), 'utf8')), before = JSON.stringify(bundle), groups = groupTurns(bundle.events, bundle.manifest);
  assert.equal(groups.length, 4); assert.ok(groups.every(g => compactTurn(g).source));
  const strip = structuredClone(groups.find(g => g.commit.data.decision.source === 'jev')), d = strip.commit.data.decision; strip.events = [strip.commit]; strip.commit = strip.events[0];
  for (const c of d.candidates) { delete c.dimensions; delete c.rubricUtility; } delete d.confidence; delete d.usage; delete d.providerMs; delete strip.commit.data.timings; strip.commit.data.decision = d;
  const old = turnDetail(strip, {...bundle.manifest, build: undefined}); assert.equal(old.proposalMove, null); assert.equal(old.override, null); assert.equal(old.versions['App build'], null);
  for (const name of ['The questions Jev was asked', 'Jev’s confidence', 'Jev’s probabilities', 'Token usage', 'Jev’s answer time']) assert.ok(old.missing.includes(name), name);
  assert.deepEqual(buildEvidence(strip, bundle.manifest).questions, []); assert.equal(JSON.stringify(bundle), before, 'reading never changes the record');
  const baseline = JSON.parse(await readFile(new URL('../examples/baseline-smoke/0000-0-greedy/audit.json', import.meta.url), 'utf8')), scripted = groupTurns(baseline.events, baseline.manifest).map(compactTurn); assert.equal(scripted.length, 64); assert.ok(scripted.every(x => !x.flaggable));
});
test('long logs page without gaps or repeats', async t => {
  const f = await setup(t, {TEST_MOVE_LIMIT: '90'}), m = await play(f, {rounds: 70, mode: 'jev'}), seen = []; let after = 0, pages = 0;
  do { const page = await get(f, `matches/${m.id}/turns?after=${after}`); seen.push(...page.turns.map(x => x.turn)); after = page.nextAfter; pages++; } while (after !== null);
  assert.deepEqual(seen, Array.from({length: 70}, (_, i) => i + 1)); assert.ok(pages > 1); assert.equal((await get(f, 'overview')).decisions.turns, 70);
});
test('aggregation helpers keep denominators, order and gaps honest', () => {
  assert.equal(rate(0, 0), null); assert.equal(wilson(0, 0), null); const [low, high] = wilson(1, 1); assert.ok(low > .2 && low < .21 && high === 1);
  const day = 86400000, start = Date.UTC(2026, 10, 2), row = (i, outcome, extra = {}) => ({id: String(i), at: start + i * day, outcome, difficulty: 'easy', opponent: 'jev', opponentName: 'm', model: 'm', ranked: true, player: 'p', name: 'P', humanScore: i, margin: i - 2, ...extra});
  const rows = [row(0, 'win'), row(1, 'win'), row(2, 'unfinished'), row(3, 'win'), row(4, 'loss')]; assert.deepEqual(streaks(rows), {current: 0, best: 3});
  assert.equal(trend(rows, SPEC).unit, 'day'); assert.equal(trend([...rows, row(60, 'win')], SPEC).unit, 'week'); assert.equal(trend([...rows, row(60, 'win')], SPEC).points[0].label, '2026-11-02');
  const filters = parseFilters(new URLSearchParams('sort=closest&period=30d'), {difficulties: ['easy']}); assert.equal(explore(rows, filters, SPEC).rows[0].margin, 0); assert.equal(applyFilters(rows, filters, start + 33 * day).length, 2);
  assert.equal(players([...rows, row(5, 'win', {player: 'q', name: 'P'})], SPEC).total, 2, 'two players with one name stay two players'); assert.equal(overview(rows, filters, SPEC).kpis[1].value.n, 4);
  assert.equal(scrub('call +1 (513) 555-0100 now'), 'call [removed] now'); assert.equal(scrub('see www.x.test/a?b=c'), 'see [removed]'); assert.equal(safeVersion('jev-1.13.0'), 'jev-1.13.0'); assert.equal(safeVersion('2048-factorized-v1'), '2048-factorized-v1'); assert.equal(safeVersion('sk-live-abc'), null); assert.equal(safeVersion('Tim Smith'), null);
});
test('the audit accepts every answer rounded as Jev rounds it, still refuses anything else, and never changes who is ranked', async t => {
  // Distributions from a fixed sequence, each rounded to two decimals the way the provider does.
  let seed = 7; const next = () => (seed = seed * 48271 % 2147483647) / 2147483647, two = v => Math.round(v * 100) / 100;
  const answer = request => { const r = fakeResponse(request); for (const a of Object.values(r.answers)) { const raw = Array.from({length: 5}, () => next() + .05), sum = raw.reduce((x, y) => x + y), p = raw.map(v => v / sum); Object.assign(a, {score: two(p.reduce((s, v, i) => s + v * i, 0)), probabilities: Object.fromEntries(p.map((v, i) => [i, two(v)]))}); } return r; };
  const f = await setup(t, {TEST_MOVE_LIMIT: '12', FETCH: async (_u, o) => Response.json(answer(JSON.parse(o.body)))}); await signIn(f);
  let m = (await f.call('/api/matches', 'POST', {difficulty: 'jev', mode: 'jev', ranked: true})).body.match; const id = m.id;
  for (let i = 0; i < 12; i++) { const r = await f.call(`/api/matches/${id}/step`, 'POST', {requestId: `rounding-request-${i}`, expectedRevision: m.state.revision, humanAction: getLegalActions(m.state.human)[0] ?? null}); assert.equal(r.status, i < 11 ? 200 : 500, 'play accepts the answers; only settlement refuses them'); m = r.body.match; }
  const bundle = (await f.call(`/api/matches/${id}/bundle`)).body, audit = await f.call(`/api/matches/${id}/verify`); assert.equal(audit.status, 200, JSON.stringify(audit.body)); const report = audit.body;
  assert.ok(report.roundedAnswers > 0); assert.ok(report.nativeDecisions > 0); assert.equal(report.rounds, 12); assert.equal(report.rankedEligible, false); assert.equal((await verifyBundle(bundle, {requireComplete: true})).roundedAnswers, report.roundedAnswers);
  await assert.rejects(() => verifyBundle(bundle, {requireComplete: true, strictRounding: true}), /Inconsistent recorded probabilities/);
  const row = await f.DB.prepare('SELECT status,verified,ranked FROM matches WHERE id=?').bind(id).first(); assert.deepEqual({...row}, {status: 'complete', verified: 0, ranked: 1}); assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM results').bind().first()).n, 0, 'settlement is unchanged');
  // A correctly re-hashed journal whose numbers are off by more than rounding is still refused, by both checks.
  const forge = async change => { const b = structuredClone(bundle), hashes = new Map(); let prev = '0'.repeat(64);
    for (const e of b.events) { if (e.type === 'jev_response') { const old = await sha256(e.data.response); for (const a of Object.values(e.data.response.answers)) change(a); hashes.set(old, await sha256(e.data.response)); }
      if (e.type === 'round_committed' && e.data.decision.source === 'jev') { e.data.decision.responseHash = hashes.get(e.data.decision.responseHash); for (const c of e.data.decision.candidates) for (const a of Object.values(c.dimensions)) change(a); }
      e.prevHash = prev; delete e.hash; prev = e.hash = await sha256(e); } b.head = prev; return b; };
  assert.equal((await verifyBundle(await forge(() => {}))).ok, true, 'the forging helper itself is sound');
  for (const change of [a => { a.probabilities[0] = Math.min(1, a.probabilities[0] + .06); }, a => { a.probabilities = {0: 1, 1: 0, 2: 0, 3: 0, 4: 0}; }]) { const b = await forge(change); for (const strictRounding of [false, true]) await assert.rejects(() => verifyBundle(b, {strictRounding}), /Inconsistent recorded probabilities/); }
  // The audit and the live check agree on the bound itself.
  const request = {model: 'm', questions: {q: {type: 'score', criteria: ['a', 'b', 'c', 'd', 'e']}}}, legend = {0: 'a', 1: 'b', 2: 'c', 3: 'd', 4: 'e'}, live = (score, probabilities) => { try { validateResponse({model: 'm', answers: {q: {type: 'score', score, confidence: 1, legend, probabilities}}}, request); return true; } catch { return false; } };
  for (const off of [PROVIDER_ROUNDING.total - .001, PROVIDER_ROUNDING.total + .001]) assert.equal(live(0, {0: 1 - off, 1: 0, 2: 0, 3: 0, 4: 0}), off < PROVIDER_ROUNDING.total);
  for (const off of [PROVIDER_ROUNDING.mean - .001, PROVIDER_ROUNDING.mean + .001]) assert.equal(live(2 + off, {0: 0, 1: 0, 2: 1, 3: 0, 4: 0}), off < PROVIDER_ROUNDING.mean);
});
test('an ordinary finished match audits and settles exactly as before', async t => {
  const f = await setup(t); await signIn(f); const m = await play(f, {ranked: true}), bundle = (await f.call(`/api/matches/${m.id}/bundle`)).body, options = {requireComplete: true};
  assert.equal(m.verified, true); const report = await verifyBundle(bundle, options); assert.equal(report.roundedAnswers, 0); assert.equal(report.rankedEligible, true); assert.deepEqual(await verifyBundle(bundle, {...options, strictRounding: true}), report); assert.equal((await f.DB.prepare('SELECT COUNT(*) AS n FROM results').bind().first()).n, 1);
});
