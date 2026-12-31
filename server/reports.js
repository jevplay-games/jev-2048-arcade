/** Reports API. Read-only: it adds no tables, no model calls and no stored data.
 *  Access, enforced here and not only in the page:
 *  - "mine" reads the caller's own matches, by the same ownership rule as every match endpoint.
 *  - "world", "server" and "channel" read verified ranked results only. Server and channel need the caller's own live,
 *    signed Discord launch context, exactly like the leaderboard. Rows carry the public display name and totals, no IDs.
 *  - A turn log or evidence is served to the match owner only; anyone else gets the same 404 as for a match that does not exist. */
import {HttpError} from './db.js';
import {sessionContext} from './auth.js';
import {ownedMatch} from './matches.js';
import {sha256} from '../public/core/crypto.js';
import {PROFILES} from '../public/core/evaluate.js';
import {ReportError, REPORTS_VERSION, applyFilters, decisionSections, explore, overview, parseFilters, periodStart, players} from '../public/report-core.js';
import {SPEC, buildEvidence, compactTurn, compareBaseline, groupTurns, phaseOf, turnDetail} from '../public/report-model.js';
const MATCH_CAP = 1000, DECISION_CAP = 1500, SAMPLE_MATCHES = 40, CHUNK = 360, MAX_CHUNK = 5760;

async function ownRows(session, store, since) {
  const where = '(user_id=? OR (user_id IS NULL AND session_id=?)) AND created_at>=?', args = [session.user_id, session.id, since ?? 0];
  const {total} = await store.get(`SELECT COUNT(*) AS total FROM matches WHERE ${where}`, args);
  const rows = await store.all(`SELECT id,status,expires_at,mode,ranked,created_at,revision,json_extract(manifest_json,'$.difficulty') AS difficulty,json_extract(manifest_json,'$.model') AS model,
    json_extract(state_json,'$.human.score') AS human_score,json_extract(state_json,'$.jev.score') AS jev_score,json_extract(state_json,'$.human.moves') AS moves,json_extract(state_json,'$.winner') AS winner,
    (SELECT MAX(value) FROM json_each(state_json,'$.human.cells')) AS max_exponent FROM matches WHERE ${where} ORDER BY created_at DESC,id LIMIT ?`, [...args, MATCH_CAP]);
  return {total, rows: rows.map(m => {
    const status = m.status === 'active' && m.expires_at <= Date.now() ? 'expired' : m.status, jev = m.mode === 'jev';
    return {id: m.id, own: true, player: 'you', at: m.created_at, rounds: m.revision, difficulty: m.difficulty, model: m.model, ranked: Boolean(m.ranked), status,
      opponent: jev ? 'jev' : 'local', opponentName: jev ? m.model : m.model ? 'Jev, then local heuristic' : SPEC.localName,
      outcome: status === 'complete' ? {human: 'win', jev: 'loss'}[m.winner] ?? 'draw' : 'unfinished',
      humanScore: m.human_score, jevScore: m.jev_score, margin: m.human_score - m.jev_score, maxTile: m.max_exponent ? 2 ** m.max_exponent : 0, moves: m.moves};
  })};
}
async function communityRows(scope, session, store, since) {
  const context = sessionContext(session);
  if (scope !== 'world' && !context) throw new HttpError(403, 'Launch /2048 in a participating Discord channel to view this scope.', 'context_required');
  let where = 'r.finished_at>=?'; const args = [since ?? 0];
  if (scope !== 'world') { where += ' AND r.guild_id=?'; args.push(context.guildId); }
  if (scope === 'channel') { where += ' AND r.channel_id=?'; args.push(context.channelId); }
  const {total} = await store.get(`SELECT COUNT(*) AS total FROM results r WHERE ${where}`, args);
  const rows = await store.all(`SELECT r.match_id,r.user_id,r.partition_key,r.human_score,r.jev_score,r.max_tile,r.moves,r.outcome,r.finished_at,u.display_name,m.revision
    FROM results r JOIN users u ON u.id=r.user_id JOIN matches m ON m.id=r.match_id WHERE ${where} ORDER BY r.finished_at DESC,r.match_id LIMIT ?`, [...args, MATCH_CAP]);
  return {total, rows: rows.map(r => {
    const [, difficulty, , model] = r.partition_key.split('|');
    return {id: r.match_id, own: r.user_id === session.user_id, player: r.user_id, name: r.display_name, at: r.finished_at, rounds: r.revision, difficulty, model, opponentName: model, opponent: 'jev', ranked: true, status: 'complete',
      outcome: r.outcome.toLowerCase(), humanScore: r.human_score, jevScore: r.jev_score, margin: r.human_score - r.jev_score, maxTile: r.max_tile, moves: r.moves};
  })};
}
/** Compact turns for the newest matches, read with SQL so the full journals never load. Totals only leave this function. */
async function sampleDecisions(rows, store) {
  const chosen = []; let rounds = 0;
  for (const r of rows.slice().sort((a, b) => b.at - a.at)) {
    const size = Math.max(1, r.rounds); // a match with no finished round can still hold failed requests
    if (chosen.length && (rounds + size > DECISION_CAP || chosen.length >= SAMPLE_MATCHES)) break;
    chosen.push(r.id); rounds += size;
  }
  if (!chosen.length) return {turns: [], matches: 0};
  // Numbers are selected as numbers. Building JSON text in SQL (json_array) rounds them to 15 digits on older SQLite
  // versions, which made a chosen move look worse than itself.
  const picked = path => `CASE type WHEN 'round_committed' THEN (SELECT json_extract(c.value,'$.${path}') FROM json_each(event_json,'$.data.decision.candidates') c
      WHERE json_extract(c.value,'$.action')=json_extract(event_json,'$.data.decision.action')) END`;
  const d = path => `CASE type WHEN 'round_committed' THEN json_extract(event_json,'$.data.${path}') END`;
  const events = await store.all(`SELECT match_id,type,CASE type WHEN 'jev_failed' THEN json_extract(event_json,'$.data.code') END AS code,CASE type WHEN 'jev_response' THEN json_extract(event_json,'$.data.httpStatus') END AS http,
    ${d('decision.source')} AS source,${d('decision.confidence')} AS confidence,${d('decision.latencyMs')} AS latency,${d('decision.providerMs')} AS provider,
    CASE type WHEN 'round_committed' THEN json_array_length(event_json,'$.data.decision.candidates') END AS options,CASE type WHEN 'round_committed' THEN json_array_length(event_json,'$.data.details.jev.merges') END AS merges,
    CASE type WHEN 'round_committed' THEN (SELECT MAX(json_extract(c.value,'$.baselineUtility')) FROM json_each(event_json,'$.data.decision.candidates') c) END AS best,
    ${picked('baselineUtility')} AS value,${picked('features.emptyCount')} AS empty
    FROM events WHERE match_id IN (${chosen.map(() => '?').join(',')}) AND type IN ('jev_requested','jev_response','jev_failed','round_committed') ORDER BY match_id,seq LIMIT ?`, [...chosen, DECISION_CAP * 6]);
  const turns = []; let match = null, attempts = 0, errors = [], http = null;
  const close = turn => { turns.push({attempts, errors, ...turn}); attempts = 0; errors = []; http = null; };
  for (const e of events) {
    if (e.match_id !== match) { if (attempts) close({status: 'unresolved'}); match = e.match_id; }
    if (e.type === 'jev_requested') { attempts++; http = null; } else if (e.type === 'jev_response') http = e.http;
    else if (e.type === 'jev_failed') errors.push(e.code === 'jev_unavailable' && http && http !== 200 ? `http_${http}` : e.code);
    else {
      close({status: 'committed', source: e.source, confidence: e.confidence, latencyMs: e.latency, providerMs: e.provider, options: e.options, ...(e.options > 1 ? compareBaseline(e.best, e.value) : {agree: null, gap: null}),
        phase: phaseOf(Number.isFinite(e.empty) ? e.empty - (e.merges ?? 0) : null)});
    }
  }
  if (attempts) close({status: 'unresolved'});
  return {turns, matches: chosen.length};
}
export async function report(view, url, session, store) {
  let filters;
  try { filters = parseFilters(url.searchParams, {difficulties: Object.keys(PROFILES)}); }
  catch (error) { if (error instanceof ReportError) throw new HttpError(400, error.message, 'invalid_filter'); throw error; }
  await store.limit('reports:' + session.id, 120, 60);
  const since = periodStart(filters.period), {total, rows} = filters.scope === 'mine' ? await ownRows(session, store, since) : await communityRows(filters.scope, session, store, since);
  const kept = applyFilters(rows, filters), base = {version: REPORTS_VERSION, scope: filters.scope, filters,
    models: [...new Set(rows.map(r => r.model).filter(Boolean))].sort(), sample: {matches: kept.length, read: rows.length, total, capped: total > rows.length}};
  if (view === 'players') {
    if (filters.scope === 'mine') throw new HttpError(400, 'Choose World, Server or Channel to compare players.', 'invalid_filter');
    return {...base, ...players(kept, SPEC, filters.offset)};
  }
  if (view === 'matches') return {...base, ...explore(kept, filters, SPEC)};
  const sampled = await sampleDecisions(kept, store);
  return {...base, ...overview(kept, filters, SPEC), decisions: {matches: sampled.matches, of: kept.length, turns: sampled.turns.length, sections: decisionSections(sampled.turns, SPEC)}};
}

const parse = rows => rows.map(r => JSON.parse(r.event_json));
/** The duel state just before `seq`: the last committed round, or null when the slice itself holds the match start. */
async function stateBefore(id, seq, store) {
  const row = await store.get(`SELECT event_json FROM events WHERE match_id=? AND seq<? AND type='round_committed' ORDER BY seq DESC LIMIT 1`, [id, seq]);
  if (!row) return {after: 0, state: null};
  const e = JSON.parse(row.event_json); return {after: e.seq, state: e.data.state};
}
const header = m => ({id: m.id, status: m.status, ranked: Boolean(m.ranked), verified: Boolean(m.verified), mode: m.mode, createdAt: m.created_at, rounds: m.revision,
  difficulty: JSON.parse(m.manifest_json).difficulty, model: JSON.parse(m.manifest_json).model});
/** A page of compact turns, oldest first. `after` is the key of the last turn already read. */
export async function turnPage(id, url, session, store) {
  const after = Number(url.searchParams.get('after') ?? 0);
  if (!Number.isInteger(after) || after < 0) throw new HttpError(400, 'Invalid turn cursor.');
  const m = await ownedMatch(id, session, store); await store.limit('report-turns:' + session.id, 600, 60);
  const {after: start, state} = await stateBefore(id, after + 1, store);
  for (let size = CHUNK; ; size *= 4) {
    const events = parse(await store.all('SELECT event_json FROM events WHERE match_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?', [id, start, m.event_seq, size]));
    const complete = events.length < size, turns = groupTurns(events, JSON.parse(m.manifest_json), state).filter(t => t.commit || complete);
    if (!turns.length && !complete && size < MAX_CHUNK) continue; // one turn with very many failed tries
    return {match: header(m), turns: turns.map(compactTurn), nextAfter: complete || !turns.length ? null : turns.at(-1).key};
  }
}
async function oneTurn(id, key, session, store) {
  const m = await ownedMatch(id, session, store); await store.limit('report-turns:' + session.id, 600, 60);
  const {after, state} = await stateBefore(id, key, store), manifest = JSON.parse(m.manifest_json);
  const events = parse(await store.all('SELECT event_json FROM events WHERE match_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?', [id, after, key, MAX_CHUNK]));
  const turn = groupTurns(events, manifest, state).find(t => t.key === key);
  // A partial turn is served only while it is the last thing in the journal; any other cursor is not a turn.
  if (!turn || (!turn.commit && key !== m.event_seq)) throw new HttpError(404, 'That turn is not in this match.', 'turn_not_found');
  return {m, manifest, turn};
}
export async function turnReport(id, key, session, store) {
  const {m, manifest, turn} = await oneTurn(id, key, session, store);
  return {match: header(m), turn: turnDetail(turn, manifest, {finalState: m.status === 'complete' ? JSON.parse(m.state_json) : null})};
}
export async function evidenceReport(id, key, session, store) {
  const {manifest, turn} = await oneTurn(id, key, session, store), evidence = buildEvidence(turn, manifest);
  if (!evidence) throw new HttpError(422, 'Jev did not choose this move, so there is no Jev decision to report.', 'not_a_jev_decision');
  return {evidence: {...evidence, evidenceId: (await sha256(evidence)).slice(0, 16)}};
}
