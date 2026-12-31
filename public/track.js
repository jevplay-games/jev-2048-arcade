/** Google Analytics events, sent through the container that site-tags.js loads. Without it there is no dataLayer and nothing happens.
 *  Never pass a name, Discord ID, match ID, move or token here. The plan is in docs/GTM.md. */
const KEYS = ['game_name', 'opponent', 'difficulty', 'ranked', 'result', 'method', 'content_type', 'content_id', 'export_format', 'results_count'];
/** Data layer values persist between pushes, so every push sets every key. */
export function track(event, params = {}) {
  const all = {game_name: '2048', ...params};
  globalThis.dataLayer?.push({event, ...Object.fromEntries(KEYS.map(key => [key, all[key]]))});
}
const WINNERS = {human: 'win', jev: 'loss', draw: 'draw'};
let seen = null;
/** Called on every render. A start is the first committed round, because the page opens a duel by itself. A match first seen
 *  after its first round, or already over, is only a baseline, so a reload repeats nothing. */
export function trackMatch(match, {baseline = false} = {}) {
  if (!match) return;
  const moved = match.state.round > 0, result = match.status === 'complete' ? WINNERS[match.state.winner] : ['resigned', 'expired'].includes(match.status) ? match.status : null;
  // Browser practice reuses one ID, so a board at round 0 is always a new baseline.
  if (baseline || !moved || seen?.id !== match.id) seen = {id: match.id, started: moved, ended: Boolean(result)};
  // The manifest keeps how the duel was opened. The match itself turns local or unranked when the player switches to practice or it expires.
  const {mode, difficulty, ranked} = match.manifest, params = {opponent: mode === 'local' ? 'local' : 'jev', difficulty, ranked: Boolean(ranked)};
  if (moved && !seen.started) { seen.started = true; track('game_start', params); }
  if (result && !seen.ended) { seen.ended = true; track('game_finish', {...params, result}); }
}
// Signing in leaves the page, so the attempt is remembered in this tab and counted once the server names a user.
const LOGIN = 'loginStarted';
export function loginStarted() { if (globalThis.dataLayer) try { sessionStorage.setItem(LOGIN, '1'); } catch { /* Storage is optional. */ } }
export function loginSettled(signedIn) {
  if (!globalThis.dataLayer) return;
  try { if (!sessionStorage.getItem(LOGIN)) return; sessionStorage.removeItem(LOGIN); } catch { return; }
  if (signedIn) track('login', {method: 'Discord'});
}
