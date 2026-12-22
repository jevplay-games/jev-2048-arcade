/** Slide Score reports: turns recorded events into an inspectable Jev log, and one Jev decision into sanitized evidence.
 *  Pure functions over the event journal, used by the server (stored matches) and the page (practice, imported files).
 *  Older journals stay readable: a field that was not recorded is reported as missing, never guessed. */
import {ACTION_NAMES, createDuel, tileValue} from './core/rules.js';
import {PROFILES} from './core/evaluate.js';
import {EVIDENCE_FORMAT, allow, bool, int, minute, num, safeCode, safeHash, safeVersion, scrub} from './report-core.js';
const ARROWS = ['↑', '→', '↓', '←'];
const moveLabel = action => ACTION_NAMES[action] ? `${ACTION_NAMES[action][0]}${ACTION_NAMES[action].slice(1).toLowerCase()} ${ARROWS[action]}` : 'None';
const DIMENSIONS = {merge: 'Merges', space: 'Space', anchor: 'Anchor'};
export const SOURCES = {
  jev: {label: 'Jev', text: 'Jev scored every legal move. The game combined those scores with fixed weights and a penalty for moves that risk an immediate dead end.'},
  forced: {label: 'Forced move', text: 'Only one move was legal. Jev was not asked, so this is not a Jev decision.'},
  heuristic: {label: 'Local heuristic', text: 'Local practice code chose this move. Jev was not asked, so this is not a Jev decision.'},
  scripted: {label: 'Scripted baseline', text: 'A scripted benchmark player chose this move. Jev was not asked.'},
  finished: {label: 'Board finished', text: 'The opponent’s board had no moves left, so nothing was decided.'}
};
export const SPEC = {
  metrics: [{key: 'humanScore', label: 'Your score', format: 'int', best: true}, {key: 'jevScore', label: 'Opponent score', format: 'int', best: true},
    {key: 'margin', label: 'Score margin', format: 'signed'}, {key: 'maxTile', label: 'Best tile', format: 'int', best: true}, {key: 'moves', label: 'Moves played', format: 'int', best: true}],
  splits: [{key: 'difficulty', title: 'By difficulty', label: 'Difficulty', order: Object.keys(PROFILES)}, {key: 'opponentName', title: 'By opponent version', label: 'Opponent'},
    {key: 'maxTile', title: 'By best tile reached', label: 'Best tile', note: 'The largest tile on your board when the match was last saved.'}],
  names: {}, localName: 'Local heuristic', bestKey: 'humanScore', sources: SOURCES,
  agreeLabel: 'Matched the search baseline', gapLabel: 'Average baseline gap',
  qualityNote: 'The baseline is this game’s own bounded search, so a gap is a hint and not proof of a mistake. Confidence describes Jev’s scores, not its chance of winning.',
  phaseLabel: 'Board fill', phases: ['Open (9 or more empty)', 'Filling (5 to 8 empty)', 'Tight (4 or fewer empty)'], optionBand: n => n ? `${n} legal` : null
};
export const phaseOf = empty => !Number.isFinite(empty) ? null : empty >= 9 ? SPEC.phases[0] : empty >= 5 ? SPEC.phases[1] : SPEC.phases[2];
const committed = e => e.type === 'round_committed';

/** Splits a journal (or a slice of one) into turns. `before` is the duel state just before the first event in the slice. */
export function groupTurns(events, manifest, before = null) {
  const turns = []; let state = before, current = [];
  for (const e of events) {
    if (e.type === 'match_started') { state = createDuel(e.data.initialCells, {matchId: e.matchId ?? 'match', moveLimit: manifest?.moveLimit}); continue; }
    current.push(e);
    if (committed(e)) { turns.push({key: e.seq, events: current, before: state, commit: e}); state = e.data.state; current = []; }
  }
  // A turn that paused on an error, or is still waiting for Jev, has a reserved move and no committed one.
  if (current.some(e => e.type === 'round_reserved')) turns.push({key: current.at(-1).seq, events: current, before: state, commit: null});
  return turns;
}
function attemptsOf(turn) {
  const list = [];
  for (const e of turn.events) {
    const d = e.data;
    if (e.type === 'jev_requested') list.push({attempt: list.length + 1, at: e.occurredAt ?? null, httpStatus: null, latencyMs: null, errorCode: null, inputTokens: null, outputTokens: null, open: true});
    const last = list.at(-1);
    if (!last) continue;
    if (e.type === 'jev_response') Object.assign(last, {httpStatus: int(d.httpStatus), latencyMs: num(d.latencyMs), inputTokens: int(d.response?.usage?.input_tokens), outputTokens: int(d.response?.usage?.output_tokens), open: false});
    if (e.type === 'jev_failed') Object.assign(last, {latencyMs: last.latencyMs ?? num(d.latencyMs), open: false,
      errorCode: d.code === 'jev_unavailable' && last.httpStatus && last.httpStatus !== 200 ? `http_${last.httpStatus}` : safeCode(d.code) ?? 'unrecognized'});
  }
  return list.map(({open, ...a}) => open ? {...a, errorCode: 'no_answer_recorded'} : a);
}
const top = (candidates, key) => candidates.filter(c => Number.isFinite(c[key])).sort((a, b) => b[key] - a[key] || a.action - b.action)[0] ?? null;
/** The move Jev's own scores favored, before the game applied its dead-end penalty. */
const proposalOf = d => d.source === 'jev' ? top(d.candidates ?? [], 'rubricUtility') : null;
/** One rule for the log and the scoped totals: a move matches the baseline when nothing beats it by more than rounding noise. */
export function compareBaseline(best, chosen) {
  if (!Number.isFinite(best) || !Number.isFinite(chosen)) return {agree: null, gap: null};
  const gap = Math.max(0, best - chosen); return gap <= 1e-9 ? {agree: true, gap: 0} : {agree: false, gap};
}
function qualityOf(decision) {
  const list = decision.candidates ?? [], best = top(list, 'baselineUtility'), chosen = list.find(c => c.action === decision.action);
  if (list.length < 2 || !best || !Number.isFinite(chosen?.baselineUtility)) return {agree: null, gap: null, best: null};
  return {...compareBaseline(best.baselineUtility, chosen.baselineUtility), best};
}
export function compactTurn(turn) {
  const attempts = attemptsOf(turn), errors = attempts.map(a => a.errorCode).filter(Boolean), at = turn.commit?.occurredAt ?? turn.events.at(-1).occurredAt ?? null;
  const empty = turn.before?.jev.cells.filter(x => !x).length ?? null, base = {key: turn.key, turn: (turn.before?.round ?? 0) + 1, at, attempts: attempts.length, errors, phase: phaseOf(empty)};
  if (!turn.commit) return {...base, status: 'unresolved', source: null, move: null, proposal: null, confidence: null, options: null, gap: null, agree: null, latencyMs: null, providerMs: null, gain: null, flaggable: false};
  const d = turn.commit.data.decision, q = qualityOf(d), proposal = proposalOf(d);
  return {...base, turn: turn.commit.data.state.round, status: 'committed', source: d.source ?? null, move: d.action === null ? null : moveLabel(d.action), proposal: proposal ? moveLabel(proposal.action) : null,
    overridden: Boolean(proposal && proposal.action !== d.action), confidence: num(d.confidence), options: d.candidates?.length ?? null, gap: q.gap, agree: q.agree,
    latencyMs: num(d.latencyMs), providerMs: num(d.providerMs), gain: num(turn.commit.data.details?.jev?.scoreDelta), flaggable: d.source === 'jev'};
}
const requestOf = turn => turn.events.findLast(e => e.type === 'jev_requested')?.data.request ?? null;
const candidateColumns = [{key: 'mergeGain', label: 'Merge gain', format: 'int'}, {key: 'emptyCount', label: 'Empty cells', format: 'int'}, {key: 'blockRisk', label: 'Dead-end risk', format: 'pct'},
  {key: 'searchValue', label: 'Search value', format: 'dec3'}, {key: 'baseline', label: 'Baseline value', format: 'dec3'}, {key: 'rubric', label: 'Jev’s score', format: 'dec3'}, {key: 'utility', label: 'Final value', format: 'dec3'}, {key: 'confidence', label: 'Confidence', format: 'pct'}];
const LEVELS = [0, 1, 2, 3, 4];
function questionsOf(request, response, candidates) {
  const asked = request?.questions ?? {};
  return Object.keys(asked).flatMap(id => {
    const at = id.lastIndexOf('_'), move = id.slice(0, at), dimension = id.slice(at + 1), q = asked[id], action = ACTION_NAMES.indexOf(move);
    if (action < 0 || !DIMENSIONS[dimension] || !Array.isArray(q?.criteria)) return [];
    const a = response?.answers?.[id] ?? candidates.find(c => c.action === action)?.dimensions?.[dimension];
    return [{id, candidate: move, label: `${moveLabel(action)}: ${DIMENSIONS[dimension]}`, type: 'score', instructions: scrub(q.instructions, 1000), criteria: q.criteria.slice(0, 5).map((text, i) => ({key: String(i), text: scrub(text, 300)})),
      answer: a ? {value: num(a.score), scale: 'Score from 0 to 4', confidence: num(a.confidence), probabilities: a.probabilities ? LEVELS.map(i => ({key: String(i), p: num(a.probabilities[i])})) : null} : null}];
  });
}
/** Everything recorded about one turn, field by field. Never a raw event, the other board, the spawn stream or the seed. */
export function turnDetail(turn, manifest, context = {}) {
  const summary = compactTurn(turn), request = requestOf(turn), response = turn.events.findLast(e => e.type === 'jev_response' && e.data.httpStatus === 200)?.data.response ?? null;
  const commit = turn.commit?.data, d = commit?.decision ?? {}, generated = turn.events.findLast(e => e.type === 'candidates_generated')?.data.candidates;
  const list = (d.candidates ?? generated ?? []).slice().sort((a, b) => a.action - b.action), proposal = proposalOf(d), q = qualityOf(d);
  const before = turn.before?.jev, askedJev = summary.source === 'jev' || summary.attempts > 0, missing = [];
  const need = (value, name) => { if (value === null || value === undefined) missing.push(name); return value ?? null; };
  if (!before) missing.push('The position before the move');
  if (summary.status === 'committed' && summary.source !== 'finished' && !list.length) missing.push('The list of legal moves');
  if (askedJev) {
    need(request, 'The questions Jev was asked');
    if (summary.source === 'jev') { need(num(d.confidence), 'Jev’s confidence'); need(num(d.providerMs), 'Jev’s answer time'); need(num(d.usage?.input_tokens), 'Token usage'); if (!list.some(c => Object.values(c.dimensions ?? {}).some(a => a?.probabilities))) missing.push('Jev’s probabilities'); }
  }
  if (!summary.at) missing.push('When the move was made');
  const last = context.finalState, result = last?.status === 'complete' ? {human: 'You won the match', jev: 'The opponent won the match', draw: 'The match was a draw'}[last.winner] : null;
  return {...summary, game: 'slide-score', difficulty: manifest?.difficulty ?? null, model: safeVersion(d.model ?? (askedJev ? request?.model ?? manifest?.model : null)),
    versions: {Rules: safeVersion(manifest?.rulesVersion), 'Decision policy': safeVersion(d.policyVersion ?? manifest?.policyVersion), 'App build': safeHash(manifest?.build?.sourceSHA256)?.slice(0, 12) ?? null},
    attribution: summary.status === 'unresolved' ? {label: 'No move was made', text: 'Jev’s answer did not arrive or was not usable, and no substitute move was played. The turn waits to be retried.', jev: false} : {label: SOURCES[d.source]?.label ?? 'Not recorded', text: SOURCES[d.source]?.text ?? 'The journal does not say who chose this move.', jev: d.source === 'jev'},
    position: before ? {kind: 'tiles', cells: before.cells.map(tileValue), note: `${before.score} points, ${before.cells.filter(x => !x).length} empty cells, before the move`} : null,
    afterPosition: commit?.details?.jev ? {kind: 'tiles', cells: commit.state.jev.cells.map(tileValue), mark: commit.details.jev.spawn?.cell ?? null, note: `${commit.state.jev.score} points, after the move and the new tile`} : null,
    candidateColumns, candidates: list.map((c, i) => ({id: c.name ?? ACTION_NAMES[c.action], order: i + 1, label: moveLabel(c.action), chosen: c.action === d.action, proposed: proposal?.action === c.action, offered: askedJev && list.length > 1,
      mergeGain: num(c.mergeGain), emptyCount: num(c.features?.emptyCount), blockRisk: num(c.features?.immediateBlockProbability), searchValue: num(c.lookahead?.value), baseline: num(c.baselineUtility), rubric: num(c.rubricUtility), utility: num(c.utility), confidence: num(c.confidence)})),
    questions: questionsOf(request, response, list),
    proposalMove: proposal ? {id: proposal.name, label: moveLabel(proposal.action), basis: 'The highest total of Jev’s own scores. Jev scores each move and does not name one.'} : null,
    actualMove: Number.isInteger(d.action) ? {id: ACTION_NAMES[d.action], label: moveLabel(d.action)} : null,
    override: summary.source === 'jev' && proposal ? proposal.action !== d.action ? {applied: true, text: 'The game’s dead-end penalty moved the choice away from Jev’s highest-scored move.'} : {applied: false, text: 'The move played is the one Jev’s scores favored.'} : null,
    quality: q.best ? {agree: q.agree, gap: q.gap, text: q.agree ? 'The game’s own search baseline rated no other move higher.' : `The game’s own search baseline preferred ${moveLabel(q.best.action)}. That is a hint, not proof of a mistake.`} : null,
    timing: [{label: 'Whole decision', value: num(d.latencyMs), format: 'ms'}, {label: 'Jev’s answer', value: num(d.providerMs), format: 'ms'}, {label: 'Preparing the legal moves', value: num(d.featureMs), format: 'ms'}, {label: 'Whole round on the server', value: num(commit?.timings?.roundServerMs), format: 'ms'}],
    attemptLog: attemptsOf(turn), retries: Math.max(0, summary.attempts - 1),
    outcome: [{label: 'Points gained', value: summary.gain, format: 'int'}, {label: 'Opponent score after', value: num(commit?.state.jev.score), format: 'int'}, {label: 'Your score after', value: num(commit?.state.human.score), format: 'int'},
      {label: 'Opponent board', value: commit ? {playing: 'Still playing', blocked: 'No moves left', move_cap: 'Move limit reached'}[commit.state.jev.status] ?? null : null, format: 'text'}, {label: 'Match result', value: result ?? 'Not finished', format: 'text'}],
    replay: summary.status === 'committed' ? summary.turn : null, missing};
}
const FEATURES = {emptyCount: int, legalCount: int, maxTile: int, maxInCorner: bool, monotonicity: num, roughness: num, adjacentEquals: int, tileEntropyBits: num, immediateBlockProbability: num, expectedLegalMoves: num, expectedEmptyCount: num};
const LOOKAHEAD = {value: num, requestedDepth: int, maxDepthReached: int, nodes: int, nodeBudget: int, frontierEvaluations: int, truncated: bool};
const tiles = cells => Array.isArray(cells) && cells.length === 16 && cells.every(x => Number.isInteger(x) && x >= 0 && x < 32) ? cells.map(tileValue) : null;
/** Evidence for one Jev decision, built up from an allowlist. It holds what Jev was shown and answered, and nothing about
 *  the player: no match, account or Discord ID, no name, no other board, no spawn stream or seed, no raw provider reply. */
export function buildEvidence(turn, manifest) {
  const d = turn.commit?.data.decision;
  if (d?.source !== 'jev') return null;
  const detail = turnDetail(turn, manifest), request = requestOf(turn), list = d.candidates.slice().sort((a, b) => a.action - b.action);
  const questions = detail.questions.map(({id, candidate, type, instructions, criteria, answer}) => ({id, candidate, type, instructions, criteria: criteria.map(c => c.text),
    answer: answer ? {score: answer.value, confidence: answer.confidence, probabilities: answer.probabilities ? Object.fromEntries(answer.probabilities.map(x => [x.key, x.p])) : null} : null}));
  return {format: EVIDENCE_FORMAT, label: 'Jagged', audience: 'TypeSafe', game: {name: 'Slide Score', rules: '2048', rulesVersion: safeVersion(manifest?.rulesVersion)},
    decision: {turn: detail.turn, decidedAt: minute(detail.at), chosenBy: 'jev', difficulty: Object.hasOwn(PROFILES, manifest?.difficulty) ? manifest.difficulty : null, model: safeVersion(d.model),
      policyVersion: safeVersion(d.policyVersion), appBuild: safeHash(manifest?.build?.sourceSHA256), objective: 'Maximize final merge score.'},
    position: {board: tiles(turn.before?.jev.cells), layout: 'Sixteen tile values, row by row from the top left. 0 is an empty cell.', movesRemaining: int(request?.state?.remainingMoves)},
    legalCandidates: list.map((c, i) => ({order: i + 1, id: ACTION_NAMES[c.action], label: moveLabel(c.action), afterstate: tiles(c.afterstate), mergeGain: int(c.mergeGain), features: allow(c.features, FEATURES), lookahead: allow(c.lookahead, LOOKAHEAD),
      jevScoreTotal: num(c.rubricUtility), finalValue: num(c.utility), confidence: num(c.confidence)})),
    questions, scoring: {weights: Object.fromEntries((PROFILES[manifest?.difficulty]?.dimensions ?? []).map((name, i) => [name, PROFILES[manifest.difficulty].weights[i]])), note: 'finalValue = weighted Jev scores divided by 4, minus 2 × immediateBlockProbability. The highest finalValue is played.'},
    result: {jevProposal: detail.proposalMove && {id: detail.proposalMove.id, label: detail.proposalMove.label, basis: detail.proposalMove.basis}, actualMove: detail.actualMove, override: detail.override, confidence: num(d.confidence), marginOverNext: num(d.utilityMargin),
      searchBaseline: detail.quality && {agreed: detail.quality.agree, gap: detail.quality.gap, note: 'This game’s own bounded search. A hint, not a verified best move.'}},
    timing: {decisionMs: num(d.latencyMs), providerMs: num(d.providerMs), preparationMs: num(d.featureMs), retries: detail.retries, attempts: detail.attemptLog.map(({attempt, httpStatus, latencyMs, errorCode, inputTokens, outputTokens}) => ({attempt, httpStatus, latencyMs, errorCode, inputTokens, outputTokens}))},
    outcome: {pointsGained: int(turn.commit.data.details?.jev?.scoreDelta), boardStatus: safeCode(turn.commit.data.state?.jev?.status)},
    missing: detail.missing, privacy: 'Built from an allowlist. Player, account, match and Discord details, future tiles and the raw provider reply are left out.', reasoning: 'Jev returns scores and probabilities only. No model reasoning is recorded or implied.', report: null};
}
