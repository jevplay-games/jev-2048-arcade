/** Google Tag Manager: where the loader runs, what it reports first, and one push for each real event. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fixture} from './http-fixture.js';
import {openPage} from './page-fixture.js';
import {fakeResponse} from './provider-fixture.js';
import {handleApi, HEADERS} from '../server/app.js';
import {documentHeaders} from '../server/activity.js';
import {getLegalActions} from '../public/core/rules.js';
import {loginStarted, loginSettled, trackMatch} from '../public/track.js';
const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8'), loader = await read('public/site-tags.js');
const EU = 'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split(' ');
function load(address, referrer = '') {
  const window = {location: new URL(address)}, scripts = [];
  vm.runInNewContext(loader, {window, URL, URLSearchParams, document: {referrer, createElement: () => ({}), head: {append: s => scripts.push(s.src)}}});
  return {scripts, layer: window.dataLayer && JSON.parse(JSON.stringify(window.dataLayer.map(e => Object.prototype.toString.call(e) === '[object Arguments]' ? [...e] : e)))};
}
test('the loader runs on the live host only, and never in a Discord Activity', () => {
  for (const address of ['http://127.0.0.1:8787/', 'https://slide-score.jevplay.games/', 'https://jevplay.games/', 'https://2048.jevplay.games.example.com/', 'https://2048.jevplay.games/?frame_id=1&instance_id=2'])
    assert.deepEqual(load(address), {scripts: [], layer: undefined}, address);
  assert.deepEqual(load('https://2048.jevplay.games/').scripts, ['https://www.googletagmanager.com/gtm.js?id=GTM-PK3C7KPB']);
});
test('consent defaults and a cleaned address come before the container', () => {
  const {layer} = load('https://2048.jevplay.games/?launch=secret&utm_source=a%20b&x=1&utm_campaign=c#launch=secret', 'https://ref.example/private?q=1');
  assert.equal(layer.length, 5); const [regional, everywhere, set, page, start] = layer;
  assert.deepEqual([...regional[2].region].sort(), [...EU, 'IS', 'LI', 'NO', 'GB', 'CH'].sort());
  for (const [entry, storage] of [[regional, 'denied'], [everywhere, 'granted']]) {
    assert.deepEqual(entry.slice(0, 2), ['consent', 'default']); const {region, ...values} = entry[2];
    assert.deepEqual(values, {ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: storage});
  }
  assert.equal(everywhere[2].region, undefined);
  assert.deepEqual(page, {page_location: 'https://2048.jevplay.games/?utm_source=a+b&utm_campaign=c', page_referrer: 'https://ref.example'});
  assert.deepEqual(set, ['set', page]); assert.equal(start.event, 'gtm.js'); assert.ok(!JSON.stringify(layer).includes('secret'));
  const referrer = from => load('https://2048.jevplay.games/', from).layer[3].page_referrer;
  assert.equal(referrer(''), ''); assert.equal(referrer('https://2048.jevplay.games/a?launch=secret'), 'https://2048.jevplay.games/a');
});
test('the page loads the tag first, with no iframe, and the policy adds only the Google hosts', async () => {
  const html = await read('public/index.html'), csp = HEADERS['Content-Security-Policy'];
  assert.match(html, /<script src="\/site-tags\.js"><\/script>/); assert.ok(html.indexOf('/site-tags.js') < html.indexOf('type="module"'));
  assert.ok(!/<iframe|no tracking SDK|no third-party tracking/i.test(html)); assert.match(html, /Google Analytics/);
  assert.ok((await read('public/_headers')).includes('Content-Security-Policy: ' + csp), 'both copies of the policy are equal');
  assert.match(csp, /script-src 'self' https:\/\/www\.googletagmanager\.com;/);
  for (const directive of ["img-src 'self' data:", "connect-src 'self'"]) assert.ok(csp.includes(directive + ' https://www.googletagmanager.com https://*.google-analytics.com;'));
  assert.ok(!/unsafe-/.test(csp));
  const url = s => new URL('https://2048.jevplay.games' + s); assert.equal(documentHeaders(url('/'), HEADERS)['Content-Security-Policy'], csp);
  assert.ok(!/google/.test(documentHeaders(url('/?frame_id=1'), HEADERS)['Content-Security-Policy']));
});

const KEYS = ['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'], PARAMS = ['game_name', 'opponent', 'difficulty', 'ranked', 'result', 'method', 'content_type', 'content_id', 'export_format', 'results_count'];
const layer = t => { globalThis.dataLayer = []; t.after(() => { delete globalThis.dataLayer; }); return globalThis.dataLayer; };
/** Every push carries every key; the comparison leaves out the unused ones. */
const sent = pushes => pushes.map(push => { assert.deepEqual(Object.keys(push), ['event', ...PARAMS]); return Object.fromEntries(Object.entries(push).filter(([, value]) => value !== undefined)); });
const open = (f, options = {}) => openPage({serve: request => handleApi(request, f.env), origin: f.env.PUBLIC_ORIGIN, script: 'game.js', ...options});
const playable = page => page.until(() => !page.$('new-game').disabled && page.text('human-state').endsWith('moves'), 'a playable board');
const round = page => Number(/ROUND (\d+)/.exec(page.text('round-label'))[1]);
async function move(page) {
  const before = round(page), cells = page.$('human-board').querySelectorAll('.tile').map(t => Number(t.dataset.e));
  await page.key(KEYS[getLegalActions(cells)[0]]); await page.until(() => round(page) === before + 1 && !page.$('new-game').disabled, 'a committed round');
}
const setup = async (t, extra) => { const f = await fixture(extra); t.after(() => f.DB.close()); return f; };
const duel = {game_name: '2048', opponent: 'local', difficulty: 'jev', ranked: false};

test('a duel sends one start and one finish, and reloads repeat neither', async t => {
  const pushes = layer(t), f = await setup(t, {TEST_MOVE_LIMIT: '3'}), first = await open(f); await playable(first);
  assert.equal(pushes.length, 0, 'the duel the page opened is not a start');
  await move(first); assert.deepEqual(sent(pushes), [{event: 'game_start', ...duel}]);
  const page = await open(f, {jar: first.jar, storage: first.storage}); await playable(page); assert.equal(pushes.length, 1);
  await move(page); assert.equal(pushes.length, 1); const before = round(page); assert.equal(before, 2);
  await page.key(KEYS[getLegalActions(page.$('human-board').querySelectorAll('.tile').map(x => Number(x.dataset.e)))[0]]);
  await page.until(() => /Draw|win/.test(page.text('game-status')), 'the result');
  const finish = sent(pushes)[1], text = page.text('game-status');
  assert.deepEqual(finish, {event: 'game_finish', ...duel, result: /^Draw/.test(text) ? 'draw' : /^You win/.test(text) ? 'win' : 'loss'});
  await playable(await open(f, {jar: first.jar, storage: first.storage})); assert.equal(pushes.length, 2, 'a finished duel is not reported again');
  assert.ok(!JSON.stringify(pushes).includes(f.context().csrf));
});
test('New duel reports the resignation once, and only for a started duel', async t => {
  const pushes = layer(t), f = await setup(t, {TEST_MOVE_LIMIT: '50'}), page = await open(f); await playable(page);
  await page.$('confirm-new').click(); await playable(page); assert.equal(pushes.length, 0);
  await move(page); await page.$('confirm-new').click(); await playable(page); await move(page);
  assert.deepEqual(sent(pushes), [{event: 'game_start', ...duel}, {event: 'game_finish', ...duel, result: 'resigned'}, {event: 'game_start', ...duel}]);
});
test('a duel that another tab moved on is reported by that tab alone', async t => {
  const pushes = layer(t), f = await setup(t, {TEST_MOVE_LIMIT: '50'}), page = await open(f); await playable(page);
  const id = page.storage.get('lastMatch'), cookie = page.jar.cookie, csrf = (await f.call('/api/me', 'GET', undefined, {cookie})).body.csrf;
  const {state} = (await f.call(`/api/matches/${id}`, 'GET', undefined, {cookie})).body.match, action = getLegalActions(state.human)[0];
  const other = await f.call(`/api/matches/${id}/step`, 'POST', {requestId: 'other-tab-request', expectedRevision: 0, humanAction: action}, {cookie, 'x-csrf-token': csrf});
  assert.equal(other.status, 200, JSON.stringify(other.body));
  await page.key(KEYS[action]); await page.until(() => round(page) === 1 && !page.$('new-game').disabled, 'the other tab\'s round');
  await move(page); assert.equal(pushes.length, 0);
});
test('report tabs and exports are counted on use, with no value left from the event before', async t => {
  const pushes = layer(t), f = await setup(t, {TEST_MOVE_LIMIT: '50'}), page = await open(f); await playable(page); await move(page); pushes.length = 0;
  await page.$('view-tab-reports').click(); await page.$('view-tab-reports').click(); await page.$('report-tab-log').click(); await page.$('report-tab-log').click();
  t.mock.method(URL, 'createObjectURL', () => 'blob:x'); t.mock.method(URL, 'revokeObjectURL', () => {});
  await page.document.querySelector('[data-export=rounds]').click(); await page.until(() => pushes.length === 3, 'the export');
  assert.deepEqual(sent(pushes), [{event: 'select_content', game_name: '2048', content_type: 'report', content_id: 'record'},
    {event: 'select_content', game_name: '2048', content_type: 'report', content_id: 'log'}, {event: 'export_data', game_name: '2048', export_format: 'csv'}]);
});
test('a sign-in counts once, only after the server names a user; without the container nothing is stored', t => {
  const kept = new Map(); Object.defineProperty(globalThis, 'sessionStorage', {configurable: true, writable: true, value: {getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: k => kept.delete(k)}});
  loginStarted(); assert.equal(kept.size, 0);
  const pushes = layer(t); loginSettled(true); loginStarted(); loginSettled(false); loginSettled(true); assert.equal(pushes.length, 0);
  loginStarted(); loginSettled(true); loginSettled(true); assert.deepEqual(sent(pushes), [{event: 'login', game_name: '2048', method: 'Discord'}]);
});
test('a Jev duel switched to local practice finishes as the duel that was started, also after a reload', async t => {
  const pushes = layer(t), f = await setup(t, {TEST_MOVE_LIMIT: '50', TYPESAFE_API_KEY: 'fixture', FETCH: async (_url, options) => Response.json(fakeResponse(JSON.parse(options.body)))});
  const page = await open(f); await playable(page); await move(page); const jev = {...duel, opponent: 'jev', difficulty: pushes[0].difficulty};
  await page.$('fallback').click(); await playable(page); assert.match(page.text('eligibility'), /LOCAL PRACTICE/); await move(page);
  const again = await open(f, {jar: page.jar, storage: page.storage}); await playable(again); assert.match(again.text('eligibility'), /LOCAL PRACTICE/);
  await again.$('confirm-new').click(); await playable(again);
  assert.deepEqual(sent(pushes), [{event: 'game_start', ...jev}, {event: 'game_finish', ...jev, result: 'resigned'}]);
});
test('results use the shared spellings, and a ranked duel stays ranked and against Jev when it expires or turns local', t => {
  const pushes = layer(t), at = (id, round, status, winner = null, ranked = true, mode = 'jev') => trackMatch({id, status, ranked, mode, manifest: {difficulty: 'hard', mode: 'jev', ranked: true}, state: {round, winner}});
  for (const [id, status, winner, ranked, result, mode] of [['a', 'complete', 'human', true, 'win'], ['b', 'complete', 'jev', true, 'loss'], ['c', 'complete', 'draw', true, 'draw'], ['d', 'expired', null, false, 'expired'], ['e', 'complete', 'human', false, 'win', 'local']]) {
    pushes.length = 0; at(id, 0, 'active'); at(id, 1, 'active'); at(id, 2, status, winner, ranked, mode); at(id, 2, status, winner, ranked, mode);
    assert.deepEqual(sent(pushes), [{event: 'game_start', game_name: '2048', opponent: 'jev', difficulty: 'hard', ranked: true}, {event: 'game_finish', game_name: '2048', opponent: 'jev', difficulty: 'hard', ranked: true, result}]);
  }
});
