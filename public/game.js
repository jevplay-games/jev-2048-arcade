import {ACTION_NAMES, getLegalActions, simulateMove, tileValue, createDuel} from './core/rules.js';
import {analyze, csv} from './core/analytics.js';
import {verifyBundle, verifyChain} from './core/audit.js';
import {startPractice, playPractice} from './practice.js';
import {PROFILES} from './core/evaluate.js';
import * as reportModel from './report-model.js';
import {REPORT_TABS, createReports, createViews, h, tabKeys, selectTab} from './reports.js';
import {track, trackMatch, loginStarted, loginSettled} from './track.js';
const $ = id => document.getElementById(id);
const fmt = value => Number.isFinite(value) ? new Intl.NumberFormat(undefined, {maximumFractionDigits: 0}).format(value) : '—';
const dec = (value, places = 2) => Number.isFinite(value) ? value.toFixed(places) : '—';
const percent = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
const store = {get(key, fallback = null) { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* Storage is optional. */ } }};
let me = null, match = null, events = [], busy = false, currentTab = 'record', analytics = null,
  // Reports normally follow the match in Play. Opening another match or a file sets this instead, and never touches the live one.
  inspected = null, replayRound = null, eventSync = null, views = null, reports = null, ready = false, lastSettled = performance.now(),
  telemetryEnabled = store.get('telemetry', 'false') === 'true', telemetryQueue = [], telemetryTimer = null,
  leaderScope = 'world', leaderOffset = 0, nextLeaderOffset = null, leaderRequest = 0, autoOpponent = false;
let bearer = null; // set only inside a Discord Activity, where cookies are not sent
async function api(path, {method = 'GET', body, timeoutMs = 60000} = {}) {
  const response = await fetch(path, {method, credentials: 'same-origin', headers: {
    ...(bearer ? {Authorization: `Bearer ${bearer}`} : {}),
    ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
    ...(me?.csrf ? {'X-CSRF-Token': me.csrf} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: AbortSignal.timeout(timeoutMs)});
  let data; try { data = await response.json(); } catch { throw new Error(`Server returned HTTP ${response.status}.`); }
  if (!response.ok) { const error = new Error(data.error || 'Request failed.'); Object.assign(error, {status: response.status, code: data.code, details: data.details}); throw error; }
  return data;
}
function status(text) { $('game-status').textContent = text; }
function showError(error, id = 'error-banner') { $(id).textContent = typeof error === 'string' ? error : error.message; $(id).hidden = false; }
function clearError(id = 'error-banner') { $(id).hidden = true; }
const reportError = error => showError(error, 'reports-error');
/** The match Reports is showing: the one in Play unless another was opened. */
const subject = () => inspected ?? {match, events};
const watching = tab => views?.view === 'reports' && currentTab === tab && !inspected;
function telemetry(type, data = {}) {
  if (!telemetryEnabled || !match || match.offline) return;
  telemetryQueue.push({id: crypto.randomUUID(), type, data});
  if (telemetryQueue.length > 100) telemetryQueue.shift();
  if (!telemetryTimer) telemetryTimer = setTimeout(flushTelemetry, 1500);
}
async function flushTelemetry() {
  telemetryTimer = null;
  if (!telemetryEnabled || !match || match.offline) { telemetryQueue = []; return; }
  const batch = telemetryQueue.splice(0, 20);
  if (!batch.length) return;
  try { await api(`/api/matches/${match.id}/telemetry`, {method: 'POST', body: {events: batch}}); }
  catch { /* Optional browser telemetry never blocks gameplay and is not silently retried forever. */ }
  if (telemetryQueue.length) telemetryTimer = setTimeout(flushTelemetry, 2200);
}
function createBoard(id) {
  const fragment = document.createDocumentFragment();
  for (let r = 0; r < 4; r++) {
    const row = document.createElement('div'); row.className = 'board-row'; row.setAttribute('role', 'row');
    for (let c = 0; c < 4; c++) {
      const cell = document.createElement('div'); cell.className = 'tile'; cell.dataset.cell = r * 4 + c;
      cell.setAttribute('role', 'gridcell'); cell.setAttribute('aria-label', `Row ${r + 1}, column ${c + 1}: empty`); row.append(cell);
    }
    fragment.append(row);
  }
  $(id).replaceChildren(fragment);
}
function paintBoard(el, cells, details = null) {
  el.querySelectorAll('.tile').forEach((tile, index) => {
    const exponent = cells[index], value = tileValue(exponent);
    tile.textContent = value ? fmt(value) : ''; tile.dataset.e = exponent;
    tile.className = 'tile' + (exponent >= 12 ? ' large' : '') +
      (details?.spawn?.cell === index ? ' spawn' : '') + (details?.merges?.some(m => m.to === index) ? ' merged' : '');
    tile.setAttribute('aria-label', `Row ${Math.floor(index / 4) + 1}, column ${index % 4 + 1}: ${value || 'empty'}`);
  });
}
function renderBoard(actor, board, details = null, preview = false) {
  const el = $(actor + '-board'), cells = board?.cells || Array(16).fill(0); el.classList.toggle('preview', preview);
  paintBoard(el, cells, details);
  $(actor + '-score').textContent = fmt(board?.score || 0);
  if (actor === 'human') $('human-card-score').textContent = fmt(board?.score || 0);
  $(actor + '-max').textContent = fmt(Math.max(...cells.map(tileValue)));
  $(actor + '-empty').textContent = cells.filter(x => !x).length;
  $(actor + '-state').textContent = board ? ({playing: `${board.moves} moves`, blocked: 'No legal moves', move_cap: 'Move limit reached'}[board.status] || board.status) : 'Ready';
  $(actor + '-gain').textContent = details?.scoreDelta ? `+${fmt(details.scoreDelta)} THIS ROUND` :
    actor === 'human' ? 'YOUR NEXT MOVE COUNTS' : 'AWAITING YOUR MOVE';
}
const latestRound = (list = events) => list.findLast(e => e.type === 'round_committed');
function active() { return match && match.status === 'active'; }
function renderMatch(details = null) {
  const state = match?.state;
  renderBoard('human', state?.human, details?.human); renderBoard('jev', state?.jev, details?.jev);
  const local = match?.mode === 'local' || (!match && $('opponent').value === 'local');
  $('opponent-label').textContent = local ? 'LOCAL HEURISTIC' : 'Jev';
  $('jev-caption').textContent = local ? 'Practice, clearly labeled.' : 'Structured, not scripted.';
  // Copy names the opponent actually playing: local practice never claims to be Jev.
  $('hero-line').textContent = local ? 'Your board. The local heuristic’s board. The same chance.' : 'Your board. Jev’s board. The same chance.';
  $('decision-footnote').textContent = 'Exact mechanics are computed by the rules engine. ' + (local
    ? 'The local heuristic ranks candidates with deterministic features and search; no model is called, so there is no rubric confidence.'
    : 'Jev evaluates positional rubrics. Confidence describes a rubric distribution—not the chance of winning.');
  $('human-caption').textContent = !state || (match.status === 'active' && state.human.status === 'playing') ? 'Make your move.' :
    match.status === 'active' ? 'Your board is finished.' : 'Match over.';
  $('round-label').textContent = `ROUND ${fmt(state?.round || 0)} / ${fmt(state?.moveLimit || 2048)}`;
  $('eligibility').textContent = match?.verified ? (match.ranked ? 'VERIFIED · RANKED' : 'VERIFIED · UNRANKED') :
    match?.ranked ? 'RANKED · DISCORD' : match ? (local ? 'LOCAL PRACTICE · UNRANKED' : 'Jev · PRACTICE · UNRANKED') : 'READY TO PLAY';
  $('eligibility').classList.toggle('verified', Boolean(match?.verified));
  document.querySelectorAll('.direction').forEach(button => {
    button.disabled = busy || !active() || state?.human.status !== 'playing' || Boolean(match?.pending);
  });
  $('new-game').disabled = busy;
  $('retry').hidden = !match?.pending || busy || match.status !== 'active';
  $('fallback').hidden = !match || match.mode !== 'jev' || match.status !== 'active';
  $('fallback').disabled = busy;
  $('advance-jev').hidden = !match || match.status !== 'active' || state?.human.status === 'playing';
  $('advance-jev').disabled = busy;
  if (state && !busy) {
    const record = match.offline ? 'Browser practice is not recorded.' : match.verified ? 'Replay verified.' : 'Verification pending.';
    if (match.status === 'complete') status(state.winner === 'draw' ? `Draw · ${fmt(state.human.score)} each. ${record}` :
      `${state.winner === 'human' ? 'You win' : local ? 'The local opponent wins' : 'Jev wins'} · ${fmt(state.human.score)} to ${fmt(state.jev.score)}. ${record}`);
    else if (match.status === 'resigned') status('Match resigned. The recorded moves remain available for inspection.');
    else if (match.status === 'expired') status('Match expired. Start a new duel to continue playing.');
    else if (match.pending) status('A move is reserved. Retry it, or explicitly switch to local practice.');
    else if (state.human.status !== 'playing') status('Your board is finished. The opponent can continue; final score decides the match.');
    else if (match.offline) status('Your move. Browser practice against a local heuristic, not Jev. New duel tries the game service again.');
    else if (!local && !match.ranked && me?.user) status('Your move. This duel is unranked. New duel starts a ranked one.');
    else status(local ? 'Local heuristic practice. Play your board to advance both boards.' : 'Your move. Jev evaluates its own board after your direction is locked.');
  }
  if (state && !busy) {
    const done = match.status === 'complete';
    $('game-status').className = done ? `jv-plaque is-${state.winner === 'draw' ? 'draw' : state.winner === 'human' ? 'win' : 'loss'}` : '';
  }
  const manifest = match?.manifest;
  $('footer-model').textContent = manifest ? `${manifest.model || 'LOCAL HEURISTIC'} · ${manifest.policyVersion} · ${manifest.rulesVersion}` : 'Native HTML · deterministic rules';
  if (watching('replay')) renderReplay();
  renderSubject(); renderProvenance(); trackMatch(match);
}
function cell(text) { const td = document.createElement('td'); td.textContent = text; return td; }
function renderDecision() {
  const decision = latestRound(subject().events)?.data.decision;
  $('metric-source').textContent = decision ? ({jev: 'Jev model', heuristic: 'Local heuristic', forced: 'Forced legal move', finished: 'Board finished'}[decision.source] || decision.source) : 'Not started';
  $('metric-candidates').textContent = decision?.candidates?.length ?? '—';
  $('metric-confidence').textContent = percent(decision?.confidence);
  $('metric-latency').textContent = Number.isFinite(decision?.latencyMs) ? `${dec(decision.latencyMs, 0)} ms` : '—';
  if (!decision?.candidates?.length) { $('candidate-table').replaceChildren(emptyRow(7, 'Play a move to inspect the decision.')); $('decision-json').textContent = 'No decisions yet.'; return; }
  const fragment = document.createDocumentFragment();
  for (const c of decision.candidates) {
    const row = document.createElement('tr');
    const label = cell(c.name);
    if (c.action === decision.action) {
      row.className = 'selected'; const badge = document.createElement('span'); badge.className = 'selected-tag'; badge.textContent = 'SELECTED'; label.append(badge);
    }
    row.append(label, cell(`+${fmt(c.mergeGain)}`), cell(fmt(c.features.emptyCount)), cell(percent(c.features.immediateBlockProbability)),
      cell(dec(c.lookahead?.value)), cell(dec(c.utility)), cell(percent(c.confidence)));
    fragment.append(row);
  }
  $('candidate-table').replaceChildren(fragment); $('decision-json').textContent = JSON.stringify(decision, null, 2);
}
function renderProvenance() {
  const {match, events} = subject(); if (!match) return;
  const values = {'Match ID': match.id, 'Rules': match.manifest.rulesVersion, 'Randomness': match.manifest.rngVersion,
    'Model': match.manifest.model || 'None · local heuristic', 'Policy': match.manifest.policyVersion,
    'Build': match.manifest.build?.sourceSHA256 || 'Unrecorded', 'Seed commitment': match.commitment,
    'Event count': events.length, 'Event head': events.at(-1)?.hash || 'Not loaded'};
  definitionList('provenance', values);
  const recent = events.slice(-60).reverse().map(e => {
    const row = document.createElement('div');
    for (const text of [e.seq, e.type, new Date(e.occurredAt).toLocaleTimeString()]) { const span = document.createElement('span'); span.textContent = text; row.append(span); }
    return row;
  });
  $('event-timeline').replaceChildren(...recent);
}
function definitionList(id, values) {
  const rows = Object.entries(values).map(([key, value]) => {
    const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = key; dd.textContent = String(value); row.append(dt, dd); return row;
  });
  $(id).replaceChildren(...rows);
}
async function syncEvents() {
  if (!match) return;
  if (match.offline) { renderDecision(); renderProvenance(); return; }
  if (eventSync) return eventSync;
  const id = match.id;
  eventSync = (async () => {
    let after = events.at(-1)?.seq || 0;
    do {
      const response = await api(`/api/matches/${id}/events?after=${after}`);
      if (match?.id !== id) return;
      const known = new Set(events.map(e => e.seq));
      events.push(...response.events.filter(e => !known.has(e.seq))); events.sort((a, b) => a.seq - b.seq);
      after = response.nextAfter;
      if (busy && response.events.length) {
        const event = response.events.at(-1);
        if (event.type === 'jev_requested') status(`Jev request dispatched · attempt ${event.data.attempt}. Your direction is locked.`);
        else if (event.type === 'candidates_generated') status(`${event.data.candidates.length} legal candidates recorded. Evaluating positional evidence.`);
        else if (event.type === 'jev_response') status('Provider response recorded. Validating before applying a move.');
        else if (event.type === 'round_committed') status('Round committed. Updating the authoritative boards.');
      }
    } while (after !== null);
    renderDecision(); renderProvenance();
  })().finally(() => { eventSync = null; });
  return eventSync;
}
async function loadMatch(id) {
  clearError(); busy = true;
  try {
    const response = await api(`/api/matches/${id}`);
    match = response.match; events = []; analytics = null; replayRound = null; reports?.forget();
    $('difficulty').value = match.manifest.difficulty; $('opponent').value = match.mode;
    await syncEvents(); store.set('lastMatch', id); busy = false; renderMatch();
    if (ready && views.view === 'reports' && !inspected) await showTab(currentTab);
  } finally { busy = false; renderMatch(); }
}
// auto: the page opened this duel, nobody asked for it, so it is unranked. A signed-in player's own New duel against Jev is ranked.
async function startMatch({auto = false} = {}) {
  clearError(); busy = true; renderMatch();
  try {
    if (match?.status === 'active') { await api(`/api/matches/${match.id}/control`, {method: 'POST', body: {action: 'resign'}}); trackMatch({...match, status: 'resigned'}); }
    const mode = $('opponent').value, difficulty = $('difficulty').value;
    const response = await api('/api/matches', {method: 'POST', body: {mode, difficulty, ranked: Boolean(!auto && me.user && mode === 'jev')}});
    match = response.match; events = response.events; analytics = null; replayRound = null; reports?.forget();
    store.set('difficulty', difficulty); store.set('lastMatch', match.id); lastSettled = performance.now();
    renderDecision();
    if (ready && views.view === 'reports' && !inspected) await showTab(currentTab);
  } catch (error) {
    if (error.code === 'active_match' && error.details?.matchId) await loadMatch(error.details.matchId); else showError(error);
  } finally { busy = false; renderMatch(); $('play-region').focus({preventScroll: true}); }
}
async function move(action, retry = false) {
  if (!active() || busy) return;
  const state = match.state, legal = state.human.status === 'playing' && getLegalActions(state.human).includes(action);
  if (!retry) telemetry('input_attempt', {action, legal: Boolean(legal), thinkMs: performance.now() - lastSettled, revision: state.revision});
  if (match.pending && !retry) { showError('A direction is already reserved. Use “Retry reserved move”.'); return; }
  if (state.human.status === 'playing' && !legal && !retry) { status('That direction changes nothing. No round or spawn was consumed.'); return; }
  if (state.human.status !== 'playing' && action !== null && !retry) return;
  const body = retry && match.pending ? match.pending : {requestId: crypto.randomUUID(), expectedRevision: state.revision, humanAction: action};
  busy = true; clearError(); renderMatch();
  if (state.human.status === 'playing') {
    const preview = simulateMove(state.human, body.humanAction);
    renderBoard('human', {...state.human, cells: preview.cells}, null, true);
  }
  status(match.mode === 'local' ? 'Committing the round against the local heuristic…' : 'Your move is locked. Waiting for Jev’s decision…');
  const start = performance.now(), polling = setInterval(() => syncEvents().catch(() => {}), 800);
  try {
    if (match.offline) { const played = await playPractice(match, body.humanAction); match = played.match; events.push(played.event); }
    else match = (await api(`/api/matches/${match.id}/step`, {method: 'POST', body})).match;
    await syncEvents(); telemetry('round_network', {rttMs: performance.now() - start, revision: match.state.revision, success: true});
    lastSettled = performance.now();
  } catch (error) {
    showError(error); telemetry('round_network', {rttMs: performance.now() - start, success: false});
    try {
      match = (await api(`/api/matches/${match.id}`)).match;
      // Refused because another tab moved this match on: that tab reported it.
      if (error.status === 409 && error.code !== 'round_pending' && match.status !== 'expired') trackMatch(match, {baseline: true});
      await syncEvents();
    } catch { /* Keep the reserved local input for an idempotent retry. */ match.pending = body; }
    autoOpponent = false;
  } finally {
    clearInterval(polling); busy = false; renderMatch(latestRound()?.data.details);
    if (watching('analytics')) await refreshAnalytics().catch(reportError);
    if (watching('log')) await reports.show('log');
  }
  if (autoOpponent && match.status === 'active' && match.state.human.status !== 'playing' && !match.pending)
    setTimeout(() => move(null), 150);
}
// The message sits in a span the width of the scroll box, so on a phone it stays on screen however wide the table is.
function emptyRow(columns, text) {
  const row = document.createElement('tr'), c = document.createElement('td'), message = document.createElement('span');
  message.className = 'empty-msg'; message.textContent = text; c.append(message); c.colSpan = columns; c.className = 'empty-state'; row.append(c); return row;
}
function makeMetric(label, value, detail = '') {
  const node = document.createElement('div'); node.className = 'metric';
  for (const [tag, text] of [['span', label], ['strong', value], ['small', detail]]) { const child = document.createElement(tag); child.textContent = text; node.append(child); }
  return node;
}
const svgNS = 'http://www.w3.org/2000/svg';
function svgElement(tag, attrs = {}, text = null) {
  const node = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== null) node.textContent = text; return node;
}
function chart(id, series, lines, label) {
  const container = $(id); container.replaceChildren();
  if (!series.length) { const p = document.createElement('p'); p.className = 'empty-state'; p.textContent = 'Play a few rounds to build this chart.'; container.append(p); return; }
  // The drawing is as wide as its box, in CSS pixels, so the 10px axis text stays 10px on a phone (a fixed 510-unit
  // drawing scaled it down to 6.7px at 390px) and the plot fills its card at every width.
  const width = Math.max(280, Math.round(container.clientWidth) || 510), height = 190, left = 45, right = 10, top = 8, bottom = 26;
  // Round the axis top up to a multiple of 4 so the five whole-number tick labels are distinct (a one-round chart read 1 1 1 0 0).
  const max = 4 * Math.ceil(Math.max(1, ...lines.flatMap(line => series.map(p => Number.isFinite(p[line.key]) ? p[line.key] : 0))) / 4);
  const svg = svgElement('svg', {viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label});
  svg.append(svgElement('title', {}, label));
  for (let i = 0; i <= 4; i++) {
    const y = top + (height - top - bottom) * i / 4;
    svg.append(svgElement('line', {x1: left, x2: width - right, y1: y, y2: y, class: 'grid-line'}),
      svgElement('text', {x: left - 11, y: y + 3, 'text-anchor': 'end'}, fmt(max * (1 - i / 4))));
  }
  // Bound SVG point count; extrema and all values remain available in the exports.
  const stride = Math.max(1, Math.ceil(series.length / 400));
  for (const line of lines) {
    const points = series.flatMap((p, i) => {
      if ((i % stride && i !== series.length - 1) || !Number.isFinite(p[line.key])) return [];
      return [`${left + i / Math.max(1, series.length - 1) * (width - left - right)},${top + (1 - p[line.key] / max) * (height - top - bottom)}`];
    });
    svg.append(svgElement('polyline', {points: points.join(' '), class: line.class}));
    if (series.length === 1) {
      const value = series[0][line.key];
      // A lone point takes its series colour from CSS (D8 chart tokens), never the ink text colour. Jev's hollow ring is
      // larger than the human dot, so equal values still show both.
      if (Number.isFinite(value)) svg.append(svgElement('circle', {cx: left, cy: top + (1 - value / max) * (height - top - bottom),
        r: line.class === 'jev-line' ? 6 : 3, class: `${line.class} point`}));
    }
  }
  svg.append(svgElement('text', {x: left, y: height - 4}, 'ROUND 1'), svgElement('text', {x: width - right, y: height - 4, 'text-anchor': 'end'}, `ROUND ${series.at(-1).round}`));
  container.append(svg);
}
async function getBundle() {
  const {match, bundle} = subject();
  if (bundle) return bundle;
  if (!match) throw new Error('Start a match first.');
  if (match.offline) throw new Error('Browser practice is not recorded, so it has no analytics, audit or export. Choose New duel to try the game service again.');
  await flushTelemetry(); return api(`/api/matches/${match.id}/bundle`);
}
async function refreshAnalytics() {
  if (!subject().match) return;
  $('refresh-analytics').disabled = true;
  try {
    const bundle = await getBundle(); analytics = analyze(bundle);
    const a = analytics, human = a.actors.human, opponent = a.actors.jev;
    $('analytics-kpis').replaceChildren(makeMetric('SCORE DIFFERENCE', fmt(human.finalScore - opponent.finalScore), 'You minus opponent'),
      makeMetric('YOUR SCORE / MOVE', dec(human.scorePerMove, 1), `${fmt(human.moves)} committed moves`),
      makeMetric('Jev PROVIDER REQUESTS', fmt(a.model.requests), `${a.model.retries} retries · ${a.model.failures} failure events`),
      makeMetric('KNOWN INPUT TOKENS', fmt(a.model.usage.inputTokensKnown), `${a.model.usage.attemptsWithoutUsage} attempts without usage`));
    chart('score-chart', a.series, [{key: 'humanScore', class: 'human-line'}, {key: 'jevScore', class: 'jev-line'}], 'Score by round for both boards');
    chart('space-chart', a.series, [{key: 'humanEmpty', class: 'human-line'}, {key: 'jevEmpty', class: 'jev-line'}], 'Empty cells by round for both boards');
    chart('latency-chart', a.series, [{key: 'decisionMs', class: 'jev-line'}], 'Server decision latency in milliseconds');
    chart('mobility-chart', a.series, [{key: 'humanLegal', class: 'human-line'}, {key: 'jevLegal', class: 'jev-line'}], 'Legal move count by round');
    renderHeatmaps();
    $('direction-distribution').replaceChildren(...ACTION_NAMES.map((name, i) => {
      const row = document.createElement('div'); row.className = 'direction-stat';
      for (const value of [['↑','→','↓','←'][i], human.actions[i], opponent.actions[i]]) { const span = document.createElement('span'); span.textContent = value; row.append(span); }
      row.setAttribute('aria-label', `${name}: you ${human.actions[i]}, opponent ${opponent.actions[i]}`); return row;
    }));
    definitionList('reliability', {'Recorded events': a.eventCount, 'Live Jev decisions': a.model.decisions, 'Forced moves': a.model.forced,
      'Local heuristic moves': a.model.heuristic, 'Decision p50': `${dec(a.model.decisionLatencyMs.p50, 0)} ms`,
      'Decision p95': `${dec(a.model.decisionLatencyMs.p95, 0)} ms`, 'Mean rubric confidence': percent(a.model.confidence.mean),
      'Question entropy': `${dec(a.model.questionEntropyBits.mean)} bits`, 'Search nodes': fmt(a.model.searchNodes),
      'Truncated candidates': a.model.truncatedCandidates, 'Estimated cost': 'Not configured'});
    const fields = [
      ['Merge events', x => fmt(x.mergeCount)], ['Moves with a merge', x => percent(x.mergeMoveRate)],
      ['Largest tile in corner', x => percent(x.cornerHoldRate)], ['Direction reversals', x => fmt(x.reversals)],
      ['Longest no-merge sequence', x => fmt(x.longestNoMergeStreak)], ['Average empty cells', x => dec(x.emptyDistribution.mean)],
      ['Average legal directions', x => dec(x.legalDistribution.mean)], ['Mean monotonicity', x => dec(x.monotonicityDistribution.mean, 3)],
      ['Mean roughness', x => dec(x.roughnessDistribution.mean, 3)], ['Tile entropy', x => `${dec(x.entropyDistribution.mean)} bits`],
      ['Spawned 2 / 4 tiles', x => `${x.spawn2} / ${x.spawn4}`], ['Baseline agreement (proxy)', x => percent(x.heuristicAgreementRate)],
      ['Baseline regret (proxy)', x => dec(x.heuristicRegretDistribution.mean, 3)], ['First 2048', x => x.milestones[2048] ? `Move ${x.milestones[2048].move}` : 'Not reached']
    ];
    $('comparison-table').replaceChildren(...fields.map(([label, fn]) => { const row = document.createElement('tr'); row.append(cell(label), cell(fn(human)), cell(fn(opponent))); return row; }));
    const {roundRows, candidateRows, cellRows, series, ...summary} = a;
    $('analytics-json').textContent = JSON.stringify(summary, null, 2);
  } finally { $('refresh-analytics').disabled = false; }
}
function renderHeatmaps() {
  if (!analytics) return;
  const metric = $('heatmap-type').value;
  const max = Math.max(1, ...['human','jev'].flatMap(actor => analytics.actors[actor][metric].filter(Number.isFinite)));
  for (const actor of ['human','jev']) {
    $(actor + '-heatmap').replaceChildren(...analytics.actors[actor][metric].map((v, i) => {
      const node = document.createElement('div'); node.className = 'heat-cell';
      node.dataset.intensity = Math.ceil((v || 0) / max * 5);
      node.textContent = metric === 'occupancyRate' ? percent(v) : fmt(v);
      node.title = `Row ${Math.floor(i / 4) + 1}, column ${i % 4 + 1}: ${v ?? 'not measured'}`;
      return node;
    }));
  }
}
/** Draws a recorded round on Reports' own pair of boards. The boards in Play are never touched. */
function renderReplay() {
  const {match, events} = subject(), slider = $('replay-slider'); if (!match) return;
  const last = match.state.round, round = Math.min(replayRound ?? last, last); slider.max = String(last); slider.value = String(round); $('replay-round').textContent = String(round);
  const event = events.find(e => e.type === 'round_committed' && e.data.state.round === round), initial = events[0]?.data.initialCells;
  const state = event?.data.state ?? (round === 0 && initial ? createDuel(initial, {matchId: match.id, moveLimit: match.state.moveLimit}) : null);
  for (const actor of ['human', 'jev']) {
    paintBoard($(`replay-${actor}-board`), state?.[actor].cells ?? Array(16).fill(0), event?.data.details?.[actor]);
    $(`replay-${actor}-note`).textContent = `${actor === 'human' ? 'You' : match.mode === 'local' ? 'Local heuristic' : 'Jev'}: ${state ? `${fmt(state[actor].score)} points` : 'not recorded'}`;
  }
  const played = event?.data.actions, name = action => ACTION_NAMES[action]?.toLowerCase() ?? 'no move';
  $('replay-status').textContent = !state ? 'This round is not recorded.' : round === 0 ? 'The starting boards.' : `Round ${round}: you played ${name(played.human)}, the opponent played ${name(played.jev)}.`;
}
function renderSubject() {
  const {match, imported} = subject(), box = $('report-subject'); box.hidden = !match || !['log', 'decision', 'analytics', 'replay'].includes(currentTab); if (!match) return;
  const who = imported ? 'Imported file' : inspected ? `Match from ${new Date(match.manifest.createdAt).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}` : 'The match in Play';
  $('subject-text').textContent = `${who}: ${match.mode === 'local' ? 'local heuristic' : match.manifest.model ?? 'Jev'}, ${match.manifest.difficulty} difficulty, round ${fmt(match.state.round)}, ${fmt(match.state.human.score)} to ${fmt(match.state.jev.score)}, ${match.status}.`;
  $('subject-live').hidden = !inspected;
}
/** Opens one of the player's own matches in Reports, beside the match in Play and without changing it. */
async function inspectMatch(id) {
  clearError('reports-error');
  if (id === match?.id) return followLive('log');
  try {
    const loaded = (await api(`/api/matches/${id}`)).match; inspected = {match: loaded, events: []}; analytics = null; replayRound = null; reports.forget(); views.go('reports', 'log');
  } catch (error) {
    if (!(error.status >= 500)) return reportError(error);
    // A finished match that the ranking check refuses cannot be loaded that way, but its recorded evidence still can.
    try { inspected = fromBundle(await api(`/api/matches/${id}/bundle`)); analytics = null; replayRound = null; reports.forget(); views.go('reports', 'log'); } catch { reportError(error); }
  }
}
const fromBundle = bundle => ({bundle, events: bundle.events, match: {id: bundle.manifest.matchId, manifest: bundle.manifest, state: bundle.finalState, status: bundle.status || 'complete', mode: bundle.manifest.mode,
  ranked: Boolean(bundle.ranked), verified: Boolean(bundle.verified), commitment: bundle.commitment, eventCount: bundle.events.length}});
function followLive(tab = currentTab) { inspected = null; analytics = null; replayRound = null; reports.forget(); renderDecision(); renderProvenance(); views.go('reports', tab); }
/** The full journal is only needed by the older panels, so it loads when one of them opens. */
async function loadInspectedEvents() {
  const target = inspected; if (!target || target.imported || target.events.length) return;
  const list = []; let after = 0;
  do { const page = await api(`/api/matches/${target.match.id}/events?after=${after}`); list.push(...page.events); after = page.nextAfter; } while (after !== null && inspected === target);
  if (inspected === target) target.events = list;
}
async function exportData(kind) {
  const {match, imported} = subject(); if (!match) return;
  telemetry('export_requested');
  try {
    if (!imported && !match.offline && ['jsonl','rounds','candidates','cells'].includes(kind)) {
      const url = kind === 'jsonl' ? `/api/matches/${match.id}/bundle?format=jsonl` : `/api/matches/${match.id}/analytics?format=csv&table=${kind}`;
      const response = await fetch(url, {credentials: 'same-origin', headers: bearer ? {Authorization: `Bearer ${bearer}`} : {}});
      if (!response.ok) throw new Error('Export failed. The match must belong to your current session.');
      download(await response.blob(), `${match.id}-${kind}.${kind === 'jsonl' ? 'jsonl' : 'csv'}`); return;
    }
    const bundle = await getBundle();
    if (kind === 'bundle') download(new Blob([JSON.stringify(bundle, null, 2)], {type: 'application/json'}), `${match.id}-audit.json`);
    else if (kind === 'jsonl') download(new Blob([bundle.events.map(e => JSON.stringify(e)).join('\n') + '\n'], {type: 'application/x-ndjson'}), `${match.id}-events.jsonl`);
    else {
      const a = analyze(bundle);
      if (kind === 'analytics') download(new Blob([JSON.stringify(a, null, 2)], {type: 'application/json'}), `${match.id}-analytics.json`);
      else download(new Blob([csv({rounds: a.roundRows, candidates: a.candidateRows, cells: a.cellRows}[kind])], {type: 'text/csv'}), `${match.id}-${kind}.csv`);
    }
  } catch (error) { reportError(error); }
}
function download(blob, name) {
  const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  track('export_data', {export_format: name.split('.').pop()});
}
async function verifyEvidence() {
  $('verify-audit').disabled = true; $('audit-status').textContent = 'Checking the complete event chain and replaying the recorded moves locally…';
  try {
    const bundle = await getBundle(), result = await verifyBundle(bundle, {expectedHead: bundle.head || null});
    $('audit-status').textContent = `Verified ${fmt(result.events)} events and ${fmt(result.rounds)} rounds. ` +
      (result.seedVerified ? 'Committed seed and every spawn verified. ' : 'The active seed is hidden; spawn provenance is not yet independently verified. ') +
      (result.roundedAnswers ? `Jev rounds its numbers to two decimals, and ${fmt(result.roundedAnswers)} of its answers add up only when that is allowed for. The stricter ranking check does not allow for it, so this match cannot count as a verified result. ` : '') +
      'No provider calls were made. This checks evidence consistency, not proof of unaided human play.';
  } catch (error) { $('audit-status').textContent = `Verification failed: ${error.message}`; reportError(error); }
  finally { $('verify-audit').disabled = false; }
}
async function loadLeaderboard() {
  // Rows of the previous scope go at once, and an answer that arrives late is dropped: neither may stand under another scope.
  const mine = ++leaderRequest; $('leader-table').replaceChildren(emptyRow(6, 'Loading…')); $('leader-more').hidden = true; $('leader-context').textContent = `${leaderScope.toUpperCase()} · LOADING`;
  try {
    const data = await api(`/api/leaderboards?scope=${leaderScope}&difficulty=${$('leader-difficulty').value}&period=${$('leader-period').value}&offset=${leaderOffset}`); if (mine !== leaderRequest) return;
    nextLeaderOffset = data.nextOffset; $('leader-more').hidden = nextLeaderOffset === null;
    $('leader-table').replaceChildren(...(data.entries.length ? data.entries.map(entry => {
      const row = document.createElement('tr'); row.append(...[entry.rank, entry.display_name, fmt(entry.human_score), fmt(entry.jev_score), fmt(entry.max_tile), entry.outcome].map(cell)); return row;
    }) : [emptyRow(6, 'No verified scores in this cohort yet. Local practice never appears here.')]));
    $('leader-context').textContent = `${leaderScope.toUpperCase()} · ${$('leader-difficulty').value.toUpperCase()} · ${data.period === 'week' ? 'THIS WEEK (UTC)' : 'ALL TIME'} · Equal scores share a rank. Best verified score per player.`;
  } catch (error) {
    if (mine !== leaderRequest) return;
    // Say which scope failed instead of leaving the previous scope's heading in place.
    $('leader-table').replaceChildren(emptyRow(6, error.message)); $('leader-more').hidden = true;
    $('leader-context').textContent = `${leaderScope.toUpperCase()} · UNAVAILABLE · ${error.message}`;
  }
}
async function refreshIdentity() {
  me = await api('/api/me', {timeoutMs: 12000}); store.set('visited', '1'); loginSettled(Boolean(me.user));
  $('auth-button').textContent = me.user ? `${me.user.display_name} · Sign out` : 'Sign in with Discord';
  $('auth-button').disabled = !me.user && !me.capabilities.discord;
  $('auth-button').title = me.capabilities.discord ? 'Discord identity for verified score tracking' : 'The host must configure Discord credentials first.';
  $('opponent').querySelector('[value=jev]').disabled = !me.capabilities.jev;
  if (!me.capabilities.jev) $('opponent').value = 'local';
  return me;
}
const TABS = ['record', 'players', 'matches', 'leaderboard', 'log', 'decision', 'analytics', 'replay'];
async function showTab(tab) {
  currentTab = tab; clearError('reports-error'); renderSubject();
  selectTab([...document.querySelectorAll('[data-tab]')], $(`report-tab-${tab}`));
  for (const id of TABS) $(id + '-panel').hidden = id !== tab;
  try {
    if (REPORT_TABS.includes(tab)) { await reports.show(tab); return; }
    reports.leave();
    if (tab === 'leaderboard') { leaderOffset = 0; await loadLeaderboard(); return; }
    if (['decision', 'replay'].includes(tab)) await loadInspectedEvents();
    if (currentTab !== tab) return;
    if (tab === 'analytics') { telemetry('analysis_opened'); await refreshAnalytics(); }
    if (tab === 'decision') renderDecision();
    if (tab === 'replay') { renderReplay(); renderProvenance(); }
  } catch (error) { reportError(error); }
}
/** A position in the Jev log, drawn with the game's own tiles. */
function positionBoard({cells, mark}) {
  const text = [0, 4, 8, 12].map(at => cells.slice(at, at + 4).map(v => v || 'empty').join(', ')).join('. ');
  return h('div', {class: 'rp-tiles', role: 'img', 'aria-label': `Board, row by row: ${text}.${Number.isInteger(mark) ? ` The new tile is in row ${Math.floor(mark / 4) + 1}, column ${mark % 4 + 1}.` : ''}`},
    cells.map((v, i) => h('div', {class: `tile${v >= 4096 ? ' large' : ''}${i === mark ? ' is-new' : ''}`, 'data-e': v ? Math.log2(v) : 0, 'aria-hidden': 'true'}, v ? fmt(v) : '')));
}
function setUpReports() {
  const live = () => match && {id: match.id, status: match.status}, names = {easy: 'Easy', normal: 'Normal', hard: 'Hard', jev: 'Jev'};
  const current = () => { const {match, events, imported} = subject(); return match ? {id: match.id, kind: imported ? 'imported' : match.offline ? 'practice' : 'server', events, manifest: match.manifest, finalState: match.state} : {id: null}; };
  reports = createReports({api, model: reportModel, slug: 'slide-score', difficulties: Object.keys(PROFILES).map(d => [d, names[d] ?? d]), subject: Object.assign(current, {live}), inspect: inspectMatch, renderPosition: positionBoard,
    openReplay: round => { replayRound = round; views.go('reports', 'replay'); }, openPlay: () => views.go('play'), hasContext: () => Boolean(me?.context && me.context.expiresAt > Date.now()),
    download: (text, name) => download(new Blob([text], {type: 'application/json'}), name)});
  // Counted on the player's own click, before createViews' listener changes the view.
  const reportOpened = tab => track('select_content', {content_type: 'report', content_id: tab});
  $('view-tab-reports').addEventListener('click', () => { if (views.view !== 'reports') reportOpened(views.tab); });
  views = createViews({tabs: TABS, onShow(view, tab, {changed, focus}) {
    // Until the session is known there is nothing to read; connect() shows the tab as soon as it is.
    if (view === 'reports' && !ready) currentTab = tab;
    else if (view === 'reports') { if (changed && tab !== 'replay') replayRound = null; void showTab(tab); if (focus) $('reports').focus(); }
    else if (changed) $('play-region').focus({preventScroll: true});
  }});
  document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => { if (button.dataset.tab !== currentTab) reportOpened(button.dataset.tab); if (button.dataset.tab !== 'replay') replayRound = null; views.go('reports', button.dataset.tab); }));
  tabKeys($('report-tabs'));
  $('subject-change').addEventListener('click', () => views.go('reports', 'matches'));
  $('subject-live').addEventListener('click', () => followLive());
}
function bind() {
  for (const id of ['human-board', 'jev-board', 'replay-human-board', 'replay-jev-board']) createBoard(id);
  setUpReports();
  $('difficulty').value = store.get('difficulty', 'jev');
  if (!$('difficulty').value) $('difficulty').value = 'jev';
  $('leader-difficulty').value = $('difficulty').value;
  $('telemetry-toggle').checked = telemetryEnabled;
  $('evidence-toggle').checked = store.get('evidence', 'true') === 'true';
  $('decision-content').hidden = !$('evidence-toggle').checked;
  $('new-game').addEventListener('click', () => { if (!me || !match || match.offline) connect(); else if (match?.status === 'active') $('confirm-dialog').showModal(); else startMatch(); });
  $('confirm-new').addEventListener('click', () => { $('confirm-dialog').close(); startMatch(); });
  $('cancel-new').addEventListener('click', () => $('confirm-dialog').close());
  $('rules-button').addEventListener('click', () => $('rules-dialog').showModal());
  $('privacy-button').addEventListener('click', () => $('privacy-dialog').showModal());
  document.querySelectorAll('.dialog-close').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  document.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => { move(Number(button.dataset.action)); $('play-region').focus({preventScroll: true}); }));
  $('play-region').addEventListener('pointerdown', () => $('play-region').focus({preventScroll: true}));
  document.addEventListener('keydown', event => {
    // A browser may leave focus on the hidden board, so the view decides whether a key is a move.
    if (views.view !== 'play' || event.ctrlKey || event.altKey || event.metaKey || event.repeat || event.target.closest('input,select,textarea,button,dialog') ||
        !$('play-region').contains(document.activeElement)) return;
    const action = {ArrowUp: 0, w: 0, W: 0, ArrowRight: 1, d: 1, D: 1, ArrowDown: 2, s: 2, S: 2, ArrowLeft: 3, a: 3, A: 3}[event.key];
    if (action !== undefined) { event.preventDefault(); move(action); }
  });
  let touchStart = null;
  $('human-board').addEventListener('pointerdown', event => { touchStart = {x: event.clientX, y: event.clientY, id: event.pointerId}; $('human-board').setPointerCapture(event.pointerId); });
  $('human-board').addEventListener('pointerup', event => {
    if (!touchStart || touchStart.id !== event.pointerId) return;
    const x = event.clientX - touchStart.x, y = event.clientY - touchStart.y; touchStart = null;
    if (Math.max(Math.abs(x), Math.abs(y)) < 25) return;
    move(Math.abs(x) > Math.abs(y) ? x > 0 ? 1 : 3 : y > 0 ? 2 : 0);
  });
  $('human-board').addEventListener('pointercancel', () => { touchStart = null; });
  $('retry').addEventListener('click', () => move(match.pending?.humanAction, true));
  $('fallback').addEventListener('click', async () => {
    if (!confirm('Switch this match to a local heuristic? It will permanently become unranked.')) return;
    try { match = (await api(`/api/matches/${match.id}/control`, {method: 'POST', body: {action: 'continue_practice'}})).match;
      await syncEvents(); clearError(); renderMatch(); if (match.pending) move(match.pending.humanAction, true);
    } catch (error) { showError(error); }
  });
  $('advance-jev').addEventListener('click', () => { autoOpponent = true; move(null); });
  $('evidence-toggle').addEventListener('change', () => { $('decision-content').hidden = !$('evidence-toggle').checked; store.set('evidence', String($('evidence-toggle').checked)); });
  $('telemetry-toggle').addEventListener('change', () => { telemetryEnabled = $('telemetry-toggle').checked; store.set('telemetry', String(telemetryEnabled)); if (!telemetryEnabled) telemetryQueue = []; });
  $('refresh-analytics').addEventListener('click', () => refreshAnalytics().catch(reportError));
  $('export-summary').addEventListener('click', () => exportData('analytics'));
  $('heatmap-type').addEventListener('change', renderHeatmaps);
  $('replay-slider').addEventListener('input', () => { replayRound = Number($('replay-slider').value); renderReplay(); });
  $('verify-audit').addEventListener('click', verifyEvidence);
  document.querySelectorAll('[data-export]').forEach(button => button.addEventListener('click', () => exportData(button.dataset.export)));
  $('import-bundle').addEventListener('change', async event => {
    const file = event.target.files[0]; if (!file) return;
    try {
      if (file.size > 128 * 1024 * 1024) throw new Error('Import exceeds the 128 MB browser limit. Use the offline CLI verifier.');
      const bundle = JSON.parse(await file.text()); await verifyBundle(bundle);
      inspected = {...fromBundle({...bundle, ranked: false, verified: false}), bundle, imported: true};
      analytics = null; replayRound = null; reports.forget(); await showTab('replay'); $('audit-status').textContent = 'Imported file passed consistency checks. It is here to inspect and is not an official score. Your match in Play is unchanged.';
    } catch (error) { reportError(error); } finally { event.target.value = ''; }
  });
  $('auth-button').addEventListener('click', async () => {
    if (me?.user) { await api('/api/logout', {method: 'POST', body: {}}); location.reload(); }
    else { loginStarted(); location.href = '/api/auth/discord'; }
  });
  document.querySelectorAll('[data-scope]').forEach(button => button.addEventListener('click', () => {
    leaderScope = button.dataset.scope; leaderOffset = 0; document.querySelectorAll('[data-scope]').forEach(b => b.classList.toggle('active', b === button)); loadLeaderboard();
  }));
  for (const id of ['leader-period', 'leader-difficulty']) $(id).addEventListener('change', () => { leaderOffset = 0; loadLeaderboard(); });
  $('leader-more').addEventListener('click', () => { leaderOffset = nextLeaderOffset || 0; loadLeaderboard(); });
  document.addEventListener('visibilitychange', () => telemetry('page_visibility', {visible: !document.hidden}));
  let lastFrame = performance.now(), lastReported = 0;
  function frame(now) {
    if (telemetryEnabled && !document.hidden && now - lastFrame > 120 && now - lastReported > 5000) {
      telemetry('frame_gap', {frameGapMs: now - lastFrame}); lastReported = now;
    }
    lastFrame = now; requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
// True only if this browser has never reached the game service, so no saved duel can be waiting there. When storage
// cannot be read that is unknown, and the answer is no. ("lastMatch" covers visits from before "visited" was kept.)
function firstVisit() {
  try { return localStorage.getItem('visited') === null && localStorage.getItem('lastMatch') === null; } catch { return false; }
}
// Opens the player's duel. Runs on page load, and again from New duel when the first try never reached the service.
async function connect() {
  clearError(); busy = true; renderMatch(); status('Starting your duel…');
  try {
    // startMatch() and loadMatch() clear the banner, so a failed Discord step is shown again once the match is on screen.
    let contextError = null;
    if (!bearer && new URLSearchParams(location.search).has('frame_id')) {
      try { bearer = (await (await import('/activity.js')).signInWithDiscord(api)).token; }
      catch (error) { contextError = `Could not sign in through Discord. ${error.message}`; showError(contextError); }
    }
    await refreshIdentity();
    if (match?.offline) match = null;
    const pendingLaunch = sessionStorage.getItem('jevLaunch');
    if (pendingLaunch && me.user) {
      try { const response = await api('/api/context', {method: 'POST', body: {launchToken: pendingLaunch}}); me.context = response.context; }
      catch (error) { contextError = `Could not claim this Discord channel launch: ${error.message}`; showError(contextError); }
      finally { sessionStorage.removeItem('jevLaunch'); }
    } else if (pendingLaunch) status('Sign in with the Discord account that launched this game to claim its channel context.');
    // Auto-start: the duel is live as soon as the page is. An active match is
    // resumed first, so a reload rejoins rather than opening a second one and
    // the server's active-match check still owns duplicate prevention.
    // startMatch() reads $('opponent'), which is already pinned to 'local' when
    // the Jev key is absent, so an auto-started game is never labeled jev
    // unless it really ran against the model. It is unranked for everyone; a
    // saved ranked duel stays ranked when it is resumed.
    // Both paths leave focus on the play area, so the first key press is a move.
    if (me.activeMatchId) { await loadMatch(me.activeMatchId); $('play-region').focus({preventScroll: true}); }
    else await startMatch({auto: true});
    if (contextError) showError(contextError);
  } catch (error) {
    showError(error);
    // The service did not answer at all. Only a first visit gets a practice board: anyone else may have a saved duel.
    if (!me && !bearer && firstVisit()) {
      ({match, events} = await startPractice($('difficulty').value)); analytics = null; replayRound = null;
      showError('The game service is not responding. This is practice against a local heuristic in your browser, not Jev: unranked and not recorded.');
      $('play-region').focus({preventScroll: true});
    }
  } finally {
    busy = false; ready = true; renderMatch(); if (!match) status('Could not start your duel. Choose New duel to try again.');
    if (views.view === 'reports') void showTab(currentTab);
  }
}
async function boot() {
  bind();
  // Launch proof survives the OAuth round trip only in sessionStorage, not a referrer or server URL.
  const launch = new URLSearchParams(location.hash.slice(1)).get('launch');
  if (launch) { sessionStorage.setItem('jevLaunch', launch); history.replaceState(null, '', location.pathname); }
  views.start();
  await connect();
}
boot();
