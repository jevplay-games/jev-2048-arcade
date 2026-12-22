// A duel that runs entirely in this browser, for a first visit while the game service is down. The rules, spawns and
// heuristic are the server's own modules. It is always local, unranked and unrecorded, and never stands in for Jev.
import {RULES_VERSION, createDuel, advanceRound} from './core/rules.js';
import {RNG_VERSION, randomHex, initialCells, deriveSpawn} from './core/crypto.js';
import {POLICY_VERSION, generateCandidates, fallbackDecision} from './core/evaluate.js';
export async function startPractice(difficulty) {
  const seed = randomHex(), cells = await initialCells(seed), id = 'browser-practice';
  const match = {id, offline: true, seed, mode: 'local', ranked: false, verified: false, pending: null, status: 'active',
    commitment: 'None · browser practice', state: createDuel(cells, {matchId: id}),
    manifest: {mode: 'local', model: null, difficulty, rulesVersion: RULES_VERSION, rngVersion: RNG_VERSION, policyVersion: POLICY_VERSION}};
  return {match, events: [{seq: 1, type: 'match_started', occurredAt: new Date().toISOString(), data: {initialCells: cells}}]};
}
export async function playPractice(match, humanAction) {
  const started = performance.now(), {state, seed, manifest} = match;
  const candidates = state.jev.status === 'playing' ? generateCandidates(state.jev, manifest.difficulty) : [];
  const action = fallbackDecision(candidates);
  const decision = {action, source: !candidates.length ? 'finished' : candidates.length === 1 ? 'forced' : 'heuristic', candidates,
    model: null, confidence: null, latencyMs: performance.now() - started};
  const applied = advanceRound(state, {humanAction, jevAction: action, spawnEvent: await deriveSpawn(seed, state.round)});
  return {match: {...match, state: applied.state, status: applied.state.status === 'complete' ? 'complete' : 'active'},
    event: {seq: applied.state.round + 1, type: 'round_committed', occurredAt: new Date().toISOString(),
      data: {actions: {human: humanAction, jev: action}, state: applied.state, details: applied.details, decision}}};
}
