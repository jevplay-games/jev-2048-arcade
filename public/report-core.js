/** Reports: pure aggregation and text safety, shared by the server and the page. No I/O, no database, no DOM.
 *  This file is byte-identical in Slide Score and Box Score; everything game-specific is passed in as a spec.
 *  Rules kept throughout: every rate carries its numerator and denominator, every average carries its sample size,
 *  and a value that was not recorded is null (shown as "Not recorded"), never zero. */
export const REPORTS_VERSION = 'reports-v1';
export const SCOPES = ['mine', 'world', 'server', 'channel'];
export const PERIODS = {'7d': 7, '30d': 30, '90d': 90, all: null};
export const OUTCOMES = ['win', 'loss', 'draw', 'unfinished'];
export const SORTS = ['newest', 'oldest', 'best', 'margin', 'closest'];
export const PAGE = 25;
const DAY = 86400000;
export class ReportError extends Error {}

/** Reads and validates report filters. Unknown values are refused, never guessed. */
export function parseFilters(params, {difficulties}) {
  const pick = (key, allowed, fallback) => {
    const value = params.get(key) ?? fallback;
    if (!allowed.includes(value)) throw new ReportError(`Invalid ${key} filter.`);
    return value;
  };
  const model = params.get('model') ?? 'all';
  if (!/^[a-zA-Z0-9.-]{1,80}$/.test(model)) throw new ReportError('Invalid model filter.');
  const offset = Number(params.get('offset') ?? 0);
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new ReportError('Invalid offset.');
  const filters = {scope: pick('scope', SCOPES, 'mine'), period: pick('period', Object.keys(PERIODS), 'all'),
    difficulty: pick('difficulty', ['all', ...difficulties], 'all'), opponent: pick('opponent', ['all', 'jev', 'local'], 'all'),
    ranked: pick('ranked', ['all', 'ranked', 'unranked'], 'all'), outcome: pick('outcome', ['all', ...OUTCOMES], 'all'),
    sort: pick('sort', SORTS, 'newest'), model, offset};
  // Community scopes hold verified ranked results against Jev and nothing else, so these two filters cannot widen them.
  if (filters.scope !== 'mine') { filters.opponent = 'jev'; filters.ranked = 'ranked'; }
  return filters;
}
export const periodStart = (period, now = Date.now()) => PERIODS[period] ? now - PERIODS[period] * DAY : null;
export function applyFilters(rows, filters, now = Date.now()) {
  const since = periodStart(filters.period, now);
  return rows.filter(r => (since === null || r.at >= since) && (filters.difficulty === 'all' || r.difficulty === filters.difficulty) &&
    (filters.opponent === 'all' || r.opponent === filters.opponent) && (filters.model === 'all' || r.model === filters.model) &&
    (filters.ranked === 'all' || r.ranked === (filters.ranked === 'ranked')) && (filters.outcome === 'all' || r.outcome === filters.outcome));
}

const finite = values => values.filter(v => Number.isFinite(v));
export const mean = values => { const a = finite(values); return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null; };
export function quantile(values, q) {
  const a = finite(values).sort((x, y) => x - y); if (!a.length) return null;
  const at = (a.length - 1) * q, low = Math.floor(at);
  return a[low] + (a[Math.ceil(at)] - a[low]) * (at - low);
}
/** 95% Wilson interval: how far the true rate could plausibly sit from a rate seen in a small sample. */
export function wilson(k, n) {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + z * z / n, mid = p + z * z / (2 * n), half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [Math.max(0, (mid - half) / d), Math.min(1, (mid + half) / d)];
}
/** "1 match", "2 matches". */
export const counted = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const rate = (k, n) => n ? {k, n} : null;
const column = (key, label, format = 'int') => ({key, label, format});
function tally(rows) {
  const count = outcome => rows.filter(r => r.outcome === outcome).length;
  const wins = count('win'), losses = count('loss'), draws = count('draw');
  return {matches: rows.length, wins, losses, draws, unfinished: count('unfinished'), decided: wins + losses + draws};
}
function groupBy(rows, key) {
  const map = new Map();
  for (const r of rows) { const k = r[key] ?? null; if (!map.has(k)) map.set(k, []); map.get(k).push(r); }
  return map;
}
const metricCells = (rows, spec) => Object.fromEntries(spec.metrics.map(m => [m.key, mean(rows.map(r => r[m.key]))]));
const resultColumns = spec => [column('matches', 'Matches'), column('wins', 'Wins'), column('losses', 'Losses'), column('draws', 'Draws'),
  column('winRate', 'Win rate', 'rate'), ...spec.metrics.map(m => column(m.key, `Average ${m.label.toLowerCase()}`, m.format === 'int' ? 'dec1' : m.format))];
function resultCells(rows, spec) { const t = tally(rows); return {...t, winRate: rate(t.wins, t.decided), ...metricCells(rows, spec)}; }

/** Results over time in UTC days, or UTC weeks (starting Monday) for longer spans. Only periods with a match are listed. */
export function trend(rows, spec) {
  if (!rows.length) return {unit: 'day', points: []};
  const times = rows.map(r => r.at), unit = Math.max(...times) - Math.min(...times) > 31 * DAY ? 'week' : 'day';
  const start = at => { const d = new Date(at), day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); return unit === 'day' ? day : day - ((d.getUTCDay() + 6) % 7) * DAY; };
  const groups = groupBy(rows.map(r => ({...r, bucket: start(r.at)})), 'bucket');
  return {unit, points: [...groups].sort((a, b) => a[0] - b[0]).slice(-60).map(([at, list]) =>
    ({label: new Date(at).toISOString().slice(0, 10), ...resultCells(list, spec)}))};
}
/** Win streaks over finished matches, oldest to newest. An unfinished match neither extends nor breaks a streak. */
export function streaks(rows) {
  let run = 0, best = 0;
  for (const r of rows.slice().sort((a, b) => a.at - b.at)) { if (r.outcome === 'win') best = Math.max(best, ++run); else if (r.outcome !== 'unfinished') run = 0; }
  return {current: run, best};
}
function splitSection(rows, spec, {key, title, label, order, note}) {
  const groups = [...groupBy(rows, key)];
  groups.sort((a, b) => order ? order.indexOf(a[0]) - order.indexOf(b[0]) : typeof a[0] === 'number' && typeof b[0] === 'number' ? a[0] - b[0] : String(a[0]).localeCompare(String(b[0])));
  return {id: `by-${key}`, title, note: note ?? null, columns: [column('group', label, 'text'), ...resultColumns(spec)],
    rows: groups.map(([value, list]) => ({group: value === null ? 'Not recorded' : spec.names?.[key]?.[value] ?? String(value), ...resultCells(list, spec)}))};
}
/** The scoped overview: headline figures, trend, and one breakdown per split. rows are already filtered. */
export function overview(rows, filters, spec) {
  const t = tally(rows), interval = wilson(t.wins, t.decided), run = streaks(rows);
  const kpis = [{label: 'Matches', value: t.matches, format: 'int', detail: `${t.decided} finished, ${t.unfinished} unfinished`},
    {label: 'Win rate', value: rate(t.wins, t.decided), format: 'rate', detail: interval ? `Likely between ${Math.round(interval[0] * 100)}% and ${Math.round(interval[1] * 100)}% (95% interval)` : 'No finished matches yet'}];
  if (filters.scope === 'mine') kpis.push({label: 'Best win streak', value: run.best, format: 'int', detail: `Current streak ${run.current}`});
  else kpis.push({label: 'Players', value: new Set(rows.map(r => r.player)).size, format: 'int', detail: 'With a verified ranked result'});
  for (const m of spec.metrics) {
    const values = finite(rows.map(r => r[m.key])), best = values.length ? values.reduce((a, b) => m.lowIsBest ? Math.min(a, b) : Math.max(a, b)) : null;
    kpis.push({label: `Average ${m.label.toLowerCase()}`, value: mean(values), format: m.format === 'int' ? 'dec1' : m.format, detail: values.length ? `Over ${counted(values.length, 'match', 'matches')}` : 'No matches recorded', best: m.best ? best : undefined, bestFormat: m.format});
  }
  return {kpis, outcomes: t, trend: trend(rows, spec), sections: spec.splits.map(s => splitSection(rows, spec, s))};
}

/** One row per player. The grouping key stays on the server: only the display name, already public on the leaderboard, leaves. */
export function players(rows, spec, offset = 0) {
  const all = [...groupBy(rows, 'player')].map(([, list]) => {
    const newest = list.slice().sort((a, b) => b.at - a.at);
    return {name: newest[0].name, you: newest[0].own, ...resultCells(list, spec), last: newest[0].at,
      detail: {sections: spec.splits.map(s => splitSection(list, spec, s)),
        recent: newest.slice(0, 10).map(r => explorerCells(r, spec))}};
  }).sort((a, b) => b.matches - a.matches || b.last - a.last || a.name.localeCompare(b.name));
  return {columns: [column('name', 'Player', 'text'), ...resultColumns(spec), column('last', 'Last match', 'date')],
    recentColumns: explorerColumns(spec, false), rows: all.slice(offset, offset + PAGE), total: all.length, nextOffset: offset + PAGE < all.length ? offset + PAGE : null};
}
const explorerColumns = (spec, named) => [column('at', 'Played', 'date'), ...(named ? [column('name', 'Player', 'text')] : []), column('outcome', 'Result', 'outcome'),
  ...spec.metrics.map(m => column(m.key, m.label, m.format)), column('difficulty', 'Difficulty', 'text'), column('opponentName', 'Opponent', 'text'), column('rankedText', 'Type', 'text')];
const explorerCells = (r, spec) => ({at: r.at, outcome: r.outcome, status: r.status ?? null, ...Object.fromEntries(spec.metrics.map(m => [m.key, r[m.key] ?? null])),
  difficulty: r.difficulty ?? null, opponentName: r.opponentName ?? (r.opponent === 'jev' ? 'Jev' : spec.localName), rankedText: r.ranked ? 'Ranked' : 'Unranked'});
/** The match explorer. A match ID is included only for the viewer's own matches, because it opens that match's private log. */
export function explore(rows, filters, spec) {
  const margin = r => Number.isFinite(r.margin) ? r.margin : 0;
  const order = {newest: (a, b) => b.at - a.at, oldest: (a, b) => a.at - b.at, best: (a, b) => (b[spec.bestKey] ?? -Infinity) - (a[spec.bestKey] ?? -Infinity),
    margin: (a, b) => margin(b) - margin(a), closest: (a, b) => Math.abs(margin(a)) - Math.abs(margin(b))}[filters.sort];
  const sorted = rows.slice().sort((a, b) => order(a, b) || b.at - a.at), named = filters.scope !== 'mine', page = sorted.slice(filters.offset, filters.offset + PAGE);
  return {columns: explorerColumns(spec, named), total: sorted.length, nextOffset: filters.offset + PAGE < sorted.length ? filters.offset + PAGE : null,
    rows: page.map(r => ({...explorerCells(r, spec), ...(named ? {name: r.name} : {}), ...(r.own ? {id: r.id, own: true} : {})}))};
}

export const CONFIDENCE_BANDS = [[0, .5, 'Under 50%'], [.5, .7, '50% to 69%'], [.7, .85, '70% to 84%'], [.85, 1.01, '85% and over']];
const spread = (name, values) => { const a = finite(values); return {group: name, n: a.length, mean: mean(a), p50: quantile(a, .5), p95: quantile(a, .95), max: a.length ? a.reduce((x, y) => Math.max(x, y)) : null}; };
const spreadColumns = (label, format) => [column('group', label, 'text'), column('n', 'Samples'), column('mean', 'Average', format), column('p50', 'Median', format), column('p95', '95th percentile', format), column('max', 'Highest', format)];
/** How Jev decided. turns are compact turn rows; quality figures use Jev's own decisions only, so a forced, solved,
 *  local or fallback move is counted as such and never held against Jev. */
export function decisionSections(turns, spec) {
  const committed = turns.filter(t => t.status === 'committed' && t.source !== 'finished'), jev = committed.filter(t => t.source === 'jev');
  const quality = list => { const known = list.filter(t => typeof t.agree === 'boolean'); return {decisions: list.length, agree: rate(known.filter(t => t.agree).length, known.length), gap: mean(list.map(t => t.gap)), confidence: mean(list.map(t => t.confidence))}; };
  const qualityColumns = label => [column('group', label, 'text'), column('decisions', 'Jev decisions'), column('agree', spec.agreeLabel, 'rate'), column('gap', spec.gapLabel, 'dec3'), column('confidence', 'Average confidence', 'pct')];
  const errors = new Map(); for (const t of turns) for (const code of t.errors ?? []) errors.set(code, (errors.get(code) ?? 0) + 1);
  const attempts = turns.reduce((n, t) => n + (t.attempts ?? 0), 0), retried = turns.filter(t => (t.attempts ?? 0) > 1).length, asked = turns.filter(t => (t.attempts ?? 0) > 0).length;
  const sources = [...groupBy(committed, 'source')].sort((a, b) => b[1].length - a[1].length);
  return [
    {id: 'sources', title: 'Who chose the opponent’s move', note: 'Only moves marked “Jev” were Jev’s judgment.', columns: [column('group', 'Chosen by', 'text'), column('n', 'Moves'), column('share', 'Share', 'rate')],
      rows: sources.map(([source, list]) => ({group: spec.sources[source]?.label ?? source ?? 'Not recorded', n: list.length, share: rate(list.length, committed.length)}))},
    {id: 'by-confidence', title: 'Decision quality by confidence', note: spec.qualityNote, columns: qualityColumns('Jev’s confidence'),
      rows: jev.length ? [...CONFIDENCE_BANDS.map(([low, high, name]) => ({group: name, ...quality(jev.filter(t => Number.isFinite(t.confidence) && t.confidence >= low && t.confidence < high))})),
        ...(jev.some(t => !Number.isFinite(t.confidence)) ? [{group: 'Not recorded', ...quality(jev.filter(t => !Number.isFinite(t.confidence)))}] : [])] : []},
    {id: 'by-phase', title: `Decision quality by ${spec.phaseLabel.toLowerCase()}`, note: null, columns: qualityColumns(spec.phaseLabel),
      rows: spec.phases.map(p => ({group: p, ...quality(jev.filter(t => t.phase === p))})).filter(r => r.decisions)},
    {id: 'by-options', title: 'Decision quality by number of legal moves', note: null, columns: qualityColumns('Legal moves'),
      rows: [...groupBy(jev.map(t => ({...t, band: spec.optionBand(t.options)})), 'band')].sort((a, b) => String(a[0]).localeCompare(String(b[0]), undefined, {numeric: true})).map(([band, list]) => ({group: band ?? 'Not recorded', ...quality(list)}))},
    {id: 'latency', title: 'Decision time', note: 'Milliseconds, measured on the server. Jev decisions only.', columns: spreadColumns('Measured', 'ms'),
      rows: jev.length ? [spread('Whole decision', jev.map(t => t.latencyMs)), spread('Jev’s answer alone', jev.map(t => t.providerMs))] : []},
    {id: 'errors', title: 'Errors and retries', note: `Jev was asked on ${counted(asked, 'turn')}, using ${counted(attempts, 'request')}. Turns that needed a retry: ${retried}.`, columns: [column('group', 'Error', 'text'), column('n', 'Times'), column('share', 'Share of requests', 'rate')],
      rows: [...errors].sort((a, b) => b[1] - a[1]).map(([code, n]) => ({group: errorText(code), n, share: rate(n, attempts)}))}
  ];
}
const ERROR_TEXT = {timeout: 'Jev did not answer in time', network_error: 'Network failure', jev_network: 'Network failure or time-out', jev_invalid: 'Answer failed validation', invalid_response: 'Answer failed validation',
  model_mismatch: 'Answer came from another model version', jev_unavailable: 'Jev unavailable', rate_limited: 'Request limit reached', rate_limit: 'Request limit reached', not_configured: 'Jev not configured', lease_expired: 'Decision was lost before it was recorded'};
export const errorText = code => ERROR_TEXT[code] ?? (/^http_\d{3}$/.test(code) ? `HTTP ${code.slice(5)} from Jev` : safeCode(code) ?? 'Unrecognized error');

/* ---- Allowlisted values for evidence that leaves the page ------------------------------------------------------- */
export const num = v => Number.isFinite(v) ? v : null;
export const int = v => Number.isInteger(v) ? v : null;
export const bool = v => typeof v === 'boolean' ? v : null;
export const safeCode = v => typeof v === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : null;
/** Version labels are short public names such as jev-1.13.0. Anything else, a long digit run or token included, is dropped. */
export const safeVersion = v => typeof v === 'string' && /^[a-zA-Z][a-zA-Z0-9.-]{0,39}$/.test(v) && !/\d{9,}/.test(v) && !/^(sk|pk|ghp|gho|xox)[-_a-z]/i.test(v) ? v : typeof v === 'string' && /^\d{1,5}-[a-z][a-z0-9.-]{0,39}$/.test(v) ? v : null;
export const safeHash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v) ? v : null;
/** Time to the minute: enough to match a provider log, without a precise activity trace. */
export const minute = v => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16) + 'Z' : null; };
/** Removes anything in free text that looks like a contact, a link, an account ID or a credential. */
export function scrub(text, max = 600) {
  if (typeof text !== 'string') return '';
  return text.normalize('NFKC').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/<(?:@[!&]?|#|a?:\w+:)\d+>/g, '[removed]')
    .replace(/\b(?:https?:\/\/|www\.|discord\.gg\/|discord(?:app)?\.com\/)\S*/gi, '[removed]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[removed]')
    .replace(/\bBearer\s+\S+/gi, '[removed]')
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[a-z]|ts)[-_][\w-]{8,}/gi, '[removed]')
    .replace(/\b[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}\b/g, '[removed]')
    .replace(/(?<![\w@])@[\w.]{2,32}/g, '[removed]')
    // Account IDs, phone and ID numbers. Spaced tile values such as "1024 512 256" are ordinary game talk and stay.
    .replace(/\d{9,}|\+\d[\d\s().-]{6,}\d|\(\d{3}\)\s?\d{3}[-.\s]\d{4}|\b\d{3}[-.]\d{2,3}[-.]\d{4}\b/g, '[removed]')
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}\b/gi, '[removed]')
    .trim().slice(0, max);
}
/** Copies only the named fields, each through its own check. Everything else in the record is left behind. */
export function allow(source, fields) {
  const out = {};
  for (const [key, check] of Object.entries(fields)) { const value = check(source?.[key]); if (value !== null && value !== undefined) out[key] = value; }
  return out;
}
export const EVIDENCE_FORMAT = 'jevplay-decision-evidence-v1';
/** Adds the player's own words to server-built evidence. Pure: nothing is stored or sent. */
export function flagEvidence(evidence, {expected, reason}) {
  if (evidence?.format !== EVIDENCE_FORMAT || evidence.decision?.chosenBy !== 'jev') throw new ReportError('Only a decision Jev made can be flagged.');
  const better = evidence.legalCandidates.find(c => c.id === expected);
  if (!better || better.id === evidence.result.actualMove?.id) throw new ReportError('Choose a legal move other than the one that was played.');
  const words = scrub(reason);
  if (words.replaceAll('[removed]', '').trim().length < 10) throw new ReportError('Say in a few words why the other move is better.');
  return {...evidence, report: {label: 'Jagged', filedBy: 'player', expectedMove: {id: better.id, label: better.label}, reason: words, note: 'The expected move and reason are the player’s opinion, not a verified best move.'}};
}
