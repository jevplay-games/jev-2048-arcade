/** The Reports view: scoped results, players, match explorer, and the per-turn Jev log with Jagged evidence.
 *  Byte-identical in Slide Score and Box Score; the page passes in everything game-specific. Real data only: a figure with
 *  no data says so. Nothing here sends anything anywhere: evidence is built for review and saved to the player's device. */
import {ReportError, counted, errorText, flagEvidence} from './report-core.js';
const $ = id => document.getElementById(id);
/** Creates an element. Text goes in as text nodes, so recorded content can never become markup. */
export function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === 'on') for (const [type, handler] of Object.entries(value)) node.addEventListener(type, handler);
    else if (name === 'hidden' || name === 'disabled') node[name] = true;
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false)); return node;
}
/** Replaces an element's contents, leaving out parts that do not apply (replaceChildren would print "null"). */
const fill = (node, ...children) => node.replaceChildren(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
const svg = (tag, attributes, text) => { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, String(v)); if (text !== undefined) node.textContent = text; return node; };
const number = (v, places = 0) => v.toLocaleString(undefined, {minimumFractionDigits: 0, maximumFractionDigits: places});
const FORMATS = {int: v => number(v), dec1: v => number(v, 1), dec2: v => number(v, 2), dec3: v => number(v, 3), signed: v => `${v > 0 ? '+' : ''}${number(v, 1)}`, pct: v => `${number(v * 100, 1)}%`, ms: v => `${number(v, v < 10 ? 1 : 0)} ms`,
  rate: v => `${number(v.k / v.n * 100, 1)}% (${number(v.k)} of ${number(v.n)})`, date: v => new Date(v).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'}), text: String,
  outcome: v => ({win: 'Won', loss: 'Lost', draw: 'Draw', unfinished: 'Unfinished'}[v] ?? String(v))};
export const show = (value, format = 'text') => value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value)) ? format === 'rate' ? 'No data' : 'Not recorded' : FORMATS[format](value);
/** Makes a role="tablist" work with the arrow, Home and End keys. Only the selected tab is in the Tab order. */
export function tabKeys(list) {
  list.addEventListener('keydown', event => {
    const step = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[event.key];
    if (!step && event.key !== 'Home' && event.key !== 'End') return;
    const tabs = [...list.querySelectorAll('[role="tab"]')].filter(t => !t.hidden && !t.disabled), at = tabs.indexOf(document.activeElement); if (at < 0) return;
    event.preventDefault(); const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(at + step + tabs.length) % tabs.length];
    next.focus(); next.click(); next.focus(); // stay on the tabs, so the arrow keys keep working
  });
}
export function selectTab(tabs, selected) { for (const tab of tabs) { const on = tab === selected; tab.setAttribute('aria-selected', String(on)); tab.setAttribute('tabindex', on ? '0' : '-1'); tab.classList.toggle('active', on); } }

/** Play and Reports: two top-level views of one page. Switching only shows and hides them, so the game underneath is never
 *  reloaded, resigned or moved. The address remembers the view, and the browser's Back button returns to the last one. */
export function createViews({tabs: names, onShow}) {
  const buttons = {play: $('view-tab-play'), reports: $('view-tab-reports')}, panels = {play: $('main'), reports: $('reports')}, skip = document.querySelector('.jv-skip'), skipTo = {play: [skip?.getAttribute('href'), skip?.textContent], reports: ['#reports', 'Skip to reports']};
  let view = 'play', tab = names[0];
  const read = hash => { const [, name, sub] = /^#(reports)(?:\/([\w-]+))?$/.exec(hash ?? '') ?? []; return {view: name ? 'reports' : 'play', tab: names.includes(sub) ? sub : tab}; };
  function apply(next, focus) {
    const changed = next.view !== view; ({view, tab} = next);
    for (const name of ['play', 'reports']) panels[name].hidden = name !== view;
    selectTab(Object.values(buttons), buttons[view]);
    if (skip) { skip.setAttribute('href', skipTo[view][0]); skip.textContent = skipTo[view][1]; }
    onShow(view, tab, {changed, focus});
  }
  const address = () => view === 'play' ? location.pathname + (location.search ?? '') : `#reports/${tab}`;
  function go(nextView, nextTab = tab, {focus = false} = {}) { const changed = nextView !== view || nextTab !== tab; apply({view: nextView, tab: nextTab}, focus); if (changed) try { history.pushState?.(null, '', address()); } catch { /* A sandboxed frame may refuse; the view has changed all the same. */ } }
  for (const [name, button] of Object.entries(buttons)) button.addEventListener('click', () => go(name));
  tabKeys($('view-tabs')); globalThis.addEventListener?.('popstate', () => apply(read(location.hash), false));
  return {go, start: () => apply(read(location.hash), false), get view() { return view; }, get tab() { return tab; }};
}

const FLAGS = 'jev-report-flags';
function readFlags() { try { const v = JSON.parse(localStorage.getItem(FLAGS) ?? '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; } }
function writeFlag(key, flag) {
  const flags = readFlags(); if (flag) flags[key] = flag; else delete flags[key];
  try { localStorage.setItem(FLAGS, JSON.stringify(Object.fromEntries(Object.entries(flags).slice(-200)))); return true; } catch { return false; }
}
const PAGE = 25;
export const REPORT_TABS = ['record', 'players', 'matches', 'log'];
/** api(path) → JSON. model → the game's report-model. subject() → the match being inspected. */
export function createReports({api, model, subject, inspect, difficulties, renderPosition, openReplay, openPlay, hasContext, download, slug}) {
  const filters = {scope: 'mine', period: 'all', difficulty: 'all', opponent: 'all', ranked: 'all', outcome: 'all', model: 'all', sort: 'newest'};
  let current = 'record', request = 0, offset = 0, models = [], log = null, logPage = 0, logFilter = 'all', logSort = 'turn', detailRequest = 0;
  const busy = (panel, text) => fill(panel, h('p', {class: 'rp-empty', role: 'status'}, text));
  const scopeOf = () => current === 'players' && filters.scope === 'mine' ? 'world' : filters.scope;

  /* ---- Building blocks ---- */
  function table({title, note, columns, rows, empty = 'No data for these filters yet.', action, level = 'h3'}) {
    const isText = c => ['text', 'outcome', 'date'].includes(c.format);
    return h('section', {class: 'rp-block'}, title && h(level, {}, title), note && h('p', {class: 'rp-note'}, note), !rows.length ? h('p', {class: 'rp-empty'}, empty) :
      h('div', {class: 'rp-scroll', tabindex: '0', role: 'group', 'aria-label': `${title ?? 'Results'} table`}, h('table', {class: 'rp-table'}, h('thead', {}, h('tr', {}, columns.map(c => h('th', {scope: 'col', class: isText(c) ? null : 'rp-num'}, c.label)), action && h('th', {scope: 'col'}, action.label))),
        h('tbody', {}, rows.map(row => h('tr', {class: row.rowClass}, columns.map((c, i) => h(i ? 'td' : 'th', {scope: i ? null : 'row', class: isText(c) ? null : 'rp-num'}, c.format === 'outcome' && row.status && row[c.key] === 'unfinished' ? `Unfinished (${row.status})` : show(row[c.key], c.format))), action && h('td', {}, action.cell(row))))))));
  }
  const facts = rows => h('dl', {class: 'rp-facts'}, rows.map(({label, value, format}) => h('div', {}, h('dt', {}, label), h('dd', {}, show(value, format)))));
  function select(label, key, options, onChange, value) {
    const node = h('select', {'data-filter': key, on: {change: () => onChange(node.value)}}, options.map(([v, text]) => h('option', {value: v}, text))); node.value = value; return h('label', {class: 'rp-field'}, label, node);
  }
  function trendChart({unit, points}) {
    const width = 640, height = 190, left = 34, bottom = 160, top = 10, peak = Math.max(1, ...points.map(p => p.decided)), max = peak <= 4 ? 4 : Math.ceil(peak / 4) * 4, slot = (width - left - 6) / points.length, bar = Math.min(44, slot * .72);
    const label = `Finished matches per ${unit}: wins, draws and losses. The same figures are in the table below.`, chart = svg('svg', {viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label, class: 'rp-chart'});
    for (let i = 0; i <= 4; i++) { const y = bottom - (bottom - top) * i / 4; chart.append(svg('line', {x1: left, x2: width, y1: y, y2: y, class: 'rp-grid'}), svg('text', {x: left - 6, y: y + 4, 'text-anchor': 'end'}, number(max * i / 4))); }
    points.forEach((p, i) => { let y = bottom; const x = left + 6 + i * slot + (slot - bar) / 2;
      for (const [key, name] of [['wins', 'won'], ['draws', 'drawn'], ['losses', 'lost']]) if (p[key]) { const size = p[key] / max * (bottom - top); y -= size; const block = svg('rect', {x, y, width: bar, height: size, class: `rp-bar-${key}`}); block.append(svg('title', {}, `${p.label}: ${p[key]} ${name}`)); chart.append(block);
        if (key === 'losses') for (let line = y + 5; line < y + size - 1; line += 6) chart.append(svg('line', {x1: x, x2: x + bar, y1: line, y2: line, class: 'rp-hatch'})); } });
    chart.append(svg('text', {x: left + 6, y: height - 6}, points[0].label)); if (points.length > 1) chart.append(svg('text', {x: width, y: height - 6, 'text-anchor': 'end'}, points.at(-1).label)); return chart;
  }

  /* ---- Filters and scoped panels ---- */
  function renderFilters() {
    const box = $('report-filters'); box.hidden = !['record', 'players', 'matches'].includes(current); if (box.hidden) return;
    const scope = scopeOf(), change = key => value => { filters[key] = value; offset = 0; void load(); };
    const scopes = [['mine', 'My record'], ['world', 'World'], ['server', 'This server'], ['channel', 'This channel']].filter(([v]) => current !== 'players' || v !== 'mine');
    const group = h('div', {class: 'rp-scopes', role: 'group', 'aria-label': 'Whose results'}, scopes.map(([value, text]) => h('button', {type: 'button', class: 'rp-chip', 'data-scope-filter': value, 'aria-pressed': String(value === scope), on: {click: () => { filters.scope = value; offset = 0; void load().then(() => box.querySelector(`[data-scope-filter="${value}"]`)?.focus()); }}}, text)));
    const fields = [select('Period', 'period', [['all', 'All time'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['90d', 'Last 90 days']], change('period'), filters.period),
      select('Difficulty', 'difficulty', [['all', 'All'], ...difficulties], change('difficulty'), filters.difficulty),
      select('Jev version', 'model', [['all', 'All'], ...[...new Set([...models, ...(filters.model === 'all' ? [] : [filters.model])])].map(m => [m, m])], change('model'), filters.model)];
    if (scope === 'mine') fields.push(select('Opponent', 'opponent', [['all', 'All'], ['jev', 'Jev'], ['local', 'Local practice']], change('opponent'), filters.opponent), select('Type', 'ranked', [['all', 'All'], ['ranked', 'Ranked'], ['unranked', 'Unranked']], change('ranked'), filters.ranked));
    fields.push(select('Result', 'outcome', [['all', 'All'], ['win', 'Won'], ['loss', 'Lost'], ['draw', 'Draw'], ...(scope === 'mine' ? [['unfinished', 'Unfinished']] : [])], change('outcome'), filters.outcome));
    if (current === 'matches') fields.push(select('Sort by', 'sort', [['newest', 'Newest'], ['oldest', 'Oldest'], ['best', 'Best score'], ['margin', 'Biggest win'], ['closest', 'Closest']], change('sort'), filters.sort));
    fill(box, group, h('div', {class: 'rp-fields'}, fields), h('p', {class: 'rp-note'}, scope === 'mine' ? 'All your matches, practice included. Only you can see this.' : `Verified ranked matches against Jev ${scope === 'world' ? 'by every player' : `started from this Discord ${scope}`}. Names are the ones on the leaderboard. Other players’ move logs are never shown.`));
  }
  const sampleNote = s => s.capped ? `Based on the newest ${number(s.read)} of ${counted(s.total, 'match', 'matches')} in this period.` : `Showing ${number(s.matches)} of ${counted(s.total, 'match', 'matches')} in this period.`;
  /** Scoped results exist only in the tab on screen, and only for the scope last asked for. Every load and every tab change
   *  empties all three panels first, hidden ones too, and drops answers still on their way. A tab loads again when it opens. */
  function clearScoped() { request++; for (const tab of ['record', 'players', 'matches']) fill($(`${tab}-panel`)); }
  async function load() {
    clearScoped(); const mine = request, tab = current, panel = $(`${tab}-panel`), scope = scopeOf(); renderFilters();
    if ((scope === 'server' || scope === 'channel') && !hasContext()) { fill(panel, h('p', {class: 'rp-empty'}, `Open the game from its Discord command to see this ${scope}. The link proves which ${scope} you came from, and it expires after a while.`)); return; }
    busy(panel, 'Loading…');
    const {sort, ...rest} = filters, query = new URLSearchParams({...rest, scope, sort: tab === 'matches' ? sort : 'newest', offset: String(tab === 'record' ? 0 : offset)});
    if (scope !== 'mine' && filters.outcome === 'unfinished') query.set('outcome', 'all');
    try {
      const data = await api(`/api/reports/${tab === 'record' ? 'overview' : tab}?${query}`); if (mine !== request) return;
      if (models.join() !== data.models.join()) { models = data.models; renderFilters(); }
      ({record: renderRecord, players: renderPlayers, matches: renderMatches})[tab](panel, data);
    } catch (error) { if (mine === request) fill(panel, h('p', {class: 'rp-empty', role: 'alert'}, `Reports could not load. ${error.message}`), h('button', {type: 'button', class: 'button', on: {click: () => void load()}}, 'Try again')); }
  }
  function renderRecord(panel, data) {
    if (!data.sample.matches) { fill(panel, h('p', {class: 'rp-empty'}, data.sample.total ? 'No matches fit these filters.' : data.scope === 'mine' ? 'You have no recorded matches yet. Play one and it appears here.' : 'No verified ranked matches here yet. Practice games are not counted.')); return; }
    const d = data.decisions;
    fill(panel, h('div', {class: 'rp-kpis'}, data.kpis.map(k => h('div', {class: 'rp-kpi'}, h('span', {}, k.label), h('strong', {}, k.format === 'rate' ? k.value ? show(k.value.k / k.value.n, 'pct') : 'No data' : show(k.value, k.format)), h('small', {}, [k.format === 'rate' && k.value ? `${k.value.k} of ${k.value.n} finished. ` : '', k.detail, k.best !== undefined && k.best !== null ? `. Highest ${show(k.best, k.bestFormat)}` : ''].join(''))))),
      h('p', {class: 'rp-note'}, sampleNote(data.sample)),
      h('section', {class: 'rp-block'}, h('h3', {}, 'Results over time'), data.trend.points.some(p => p.decided) ? [h('p', {class: 'rp-legend'}, h('i', {class: 'rp-key rp-key-wins', 'aria-hidden': 'true'}), data.scope === 'mine' ? 'You won' : 'Player won', h('i', {class: 'rp-key rp-key-draws', 'aria-hidden': 'true'}), 'Draw', h('i', {class: 'rp-key rp-key-losses', 'aria-hidden': 'true'}), 'Opponent won'), trendChart(data.trend)] : h('p', {class: 'rp-empty'}, 'No finished matches to chart yet.'),
        h('details', {class: 'rp-details'}, h('summary', {}, `Every ${data.trend.unit} as a table (UTC)`), table({columns: [{key: 'label', label: data.trend.unit === 'week' ? 'Week from' : 'Day', format: 'text'}, ...data.sections[0].columns.slice(1)], rows: data.trend.points}))),
      ...data.sections.map(table),
      h('h2', {class: 'rp-heading'}, 'How the opponent decided'), h('p', {class: 'rp-note'}, d.turns ? `Measured over ${counted(d.turns, 'turn')} from the newest ${number(d.matches)} of ${counted(d.of, 'match', 'matches')}.` : 'No turns recorded for these matches yet.'), ...(d.turns ? d.sections.map(s => table({...s, empty: s.id === 'errors' ? 'No errors recorded.' : 'Jev made no decisions in these matches.'})) : []));
  }
  const pager = (data, word) => h('div', {class: 'rp-pager'}, h('span', {}, data.total ? `${number(offset + 1)} to ${number(offset + data.rows.length)} of ${number(data.total)} ${word}` : ''),
    offset > 0 && h('button', {type: 'button', class: 'button', on: {click: () => { offset = Math.max(0, offset - PAGE); void load(); }}}, 'Previous'), data.nextOffset !== null && h('button', {type: 'button', class: 'button', on: {click: () => { offset = data.nextOffset; void load(); }}}, 'Next'));
  function renderPlayers(panel, data) {
    if (!data.total) { fill(panel, h('p', {class: 'rp-empty'}, 'No player has a verified ranked match here yet. Sign in with Discord and play a ranked match to be the first.')); return; }
    const detail = h('div', {class: 'rp-player', tabindex: '-1'});
    const open = row => { fill(detail, h('h2', {class: 'rp-heading'}, row.name, row.you ? ' (you)' : ''), h('p', {class: 'rp-note'}, `${counted(row.matches, 'verified ranked match', 'verified ranked matches')}. Win rate ${show(row.winRate, 'rate')}.`), ...row.detail.sections.map(table), table({title: 'Latest matches', columns: data.recentColumns, rows: row.detail.recent})); detail.focus(); detail.scrollIntoView?.({block: 'start'}); };
    fill(panel, h('p', {class: 'rp-note'}, sampleNote(data.sample)), table({title: 'Players', columns: data.columns, rows: data.rows.map(r => ({...r, name: r.you ? `${r.name} (you)` : r.name, source: r})), action: {label: 'Breakdown', cell: row => h('button', {type: 'button', class: 'button', 'aria-label': `Show breakdown for ${row.name}`, on: {click: () => open(row.source)}}, 'Show')}}), pager(data, 'players'), detail);
  }
  function renderMatches(panel, data) {
    if (!data.total) { fill(panel, h('p', {class: 'rp-empty'}, data.sample.total ? 'No matches fit these filters.' : 'No matches here yet.')); return; }
    const live = subject.live();
    fill(panel, h('p', {class: 'rp-note'}, sampleNote(data.sample)), table({title: 'Matches', columns: data.columns, rows: data.rows, action: {label: 'Jev log', cell: row => !row.id ? 'Private to the player' : h('div', {class: 'rp-actions'}, h('button', {type: 'button', class: 'button', 'data-open-match': row.id, on: {click: () => void inspect(row.id)}}, 'Open'), row.id === live?.id && live.status === 'active' && h('button', {type: 'button', class: 'button', on: {click: openPlay}}, 'Resume'))}}), pager(data, 'matches'));
  }

  /* ---- The Jev log ---- */
  const flagKey = turn => `${slug}:${subject().id}:${turn}`;
  async function loadLog({keepPage = false} = {}) {
    const mine = ++request, s = subject(), panel = $('log-panel'); if (!keepPage) logPage = 0;
    if (!s.id) { fill(panel, h('p', {class: 'rp-empty'}, 'There is no match to show yet. Start one in Play, or open one from Matches.')); return; }
    if (log?.id !== s.id) busy(panel, 'Loading the log…');
    try {
      let turns = [];
      if (s.kind === 'server') { let after = 0; do { const page = await api(`/api/reports/matches/${s.id}/turns?after=${after}`); if (mine !== request) return; turns.push(...page.turns); after = page.nextAfter; if (after !== null && turns.length % 300 < 60) busy(panel, `Loading the log… ${number(turns.length)} turns so far`); } while (after !== null); }
      else turns = model.groupTurns(s.events, s.manifest).map(model.compactTurn);
      log = {id: s.id, kind: s.kind, turns}; renderLog();
    } catch (error) { if (mine === request) fill(panel, h('p', {class: 'rp-empty', role: 'alert'}, `The log could not load. ${error.message}`), h('button', {type: 'button', class: 'button', on: {click: () => void loadLog()}}, 'Try again')); }
  }
  const FILTERS = {all: ['All turns', () => true], jev: ['Jev’s decisions', t => t.source === 'jev'], gap: ['Below the search baseline', t => t.source === 'jev' && t.agree === false], low: ['Confidence under 50%', t => t.source === 'jev' && Number.isFinite(t.confidence) && t.confidence < .5],
    override: ['Changed by the game after Jev', t => t.overridden], errors: ['Errors or retries', t => t.errors.length > 0 || t.attempts > 1], other: ['Not decided by Jev', t => t.source !== 'jev'], flagged: ['Flagged by you', t => Boolean(readFlags()[flagKey(t.turn)])]};
  const SORTING = {turn: ['Turn order', (a, b) => a.turn - b.turn], gap: ['Largest baseline gap', (a, b) => (b.gap ?? -1) - (a.gap ?? -1)], confidence: ['Lowest confidence', (a, b) => (a.confidence ?? 2) - (b.confidence ?? 2)], slow: ['Slowest', (a, b) => (b.latencyMs ?? -1) - (a.latencyMs ?? -1)]};
  function renderLog() {
    const flags = readFlags(), rows = log.turns.filter(FILTERS[logFilter][1]).sort((a, b) => SORTING[logSort][1](a, b) || a.turn - b.turn), pages = Math.max(1, Math.ceil(rows.length / PAGE)); logPage = Math.min(logPage, pages - 1);
    const page = rows.slice(logPage * PAGE, (logPage + 1) * PAGE), count = log.turns.filter(t => t.source === 'jev').length, sources = model.SOURCES;
    const notes = t => [t.status === 'unresolved' ? 'No move made' : null, t.overridden ? 'Changed by the game' : null, t.attempts > 1 ? `${t.attempts} tries` : null, ...new Set(t.errors.map(errorText)), flags[flagKey(t.turn)] ? 'Flagged' : null].filter(Boolean).join('. ') || 'None';
    const change = (set) => value => { set(value); logPage = 0; renderLog(); };
    fill($('log-panel'), h('p', {class: 'rp-note'}, `${counted(log.turns.length, 'opponent turn')}, ${number(count)} decided by Jev. ${log.kind === 'practice' ? 'This is browser practice against local code. Jev was not involved.' : log.kind === 'imported' ? 'This is an imported file, so its decisions cannot be flagged.' : 'Only you can open this log.'}`),
      h('div', {class: 'rp-fields'}, select('Show', 'log', Object.entries(FILTERS).map(([k, [text]]) => [k, text]), change(v => { logFilter = v; }), logFilter), select('Sort by', 'log-sort', Object.entries(SORTING).map(([k, [text]]) => [k, text]), change(v => { logSort = v; }), logSort)),
      table({title: 'Turn by turn', empty: log.turns.length ? 'No turns fit this filter.' : 'No opponent turns yet. They appear here as the match is played.', columns: [{key: 'turn', label: 'Turn', format: 'int'}, {key: 'chosen', label: 'Chosen by', format: 'text'}, {key: 'moveText', label: 'Move played', format: 'text'}, {key: 'favored', label: 'Jev favored', format: 'text'}, {key: 'confidenceText', label: 'Confidence', format: 'text'}, {key: 'gapText', label: 'Baseline gap', format: 'text'}, {key: 'latencyMs', label: 'Decision time', format: 'ms'}, {key: 'notes', label: 'Notes', format: 'text'}],
        rows: page.map(t => ({...t, chosen: t.status === 'unresolved' ? 'Nobody yet' : sources[t.source]?.label ?? 'Not recorded', moveText: t.move ?? 'None', favored: t.source === 'jev' ? t.proposal ?? 'Not recorded' : 'Not asked', confidenceText: t.source === 'jev' ? show(t.confidence, 'pct') : 'Not asked', gapText: t.gap === null ? 'Not measured' : show(t.gap, 'dec3'), notes: notes(t)})),
        action: {label: 'Details', cell: row => h('button', {type: 'button', class: 'button', 'data-turn': row.key, 'aria-label': `Inspect turn ${row.turn}`, on: {click: () => void openTurn(row)}}, 'Inspect')}}),
      h('div', {class: 'rp-pager'}, h('span', {}, `Page ${logPage + 1} of ${pages}`), logPage > 0 && h('button', {type: 'button', class: 'button', on: {click: () => { logPage--; renderLog(); }}}, 'Previous'), logPage < pages - 1 && h('button', {type: 'button', class: 'button', on: {click: () => { logPage++; renderLog(); }}}, 'Next')),
      h('div', {id: 'turn-detail', tabindex: '-1'}));
  }
  async function openTurn(row) {
    const mine = ++detailRequest, s = subject(), box = $('turn-detail'); busy(box, `Loading turn ${row.turn}…`);
    try {
      const turn = s.kind === 'server' ? (await api(`/api/reports/matches/${s.id}/turns/${row.key}`)).turn : model.turnDetail(model.groupTurns(s.events, s.manifest).find(t => t.key === row.key), s.manifest, {finalState: s.finalState});
      if (mine !== detailRequest || subject().id !== s.id) return;
      renderTurn(box, turn, s); box.focus(); box.scrollIntoView?.({block: 'start'});
    } catch (error) { if (mine === detailRequest) fill(box, h('p', {class: 'rp-empty', role: 'alert'}, `This turn could not load. ${error.message}`)); }
  }
  function renderTurn(box, t, s) {
    const at = log.turns.findIndex(x => x.key === t.key), step = (n, text) => log.turns[at + n] && h('button', {type: 'button', class: 'button', on: {click: () => void openTurn(log.turns[at + n])}}, text);
    const board = (title, position) => h('figure', {class: 'rp-position'}, h('figcaption', {}, h('b', {}, title), position ? position.note : 'Not recorded'), position && renderPosition(position));
    const tag = c => [c.chosen && 'Played', c.proposed && 'Jev’s pick', t.attribution.jev && !c.offered && 'Not shown to Jev'].filter(Boolean).join(', ') || 'Not played';
    fill(box, h('div', {class: 'rp-turn-head'}, h('div', {}, h('h2', {class: 'rp-heading'}, `Turn ${t.turn}: ${t.actualMove ? t.actualMove.label : 'no move made'}`), h('p', {}, h('b', {class: t.attribution.jev ? 'rp-tag rp-tag-jev' : 'rp-tag'}, t.attribution.label), ' ', t.attribution.text)), h('div', {class: 'rp-actions'}, step(-1, 'Previous turn'), step(1, 'Next turn'), t.replay !== null && h('button', {type: 'button', class: 'button', on: {click: () => openReplay(t.replay)}}, 'Open in replay'))),
      t.missing.length ? h('p', {class: 'rp-missing'}, h('b', {}, 'Not recorded for this turn: '), t.missing.join('. '), '.') : null,
      h('div', {class: 'rp-positions'}, board('Before the move', t.position), board('After the move', t.afterPosition)),
      h('section', {class: 'rp-block'}, h('h3', {}, 'What Jev favored and what was played'), facts([{label: 'Jev favored', value: t.proposalMove?.label ?? (t.attribution.jev ? null : 'Jev was not the one deciding')}, {label: 'Played', value: t.actualMove?.label ?? 'No move'}, {label: 'Confidence', value: t.attribution.jev ? t.confidence : 'Not asked', format: t.attribution.jev ? 'pct' : 'text'}]), [t.proposalMove?.basis, t.override?.text, t.quality?.text].filter(Boolean).map(text => h('p', {class: 'rp-note'}, text))),
      table({title: 'Legal moves, in fixed order', columns: [{key: 'order', label: '#', format: 'int'}, {key: 'label', label: 'Move', format: 'text'}, {key: 'tag', label: 'Status', format: 'text'}, ...t.candidateColumns], rows: t.candidates.map(c => ({...c, tag: tag(c), rowClass: c.chosen ? 'rp-chosen' : null})), empty: t.source === 'finished' ? 'There were no legal moves.' : 'The legal moves were not recorded.'}),
      h('section', {class: 'rp-block'}, h('h3', {}, 'Questions and answers'), h('p', {class: 'rp-note'}, 'Jev returns choices or scores with probabilities. It gives no reasons, so none are shown.'), t.questions.length ? t.questions.map(question) : h('p', {class: 'rp-empty'}, t.attribution.jev ? 'The questions were not recorded.' : 'Jev was not asked, or its question was not recorded.')),
      h('div', {class: 'rp-columns'}, h('section', {class: 'rp-block'}, h('h3', {}, 'Outcome'), facts(t.outcome)), h('section', {class: 'rp-block'}, h('h3', {}, 'Timing'), facts(t.timing)), h('section', {class: 'rp-block'}, h('h3', {}, 'Versions'), facts([{label: 'Model', value: t.model ?? (t.attribution.jev ? null : 'No model used')}, {label: 'Difficulty', value: t.difficulty}, ...Object.entries(t.versions).map(([label, value]) => ({label, value})), {label: 'Recorded', value: t.at && Date.parse(t.at), format: 'date'}]))),
      table({title: 'Requests to Jev', columns: [{key: 'attempt', label: 'Try', format: 'int'}, {key: 'http', label: 'HTTP status', format: 'text'}, {key: 'latencyMs', label: 'Time', format: 'ms'}, {key: 'result', label: 'Result', format: 'text'}, {key: 'inputTokens', label: 'Input tokens', format: 'int'}, {key: 'outputTokens', label: 'Output tokens', format: 'int'}], rows: t.attemptLog.map(a => ({...a, http: a.httpStatus === null ? 'No response' : String(a.httpStatus), result: a.errorCode ? errorText(a.errorCode) : 'Usable answer'})), empty: 'No request was sent for this turn.'}),
      flagForm(t, s));
  }
  function question(q) {
    const a = q.answer, cell = (key, text) => { const p = a?.probabilities?.find(x => x.key === key)?.p; return {option: text, p: p ?? null}; };
    return h('details', {class: 'rp-details'}, h('summary', {}, q.label, a ? `: ${show(a.value, typeof a.value === 'number' ? 'dec2' : 'text')}, ${show(a.confidence, 'pct')} confidence` : ': no answer recorded'), h('p', {class: 'rp-note'}, q.instructions || 'The instructions were not recorded.'), a && h('p', {class: 'rp-note'}, a.scale), table({columns: [{key: 'option', label: q.type === 'score' ? 'Level' : 'Option', format: 'text'}, {key: 'p', label: 'Probability', format: 'pct'}], rows: q.criteria.map(c => cell(c.key, q.type === 'score' ? `${c.key}: ${c.text}` : c.text))}));
  }
  /* Flagging: the player picks a better move and says why, reviews the exact file, then saves it. Nothing is uploaded. */
  function flagForm(t, s) {
    const heading = h('h3', {}, 'Report a bad decision (Jagged)');
    if (!t.attribution.jev || s.kind !== 'server') return h('section', {class: 'rp-block rp-flag'}, heading, h('p', {class: 'rp-note'}, t.attribution.jev ? 'Only decisions recorded by the game server can be reported. This one came from a file.' : 'Jev did not choose this move, so it cannot be reported as a Jev decision.'));
    const saved = readFlags()[flagKey(t.turn)], options = t.candidates.filter(c => !c.chosen);
    if (!options.length) return h('section', {class: 'rp-block rp-flag'}, heading, h('p', {class: 'rp-note'}, 'The other legal moves were not recorded, so a better one cannot be named.'));
    const move = h('select', {id: 'flag-move'}, h('option', {value: ''}, 'Choose a move'), options.map(c => h('option', {value: c.id}, c.label))), reason = h('textarea', {id: 'flag-reason', rows: '3', maxlength: '600', 'aria-describedby': 'flag-help'}), status = h('p', {class: 'rp-note', id: 'flag-status', role: 'status'}, saved ? 'You flagged this decision on this device.' : ''), review = h('div', {id: 'flag-review'});
    move.value = saved?.expected && options.some(c => String(c.id) === saved.expected) ? saved.expected : ''; reason.value = saved?.reason ?? '';
    const reset = () => fill(review); move.addEventListener('change', reset); reason.addEventListener('input', reset);
    const build = h('button', {type: 'button', class: 'button', id: 'flag-build', on: {click: async () => {
      build.disabled = true; reset();
      try {
        const {evidence} = await api(`/api/reports/matches/${s.id}/turns/${t.key}/evidence`), picked = evidence.legalCandidates.find(c => String(c.id) === move.value);
        const file = flagEvidence(evidence, {expected: picked?.id, reason: reason.value}), text = JSON.stringify(file, null, 2), kept = writeFlag(flagKey(t.turn), {expected: move.value, reason: file.report.reason});
        status.textContent = kept ? 'Flag saved on this device.' : 'This browser would not save the flag, but you can still download the evidence.';
        fill(review, h('h4', {}, 'Check the file before you save it'), h('ul', {class: 'rp-list'}, h('li', {}, 'In the file: the position, the legal moves, Jev’s questions and answers, timing, versions, the move played, your better move and your reason.'), h('li', {}, 'Left out: your name, account, match ID, Discord server and channel, sign-in details and anything not yet revealed in the game.'), file.report.reason.includes('[removed]') && h('li', {}, 'Part of your reason looked like a contact, link or ID and was replaced with [removed].')),
          h('pre', {class: 'rp-json', tabindex: '0', 'aria-label': 'Evidence file'}, text), h('button', {type: 'button', class: 'button primary', id: 'flag-download', on: {click: () => { download(text, `jagged-${slug}-turn-${t.turn}-${file.evidenceId}.json`); status.textContent = 'Saved to your device. Nothing was sent. You can attach the file to a report to TypeSafe.'; }}}, 'Download evidence (JSON)'));
      } catch (error) { status.textContent = error instanceof ReportError || error.message ? error.message : 'The evidence could not be built.'; }
      finally { build.disabled = false; }
    }}}, 'Review evidence');
    const clear = saved && h('button', {type: 'button', class: 'button', on: {click: () => { writeFlag(flagKey(t.turn), null); move.value = ''; reason.value = ''; reset(); status.textContent = 'Flag removed.'; }}}, 'Remove flag');
    return h('section', {class: 'rp-block rp-flag'}, heading, h('p', {class: 'rp-note', id: 'flag-help'}, 'Pick the move you think was better and say why. Nothing is sent: you review a file and save it yourself. Leave out names and contact details.'), h('label', {class: 'rp-field'}, 'Better move', move), h('label', {class: 'rp-field'}, 'Why it is better', reason), h('div', {class: 'rp-actions'}, build, clear), status, review);
  }
  return {show(tab) { if (tab !== current) offset = 0; current = tab; clearScoped(); renderFilters(); return tab === 'log' ? loadLog({keepPage: log?.id === subject().id}) : load(); }, leave() { clearScoped(); $('report-filters').hidden = true; }, forget() { log = null; }};
}
