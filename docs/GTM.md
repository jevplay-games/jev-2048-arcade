# Google Tag Manager and Google Analytics

The public site loads container `GTM-PK3C7KPB` (shared by jevplay.games and its games), which sends to GA4 stream `G-19T2RGVVGZ`. The container ID is set once, in `public/site-tags.js`.

- It runs only on `2048.jevplay.games`, and never in a Discord Activity (`?frame_id=`). A new hostname must be added in `site-tags.js` and in the container's hostname list.
- Consent defaults come first: advertising is denied everywhere; analytics storage is denied in the 27 EU states, Iceland, Liechtenstein, Norway, the UK and Switzerland, and granted elsewhere.
- The reported address is origin, path and `utm_*` only, so a Discord launch token never leaves the page. The referrer is origin and path for this site, origin only for others. Both are given with `gtag('set')` and as data layer keys before `gtm.js`.
- There is no `<noscript>` iframe: the game needs JavaScript, and the iframe would skip the checks above.
- The Content Security Policy is in both `server/app.js` and `public/_headers`. Keep them equal.

## Events

`public/track.js` sends these. Every push sets every parameter, `undefined` where unused. `game_name` is always `2048`.

| Event | When | Parameters |
|---|---|---|
| `page_view` | Once per page load, by the container's Google tag | |
| `game_start` | The first round of a duel is committed. The duel the page opens by itself does not count until then | `opponent` (`jev`, `local`), `difficulty` (`easy`, `normal`, `hard`, `jev`), `ranked` |
| `game_finish` | A started duel ends | the same, and `result` (`win`, `loss`, `draw`, `resigned`, `expired`) |
| `login` | The server names a user after this tab went to Discord to sign in | `method` (`Discord`) |
| `select_content` | A click on Reports or on a report tab that was not open | `content_type` (`report`), `content_id` (tab name) |
| `export_data` | A file was handed to the browser to save | `export_format` (`json`, `jsonl`, `csv`) |

A duel resumed by a reload sends no second start, and its finish still counts. A duel already over when the page first sees it sends nothing, and neither does one resigned before its first round. If the page is closed while the last round is in flight, that finish is not counted.

`opponent` and `ranked` are those the duel was opened with, so its start and finish always agree. A Jev duel switched to local practice still finishes as `jev`, even if the switch came before Jev's first move, and a ranked duel that expires still finishes as ranked.

Never send names, Discord IDs, match or session IDs, moves, launch tokens or file names.

## Live Worker and rollback

The live Worker is `jev-2048-arcade`, on the custom domain `2048.jevplay.games` only. The committed `wrangler.jsonc` describes the planned rename to `slide-score.jevplay.games`; that Worker and hostname do not exist, so do not deploy it as it is.

The version before Google Tag Manager is `ad04c70e-4dc4-4dfe-afc7-fbaccf717810`. To return to it:

```sh
npx wrangler rollback ad04c70e-4dc4-4dfe-afc7-fbaccf717810 --name jev-2048-arcade
```
