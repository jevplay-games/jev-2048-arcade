# Reports

The page has two top-level views. **Play** holds the boards and controls. **Reports** hides the boards and shows results, players and every recorded opponent decision. Switching only shows and hides the views: the running duel is not reloaded, resigned or moved, and arrow keys play a move only in Play. The address keeps the view (`#reports/log`), Back returns to the last one, and a link to Reports still starts or resumes the duel underneath.

Reports reads what the game already recorded. It adds no table, column, model call or new stored data. On the public site, opening a report tab or saving a file is counted in Google Analytics by tab name or file type only ([GTM.md](GTM.md)).

## Views

| Tab | Shows | Source |
|---|---|---|
| Record | Matches, win rate with its 95% interval, averages, streaks, results over time, breakdowns by difficulty, opponent version and best tile, and how the opponent decided | `matches` for your own record; `results` for World, Server and Channel |
| Players | One row per player with a breakdown and the latest 10 verified matches | `results` |
| Matches | Match explorer: period, difficulty, Jev version, opponent, type and result filters, five sort orders, 25 a page | as Record |
| Leaderboards | The existing verified leaderboards, unchanged, with their own difficulty filter | `results` |
| Jev log | Every opponent turn of one match, with filters, sorting and a detail view | `events` |
| Latest decision, Match analytics, Replay and audit | The existing panels. The replay now has its own pair of boards | `events` |

## Scopes and access

The server enforces these rules in `server/reports.js`; the page only mirrors them.

- **My record** is every match owned by the caller's session or Discord account, practice included.
- **World, Server and Channel** hold verified ranked results only. Server and Channel need the caller's own live, signed launch context, as the leaderboard does. A filter cannot widen them.
- Community rows carry the leaderboard display name and match totals. They carry no user, match, server or channel ID and no moves. A match ID appears only on the caller's own rows.
- Record, Players and Matches hold results only while their tab is on screen. Every load, scope change, refusal and tab change empties all three, hidden ones included, and an answer that arrives late is dropped.
- A turn log, turn detail or evidence file is served to the match owner only. Anyone else gets the same 404 as for a match that does not exist.
- Limits: 120 report requests and 600 log requests per session per minute.

## Definitions

- **Win rate** is wins divided by finished matches (wins, losses and draws). Resigned, expired and running matches are counted as unfinished and are not in the denominator. The interval is a 95% Wilson interval.
- **My record** dates a match by its start; community scopes date it by its finish. Days and weeks are UTC, and weeks start on Monday.
- Up to the newest 1,000 matches in the chosen period are read. The page says so when there are more.
- **How the opponent decided** covers the newest matches up to 40 matches or 1,500 rounds, whichever comes first (always at least one match). The page states how many turns and matches that was.
- **Baseline gap** is the best `baselineUtility` among the legal moves minus the one played. The baseline is this game's own bounded search, so a gap is a hint, not proof of a mistake. Values within a billionth of each other count as a match. Turns with one legal move are not measured.
- Quality, confidence and decision time use turns whose recorded source is `jev`. Forced, heuristic, scripted and finished turns are counted by source and never judged as Jev.
- **Share of requests** divides an error count by the requests sent to Jev in the sampled turns.

## Audit and rounding

Jev rounds each score and probability to two decimals, so a faithful answer can miss a total of 1, or its own average, by a little. Play accepts that (`server/jev.js`). The audit in Reports, the `/verify` endpoint and `npm run verify` accept the same bound and report how many answers needed it as `roundedAnswers`. Hashes, moves, spawns, scores and the chosen move are checked exactly as before.

The check that settles a finished match (`finalize` in `server/matches.js`) keeps its older, tighter bound. A match with such an answer therefore stays unverified and unranked, its last move answers with an error, and the audit says it cannot count as a verified result. Reports can still open it.

## The Jev log

A turn is everything between a reserved move and its committed round. If Jev's answer failed, the turn is listed as having no move, with its errors; when it is retried and resolves, the same turn shows every try.

Each detail view gives the opponent's board before and after the move, the legal moves in fixed order (UP, RIGHT, DOWN, LEFT) with their features, the questions and criteria Jev was given, its scores, confidence and probabilities, model and policy versions, request timing, retries and errors, the outcome, and a link to the replay. Anything an older journal did not record is listed under "Not recorded for this turn".

Jev scores moves and does not name one, so **Jev favored** is the legal move with the highest weighted total of Jev's own scores. The game then subtracts a penalty for the risk of an immediate dead end. When that changes the move, the log says the game changed it. No reasoning is shown, because Jev returns none.

## Jagged evidence

On a turn Jev decided, the player can name a better legal move, say why, review the exact JSON and save it. This is started by the player every time. Nothing is uploaded: the flag stays in this browser's storage and the file goes to the device. Turns decided by local code, forced moves and imported files cannot be reported.

`GET /api/reports/matches/:id/turns/:key/evidence` builds the file from an allowlist (`buildEvidence` in `public/report-model.js`), and the page adds the player's move and reason (`flagEvidence` in `public/report-core.js`).

| In the file | Left out |
|---|---|
| Opponent board before the move, moves remaining, legal moves with afterstates and features | The player's board, moves and score |
| Questions, criteria, scores, confidence, probabilities | The raw provider reply and any field not on the allowlist |
| Proposal, move played, override, baseline comparison | New tiles, the seed, its commitment and the spawn stream |
| Model, rules and policy versions, build hash, timing, tries, error codes, token counts | Match, account, session, Discord user, server and channel IDs, names, credentials |
| Decision time to the minute | Exact times |

Free text, including the player's reason, has links, email addresses, mentions, long numbers and token-like strings replaced with `[removed]`. This is pattern matching: it cannot recognize a plain name, which is why the page asks the player to leave names out and to read the file first.

## Endpoints

All are `GET`, need a session, and answer `Cache-Control: no-store`.

| Endpoint | Returns |
|---|---|
| `/api/reports/overview` | Headline figures, trend, breakdowns, decision sections |
| `/api/reports/players` | Players in a community scope |
| `/api/reports/matches` | Match explorer page |
| `/api/reports/matches/:id/turns?after=N` | A page of compact turns; follow `nextAfter` until it is null |
| `/api/reports/matches/:id/turns/:key` | One turn in full |
| `/api/reports/matches/:id/turns/:key/evidence` | Sanitized evidence, or 422 when Jev did not choose the move |

Query parameters for the first three: `scope` (`mine`, `world`, `server`, `channel`), `period` (`7d`, `30d`, `90d`, `all`), `difficulty`, `model`, `opponent`, `ranked`, `outcome`, `sort` (`newest`, `oldest`, `best`, `margin`, `closest`), `offset`. Unknown values get a 400.

`public/report-core.js`, `public/reports.js` and `public/reports.css` are byte-identical in Slide Score and Box Score. Change them in both.
