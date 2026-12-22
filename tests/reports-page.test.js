/** The Reports view in the real page, against the real server code: switching, the running game, the Jev log and the evidence file. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './http-fixture.js';
import {openPage} from './page-fixture.js';
import {fakeResponse} from './provider-fixture.js';
import {handleApi} from '../server/app.js';
import {getLegalActions} from '../public/core/rules.js';
const KEYS = ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'], jev = {TYPESAFE_API_KEY: 'fixture', FETCH: async (_u, o) => Response.json(fakeResponse(JSON.parse(o.body)))};
const setup = async (t, extra = {}) => { const f = await fixture({TEST_MOVE_LIMIT: '50', ...extra}); t.after(() => f.DB.close()); return f; };
const open = (f, options = {}) => openPage({serve: request => handleApi(request, f.env), origin: f.env.PUBLIC_ORIGIN, script: 'game.js', ...options});
const round = page => Number(/ROUND (\d+)/.exec(page.text('round-label'))[1]);
const playable = page => page.until(() => !page.$('new-game').disabled && page.text('human-state').endsWith('moves'), 'a playable board');
const cells = (page, id = 'human-board') => page.$(id).querySelectorAll('.tile').map(t => Number(t.dataset.e));
async function move(page) { const before = round(page); await page.key(KEYS[getLegalActions(cells(page))[0]]); await page.until(() => round(page) === before + 1 && !page.$('new-game').disabled, 'a committed round'); }
const count = async (f, where = '1=1') => (await f.DB.prepare(`SELECT COUNT(*) AS n FROM matches WHERE ${where}`).bind().first()).n;
const tab = async (page, name, ready) => { await page.$(`report-tab-${name}`).click(); await page.until(ready, `the ${name} tab`); };
const button = (page, id, text) => page.$(id).querySelectorAll('button').find(b => b.textContent === text);

test('Reports is its own view: the board is hidden, the duel is untouched, and Play is ready for the next key', async t => {
  const f = await setup(t, jev), page = await open(f); await playable(page); await move(page); const before = cells(page), posts = page.sent('POST', /./).length;
  assert.equal(page.$('main').hidden, false); assert.equal(page.$('reports').hidden, true); assert.equal(page.$('main').contains(page.$('human-board')), true); assert.equal(page.$('reports').contains(page.$('human-board')), false);
  await page.$('view-tab-reports').click(); await page.until(() => /Win rate/.test(page.text('record-panel')), 'my record');
  assert.equal(page.$('main').hidden, true); assert.equal(page.$('reports').hidden, false); assert.equal(page.$('view-tab-reports').getAttribute('aria-selected'), 'true'); assert.equal(page.document.querySelector('.jv-skip').getAttribute('href'), '#reports'); assert.equal(page.urls.at(-1), '#reports/record');
  assert.match(page.text('record-panel'), /No data/); assert.match(page.text('record-panel'), /1 unfinished/);
  for (const key of KEYS) await page.key(key); await new Promise(r => setTimeout(r, 50)); assert.equal(round(page), 1, 'arrow keys in Reports never play a move');
  await page.$('view-tab-play').click(); assert.deepEqual(cells(page), before); assert.equal(round(page), 1); assert.equal(page.document.activeElement.id, 'play-region'); assert.equal(page.sent('POST', /./).length, posts, 'looking at reports changes nothing on the server');
  await move(page); assert.equal(await count(f), 1); assert.equal(await count(f, "status='active'"), 1);
});
test('the view tabs work with the arrow keys and Back, and a link to Reports still starts the game underneath', async t => {
  const f = await setup(t), page = await open(f, {hash: '#reports/log'}); await page.until(() => /Nothing|No opponent turns yet/.test(page.text('log-panel')), 'the log');
  assert.equal(page.$('main').hidden, true); assert.equal(await count(f), 1, 'the guest duel started without a click'); assert.equal(page.$('report-tab-log').getAttribute('aria-selected'), 'true');
  page.$('view-tab-reports').focus(); await page.key('ArrowLeft'); assert.equal(page.$('main').hidden, false); assert.equal(page.document.activeElement.id, 'view-tab-play'); assert.equal(page.$('view-tab-reports').getAttribute('tabindex'), '-1');
  globalThis.location.hash = '#reports/matches'; for (const handler of page.windowListeners.popstate) handler(); await page.until(() => /Opponent/.test(page.text('matches-panel')), 'matches'); assert.equal(page.$('reports').hidden, false);
  assert.equal(globalThis.location.hash, '#reports/matches');
});
test('a decision can be inspected, flagged, reviewed and saved, and nothing is sent', async t => {
  const f = await setup(t, jev), page = await open(f); await playable(page); for (let i = 0; i < 3; i++) await move(page);
  let saved = null; const make = URL.createObjectURL; URL.createObjectURL = blob => { saved = blob; return 'blob:fixture'; }; t.after(() => { URL.createObjectURL = make; });
  await page.$('view-tab-reports').click(); await tab(page, 'log', () => page.$('log-panel').querySelectorAll('[data-turn]').length === 3);
  const posts = page.sent('POST', /./).length; await page.$('log-panel').querySelectorAll('[data-turn]')[0].click(); await page.until(() => page.$('flag-build'), 'the turn');
  const detail = page.text('turn-detail'); for (const part of ['Turn 1', 'What Jev favored', 'Legal moves, in fixed order', 'Questions and answers', 'Requests to Jev', 'jev-1.13.0', '100% confidence', 'Not finished']) assert.ok(detail.includes(part), part); assert.doesNotMatch(detail, /undefined|NaN|\[object/);
  await page.$('flag-build').click(); assert.match(page.text('flag-status'), /Choose a legal move/); assert.equal(page.$('flag-download'), null);
  page.$('flag-move').value = page.$('flag-move').options[1].getAttribute('value'); page.$('flag-reason').value = 'It keeps the big tiles together. Ask me@example.com'; await page.$('flag-build').click();
  assert.equal(saved, null, 'the file is shown before it can be saved'); assert.match(page.text('flag-review'), /Check the file/); assert.match(page.text('flag-review'), /replaced with \[removed\]/);
  await page.$('flag-download').click(); const file = JSON.parse(await saved.text()); assert.equal(file.label, 'Jagged'); assert.equal(file.decision.chosenBy, 'jev'); assert.ok(file.report.expectedMove.id); assert.ok(!JSON.stringify(file).includes('me@')); assert.match(page.text('flag-status'), /Nothing was sent/);
  assert.equal(page.sent('POST', /./).length, posts, 'no request carries the flag or the reason'); assert.ok(!page.requests.some(r => JSON.stringify(r).includes('big tiles')));
  await tab(page, 'log', () => page.$('log-panel').querySelectorAll('td').some(c => c.textContent === 'Flagged')); await page.$('log-panel').querySelectorAll('[data-turn]')[0].click(); await page.until(() => page.$('flag-reason')?.value.includes('big tiles'), 'the saved flag');
});
test('local practice turns say who chose them and offer no report', async t => {
  const f = await setup(t), page = await open(f); await playable(page); await move(page); await page.$('view-tab-reports').click(); await tab(page, 'log', () => page.$('log-panel').querySelectorAll('[data-turn]').length === 1);
  assert.match(page.text('log-panel'), /Local heuristic|Forced move/); assert.match(page.text('log-panel'), /0 decided by Jev/); await page.$('log-panel').querySelectorAll('[data-turn]')[0].click(); await page.until(() => /cannot be reported as a Jev decision/.test(page.text('turn-detail')), 'the explanation'); assert.equal(page.$('flag-build'), null);
});
test('opening an older match in Reports leaves the running duel on the board', async t => {
  const f = await setup(t, jev), page = await open(f); await playable(page); await move(page); await page.$('new-game').click(); await page.$('confirm-new').click(); await page.until(() => round(page) === 0 && !page.$('new-game').disabled, 'the second duel');
  const live = cells(page); await page.$('view-tab-reports').click(); await tab(page, 'matches', () => page.$('matches-panel').querySelectorAll('[data-open-match]').length === 2); assert.match(page.text('matches-panel'), /Unfinished \(resigned\)/); assert.ok(button(page, 'matches-panel', 'Resume'));
  await page.$('matches-panel').querySelectorAll('[data-open-match]')[1].click(); await page.until(() => page.$('log-panel').querySelectorAll('[data-turn]').length === 1 && /Match from/.test(page.text('subject-text')), 'the older log');
  await tab(page, 'replay', () => /Round 1/.test(page.text('replay-status'))); assert.ok(cells(page, 'replay-human-board').some(Boolean)); assert.deepEqual(cells(page), live, 'the replay has its own boards'); assert.equal(round(page), 0);
  page.$('replay-slider').value = '0'; await page.fire(page.$('replay-slider'), 'input', {}); assert.match(page.text('replay-status'), /starting boards/);
  await tab(page, 'analytics', () => page.$('analytics-kpis').children.length === 4); await page.$('subject-live').click(); assert.match(page.text('subject-text'), /The match in Play/);
  await page.$('view-tab-play').click(); await move(page); assert.equal(await count(f, "status='active'"), 1);
});
test('server scope without a Discord launch explains itself, and a failed load can be retried', async t => {
  const f = await setup(t); let failing = false; const page = await open(f, {serve: request => failing && request.url.includes('/api/reports') ? Response.json({error: 'Unavailable'}, {status: 503}) : handleApi(request, f.env)}); await playable(page); await page.$('view-tab-reports').click(); await page.until(() => /Matches/.test(page.text('record-panel')), 'my record');
  await page.$('report-filters').querySelectorAll('[data-scope-filter]').find(b => b.textContent === 'This server').click(); assert.match(page.text('record-panel'), /from its Discord command/);
  failing = true; await page.$('report-filters').querySelectorAll('[data-scope-filter]').find(b => b.textContent === 'World').click(); await page.until(() => /could not load/.test(page.text('record-panel')), 'the error');
  failing = false; await button(page, 'record-panel', 'Try again').click(); await page.until(() => /No verified ranked matches here yet/.test(page.text('record-panel')), 'the empty state');
  await tab(page, 'players', () => /No player has a verified ranked match/.test(page.text('players-panel'))); await tab(page, 'leaderboard', () => /No verified scores/.test(page.text('leader-table'))); assert.equal(page.$('report-filters').hidden, true);
});
test('finished matches draw a labeled chart and open a player breakdown without exposing IDs', async t => {
  const f = await setup(t, {...jev, TEST_MOVE_LIMIT: '2'}), id = '223344556677889900';
  await f.DB.prepare("INSERT INTO users(id,display_name,created_at,last_seen_at) VALUES(?,'<b>Player</b>',1,1)").bind(id).run(); await f.DB.prepare('UPDATE sessions SET user_id=?').bind(id).run();
  const page = await open(f, {jar: {cookie: f.context().cookie}}); await playable(page); await move(page); await move(page); await page.$('new-game').click(); await page.until(() => page.text('eligibility') === 'RANKED · DISCORD' && !page.$('new-game').disabled, 'the ranked duel'); await move(page); await move(page);
  await page.$('view-tab-reports').click(); await page.until(() => page.$('record-panel').querySelector('.rp-chart'), 'the chart'); const chart = page.$('record-panel').querySelector('.rp-chart');
  assert.ok(chart.querySelectorAll('rect').length >= 1); assert.match(chart.getAttribute('aria-label'), /same figures are in the table/); assert.match(page.text('record-panel'), /of 2 finished/); assert.match(page.text('record-panel'), /95% interval/); assert.doesNotMatch(page.text('record-panel'), /undefined|NaN|\[object/);
  await tab(page, 'players', () => /<b>Player<\/b> \(you\)/.test(page.text('players-panel'))); assert.equal(page.$('players-panel').querySelector('b'), null, 'a name is text, never markup');
  await button(page, 'players-panel', 'Show').click(); assert.match(page.text('players-panel'), /1 verified ranked match\./); assert.match(page.text('players-panel'), /Latest matches/); assert.ok(!page.requests.some(r => String(r.path).includes(id))); assert.ok(!page.text('players-panel').includes(id));
});
test('rows from one scope never stay under another, whether the next one is refused or the first one answers late', async t => {
  const f = await setup(t); let late = null; const row = name => ({rank: 1, display_name: name, human_score: 8, jev_score: 4, max_tile: 8, outcome: 'win'});
  const page = await open(f, {serve: request => {
    const url = new URL(request.url), scope = url.searchParams.get('scope'), board = url.pathname === '/api/leaderboards'; if (!board && url.pathname !== '/api/reports/players') return handleApi(request, f.env);
    if (scope === 'server') return new Promise(resolve => { late = () => resolve(Response.json({entries: [row('Server player')], nextOffset: 25, period: 'all'})); });
    return scope === 'channel' ? Response.json({error: 'Launch again to renew access.', code: 'context_expired'}, {status: 403}) : board ? Response.json({entries: [row('World player')], nextOffset: null, period: 'all'}) : handleApi(request, f.env);
  }}); await playable(page); await page.$('view-tab-reports').click();
  await tab(page, 'leaderboard', () => /World player/.test(page.text('leader-table'))); const scope = name => page.document.querySelectorAll('[data-scope]').find(b => b.dataset.scope === name).click();
  scope('server'); await page.until(() => late, 'the server request'); assert.doesNotMatch(page.text('leader-table'), /World player/, 'old rows go before the answer comes');
  scope('channel'); await page.until(() => /renew access/.test(page.text('leader-table')), 'the refusal'); late(); await new Promise(r => setTimeout(r, 50));
  assert.doesNotMatch(page.text('leader-table'), /player/); assert.match(page.text('leader-context'), /^CHANNEL · UNAVAILABLE/); assert.equal(page.$('leader-more').hidden, true);
});
