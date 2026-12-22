import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './http-fixture.js';
import {openPage} from './page-fixture.js';
import {fakeResponse} from './provider-fixture.js';
import {handleApi} from '../server/app.js';
import {getLegalActions} from '../public/core/rules.js';
const KEYS = ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'];
const setup = async (t, extra = {}) => { const f = await fixture({TEST_MOVE_LIMIT: '50', ...extra}); t.after(() => f.DB.close()); return f; };
const open = (f, options = {}) => openPage({serve: request => handleApi(request, f.env), origin: f.env.PUBLIC_ORIGIN, script: 'game.js', ...options});
const count = async (f, where = '1=1') => (await f.DB.prepare(`SELECT COUNT(*) AS n FROM matches WHERE ${where}`).bind().first()).n;
const playable = page => page.until(() => !page.$('new-game').disabled && page.text('round-label').startsWith('ROUND') && page.text('human-state').endsWith('moves'), 'a playable board');
const round = page => Number(/ROUND (\d+)/.exec(page.text('round-label'))[1]);
const legalKey = page => KEYS[getLegalActions(page.$('human-board').querySelectorAll('.tile').map(t => Number(t.dataset.e)))[0]];
async function firstMove(page) { const before = round(page); await page.key(legalKey(page)); await page.until(() => round(page) === before + 1 && !page.$('new-game').disabled, 'the key press to commit a round'); }

test('a clean guest opens the page and the first key press is a move: one unranked duel, no click, no dialog, no provider call', async t => {
  let provider = 0;
  const f = await setup(t, {TYPESAFE_API_KEY: 'fixture', FETCH: async (_url, options) => { provider++; return Response.json(fakeResponse(JSON.parse(options.body))); }});
  const page = await open(f); await playable(page);
  assert.equal(await count(f), 1); assert.equal(await count(f, 'ranked=1'), 0); assert.equal(provider, 0, 'opening the page does not call Jev');
  assert.equal(page.$('confirm-dialog').getAttribute('open'), null); assert.equal(page.text('opponent-label'), 'Jev');
  await firstMove(page); assert.ok(provider > 0); assert.equal(await count(f), 1);
});
test('without a Jev key the auto-started duel is labelled local practice, never Jev', async t => {
  const f = await setup(t), page = await open(f); await playable(page);
  assert.equal(page.text('opponent-label'), 'LOCAL HEURISTIC'); assert.match(page.text('eligibility'), /LOCAL PRACTICE/);
  await firstMove(page);
});
test('a reload resumes the same duel, and the keyboard plays it without a click first', async t => {
  const f = await setup(t), first = await open(f); await playable(first); await firstMove(first);
  const page = await open(f, {jar: first.jar, storage: first.storage}); await playable(page);
  assert.equal(round(page), 1); assert.equal(await count(f), 1); assert.equal(page.sent('POST', /matches/).length, 0, 'no second match and no resignation');
  await firstMove(page); assert.equal(round(page), 2);
});
test('coming back after the duel expired starts a fresh one instead of showing the dead board', async t => {
  const f = await setup(t), first = await open(f); await playable(first); await firstMove(first);
  await f.DB.prepare('UPDATE matches SET expires_at=?').bind(Date.now() - 1000).run();
  const page = await open(f, {jar: first.jar, storage: first.storage}); await playable(page);
  assert.equal(await count(f, "status='active'"), 1); assert.equal(await count(f, "status='expired'"), 1); assert.equal(await count(f, "status='resigned'"), 0);
  assert.equal(round(page), 0); await firstMove(page);
});
test('/api/me never offers an expired match as the one to resume', async t => {
  const f = await setup(t), m = (await f.call('/api/matches', 'POST', {difficulty: 'easy', mode: 'local', ranked: false})).body.match;
  assert.equal((await f.call('/api/me')).body.activeMatchId, m.id);
  await f.DB.prepare('UPDATE matches SET expires_at=?').bind(Date.now() - 1000).run();
  const me = (await f.call('/api/me')).body; assert.equal(me.activeMatchId, null); assert.equal(me.matches[0].status, 'expired');
});
const signIn = async (f, id = '223344556677889900') => {
  await f.DB.prepare("INSERT INTO users(id,display_name,created_at,last_seen_at) VALUES(?,'Player',1,1)").bind(id).run();
  await f.DB.prepare('UPDATE sessions SET user_id=?').bind(id).run();
};
const jev = {TYPESAFE_API_KEY: 'fixture', FETCH: async (_url, options) => Response.json(fakeResponse(JSON.parse(options.body)))};
test('a signed-in player gets an unranked duel on entry; New duel is the ranked choice and survives a reload', async t => {
  const f = await setup(t, jev); await signIn(f);
  const jar = {cookie: f.context().cookie}, page = await open(f, {jar}); await playable(page);
  assert.match(page.text('auth-button'), /Player/); assert.equal(page.text('eligibility'), 'Jev · PRACTICE · UNRANKED');
  assert.equal(page.sent('POST', /matches$/)[0].body.ranked, false); assert.equal(await count(f, 'ranked=1'), 0);
  assert.match(page.text('game-status'), /unranked. New duel starts a ranked one/); await firstMove(page);
  await page.$('new-game').click(); assert.equal(page.$('confirm-dialog').getAttribute('open'), '', 'a duel in progress is never dropped without asking');
  await page.$('confirm-new').click(); await page.until(() => page.text('eligibility') === 'RANKED · DISCORD' && !page.$('new-game').disabled, 'the ranked duel');
  assert.equal(await count(f, "ranked=1 AND status='active'"), 1); await firstMove(page);
  const again = await open(f, {jar, storage: page.storage}); await playable(again);
  assert.equal(again.text('eligibility'), 'RANKED · DISCORD'); assert.equal(round(again), 1); assert.equal(again.sent('POST', /matches/).length, 0); await firstMove(again);
});
test('a finished auto-started duel posts no score; a finished ranked one still does', async t => {
  const f = await setup(t, {...jev, TEST_MOVE_LIMIT: '2'}); await signIn(f);
  const results = async () => (await f.DB.prepare('SELECT COUNT(*) AS n FROM results').bind().first()).n;
  const page = await open(f, {jar: {cookie: f.context().cookie}}); await playable(page);
  await firstMove(page); await firstMove(page); assert.match(page.text('eligibility'), /VERIFIED · UNRANKED/); assert.equal(await results(), 0);
  await page.$('new-game').click(); await page.until(() => page.text('eligibility') === 'RANKED · DISCORD' && !page.$('new-game').disabled, 'the ranked duel');
  await firstMove(page); await firstMove(page); assert.match(page.text('eligibility'), /VERIFIED · RANKED/); assert.equal(await results(), 1);
});
test('retrying a failed start is still the automatic start, so it stays unranked', async t => {
  const f = await setup(t, jev); await signIn(f); let failing = true;
  const page = await open(f, {jar: {cookie: f.context().cookie}, serve: request => failing && request.method === 'POST' ? Response.json({error: 'Unavailable'}, {status: 503}) : handleApi(request, f.env)});
  await page.until(() => !page.$('error-banner').hidden && !page.$('new-game').disabled, 'the error state');
  failing = false; await page.$('new-game').click(); await playable(page); assert.equal(await count(f), 1); assert.equal(await count(f, 'ranked=1'), 0);
});
test('two tabs opening at once share one duel: the losing create names the winner', async t => {
  const f = await setup(t), create = () => f.call('/api/matches', 'POST', {difficulty: 'easy', mode: 'local', ranked: false});
  const results = await Promise.all([create(), create(), create()]), won = results.filter(r => r.status === 201), lost = results.filter(r => r.status === 409);
  assert.equal(won.length, 1); assert.equal(lost.length, 2); assert.equal(await count(f), 1);
  for (const r of lost) { assert.equal(r.body.code, 'active_match'); assert.equal(r.body.details?.matchId, won[0].body.match.id); }
});
const outage = f => { const state = {down: true}; return {state, serve: request => state.down ? Response.json({error: 'Unavailable'}, {status: 503}) : handleApi(request, f.env)}; };
test('a first visit while the service is down gets a playable board that never claims to be Jev, then New duel reaches the service', async t => {
  const f = await setup(t, {TYPESAFE_API_KEY: 'fixture'}), {state, serve} = outage(f), page = await open(f, {serve}); await playable(page);
  assert.equal(page.text('opponent-label'), 'LOCAL HEURISTIC'); assert.match(page.text('eligibility'), /PRACTICE · UNRANKED/);
  assert.match(page.text('error-banner'), /not responding.*not Jev/); assert.match(page.text('game-status'), /not Jev/);
  await firstMove(page); await firstMove(page); assert.equal(page.text('metric-source'), 'Local heuristic'); assert.match(page.text('game-status'), /not Jev/);
  assert.equal(page.sent('POST', /./).length, 0, 'practice sends nothing'); assert.equal(await count(f), 0);
  await page.$('new-game').click(); await playable(page); assert.equal(round(page), 0, 'still down: a new practice board');
  state.down = false; await page.$('new-game').click(); await page.until(() => page.text('opponent-label') === 'Jev' && !page.$('new-game').disabled, 'the real duel');
  assert.equal(round(page), 0); assert.equal(await count(f), 1); assert.equal(await count(f, 'ranked=1'), 0); assert.equal(page.$('error-banner').hidden, true);
  assert.equal(page.sent('POST', /control/).length, 0, 'the practice board is not resigned on the server');
});
test('a returning browser gets an error and a retry, not a practice board, and its saved duel is untouched', async t => {
  const f = await setup(t), first = await open(f); await playable(first); await firstMove(first);
  for (const storage of [first.storage, new Map([['lastMatch', 'from-an-older-release']])]) {
    const {state, serve} = outage(f), page = await open(f, {serve, jar: first.jar, storage});
    await page.until(() => !page.$('error-banner').hidden && !page.$('new-game').disabled, 'the error state');
    assert.match(page.text('game-status'), /New duel to try again/); assert.equal(page.text('eligibility'), 'READY TO PLAY');
    state.down = false; await page.$('new-game').click(); await playable(page);
    assert.equal(round(page), 1, 'the saved duel is back'); assert.equal(await count(f), 1); assert.equal(await count(f, "status='active'"), 1);
  }
});
test('browser practice plays to a finish on the server rules', async () => {
  const {startPractice, playPractice} = await import('../public/practice.js');
  let {match, events} = await startPractice('easy'); match.state.moveLimit = 40;
  while (match.status === 'active') {
    const human = match.state.human, action = human.status === 'playing' ? getLegalActions(human)[0] : null;
    const played = await playPractice(match, action); match = played.match; events.push(played.event);
  }
  assert.equal(match.state.status, 'complete'); assert.equal(events.length, match.state.round + 1); assert.equal(match.ranked, false);
  assert.ok(events.slice(1).every(e => e.data.decision.source !== 'jev' && e.data.decision.model === null));
});
test('if only the create fails, the page keeps the reason on screen and New duel starts the game', async t => {
  const f = await setup(t); let failing = true;
  const page = await open(f, {serve: request => failing && request.method === 'POST' ? Response.json({error: 'Usage limit reached.', code: 'rate_limit'}, {status: 429}) : handleApi(request, f.env)});
  await page.until(() => !page.$('error-banner').hidden && !page.$('new-game').disabled, 'the error state');
  assert.equal(page.text('error-banner'), 'Usage limit reached.'); assert.match(page.text('game-status'), /New duel to try again/);
  failing = false; await page.$('new-game').click(); await playable(page); await firstMove(page); assert.equal(await count(f), 1);
});
test('New duel cannot race the page while it is still starting', async t => {
  const f = await setup(t); let release; const gate = new Promise(r => { release = r; });
  const page = await open(f, {serve: async request => { await gate; return handleApi(request, f.env); }});
  assert.equal(page.$('new-game').disabled, true); await page.$('new-game').click();
  release(); await playable(page); assert.equal(await count(f), 1); assert.equal(page.$('error-banner').hidden, true);
});
test('a failed Discord sign-in still leaves a guest a playable game and says what failed', async t => {
  const f = await setup(t), page = await open(f, {search: '?frame_id=1&instance_id=2&platform=desktop'}); await playable(page);
  await page.until(() => !page.$('error-banner').hidden, 'the sign-in notice');
  assert.match(page.text('error-banner'), /Could not sign in through Discord/); await firstMove(page);
});
test('a Discord handshake that never answers holds the game for ten seconds at most, and a late answer changes nothing', async t => {
  t.mock.timers.enable({apis: ['setTimeout']}); let answer, authorized = 0, asked = false;
  globalThis.discordStub = () => ({ready: () => { asked = true; return new Promise(r => { answer = r; }); }, commands: {authorize: async () => { authorized++; return {code: 'late'}; }}});
  const f = await setup(t, {DISCORD_CLIENT_ID: '123456789012345678', DISCORD_CLIENT_SECRET: 'fixture'});
  const page = await open(f, {search: '?frame_id=1&instance_id=2&platform=desktop'});
  await page.until(() => asked, 'the handshake'); assert.equal(await count(f), 0);
  t.mock.timers.tick(10000); await playable(page); assert.match(page.text('error-banner'), /Discord did not respond/);
  await firstMove(page); answer(); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(authorized, 0); assert.equal(await count(f), 1); assert.equal(round(page), 1); await firstMove(page);
});
