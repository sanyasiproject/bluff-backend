# Bluff backend

Real-time server for the Bluff card game (Node + Socket.IO + Express). It holds every game in memory, checks every move, and sends each player only their own hand. With MongoDB configured it also has accounts, coins, an admin API and saved game history; without it, everyone plays as a guest.

## Run locally

```bash
npm install
npm run dev      # http://localhost:3001  (restarts on file changes)
npm test         # game rules + socket tests (account tests are skipped)
npm run typecheck   # type-checks src (build config) and the tests (tsconfig.test.json)
TEST_MONGODB_URI=mongodb://127.0.0.1:27099 npm test   # also runs the account tests on a throwaway database
```

For accounts locally, copy `.env.example` values into your shell (at least `MONGODB_URI`).

Live rooms are saved to the `live_rooms` collection, so two servers sharing one database can load each other's rooms.
When several people test locally at once, give each backend its own database (`MONGODB_DB=bluff_<you>`).

## Rooms survive restarts (`src/persist/`)

- Every live room (members without socket ids, settings, the game of any kind, chat capped at 100, the replay unless it is over 256 KB) is saved to `live_rooms` about 1 s after it changes, and again on SIGTERM (`snapshotAll()`).
- Saves are guarded on `savedAt`, so an older copy never overwrites a newer one.
- Nothing loads at boot: during a Render deploy the old server keeps playing until SIGTERM and saves last. A room loads when someone sends `room:rejoin` or `room:join` with its code.
- Clocks are paused while the server was down (turn clocks start a fresh turn). Fruit, Spikes and Bomb start the item, wall or round on show again 3 s after the first person is back. Bots resume.
- Saved rooms nobody comes back to within 10 minutes are deleted. A room that can't be read is logged and dropped.

## Deploy on Render (free)

1. Push this folder to its own GitHub repo.
2. Render → **New → Web Service** → connect the repo, then set:
   - Runtime **Node**, Build `npm ci --include=dev && npm run build`, Start `npm start`, Instance **Free**
   - The build also writes Word Grid Hunt's prebuilt word list (`dist/wordhunt-dict.bin`); `npm start` runs Node with a 256 MB old-space cap and 8 MB semi-spaces for the 512 MB plan. A custom Start command must keep `npm start`.
   - Health check path `/health`
   - (Or **New → Blueprint**; `render.yaml` fills these in.)
3. Environment variables: see the table below. `CLIENT_ORIGIN` = your Vercel URL.
4. Copy the service URL (`https://<name>.onrender.com`) into the frontend's `VITE_SERVER_URL`.

## Environment variables

| Name | Example | Needed for |
|---|---|---|
| `CLIENT_ORIGIN` | `https://bluff-frontend.vercel.app` | browsers allowed to connect (comma-separated) |
| `NODE_VERSION` | `22` | Render's Node version |
| `RENDER_API_KEY` | (secret, optional) | A **read-only** Render API key for the admin Usage page's data number; `RENDER_SERVICE_ID` is set by Render itself |
| `MONGODB_URI` | `mongodb+srv://…` (secret) | accounts; empty = guest-only |
| `VAPID_PUBLIC_KEY` | `BEl6…` (from `npx web-push generate-vapid-keys`) | friend-invite notifications; empty = off |
| `VAPID_PRIVATE_KEY` | `x3Kq…` (secret, same command) | friend-invite notifications |
| `RTC_TURN_URLS` | `turn:relay.example.com:3478` (optional, comma-separated) | live voice relay for networks that block direct connections; empty = public STUN only (no key needed) |
| `RTC_TURN_USERNAME` / `RTC_TURN_CREDENTIAL` | from the TURN provider (secret) | only with `RTC_TURN_URLS` |
| `VAPID_SUBJECT` | `mailto:you@example.com` or `https://bluff-frontend.vercel.app` | how push services can reach you; defaults to the first `CLIENT_ORIGIN` |
| `CHESS_BOT_WORKERS` | `1` | chess bot worker threads (default 1, at most 4; each capped at a 96 MB heap) |
| `CHESS_BOT_IDLE_MS` | `120000` | a chess bot worker with no think for this long stops (frees its memory) and starts again on the next think |

Everything else has a built-in default: database `bluff`; collections `users`, `sessions`, `games`, `audit_log`, `friends`, `settings`, `push_subscriptions` (created with their indexes on first start); 1000 starting coins; logins last 30 days. Saved games older than 30 days, chess included (`games` and `chess_games`), are deleted once a month on the first check from the 1st IST (`clearOldGamesMonthly`, claimed via `settings.gamesClearedMonth`; never games the head-to-head totals haven't counted yet); wins, losses and ratings live on the accounts forever; private messages are deleted after 180 days (`DM_KEEP_DAYS`, a MongoDB TTL index). Admin gifts live in `gifts` (one small document per gift; an `active` gift's account list is dropped once it stops or expires). Every 5 minutes one `[health]` line logs memory, rooms and sockets.

## Friend-invite notifications (Web Push)

- When a friend is offline, **Invite** reaches their phone as a notification (if they turned it on in their Profile). Tapping it opens `/?room=CODE`. Online friends get the in-app popup as before.
- Works on Android browsers and the installed app, desktop Chrome/Edge/Firefox, and on iPhone/iPad (iOS 16.4+) only in the app added to the Home Screen.
- **Set up once:** run `npx web-push generate-vapid-keys` on your computer, then add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and (optionally) `VAPID_SUBJECT` in Render → Environment, and redeploy. Keep the private key secret; changing the keys later means everyone must turn notifications on again. Nothing is needed on Vercel: the app reads the public key from `/api/push/key`.
- Each phone is a row in `push_subscriptions` (account, the push service address and its two keys). Logging out removes that phone; addresses the push service reports gone (404/410) are deleted on the next send. The server only posts to the browsers' own push services (Google, Mozilla, Microsoft, Apple).
- **Admin switch:** Admin → Invite notifications on/off (`pushInvites` in `/api/admin/settings`), saved and logged like Guest play. While off, offline friends just get the WhatsApp hint and phones can't sign up; phones already signed up stay saved.
- The same friend can be invited at most once every 30 s. An invite notification expires after 10 minutes if the phone stays offline.

## Friend online alerts

- When an account's first connection opens after being away at least **15 seconds**, each of its friends who is online gets `friend:online` (`{ id, name, username, avatar }`), on any screen, except friends already in the same room. The app groups friends who come online together into one card.
- Away time comes from when the account's last connection closed while this server ran, else from `users.lastSeenAt` (which `markSeen` now returns before overwriting). A quick reconnect says nothing, and for **2 minutes after a server start** there are no alerts, because a restart brings everyone back at once. Tune with `createBluffServer({ onlineAlerts: { awayMs, quietMs } })`.
- Only accepted friends hear it (`FriendService.friendIdsOf`); turning alerts off is per player per phone, in the app.

## Coins

- New accounts get 1000 coins. **+200** on the first login (or app open) of each India-time day, sign-up day included.
- **Daily games ladder** (IST day, win or lose): reaching 1 / 3 / 5 / 10 / 20 / 50 finished games pays +100 / +300 / +500 / +1,000 / +2,000 / +5,000 (up to 8,900 a day). Only games of 15 seconds or more count (`DAILY_GAME_REWARDS`, `MIN_REWARD_GAME_SEC` in `src/types.ts`).
- **Card Shield** (`config.shields`, 0–3 per player per game, off by default; `MAX_CARD_SHIELDS`): on their turn a player may shield a play of up to `SHIELD_MAX_CARDS` (2) cards, never the play that would empty their hand; nobody can call or peek at it (`LastPlayView.shielded`, 🔒), so it stands. Shielded plays give nobody a call chance and aren't saved to habits. `RoomView.shieldsLeft` is your own count. Bots respect shields but never use one. Not the shop's Rank Shield.
- **Peek power** (0–3 per player per game), **bets on bluff calls** (paid with the stake when the game finishes, never below zero) and **2v2 teams** (4 slots, 🔵 0 & 2 vs 🟠 1 & 3, chosen or swapped in the lobby; partners see each other's hand; the first team with both partners out wins and splits the pot; partners can't challenge each other; removing a player stops the game).
- **Levels** come from lifetime XP (`XP_RULES`, `levelOf` in `src/types.ts`): +20 per finished game, +50 for a win, +5 per caught liar, +3 per bluff nobody caught, plus `stats.bonusXp` from missions and secret mission cards. Level *n* needs 50 × (*n*−1) × *n* XP; titles run from Rookie (1) to Legend (50, 122,500 XP) and live in the frontend's `src/lib/progress.ts`.
- **Stakes** (host picks in the lobby): Free, 50, 100, 250, 500, 1K, 5K, 10K, 50K, 1L, 5L, 10L per player. Start checks everyone can pay; guests can only play Free games.
- Coins move only when a game **finishes**: every logged-in player pays the stake and the winner (1st place) gets the whole pot. A game stopped by the host, or by kicks leaving one player before anyone finished, moves nothing. A kicked player pays nothing and wins nothing. A player who uses **Leave game** mid-game forfeits: they lose and still pay the stake (in 2v2 their team loses; if one player is left, they win). That holds even when their leaving leaves only bots and the game closes with no winner: whoever walked out, or was knocked out before the end, pays, and the stake just goes (like coins lost to a bot); a real draw (no winner, no loser) still gives every stake back. Leaving right after putting down your last cards, before that play is settled, is a forfeit too.
- Every finished game stores the stake, pot and each player's coin change in `games`.
- **Stakes are held at Start** (`services/escrow.ts`, `users.held { room, game, amount, at }`, `Room.held`): each logged-in person's stake leaves their coins in one guarded update; if anyone can't pay, the ones taken go back and Start is refused. At the save the losers' held stakes are the pot (nothing taken twice), the winner gets the pot; a stopped, aborted or ended-early game and removed players get theirs back. A hold with no live game for 6 hours goes back at boot or on `GET /api/me`. While seated in a running staked game, shop buys, friend gifts and a cup's entry are refused (`Finish your staked game first`); a message that costs coins is refused only when it would need coins already lost in this game's bets (`Room.canSpend`). Bets are still paid at the end.
- **Games and messages cost coins** (`COIN_RULES`, `gamePrices` in `src/types.ts`, `services/gameFees.ts`; servers with accounts only): of the games switched on, the most played half cost coins, 500 for the first down to 50 for the last by the last 30 days' play order, worked out again every 15 minutes; the others, and games nobody played, are free. An admin can change all of it, give one game its own price, or make every game free. Every person with an account in a seat pays at Start (a rematch too), beside any stake; if one of them is short, nobody pays and the game doesn't start. Nobody gets these coins. Bots, watchers and cup matches are free; guests must log in for a game that costs coins, unless the admin lets them play free. **The price comes back** to everyone when the game ends in its first minute (`FEE_BACK_SEC`) because it was stopped or someone walked out, and always after a server error, an admin's stop or a chess game called off before both sides moved; a player who is removed gets theirs at once, at any time. An emoji, a ready line and a typed line are paid before they go out.
- **One game settles once**: `Room.start` makes a `gameId` (saved with the room and in `GameRecord`); `GameRecorder.save` claims it as the saved game's `_id`, so a second copy of the same game (a deploy overlap) is skipped. On shutdown the old server freezes its rooms (`freeze`: no more events, timers do nothing) before the last save.
- **Daily and weekly missions** (`MISSIONS` in `src/types.ts`, `services/missions.ts`, `users.missions`): `MISSIONS_PER_SET` (4) a day (IST) and 4 a week (from Monday 00:00 IST) from a pool of 19 daily and 20 weekly (counters include Bluff wins, lies told, ranked games and wins (any game that moved your rank points), 2v2 wins, wins with a friend, Crazy 7 stacks and last cards, counted in `GameRecorder.countMissions`), each set with exactly one social mission (a game with an accepted friend at the table), picked per account from a seed of its id and the day or week, and replaced lazily when read or counted on a new day or week (no cron). Only games that count for the daily ladder move them (finished, 15 seconds or more, logged in, not removed). Reaching a goal pays its coins and XP (`stats.bonusXp`) at once, exactly once; there's nothing to claim. One free swap a day replaces an unfinished mission with another of the same set's period, never a social one (so it's the way out of playing with friends). Writes carry a `rev` guard and retry, so a save and a swap can't overwrite each other or pay twice. `CoinResult.missionsDone` lists the ones a game finished.
- **Season pass** (`PASS_TIERS`, `PASS_XP` in `src/types.ts`, `services/seasonPass.ts`, `users.pass`): a free 30-tier track (100 pass XP each) for the ranked season now on, started again lazily when the season or its pass cycle changes. Games that count give pass XP (per game, per win, per daily or weekly mission finished; `CoinResult.passXp`). Rewards are claimed by tapping: coins growing along the track, some bonus XP, a Rank Shield at tiers 5, 15 and 25 (`PASS_SHIELD_COINS` instead at `MAX_SHIELDS`) and big coin prizes at 10, 20 and 30. A claim checks the season and cycle, the tier reached and not yet claimed in the write itself, so it pays once. Claim all (`claimAll`) pays every reached, unclaimed tier in one such write, and works them out again when another tap, or a shield bought or used, came in between. **Its own clock** (`passCycleOf`): with no ranked season booked, the pass runs back-to-back `PASS_CYCLE_DAYS` (30 = `SEASON_REMIND_DAY` + `SEASON_START_DELAY_DAYS`) cycles from the season's start, worked out from the time with no timer. A booking keeps the cycle that was on when it was booked and ends it on the new season's start (the booking time is `settings.nextSeasonBookedAt`: set on booking, cleared when it's called off or the season starts); calling a booking off puts the pass back on its own clock. `users.pass` is keyed by season plus cycle (cycle 0 is stored without the field); a pass from an earlier cycle counts as a fresh one the first time it's read or written after its end (fresh XP, unclaimed tiers dropped), as at a season's end. The pass never starts ranked seasons.
- **Weekly friends league** (`LEAGUE_POINTS`, `LEAGUE_CROWNS`, `services/league.ts`, `users.league`): games that count (finished, 15 seconds or more) with 2+ logged-in players not removed by the host add points to each player's IST week (game +1, win +10, liar caught +3, lie nobody caught +2; never coins) in one atomic update that starts a new week on Monday and keeps last week's for its final board. `GET /api/me/league` builds my board from me and my friends (hidden ones left off), with the weekly crowns and last week's winners; `users.leagueHidden` leaves me off my friends' boards.
- **Rivals and Dosti** (`services/rivals.ts`): my record against each friend comes from the saved games of 15 seconds or more we both finished as logged-in players (who finished ahead, the Dosti meter of games together, `DOSTI_LEVELS`), plus who caught whom lying from `games.catches` (recorded by `Game.callBluff` since this came in). Read from running totals per pair (`rival_tallies`, `tallyOps`), added once per game when it's saved (`games.rivalsCounted`); games from before the totals are added once by `RivalService.backfillOnce` at startup (`settings.rivalsBackfilled`). Rival and Nemesis tags need `RIVAL_MIN_GAMES` decided games.
- **Ranked** (every game, always; there is no switch and no casual game; `src/rating.ts`, `services/ranked.ts`, `settings.rankedSeason`): all games share one rank. A game of 15 seconds or more (`MIN_REWARD_GAME_SEC`) moves it when 2 or more logged-in people played it and they aren't all on one side; cup matches too. Bots and guests may sit and play but are never rated, nor is a removed player. `rankedSeats` turns the result into ranks: winners 1st, then by place (`placeOf`), equal places tie, walk-outs tie last; 2v2 goes by team, and a shared seat counts as one player. `ratingAfter` compares each person with every other side: 1st gains the most, last loses the most, the middle moves a little. That updates a hidden skill rating (Plackett-Luce, Weng and Lin 2011) and moves visible rank points by the change, scaled by the division shown (`RANK_RATES` in `services/ranked.ts`: higher divisions climb slower and fall faster; server-only and kept out of `types.ts` so apps never see the numbers). No permanent floor: points only stop at 0, and the division shown (`ranked.floor` = its start, `shownDivision`, `shownFloor`) holds until points are `RANK_PROTECTION` (50) below its start; a loss inside that zone says `held: 'grace'`, with no daily limit (`ranked.today` only adds up the day's change); points stop at 0, and a loss at 0 costs nothing and is never owed (`ranked.debt` is always 0 now; older owed points are dropped); 2v2 rates the winning pair against the losing pair. `CoinResult.rank` says what moved; each person's division and points travel with the room as `PublicPlayer.rank` (read at join, updated after each game). `RoomView.ranked` says whether this game moves rank points (in the lobby: whether it would now). Everyone starts at Bronze 0 (`rankViewOf` / `rankBadgeOf` never return null). **Seasons:** an admin books the next one `SEASON_START_DELAY_DAYS` (7) days ahead (`POST /api/admin/ranked/season`, `POST /api/admin/ranked/season/cancel`; `settings.nextSeasonAt`, one `ranked_seasons` document per season with its start and end); a timer in `server.ts` starts it when due (`SettingsService.startDueSeason`) and tells open apps. A standing from an earlier season is carried into the new one `RANK_SEASON_DROP` (1.5) divisions lower (`standingIn`, `seasonStartPoints`; the top division counts as 700 wide), skill kept; `GET /api/me` (`RankedService.rollover`) or the player's next ranked game saves that and adds the old season to `users.rankHistory`. `RankView.history` and `PublicProfile.seasons` list past seasons; `RankView.startedAt` / `nextAt` drive the "ends in N days" line. The admin page counts the season's days and highlights the button from day `SEASON_REMIND_DAY` (23).
- **Stop and rank** (`GameRecord.stoppedBy`): Stop at a table without a stake ends the game for everyone, and after 15 seconds it still moves rank points. Whoever stopped it is last. People who had finished keep their place, earlier walk-outs are last too, and those still playing can win points but never lose any. Someone offline just then and the stopper's own partner (2v2 or shared seat) aren't rated. With nobody else really there, Stop costs nothing. `RoomView.stopCostsRank` (sent only when true) is for the app's warning; the lobby then reads one note, `🏅 Rank points: Raja −14 · Mira +29`. A game that an admin, a server error or an empty room ended moves nothing.
- **House twists** (Bluff only, both off by default; the app offers Classic and Chaos presets): **Kismat card** (`config.kismat`): `Game.kismat` is one rank drawn at the deal (after the rest of the deal, so games without it deal as before), shown as `RoomView.kismat` and read out at the start; its cards back up any claim (`backsClaim` in `src/types.ts`; lies, calls, the lie reveal, secret cards and saved habits all use it). **Seedhi** (`config.seedhi`): after the opener each claim is one rank below, the same or one above the last claim, K and A wrapping (`claimsAllowed`, `seedhiClaims`); `RoomView.roundRank` is then the last claim. A follow play without a rank (older apps) claims the same rank. Apps that know the twists connect with `auth.twists: true`; a game with a twist on won't start while a seated person is on an older app (they're asked to reload). Seedhi games don't add to people's saved habits, since a pass or a push means something else there.
- **Secret mission cards** (`SECRET_MISSIONS`, `src/secrets.ts`): when a game starts, each person (not bots) is dealt one card for that game at random (different ones at a table where possible), e.g. "Catch 2 liars" or "Say last card in time". Cards a table can't do, or that would give lies away, aren't dealt: no `stack7` with Stack 7s off, and with lies kept secret only `catch2` and `bigDrop`. A lie counts for `sneak2`/`bigLie` only once it settled (stood or survived a call), never when a walk-out or End game cut it off. `RoomView.secret` shows each player only their own card, with live progress counted from their own game; nobody sees another player's card until game over, when `RoomView.secrets` turns them all over. A card done in a game that counts adds `SECRET_XP` (25) to `stats.bonusXp` (`CoinResult.secretXp`) and counts for the secret-mission missions.
- **Coin shop** (`SHOP_ITEMS` in `src/types.ts`, `services/shop.ts`, `users.shop`): everything is rented for a day or a week, nothing is kept for good; buying an item again adds its time (at most 28 days ahead). XP boosts (1.25x / 1.5x / 2x for a day, 1.25x / 1.5x for a week) multiply a game's own XP (not missions or secret cards) in games that count, paid into `stats.bonusXp` (`CoinResult.boostXp`); Coin Magnet adds 25% to the daily ladder and mission coins for 7 days (`CoinResult.boostCoins`). 🛡️ Rank Shield (300 coins, one-use, hold up to `MAX_SHIELDS` = 5, `users.shop.shields`): the next ranked loss that would cost points costs none and owes nothing (`rank.held: 'shield'`), used up in the same guarded write as the rank. One XP boost and one coin boost at a time. Looks: auras (seat box, card backs, profile card), win bursts and entry flashes, one worn per kind (`users.shop.wearing`), shown to everyone as `PublicPlayer.shop` and `PublicProfile.aura` only while the rental runs. A buy is one `rev`-guarded write that checks the coins, so a double tap can't pay twice; each buy goes to the audit log (`shop`).
- **Bots** have no coins. With a bot seated the stake is capped by the bot level (`BOT_STAKE_CAPS`, `botStakeCap` in `src/types.ts`): Normal bots play only free games, Hard up to 100, Expert up to 1,000; Crazy 7 bots always play their best, so a Crazy 7 table with bots goes up to 1,000. Adding a bot, picking a lower level or switching game lowers a higher stake (announced); asking for more than the bots allow is refused. People pay in as usual; bots put in nothing, but their seats count: a person who wins takes the stake for every seat. If a bot wins, the people's stakes are simply gone. Bets work the same way (lost to a bot: gone; won from a bot: paid in full). Bot games count for XP, stats and the daily ladder like any other.
- **Last online:** `users.lastSeenAt` is saved when an account's first connection opens and when its last one closes (so a restart can't leave it far behind). Friends see it while that friend is offline (`lastSeen`); older accounts fall back to their last login.
- **Gifts:** friends can give each other 10 / 25 / 50 / 100 coins, at most 100 a day in total per giver (one atomic update checks balance and limit). Both sides get an audit entry (`gift`), shown in the admin history. `PublicUser.giftLeft` says what's left today.
- **Extras** (`EXTRA_KINDS`, `COIN_RULES` in `src/types.ts`): sounds, big messages, throws, second chances in a game, Ludo's two dice and a hard mission cost coins. Every buy sends the price the app showed and is refused if it costs more now; guests are told to log in. Prices and where each is never sold: `docs/economy.md`.

## Crazy 7 (second game)

The host picks the game in the lobby (`config.game`: `bluff`, the default, or `crazy7`). Rooms, seats (2–8; cup and Pair up tables up to 5), watchers, bots, stakes,
XP, the daily ladder, kicks, leaving and Stop game work the same for both.

- 5 or 7 cards each (`handSize`), 1 or 2 decks; the rest is the face-down deck and its top card starts the pile (never a 7).
- 6 to 8 players always play with 2 decks (`TWO_DECKS_FROM` in `src/cards.ts`): the game's own `config.decks` says 2, which the view, bots and saved game read; the room's setting stays. Bluff does the same.
- On your turn play ONE card of the top card's suit or number. With no matching card the server picks one for you; after that you
  may pick more, up to `maxPicks` (1–7) in the turn. Pass only stops picking early: it needs at least one pick and more picks still
  allowed, so a 1-pick room has no Pass, and at the limit a card that fits must be played. Reaching the limit with nothing to play
  passes the turn by itself. You may also pick on purpose while you could play.
- A 7 makes the next player pick 2 and lose the turn. With `stack7` on they can answer with their own 7 and the next player picks 4,
  then 6…; everyone facing a pick taps Pick N themselves (`c7:pick`), so a pause never shows who holds a 7. With stacking off the pick
  is taken for them.
- Going down to one card, say "last card" (`c7:call`): on your turn with two cards, or right after, until ANOTHER player makes a
  deliberate move (play, pick or pass). If the turn comes back through automatic steps, nobody caught you. Caught: on your next turn
  you pick 1 (plus any waiting 7 pick) and miss the turn. Bots wait at least 3.5 s while a person is at risk, and sometimes forget too.
- The first player out wins at once; the rest are ranked by the value of cards left (`placeOf`, `handValue`: A 1 … 10, J 11, Q 12, K 13; lower is better, equal values share a place) and only the last place loses (the stake works as in Bluff). An empty deck is refilled from the pile; if
  nobody can play and nothing is left to pick, the fewest cards win.
- Bluff's extras (bluff rule, peeks, bets, teams) stay in the settings but are ignored in Crazy 7; End game doesn't apply.
- Lifetime stats count Crazy 7 games in `crazy7Games` (Bluff bots read only Bluff games); Crazy 7 picks don't count as cards picked up.
- **Power cards** (`config.c7Power`, off by default): J goes on anything and names the next suit (`Crazy7Game.wish`; the next card follows it or is another J), 8 skips the next player, A reverses `dir` (a skip with 2 players), 2 makes the next player pick `TWO_PENALTY` (answered by a 2 or 7 with `stack7` on). The first pile card is never a power card. `c7:play` takes `suit` for a J.

### Rang (third game, `config.game: 'rang'`, `src/rang/`)

Our own colour-card game: 108 cards (`RangCard`: 4 colours × 0, two each of 1–9, Skip, Reverse, +2; 4 Wild, 4 Wild +4), 7 each, a number card starts the pile. 6 to 8 players get a second deck (`rangDecksFor`, `buildRangDeck(2)`: 216 cards, its copies numbered on); the game's `config.decks` says the decks dealt (1 up to 5 players). Same rooms, seats, bots, coins, turn timer and tools as Crazy 7; the room holds `room.rang` (`RangGame`, stepwise like Crazy 7 with `RangAuto` for automatic steps) and the view `RoomView.rang` (`RangView`, my hand in `rang.hand`; `RoomView.hand` stays empty).
- Match the colour in play (`RangGame.color`, set by a wild) or the value. Skip, Reverse (`dir`; a skip with 2 players), +2 and +4 as usual; a penalty means pick and lose the turn.
- `rangPicks` (1–`RANG_MAX_PICKS`, default 1): keep picking until a card fits, up to the limit; Pass after a pick, like Crazy 7.
- `rangStack` (default on): +2 answers +2, +4 answers either; the total grows. `rangChallenge` (default on): the player hit by a single +4 may challenge (`rang:challenge`): if its player held the colour in play they pick 4 and the challenger plays on, else the challenger picks 6. `rangSwap` (default off): a 7 swaps hands with a chosen player (`targetId`), a 0 passes every hand on; not on a last card.
- `rangTime` (0 = no limit, 3 or 5 minutes; `RangGame.endsAt`, `RangClock` in `src/rang/clock.ts`, `RangView.msLeft`): when it runs out, `RangGame.timeUp` ends the game and everyone is ranked by `rangHandPoints`, fewest first; equal points share the place, so a tie for the fewest wins together and splits the pot; 2v2 goes by the team total.
- 2v2 (`config.teams`): partners sit 1st and 3rd; each gets the other's cards as `RangView.partner` (nobody else's), like Bluff's `partnerHand`.
- Last card as in Crazy 7 (`rang:call`; missed: pick `RANG_MISSED_PENALTY`). First out wins; the rest are ranked by `rangHandPoints` (numbers face value, actions 20, wilds 50), the highest loses. Teams, Saza, Kismat/Seedhi, secret cards and habits are Bluff only.
- Live games are stepwise: anything automatic (a pick when nothing matches, a turn that passes by itself, a 7's pick with stacking off,
  the missed-last-card penalty) happens one step at a time, about 1–1.5 s apart (`src/crazy7/auto.ts`, `RoomView.crazy7.auto` while one is
  due), so the table can follow it. Bots think at least 1.1 s (0.8 s after a pick). Simulations and rule tests keep the instant mode.
- Code: `src/crazy7/game.ts` (rules), `src/crazy7/auto.ts` (paced automatic steps), `src/crazy7/driver.ts` + `brain.ts` + `memory.ts` (bots that search ahead from what they've seen).

## Game Baithak: the game registry

The app is now **Game Baithak**, a home for many 2–4 player games. Bluff, Crazy 7 and Rang stay wired by hand; every new game
plugs in through `src/games/`: `module.ts` (the `GameModule` interface), `registry.ts` (`MODULES`, `moduleOf`, one line per game)
and `driver.ts` (one `PluggedDriver` for all of them: automatic steps, bots at a human pace, game time, the turn timer's stand-in).
The room keeps the game in `room.plugged` (part of `room.table`), shows it as `RoomView.plugged` (`PluggedView`), takes every move
through one socket event, `game:move` (`PluggedMove`: `{ kind, move }`), and announces through the module's `describe`.
`GAME_CATALOG` (in `types.ts`) lists every game with its players, 2v2, bots and lobby options (`config.opts`, kept by `parseOpts`:
known ids and choices only; missing means the default). Apps say which registry games they have with `auth.games` in the
handshake; a game won't start while a seated person's app lacks it ("must update the app"). A game for fewer seats than the room
(Ludo and Saanp Seedhi: 4) refuses the switch while too many sit, and newcomers past its seats watch. Every finished game adds
`stats.perGame.<kind>.played/.wins` (all games), plus the registry game's own counters. No replay or secret cards for registry games.

### Ludo (`config.game: 'ludo'`, `src/games/ludo/`)

- 2–4 players, colours by count (2: red + yellow, 3: red, green, yellow, 4: all), turns clockwise from a random first player.
  2v2 (`config.teams`, exactly 4): slot order, so partners sit opposite (red + yellow against green + blue).
- Each goti's progress: -1 in base, 0..50 round the ring from its own start, 51..55 its lane, 56 home (exact roll only).
  A 6 opens a goti; landing on an opponent off the safe squares (`LUDO_SAFE_RING`: starts and stars) sends all of theirs there
  back to base (never a partner's). A 6, a kill or a goti home earns another roll; a 6 still rolls again when nothing can move;
  three 6s in a row lose the turn.
- After a roll the room plays the step itself when there's no choice: a pass (~0.9 s, so the dice is seen; 1.1 s after three 6s)
  or the only move (~0.7 s; gotis on the same square count once). Otherwise the player sends a move.
- Modes (`opts.mode`): **Classic** (all 4 home; play on until one is left), **Quick** (gotis start open, 2 home wins at once),
  **Timed** (`opts.time` 5 or 10 min; ends at time up or the first finisher; ranked by points: a square 1, a kill 20, a goti home 15,
  a knocked goti loses the squares it had covered), **Master** (no goti may pass square 50 before its player's first kill; if only the
  lock keeps everyone still for 3 rounds, the gates open for all).
- Joda (`opts.joda`, off by default): 2 or more gotis of one colour on a plain ring square (`ludoJodaAt` in `types.ts`) can't be
  cut by a single goti, which just shares the square. It is not a wall and ends when one of its gotis moves away. Same colour only
  (partners don't pair); safe squares unchanged. A joda landing is not a kill: no bonus roll, Timed points, Master unlock, tally or
  `kills` entry. `LudoView.joda` tells the apps.
- Two dice (`opts.twoDice`, a paid choice, Friday to Sunday in India): both are rolled together and each moves a goti, the same one or another,
  in any order. A double rolls again, three doubles in a row lose the turn. `LudoView.two` has the dice.
- 2v2: a player whose gotis are all home rolls and moves for their partner (`LudoView.movesFor`); the team wins once both are home.
- Winners: 1st place (Timed: most points, ties share; 2v2: the team); losers: everyone else (walk-outs too, removed players not).
  Leaving mid-game is a forfeit (gotis leave the board); a kick pays nothing; host End game is refused (use Stop game).
- Bots (`brain.ts`, the host's bot level): Normal mostly random with a light taste for kills, Hard greedy scoring (it slips now and
  then), Expert adds the real chance of being hit, what's at stake, gotis to hunt next and its partner. Simulated Classic 1v1:
  Expert beats Normal ~93%, Hard ~66%. With Joda on, a joda is never a kill or prey, a paired goti counts as safe, and pairing up
  (`guards`) and breaking a pair (`exposes`) are weighed by risk; with it off the bots choose exactly as before. Joda-on Classic
  1v1: Expert beats Normal about 93%.
- Counters per account: `stats.perGame.ludo.kills/killed/home/sixes`; missions `ludoGames`, `ludoWins`, `ludoKills`, `ludoHome`,
  `ludoSixes`; awards Goti hunter and Lucky sixes.

### Saanp Seedhi (`config.game: 'snakes'`, `src/games/snakes/`)

- 2–4 players, one token each (`SNAKES_COLORS` in seat order), turns in seat order from a random first player. Board and art come
  from `SNAKES` / `LADDERS` / `snakesCellOf` in `types.ts`.
- One move, `roll`: the server moves the token at once and the app animates from `SnakesView.last`. `rollSeq` goes up with every
  roll; `last.seq` only when a token moved (so a roll with no move, or a third 6, leaves `last` as it was). `dice` and `sixes` keep
  the latest roll after the turn moves on (`sixes` counts the latest roller's 6s in a row).
- Options (`opts`, all on by default): `six` (a token at 0 needs a 6 and enters on square 1, no further steps), `exact` (land on 100
  exactly; overshoot walks to 100 and back, `bounced`, `landed` = that square), `bonus` (a 6 rolls again, `last.bonus`; a third 6
  in a row loses the turn with no move), `bite` (others on the final square, not 0 or 100, go back `SNAKES_BITE_BACK` (5), at least
  to 1, no chain). After landing a snake head slides to its tail, a ladder foot climbs to its top (`last.via`), then the bite.
- Reaching 100 gives a place; play goes on until one is left. Winner: 1st place; losers like Ludo; leaving is a forfeit (token off
  the board); host End game is refused.
- Bots just roll: the module's `auto()` rolls for a bot after the last roll has had time to show (dice 0.8 s + 0.17 s a square +
  0.9 s for a snake or ladder + 0.7 s for a bite, plus up to 0.7 s). A person's turn uses the room's turn timer (it rolls for them).
- Counters: `stats.perGame.snakes.ladders/snakes/bites` (bites made); awards Ladder climber and Snake food. Chat and voice use
  Ludo's set (`chatSetOf`, `speaksQuickChat`).

### Raja Mantri Chor Sipahi (`config.game: 'rmcs'`, `src/games/rmcs/`)

- Exactly 4 players ("needs exactly 4 players. Add bots to fill the table"); `opts.rounds` 5 or 10. Every step is timed through
  `auto()`, so the room's turn timer never runs here.
- A round: `deal` (4 chits shuffled), phase `open` (`endsAt` = deal + `RMCS_OPEN_SEC` 8 s; each player sends `{ type: 'open' }`,
  bots open 1.2–3.7 s after the deal, every shut chit opens by itself at `endsAt`). Once all 4 are open: phase `guess`, `turnId`
  = the Mantri, `endsAt` = now + 20 s; the Mantri sends `{ type: 'guess', target }` (one of the two others; a bot picks 50/50 after
  1.8–4.3 s); time up = wrong, `guess: null`. Then phase `result` for 4 s (`endsAt`), then the next deal, or game over after the
  last round (the last result stays in the view, `endsAt` null).
- Points: Raja 1000, Mantri 800, Sipahi 500, Chor 0; a wrong guess swaps the Mantri's and the Chor's for that round. Every round
  adds 2300 in all. Ranking by total, ties share; winners: the top score.
- Secrecy: a seated player's view has their own `myRole` and only the chits shown to all (`shown`: the Raja once opened, the Mantri
  from `guess`, all four at `result`); watchers get `myRole: null`. `history` lists finished rounds (public).
- Leaving is a forfeit: that seat's chit and guess then play by themselves (0.4 s); one player left wins; no person left stops it
  with no winner.
- Counters: `stats.perGame.rmcs.caught` (Mantri, right), `escaped` (Chor, not caught), `raja`; awards Sharp Mantri and Master Chor.
- Announcer: "Round 2 of 5", "Raja is Asha 👑", "Mantri Ravi, find the Chor!", "Pakda gaya! 🦹 Bina was the Chor" /
  "Chor bach gaya! 😈 Bina was the Chor", "Game over. Asha wins with 4,300 points 🎉". Chat and voice use Ludo's set.

### Darts (`config.game: 'darts'`, `src/games/darts/`)

- 2–4 players, `opts.start` 301 or 501, `opts.darts` darts a turn 1 / 2 / 3 (default 1; `DARTS_TURN_CHOICES`, `view.perTurn`; a
  game saved before this option plays on with 3); colours `PARTY_COLORS` by seat.
- Fair rounds (`view.round`, from 1): a random first player starts every round, and each round goes in seat order from there (or
  from the next seat still in play once the starter is placed or gone), so everyone gets the same number of turns.
- Move `{ type: 'throw', x, y }`: where the app's wobbling reticle was released, board units (centre 0,0, x right, y up, scoring
  radius 1; clamped to ±2). The server adds its own shake (`DART_SHAKE`, none for people: the sweep is the skill), scores it with
  `dartScore` and subtracts. Every dart (bull-off darts too) bumps `last.seq` and lands in `thrown`.
- Below 0 is a bust: `left` goes back to `turnStart`, `last.bust`, the turn ends. A turn ends after `perTurn` darts, a bust or
  hitting zero; then the turn stays on the thrower for `DARTS_TURN_PAUSE_MS` (1.6 s) so the board shows its darts (a throw gets
  "Wait for the next turn"), then `turnId` moves on, `thrown` empties and `turnStart` is the new player's `left` (`last` stays).
- Hitting zero puts the player in `view.waiting`: no more turns, and the round carries on with those who haven't thrown in it. At
  the round's end one waiting player takes the next place (`places`); two or more have a bull-off for those places (`view.bullOff`
  `{ ids, thrown, place, round }`, throwing in the round's order): `turnId` is the thrower, the same `throw` move, one dart each;
  the landed point gives `dist` (distance from the centre, 3 decimals) and scores don't change. Closest takes `place`, the next
  `place + 1` and so on; players exactly as far throw again among themselves (`round` 2, 3…) for their shared places. Then, with
  one player or none left in play, the last one takes the last place and the game ends; otherwise the next round starts. Later
  places work the same way.
- Leaving is a forfeit (a turn in progress doesn't count; a waiting player or bull-off thrower who leaves loses; one tied player
  left takes the better place; a lone player who already hit zero is placed). Two players: a walk-out or a kick while the other
  waits on zero gives them the win.
- Bots throw through `auto()` 1.1–1.8 s apart, aiming at treble 20, or at an exact one-dart finish (single, treble, double, bull),
  or a set-up single, with level noise (σ Normal 0.22, Hard 0.14, Expert 0.08); in a bull-off at the centre with the same noise. A
  person's timed-out turn (or bull-off dart) throws one Hard dart.
- Winner: first place (checked out alone in the first round anyone did, or the bull-off's winner); the rest by place, then fewest
  points left.
- Counters `stats.perGame.darts.t180/bulls/checkouts` (t180 only with 3 darts a turn; bulls = the 50 only, not bull-off darts);
  awards Maximum! and Bull hunter. Announcer: "ONE HUNDRED AND EIGHTY! 🎯 Asha", "Bust! Asha stays on 32", "Bullseye for Asha! 🐂",
  "Asha hit zero! The rest finish the round", "Asha checked out first! 🏆", "Bull-off! Asha and Ravi: closest to the bull wins"
  (later places: "closest to the bull takes 2nd"), "Still tied! Asha and Ravi throw again", "Asha wins the bull-off 🎯" (or "… for
  2nd 🎯"). Two perfect throws at the same spot would tie for ever; real throws never land exactly alike.

### Dots and Boxes (`config.game: 'dots'`, `src/games/dots/`)

- 2–4 players, `opts.size` 4, 5 or 6 boxes a side. Lines are numbered as in `dotsLineAt` (horizontal rows first, then vertical).
- Move `{ type: 'line', line }`; every line bumps `last.seq`. A line closing 1 or 2 boxes scores them (`boxes`, `scores`,
  `last.closed`) and the same player goes again; otherwise the turn passes. All boxes closed: most boxes wins, ties share.
- Bots move through the driver's think pause (0.7–1.3 s): take a closing line, else a line that gives no box (no third side), else
  Hard the line giving the fewest boxes at once, Expert the shortest chain the next player could run. Normal sometimes misses
  a box or doesn't look.
- Leaving is a forfeit (their boxes stay); one player left wins. Counter `stats.perGame.dots.boxes`; award Box collector.
  Announcer: "Double! Asha closed two boxes with one line ✌️", "Game over. Asha wins with 9 boxes 🎉" / "share first with 8 boxes".

### Colour Wars (`config.game: 'colorwar'`, `src/games/colorwar/`)

- 2–4 players, `opts.size` 5 or 7. Move `{ type: 'tap', cell }` (row-major). First move: any empty cell gets `COLORWAR_FIRST`
  (3) dots ("Pick an empty cell to start"); later: one of your own cells +1 ("Tap one of your own cells").
- At `COLORWAR_BURST` (4) a cell bursts: it empties and each orthogonal neighbour gets +1 dot and the tapper's colour; all ripe cells
  burst together, wave by wave (`last.waves`, at most 200 waves). A chain stops once no rival colour is left (rivals still to place
  their first cell count as left). Every tap bumps `last.seq`.
- A player who has placed and holds no cell is out (`out` event, `places`: first out = last place); last colour standing wins.
- Bots tap through `auto()` once the last chain has shown (0.9 s + 0.38 s a wave, plus up to 0.7 s): Hard and Expert score each
  tap by rival cells removed, own cells and danger (own cells next to a rival's 3-dot cell); Expert also checks the next player's
  best reply; Normal taps at random 45% of the time.
- Leaving is a forfeit (their cells empty); one player left wins. Counters `stats.perGame.colorwar.captures/bursts`; awards Colour
  thief and Chain reactor. Announcer: "Asha is wiped out, 3rd place 💥", "Chain reaction! Asha took 7 cells 💥" (5+ waves).

### Chess (`config.game: 'chess'`, `src/games/chess/`, rules in `src/chess/`)

- 2 players (more can watch). `opts.variant`: standard, chess960, crazyhouse, kingOfTheHill, threeCheck, antichess, atomic, horde,
  racingKings (Lichess rules, `src/chess/`). `opts.time`: `1+0 2+1 3+0 3+2 5+0 5+3 10+0 10+5 15+10 30+0 30+20` or `none` (untimed);
  speed from minutes×60 + 40×increment (<180 s bullet, <480 blitz, <1500 rapid, else classical).
  `opts.color` (`random|white|black`, the host's colour; a rematch between the same pair within an hour swaps colours),
  `opts.level` 1–8 (bots, ≈ 800 … 2200+).
- `ChessView` (in `RoomView.plugged`): FEN, initial FEN, UCI and SAN lists, turn, last move, players by colour, bots' levels,
  `clock { w, b, runningSince, inc }` (ms left when `runningSince` was set; the side to move runs; `now` lines up the phone),
  `abortAt`, checks (three-check), pockets (crazyhouse), status/result, draw and takeback offers, rated, perf, ratings, `ratingDiff`
  and `gameId` once saved, opening (Standard).
- The server's clock is the truth: clocks start once both sides have moved, the increment is added after each move, and the flag
  falls on a timer (`GameModule.clock` with a `key`, re-armed after each move). A flag against a side that can't mate is a draw.
  The side to move must make a first move in 30 s (rapid 45 s, classical 60 s; untimed: no limit) or the game is aborted.
  Threefold repetition and the 50-move rule end the game by themselves. No room turn timer (`GameModule.ownClock`).
- Draw offers (moving declines the other side's), takebacks in unrated games (one ply if the asker moved last, else two),
  abort before both have moved (resigning or leaving then is an abort too), resign, leaving = resign.
- Bots think in a `worker_threads` pool (`pool.ts`, `botWorker.ts`, `think.ts`; `GameModule.botThink`), within their level's time
  and never more than 1/30 of their clock plus most of the increment. They accept takebacks and decline draws.
- Rated (`ChessTable.seat`): always when two different logged-in accounts play on a clock; there is no switch (an older app's `opts.rated` is dropped).
  Never untimed, against a bot or a guest, in a shared seat or in a cup match. Rank points are separate and move as in any game. Glicko-2 (`glicko.ts`, τ 0.75), start 800 / RD 500 /
  volatility 0.09, RD 45–500, provisional ("?") above RD 110, RD grows back with days away. One rating per perf: bullet, blitz,
  rapid, classical (Standard) and one per variant. Aborted games count for nothing and aren't kept.
- Storage (`services/chess.ts`): `chess_ratings` (one document per account: `perfs.<perf>` = `ChessRating` with W/L/D, peak,
  streaks and a history point per rated game; `applied` game ids and `rev` guard every write) and `chess_games` (UCI moves, the
  start FEN, players with ratings before/after, result, perf, opening; each account keeps its newest 30 (`CHESS_GAMES_KEEP`), none older than 30 days). The PGN is stored only
  in older games; newer ones get it rebuilt from the moves when read (`pgnOf` in `services/chess.ts`). Both ratings and the game are
  written in one transaction on replica sets (Atlas); a standalone server falls back to guarded writes.
- Counters `stats.perGame.chess.moves` and `mates`. Announcer: "Checkmate. Asha wins with White 🎉", "Draw agreed. It's a draw 🤝",
  "Game aborted. Nothing counts"; offers are shown, not spoken.

### Real-time registry games (Fruit Slice Duel, Spike Attack, Sadak Sprint)

- Everyone moves at once: `turnId` stays null, so the turn timer, its stand-in moves and "away" never apply. The countdown, every
  timed step and the bots run through the module's `auto()`, keyed on the game's `stepSeq` (Spikes, Sprint: people's moves never
  bump it; Fruit: a strike does, since it can move the item's close). Steps marked `quiet` that change nothing send no views. Views carry
  `now` (server ms) so apps can line up their clocks; times in views (`startsAt`, `shownAt`, `warnAt`, `strikeAt`, `safeUntil`) are
  server ms since epoch.
- Live moves (`GameModule.live`, Spikes and Sprint): position (Sprint: input) events skip the replay and announcer; views go out at
  most every 80 ms (`SPIKES_PUSH_MS`; Sprint 100 ms, `SPRINT_PUSH_MS`; leading edge: a lone move goes out at once, moves in the next
  window share one push). Warnings, strikes, outs, finishes and the end go out immediately and carry the latest positions.
- Socket limit: `game:move` in these games counts against the module's own `moveRate` per 10 s (Spikes 200, Sprint 120, Fruit 60)
  in a separate bucket; every other event keeps the usual 40 per 10 s.

### Fruit Slice Duel (`config.game: 'fruit'`, `src/games/fruit/`)

- A reaction duel: one item at a time pops up in the middle, everyone has a sword and one Strike button. 2–4 players,
  `opts.rounds` 15 or 25 items. `phase: 'countdown'` for 3 s (`FRUIT_COUNTDOWN_MS`), then `'play'`, then `'over'` right after the
  last item's result.
- Each item: a random wait of 1.0–2.6 s (`FRUIT_GAP_MS`), then `item: { round, kind, shownAt }` (view pushed at once). About 1 in 4
  items is a `'magnet'`, never two in a row; fruit kinds are random. `round` is the item up or last shown (0 before the first).
- Move `{ type: 'strike', round, reaction }`: `reaction` = ms from when the item was painted on that phone to the tap (whole ms;
  0–60000, else "Invalid move"). One per player per item. Refused: "Wait for the countdown", "Wait for the item to show" (no item yet
  or a later round), "Too late, that item is over" (an earlier round or after the close), "You already struck this one", "Too fast
  to be real, that strike did not count" (`reaction` < `FRUIT_MIN_REACTION_MS` 110), "That strike doesn't match the clock, it did
  not count" (`reaction` > server ms since `shownAt` + 30: the phone can't have drawn it before the server sent it), "The game is
  over". There's no per-player round-trip check (an honest player may claim anything from 110 ms up to the real elapsed time).
- Close: `FRUIT_COLLECT_MS` (700) after the first accepted strike, or `FRUIT_ITEM_MS` (2500) after `shownAt`, or at once when
  everyone still seated has struck. Judging: a slowed sword adds `FRUIT_SLOW_MS` (350) to its reaction. A fruit goes to the smallest
  judged reaction (a dead heat: the strike the server got first) for `FRUIT_ITEM_POINTS` (apple/orange/banana 1, grapes/mango 2,
  melon 3); nobody struck = no points. A magnet gives no points and slows everyone who struck it for the next
  `FRUIT_MAGNET_ROUNDS` (2) items. Each closed item takes one off existing slows first. `result: { round, kind, winner, reactions
  (judged ms, null = no strike), slowed }`; the next wait starts `FRUIT_RESULT_MS` (1.2 s) after the close. Who struck stays hidden
  until the result. Highest score wins, ties share.
- Bots strike every fruit at a reaction drawn from Normal 430–760 ms, Hard 320–560, Expert 250–420 (+350 while slowed) and strike a
  magnet by mistake 18 / 9 / 4 %.
- Counters `stats.perGame.fruit.won` (fruit won), `magnets` (magnets struck) and `bestReflex` = 1000 − best raw reaction ms on a
  fruit (a `best*` counter, saved with `$max`; show it as `1000 − bestReflex` ms). Announcer: "Swords ready! 15 items, fastest
  strike takes the fruit. Never cut the magnet 🧲", "Game over! Asha wins with 12 points 🎉".

### Spike Attack (`config.game: 'spikes'`, `src/games/spikes/`)

- Free movement round fixed boxes. 2–4 players, `opts.size` 5 or 6 (the arena is size × size units, y 0 at the top), `opts.speed`
  normal or fast. Players start at the corner squares' centres (`pos` `[x, y]` floats, rounded to 3 decimals in views) with
  `SPIKES_LIVES` (3). 3 s countdown (`startsAt`), then play.
- Boxes (`boxes` `[col, row][]`, fixed for the game, `arena.ts` `makeBoxes`): 4 on 5 × 5, 6 on 6 × 6, drawn with the game's
  random until fair: never on a start corner's 2 × 2, no two side by side, every free square reachable, every side shields at least
  one free square.
- Move `{ type: 'move', x, y }` (finite, |v| < 100, else "Invalid move"), sent ~12 times a second. Never refused for speed: it is
  cut back along the line to `SPIKES_SPEED` (3.2/s) × ms since your last accepted move + slack (unused allowance, at most
  `SPIKES_SLACK` 0.35; a move blocked by a box still uses its length), then walked from where the server has you in steps of at
  most 0.2 units; after each step the body (radius `SPIKES_RADIUS` 0.32) is kept inside [0.32, size − 0.32] and pushed out of each
  box it overlaps (out along the line from the box's nearest point to the centre; a centre inside a box goes out through the
  nearest face; two passes), so it slides along box edges. Errors: "Wait for the countdown", "You're out", "The game is over".
- Walls (`warnings` `{ id, dir, warnAt, strikeAt }`): a whole side fires at `strikeAt`. The first is warned 0.8 s into play; the
  next only after the strike, a gap later. Normal: warn 3 s → 1.5 s, gap 1.5–3 s → 0.7–1.5 s over 90 s of play; fast: 2 s → 1.3 s,
  1.2–2.4 s → 0.6–1.2 s over 60 s. Never the same side twice in a row. From 45 s (fast 30 s) on, 35 % (fast 40 %) of walls are two
  sides at once (same `strikeAt`), only a pair where some free square is safe from both.
- In every row (left/right walls) or column (top/bottom) the spikes reach up to the first box (`spikeReach` in `types.ts`, arena
  units from that side; size when the line has no box). A wall hits a body when, in any line its circle overlaps
  (|across − (line + 0.5)| < 0.5 + 0.85 × 0.32), its near edge is inside the reach (left: x − 0.272 < reach; right:
  size − x − 0.272 < reach; top/bottom the same with y), unless `safeUntil` (1 s after a hit). So the squares behind a box are safe.
  -1 life (one at most when two walls strike together); 0 lives = out (`places`; players out on the same strike share the place).
  Last one standing wins (`finish` event); the last players out together share first. After 3 minutes of play (`SPIKES_MAX_MS`)
  most lives left wins. When no person is left standing, bots still up are ranked by lives. `strikes` (last 8): `{ id, dir, at, hit }`.
- Bots run continuously (a step every 100 ms while running, at 85 / 95 / 100 % of `SPIKES_SPEED`, with the same collision), look
  around every 250–480 / 170–340 / 110–220 ms (Normal / Hard / Expert) and only see a wall after a reaction time (Expert 0.2–0.5 s,
  Hard 0.3–0.8 s, Normal 0.55–1.3 s; now and then 0.8–1.1 s later). In a wall's reach they take the shortest path between square
  centres round the boxes to the nearest square safe from every wall they've seen (better bots prefer squares that hide from more
  sides); they misread a wall 20 / 8 / 3 % of the time and run somewhere random. Otherwise they now and then wander.
- Counters `stats.perGame.spikes.dodges` (out of a wall's reach at its strike after being in it when it was warned) and `hits`.
  Announcer: "Dodge the spikes! 🔺", "Asha is out 💀 (3rd)", "Ravi is the last one standing! 🏆", "Time's up! Most lives left wins",
  "Game over. Ravi wins 🎉".

### Sadak Sprint (`config.game: 'sprint'`, `src/games/sprint/`)

- A ghost race: 2–4 players drive the same straight 3-lane road at once and never touch (the others show as ghosts). `opts.mode`
  (Race) normal / powers, `opts.length` short / normal / long (`SPRINT_LENGTHS` 1.4 / 2 / 2.8 km), `opts.traffic` normal / heavy.
  The road is `sprintTrack(seed, length, traffic === 'heavy', mode === 'powers')` from the view's `seed` (the game's random, built
  once): rows of 1–2 obstacles (cone, pit, oil; never all 3 lanes, two only with 24 m of room before), power cans in free lanes
  (Super powers only), a clear start and finish. Cars start on a grid across the lanes by seat (`sprintStartLane`: 2 cars in
  lanes 0 and 2, 3 one a lane, 4 with two in the middle; `view.start`), each from `sprintStartCar(lane, mode)`.
- Two race types (`opts.mode`, `view.mode`; default `'normal'`). Normal: just dodging, no cans on the road and every tank starts
  empty (fuel 0), so holding Nitro does nothing. Super powers: tanks start at `SPRINT_FUEL_START` 30, and a can sits in a free
  lane of 20 % of one-obstacle rows and 45 % of two-obstacle rows (3 in 9 Nitro, 2 in 9 each of the rest; `cans` counts those
  driven over). Nitro adds 40 fuel at once (100 at most). Shield, Jump and Turbo are kept in `car.power` (one at a time: the
  newest replaces the one held) and used with the Power button: Shield (`car.shield`, `SPRINT_SHIELD_STEPS` 80 = 4 s) takes the
  next obstacle in that time with no slowdown or spin and is gone; Jump (`car.jump`, `SPRINT_JUMP_STEPS` 20 = 1 s) flies over
  every item, cans too; Turbo (`car.turbo`, `SPRINT_TURBO_STEPS` 40 = 2 s) is top speed without fuel (held Nitro burns none
  meanwhile). Each counts the steps left after the step it was used on (which it also covers). Power with nothing kept does
  nothing.
- Speeds in cm a step (× 0.72 = km/h): cruising by itself `SPRINT_CRUISE` 160 (115); Gas held keeps adding `SPRINT_GAS_ACCEL` 2 a
  step above cruising, up to `SPRINT_GAS` 240 (173, about 2 s); Nitro (burns 2 fuel a step) or Turbo `SPRINT_BOOST` 280 (202);
  otherwise changing 4 a step (letting go of Gas eases back to cruising in about 1 s). A hit keeps 30 % (cone), 20 % (pit) or 40 %
  (oil) of the speed and takes the steering for 4, 8 or 20 steps; while spinning nothing works (no Gas, Nitro or Turbo).
- One simulation for everyone, in `types.ts` (`sprintStep`, `sprintRun`, integers only): each phone drives its own car on it and
  the server replays every car from its inputs, so the server's numbers are the truth. 20 steps a second (`SPRINT_HZ`) from
  `startsAt`; the server's step is `sprintTickAt(startsAt, now)` and never goes back. `phase: 'countdown'` for 3 s
  (`SPRINT_COUNTDOWN_MS`), then `'race'`, then `'over'`.
- Move `{ type: 'input', tick, lane, boost, gas, use }` (tick a whole number ≥ 0, lane 0–2, boost, gas and use true/false, else
  "Invalid move"), sent when the lane wanted, Nitro or Gas changes, and with `use: true` when Power is pressed (a press counts on
  its own step only, so a replay from a later cached car never presses again). The tick is clamped into [max(the car's last input
  tick, server step − `SPRINT_BACKDATE` 20), server step]: never in the future, never before an earlier input, never more than 1 s
  back; one on the same step as the last replaces it, keeping a press (`use` = old or new). In the countdown inputs count from
  step 0. Errors: "You're not in this race" (not seated, left or removed), "You've already finished" (finish settled), "The race
  is over". Each car is cached at the last worked-out step and at a step no input can reach back to (≤ server step − 20), so a
  late input replays only a few dozen steps.
- Timed steps through `auto()` (never quiet): the green light at `startsAt`, then every 200 ms (`SPRINT_STEP_MS`) the cars are
  worked out to the server step, bots choose, finishes settle and the end is checked, and views go out, so the ghosts move about 5
  times a second (inputs also push, coalesced). A finish settles once the server step is more than 20 past it (no later input can
  change it); settled cars are placed in finish-step order, the same step sharing (`places`). The first settled finish sets
  `endsAt` = now + 15 s (`SPRINT_GRACE_MS`). The race ends when every car still in it has a settled finish, at `endsAt`, or at the
  hard cap (`SPRINT_CAP` 2.5 × the steps a cruising car needs): finishers by finish step (a finish not yet settled counts as it
  is), then the rest by distance `d` (equal shares). Place 1 wins (shared).
- View (`SprintView`): `cars` (every seat's car at `tick`, `SprintCar` without `next`; a leaver's car stays where it stopped),
  `start` (each car's grid lane: replays start from `sprintStartCar(start[id], mode)`), `places`, `endsAt`, `now`, `mode`, `seed`,
  `length`, `traffic`, `startsAt`, `tick`, `phase`. Nothing is hidden (no watch view).
- Leaving mid-race (also with a finish not yet settled) is a forfeit: the car stops, it's left out of `places`, the player ranks
  after everyone still in (a later leaver higher) and pays; a settled finish stands when its driver leaves. One player left after a
  walk-out wins at once; a kick that leaves one stops the race (no coins). No person left racing (all home or gone): everyone still
  on the road is placed by distance at once.
- Bots (`brain.ts`, by `config.botLevel`) choose every 200 ms from the server's own car, with inputs dated at the server step
  (never back; a Power press always goes in, otherwise only a change): every 3-part lane plan (27) is driven ahead with
  `sprintStep`, scored by distance, −20 m a hit, a can's worth, and +10 m for a Shield still on (not spent on a row it could
  dodge). Gas first, then Power, then Nitro on top, each by habit: sloppy at random, even unless it costs a hit, clear only on
  clear road; Shield and Jump (unless sloppy) only when a hit ahead can't be dodged any other way, Turbo not while spinning or on.
  Normal looks 14 steps ahead, notices 25 % of rows too late (2.5 m away), Gas 80 % of the time, Nitro 60 %, presses a kept power
  30 % of looks; Hard 22 steps, 10 %, everything unless it costs a hit; Expert 32 steps, 3 %, Gas unless it costs a hit, Nitro and
  Turbo only on clear road. Alone on 200 normal roads, Normal race: Expert 51.8 s, Hard 53.1 s, Normal 57.0 s, a careful person
  model (250 ms to react, 300 ms between choices, 8 % of rows missed, Gas and Power unless they cost a hit, Nitro on clear road)
  52.8 s; Super powers: Expert 49.0 s, Hard 50.1 s, Normal 53.9 s, the person 50.0 s.
- Counters `stats.perGame.sprint.hits` (obstacles hit; a Shield's knock isn't one) and `cans` (power cans picked up, any kind).
  Announcer: "Go! 🏎️", "Asha finishes 1st! 🏁 (41.20 s)" (the time from the finish step, to the hundredth, since steps are 0.05 s),
  "Time's up! The rest are placed by distance", "Game over. Asha wins 🎉" / "… share the win 🎉" / "Game stopped, not enough players
  left. No coins moved".
- A server restart in the countdown or mid-race starts the race again: every car back on the line of the same road and race type,
  inputs and places cleared, a full countdown from the resume (the phones' own cars ran on through the downtime, so carrying on
  would mean rewinding them).

### Sikka Line (`config.game: 'sikka'`, `src/games/sikka/`)

- 2–4 players; `opts.line` 4 or 5, `opts.board` `'auto'` or `'big'` (one size up). Board from `sikkaSizeOf`: line 4 is 7×6 / 9×7 /
  10×8 for 2 / 3 / 4 players, line 5 one size up, Jodi (the room's 2v2 Teams, 4 players in slot order) the 2-player size, at most
  12×10. Cells `rows × cols` (row 0 at the top), -1 empty, else the colour: seat i plays colour i; Jodi partners share theirs.
- Move `{ type: 'drop', col }`: the coin falls to the lowest free cell. The first line of `line` or more of one colour (across, down
  or diagonal) wins; a Jodi line wins for both partners. Full board: a draw with 2 players or Jodi; with 3–4 the longest line wins
  (then turn order from the starter). Places: winner 1, the rest by longest line, then turn order after the winner.
- Random first player; on Play again the worst `lastPlace` starts (`onStart`). Turn timer: the room's; a timeout drops for the
  player with the Hard bot (`last.auto`).
- Bots through the driver's think pause: Normal takes a win, blocks a line, never drops under a rival's winning cell, else a
  centre-weighted random column; Hard (deterministic) adds threat counting and a 2-ply check; Expert searches alpha-beta with
  iterative deepening (150 ms cap, paranoid with 3–4 players).
- Leaving is a forfeit (coins stay); one player left wins; a Jodi partner leaving hands the game to the other team. A kick
  leaving one side stops the game. Counters `stats.perGame.sikka.lines/blocks` (a drop on a rival's winning cell).
  Announcer: "Asha lines up 4 and wins 🎉", "Asha and Ravi line up 4 and win 🎉", "The board is full. It’s a draw 🤝",
  "The board is full. Asha wins with the longest line 🎉", "Game over. Asha wins 🎉" (Jodi: "Game over. Asha and Ravi win 🎉").

### Goti Kood (`config.game: 'goti'`, `src/games/goti/`)

- Checkers for exactly 2. `opts.style` `'classic'` (8×8), `'russian'` (8×8) or `'international'` (10×10, 20 each); `opts.force`
  (Must capture, default on); `opts.color` (Host plays: random / white / black). Cells `size × size` (row 0 at the top, black's
  side), pieces on dark squares only (`gotiDark`); White moves up and first in every style. Random colours; on Play again the last
  game's loser plays white (`onStart` with `lastPlace`; a draw stays random).
- `rules.ts` makes every legal move as a full path `[from, land1, ...]` (`GotiView.legal`, also for watchers; the apps never compute
  rules). Classic: men move and capture forward, kings step one square and capture by an adjacent jump, a man crowned mid-chain
  stops there. Russian: men capture backward too, flying kings (any distance, land on any empty square beyond), a man crowned
  mid-chain goes on as a king. International: like Russian, the most pieces must be taken (force on), a man is crowned only when
  the move ends on the far row. A chain must go on while it can (a flying king lands where it can go on, if any square allows
  it); taken pieces stay until the chain ends (they block, none is jumped twice). Force off: a quiet move is allowed instead.
- Ends: no legal move on your turn loses (`end: 'nomoves'`); resign; draw by agreement (an offer on your own turn, once per move;
  the other's move says no), the same position three times with the same side to move, or `gotiQuietLimit` plies with no capture
  and no man move (80; International 50). Leaving hands the game to the other (`'left'`); a kick stops it.
- Bots through the driver's think pause; they answer draw offers through `auto()` after 1.2 s (yes when not ahead and 30+ plies
  in) and never offer. Normal takes the most pieces, never hangs a piece when it can help it, else random; Hard is a fixed
  depth-4 alpha-beta with a node cap (the same move every time, the turn timer's stand-in, `last.auto`); Expert deepens for up
  to 200 ms with a capture search at the leaves; both score a move that draws by repetition or the quiet rule as 0.
- Counters `stats.perGame.goti.captures/kings/multi` (chains of 3+). Announcer: "Asha offers a draw 🤝", "Ravi says no to a draw",
  "Asha takes 3 in one go! 🔥", "Asha gets a king 👑", and at the end "Ravi has no moves left. Asha wins 🎉",
  "Ravi resigns. Asha wins 🎉", "Draw agreed 🤝", "Same position three times. It’s a draw 🤝", "40 moves each with no capture.
  It’s a draw 🤝" (International: "25 king moves each ..."), "Game over. Asha wins 🎉".

### Kanche Jhatka (`config.game: 'kanche'`, `src/games/kanche/`)

- 2–4 players, our own marble-tilt game. `opts.tray` 6 / 7 / 8 (Classic 7×7), `opts.pillars` (4 stone pillars,
  `kanchePillarsOf`), `opts.lockSize` `'auto'` (4 with 2 players, 3 with 3–4) / 3 / 4, `opts.grow` `'touch'` / `'pair'`,
  `opts.marbles` `'fewer'` / `'auto'` / `'more'` (`kancheSupplyOf`), `opts.preview` and `opts.glow` (Khatra). Cells
  `size × size` (row 0 at the top): `KANCHE_PILLAR`, `KANCHE_EMPTY`, a colour 0–3 (seat i plays colour i) or `KANCHE_GREY`.
- A turn: place one marble on an empty edge cell (sent again before the tilt it moves that marble), then tilt up / down /
  left / right: every loose marble rolls until a wall, a pillar, a locked marble or a stopped marble (`kancheTilt`), then one
  lock check (`kancheLocks`): a group of one colour touching side by side of the lock size or more locks for good and scores
  1 a marble for its owner, even when someone else's tilt did it (a gift). Touch: one loose marble joins a locked group;
  Pair: it takes 2 loose ones. Locked marbles are walls. No free edge cell: the turn is a tilt and the marble is lost.
  `step` `'place'` / `'tilt'`, `placed`, `khatra` (loose marbles one tilt would lock, from `kancheKhatra`, at each turn start).
- The game ends once everyone has placed every marble (`round` = Chakkar, `supply` rounds; the last is Aakhri Chakkar).
  Places, never shared: score, then the biggest locked group, more self-locked, fewer lost, the later seat from the starter.
  Random first player; on Play again the worst `lastPlace` starts (`onStart`). Turn timer: the room's; a place doesn't
  restart it (`turnKey` moves on tilts only); a timeout plays the Hard bot's turn, or only its tilt once a marble is placed.
- Leaving: that seat's marbles go grey (locked ones stay as walls), its turns are skipped and it ranks below everyone who
  finished (who left later higher); one player left wins. A kick leaving one player stops the game.
- Bots through the driver's think pause, all on the shared simulator in `types.ts`: Normal takes the shared evaluation's best
  turn (locks +10, gifts -8 / -12 to the leader, threats ±3), a quarter of the time any of its top 3, and always a clean lock
  of 3+; Hard (deterministic, < 50 ms) plays its few best turns on 2 rounds with everyone on that evaluation and takes the best
  margin; Expert does the same for its top 12, to the end of the game in the last 2 rounds, within 250 ms. Simulated Classic
  1v1: Hard beats Normal ~93%, Expert beats Normal ~98% and Hard every time.
- Counters `stats.perGame.kanche.locked/gifts/bestGroup` (own marbles locked, marbles your tilts locked for others, the biggest
  locked group). Announcer: "Jam gaya! Asha locks 4 🔒", "Gift! Asha locked 4 for Ravi 🎁" (both in one line, joined by " · ",
  when one tilt does both), "Aakhri Chakkar! Last round", "Asha wins with 12 locked marbles 🎉".

### Navakankari (`config.game: 'nava'`, `src/games/nava/`)

- 2 players, nine men's morris. 24 points on 3 nested squares (`NAVA_POINTS`; point = ring × 8 + k, ring 0 outer, k 0–7
  clockwise from the top-left corner; `navaXY` for drawing). Cells: -1 empty, else the seat (seat i plays `PARTY_COLORS[i]`).
- Placing: players alternate putting one of their 9 gotis (`NAVA_GOTIS`) on any empty point; then sliding to an empty
  neighbour (`NAVA_ADJ`). The starter places first and slides first. `opts.flying` (default on): with exactly 3 on the board
  and none in hand a player may move to any empty point.
- A place or slide that completes a line of three (`NAVA_MILLS`, `navaMillsAt`) takes one rival goti (`navaRemovable`: not one
  in a line unless all are). Two lines at once take 1, or 2 one at a time with `opts.doubleMill` 2. Nothing to take: skipped.
  The take is its own step (`step` `'remove'`, `removeLeft`), same player and turn. `legal` lists the choices for the step.
- Ends: down to 2 gotis (`'two'`) or no move at the start of your turn while sliding (`'blocked'`) loses; 50 slides in a row
  with nothing taken (`'quiet'`) or the same sliding position 3 times (`'repetition'`) draws (both place 1); `resign` any time.
  Random first player; on Play again the last loser places first (a draw keeps the random pick). Turn timer: the room's;
  every step (the take too) re-arms it and a timeout plays the Hard bot's step. Leaving hands the game to the other; a kick
  stops it.
- Bots (`brain.ts`, negamax on the `core.ts` play/undo board; a search move is the place/slide plus its takes): eval gotis
  × 100, open twos × 12 (× 30 for a flier), lines × 8, slides × 2, stuck gotis × -3; draws by repetition or the quiet rule
  score 0. Normal depth 2 with noise, Hard depth 4 on a node cap (deterministic, < 50 ms), Expert deepens for 200 ms.
  Simulated: Hard and Expert beat Normal nearly every game.
- Counters `stats.perGame.nava.mills/taken`. Announcer: "Asha makes a line of three! ⭕", "Asha makes two lines at once! 🔥",
  "Ravi can fly now ✈️" (once each), "Ravi is down to 2 gotis. Asha wins 🎉", "Ravi has no moves left. Asha wins 🎉".

### Rasta Rok (`config.game: 'rasta'`, `src/games/rasta/`)

- 2 to 4 players (1 or 5 refused: "Rasta Rok is for 2 to 4 players"), a road-block race on a 9 × 9 board (`RASTA_SIZE`; cell =
  row × 9 + col, row 0 at the top). Sides by seat (`rastaSideOf`): 2 players bottom and top; 3 players bottom, top, left
  (nobody starts on the right edge, so the left seat's run is open: `RASTA_OPEN_SIDE`); 4 players bottom, left, top,
  right (clockwise). Each pawn starts mid-edge (`rastaStart`); the goal is the opposite edge (`rastaAtGoal`).
- A turn: step one square (not diagonally), or place a wall (10 each with 2 players, 5 with 4; with 3 players 7, but 6 for
  the open-run seat: `rastaWallsOf(players, side)`, per seat). A wall
  `{ r, c, o }` is 2 squares long in a groove (r, c 0..7 the crossing at its middle); walls can't overlap or cross
  (`rastaWallFits`) and must leave every pawn on the board a way to its goal (`rastaCanWall`, pawns ignored). Next to a
  pawn: jump straight over it, or step beside it when a wall, the edge or another pawn is behind (`rastaSteps`). A pawn
  boxed in by pawns with no wall to place loses its turn.
- First to the far side wins at once (`end` `'goal'`); the rest rank by shortest path left (`rastaDist`), ties by seat
  order after the winner. After `RASTA_TURN_LIMIT` (400) turns the game ends `'limit'`: shortest path wins, ties by seat
  order after the starter. No draws, no resign. Random first player; on Play again the worst `lastPlace` starts. With 3
  players the open-run seat never starts (`RastaGame.openRun`): the random pick skips it, and when Play again picks it
  the next seat starts.
  Turn timer: the room's; a timeout plays the Hard bot's move.
- Leaving: the pawn leaves the board (`pawns[seat] = -1`), its walls stay, its turns are skipped, it ranks last (a later
  leaver higher); one player left wins (`'left'`). A kick leaving one player stops the game.
- Bots (`brain.ts` on `core.ts`, a typed-array play/undo board checked against the shared helpers in tests): eval = the
  rival's path (2 players) or the leader's (3–4) minus mine, + 0.3 × walls in hand; candidate walls block the target's
  current shortest path and must lengthen it. Normal steps along its path, 30% of the time a wall gaining 2+, with noise;
  Hard a deterministic 2-ply (< 50 ms); Expert alpha-beta with iterative deepening (2 players) or a 2-ply half-paranoid
  reply (3–4), 250 ms, and just runs a race it has won. Simulated 1v1: Hard and Expert beat Normal every game; with 3
  players one Hard or Expert beats two Normals about 65% of the time.
- Counters `stats.perGame.rasta.walls/jumps` (walls placed; steps over or beside a pawn). Announcer: "Asha has no walls
  left", "Asha is one step away! 🏁", "Asha reaches the far side and wins 🎉", "Turn limit reached. Asha is closest and
  wins 🎉".

### Tapu (`config.game: 'tapu'`, `src/games/tapu/`)

- 2–4 players, last island standing. `opts.size` 7 (default) / 8; tiles `size × size` (row × size + col). One piece each,
  starting on `tapuStarts` (2: middles of the top and bottom rows; 3: two top corners and the bottom middle; 4: the corners).
- A turn: step one square in any of 8 directions onto a tile with no piece (`tapuMoves`), then sink one tile that is still
  there with no piece on it (`tapuSinkable`; the tile just left counts). `step` `'move'` / `'sink'`; `steps` lists the cells
  the player to move may step to.
- Whoever can't step at the start of their turn is out (checked right after the turn before, in turn order, a chain at
  once): the piece leaves the board, its tile stays; place = players left + 1. The last one who can still move wins. No draws.
- Random first player; on Play again the worst `lastPlace` starts. Turn timer: the room's; the step doesn't restart it
  (`turnKey` moves when the turn ends); a timeout plays the Hard bot's whole turn, or only its sink once the person stepped.
- Leaving: a forfeit, the piece leaves the board and counts as out then; one left wins. A kick leaving one player stops the game.
- Bots (`brain.ts`, search on `core.ts`): turns = a step with the sinks that cut the rivals' steps most (top 8) plus the
  tile farthest away; alpha-beta on steps (mine − 1.5 × theirs, plus tiles reached first late in the game); 3–4 players a
  paranoid search (me against everyone). Normal 1 turn with noise, Hard 3 turns (deterministic: a node cap, < 50 ms), Expert
  deepens for 200 ms (3–4 players: 4 turns, 250 ms). Simulated 1v1: Hard beats Normal ~94%, Expert beats Normal ~99%.
- Counters `stats.perGame.tapu.tiles/trapped` (tiles sunk; players who went out right after your turn). Announcer:
  "Asha is stuck and out 🌊", "Ravi is the last one who can move and wins 🎉".

### Mind games (`category: 'mind'`): Nim, Wythoff, Fibonacci Nim, Grundy Split, Staircase Nim, Coins in a Row, Row of Piles, Chomp, Domineering

Small game-theory games with no luck after the deal. The two-sided pile games (`nim`, `wythoff`, `fibnim`, `grundy`,
`staircase`) share `src/games/mindkit/` (`duel.ts`: `MindDuel` seats, turns, the formats, winner, leave = forfeit; `kit.ts`:
payload parsing, lines, the knockout hold (`MIND_DEAL_MS`, 1.5 s) and the start check; `think.ts`: the shared Normal / Hard /
Expert bot). Random first player; on Play again the loser starts (2 vs 2: one of the losing pair; knockout: the last place).

**Formats** (the five pile games and Domineering; every view carries `MindSides`: `format`, `teams`, `out`, `left`
(those in `out` who left or were removed), `round`, `winnerIds`; `winnerIds` is the result, `winner` its first id; `seats`
always lists everyone in seat order; in the pile games an out player gets their place in `places` at once, a 2v2 leaver 2nd):

- `duel`: 2 players, as described per game below.
- `teams` (4 players with `config.teams`; seats in slot order A1, B1, A2, B2, `teams` = [[seat 0, seat 2], [seat 1, seat 3]]):
  turns go seat by seat, so the teams alternate and the game stays two-sided (the bots' theory still holds). The team of
  the player with no move (misère Nim: who takes the last coin) loses; `winnerIds` = the other team's players still in,
  places: winners 1, everyone else 2. A leaver goes into `out` and their partner plays their seat's turns too (`left`
  event: "A left. B plays on for the team"); both partners gone: the other team wins (a kick that empties a team stops the
  game). With 2v2 on and not 4 players the start is refused ("Teams need exactly 4 players", as the room does).
- `knockout` (3–4 players without teams; pile games only): whoever makes the LAST MOVE of a round (takes the last coin;
  Grundy: the last split; Staircase: the last move) wins that round and finishes in the best place still open (1st, then
  2nd ...; `MindDuel.top`); they leave play (`out` event, appended to `out`, place set at once). Misère Nim keeps the loser
  rule: whoever takes the last coin is out in the worst place still open and the last one in wins. With 2+ left, `turnId`
  is null and the finished position stays for `MIND_DEAL_MS` (the module's `auto()`), then a fresh deal with the same
  options (`deal` event, `round` + 1); the player after the one who left play (seat order, skipping out players) starts.
  When one is left after round winners, they finish last and the game ends (`winnerIds` [the round-1 winner], every place
  set); misère: the last one in wins. A leaver goes into `out` and `left` and takes the worst place still open (their turn
  passes on); if one is left in play they take the best place still open and the game ends (`Game over. X wins 🎉`, X the
  1st). A kick that leaves one stops the game unless a round winner is already placed (then it ends with places). If only
  bots are left in, the game closes: a round winner keeps 1st (`winners()`), those still in share the best place open, the
  others keep theirs. A round winner counts for `Room.firstPlaced` (Stop is then the stopper's own forfeit).
- Lines: round win `X takes the last coin and wins round N 🏆` (Grundy `X makes the last split and wins round N 🏆`,
  Staircase `X makes the last move and wins round N 🏆`), `Round N: a fresh deal for the last K`, end `Game over. X finishes
  last`; misère Nim `X took the last coin and is out ❌` and `X is the last one in and wins 🎉`; teams end lines keep the
  duel's first sentence and name both winners (`A has no split left. B and C win 🎉`, `B and C take the last coin and win 🎉`).
  Bots take a last move that ends the round at once before any other theory move (`perfect` in `think.ts`).
  A knockout saved before round winners revives with none (`MindDuel.revive`).

- **Nim** (`config.game: 'nim'`): `opts.piles` 1–6, `opts.size` small 1–7 / medium 1–12 / big 5–20 (one pile: 10–15 / 15–25 / 25–40), `opts.take` 0 (any; one pile: `NIM_ONE_PILE_TAKE`)
  or 2–5 (`NimView.maxTake`), `opts.last` wins / loses (misère). Expert: XOR of pile values (pile mod take + 1); misère by
  memoised search, capped.
- **Wythoff** (`'wythoff'`): two piles; take any number from one or the same from both; last coin wins. Expert plays to
  the cold positions (floor(kφ), floor(kφ²)).
- **Fibonacci Nim** (`'fibnim'`): one pile; first take 1 to coins − 1, then 1 to twice the last take; last coin wins.
  Expert: the smallest Zeckendorf term.
- **Grundy Split** (`'grundy'`): split one pile into two unequal piles; whoever has no split (only 1s and 2s) loses.
  `opts.start` one pile / 2–3 piles. Expert: Grundy values by memoised mex.
- **Staircase Nim** (`'staircase'`): `opts.steps` 4–6; move coins down one step (from step 1 they leave); last move wins.
  Expert: XOR of the odd steps.
- **Coins in a Row** (`'coinrow'`, 2–4): take 1 (or 1–2, `opts.take`) coins from either end; biggest total wins, ties
  share. Expert: exact search (each player maximises their own coins).
- **Row of Piles** (`'stonerow'`, 2–4): take the first X piles, 1 ≤ X ≤ 2M, then M = max(M, X); most coins wins.
  Expert: exact search.
- **Chomp** (`'chomp'`, 2–4): `opts.board` 4×5 to 7×8; eating a square eats everything right of and below it; the poison
  (row 0, col 0) is eaten by `auto()` after 900 ms when it is the last square; its eater is last, everyone else shares 1st.
  Expert: exact for 2 players (positions cached), its 2-player answer with 3–4.
- **Domineering** (`'domineering'`): `opts.size` 6–8; one player lays dominoes down, the other across (`opts.role`; down
  moves first); a player with no room loses (`{ type: 'stuck' }`). Expert: alpha-beta with a transposition table, ~150 ms.
  2 players, or 4 in 2 vs 2 (`checkStart`: "Domineering needs 2 players, or 4 in 2 vs 2"; no knockout): partners share
  their team's direction (`roles`), `opts.role` picks seat 0's team's (random: on Play again the losing team lays down),
  cells keep the seat index (0–3), `options` per player; the search stays exact since the side to move still alternates.
  `opts.pieces` dominoes (default) / corners: with corners, a turn lays your own domino or one L corner (3 squares of a
  2 × 2 box, any of its 4 turns; squares from the shared `domineeringCornerCells` in `types.ts`), either side may lay
  corners; `options` counts both. A corner that fits always leaves a domino each way, so who is stuck (and the lines) is
  as before. View: `pieces`, `laid` (`{ seat, cells }` in laying order, 2 or 3 cells), `last.corner` (null for a domino).
  Errors "Corners are off in this game", "That corner doesn't fit there". Bots search corners too (move code
  `DOM_CORNER + cell × 4 + corner`); with ~250 moves on an open 8 × 8, Expert still stops at ~150 ms, Hard < 50 ms.
  Simulated with corners: Hard beats Normal ~98%, Expert beats Normal 100%, Expert beats Hard ~73%. A game saved before
  corners revives as dominoes, `laid` rebuilt from the board (`DomineeringGame.revive`).
  `opts.lay` own (default) / both: with both, every player (2 vs 2 too) may lay a domino down or across; the move is
  `{ type: 'place', cell, dir }` and dir is required ("Pick down or across"); with own a dir other than yours is refused
  ("You lay across in this game"). Roles still pick who moves first and are still sent; corners work as before; whoever
  (whichever team) can lay nothing either way loses. View `lay`; `options` counts both ways. The game is then impartial:
  bots search both ways (`DOM_ACROSS + cell` codes an across domino), solve empty regions of up to 12 squares exactly by
  Grundy values (`cram.ts`, cached by shape, a per-decision budget `DOM_SOLVE`), and on 6 × 6 / 8 × 8 Expert copies the
  other's move turned half round when that wins for sure (`mirrorMove`). Expert ~150 ms, Hard < 60 ms. Simulated both
  ways (30 games each, both seats): Hard and Expert beat Normal 30/30, Expert beats Hard 30/30 (27/30 with corners).
  A game saved before both ways revives laying its own way.
- Leaving: 2 players → the other wins; with 3–4 the leaver is out (placed below everyone still in) and one left wins
  (2 vs 2: see Formats). A kick that leaves one player stops the game.
  Knockout: the leaver takes the worst place still open; one left in play takes the best place open (see Formats).

### Aaina Mahal (`config.game: 'aaina'`, `src/games/aaina/`)

- 2–4 players. A 7 × 7 board of tiles (plain, `/`, `\`; `opts.mirrors` few / normal / many); one lantern each on an even
  edge slot, 10 murals worth 1–3 on other edge slots. A turn: flip the spare mirror or not, push it into row or column 2, 4
  or 6 (`AAINA_PUSH_LINES`) from any side except `blocked` (the far end of the last push); the popped tile is the next
  spare. Every beam is traced with the shared `aainaTrace` (types.ts; `aainaPush` shifts the line); each beam ending on a
  mural scores its value for its owner after every push. `opts.rounds` 6 / 8 / 10; most points wins, ties share. Two
  beams never share an exit (mirror paths run both ways).
- Setup re-rolls until every lantern can be lit by at least 3 single pushes and nobody starts lit. Leavers are listed in
  `AainaView.out`. Bots (`brain.ts`): Normal own gain with noise, Hard own gain minus the best rival's, Expert two plies
  (paranoid) with end-of-game awareness (~4 ms).

### Khazana Khoj (`config.game: 'khazana'`, `src/games/khazana/`)

- 2–4 players. A 10 × 8 hex map (`map.ts`: terrain clusters, a river and lake, a rail line with halts, forts). Every hunter
  holds one secret tip (`tips.ts`; `KhazanaView.tipPool` lists every tip this map can deal); together the tips fit exactly
  one cell. A turn: drive the jeep up to `KHAZANA_DRIVE` hexes, then ask a rival about a cell within `KHAZANA_REACH` (they
  answer truthfully: yes disc / no cube; after a no the asker leaks a no cube of their own: step `'leak'`), or dig a
  reachable cell with no no-marks that their own tip allows. Rivals are checked in seat order: the first whose tip says no
  stops the dig; the digger leaks and their jeep is stuck (`KhazanaView.stuck`: misses the next turn). A dig nobody stops
  finds the khazana and wins.
- Secrets: a seated player's view carries only their own tip until the end (`watchView`: no tips at all); a leaver's or
  removed player's tip goes public. `opts.helper` sends `possible` (cells still possible for me, `reason.ts`). Cap: 40 turns
  each, then everyone still in shares 1st.
- Bots (`brain.ts`, knowing only their own tip, the marks and public tips): weigh every tip combination that fits the
  marks, ask where it splits the candidates best, dig at 50%+ (Expert) / 40%+ (Hard) odds; Normal digs with 3 or fewer
  cells left.

### 2v2 in the 12 contest games (Barsaat … Mela)
- `config.teams` with exactly 4 players (no Pair up): seats A1 B1 A2 B2, partners opposite (`contestTeams` → `[[o0,o2],[o1,o3]]`).
- Every view adds `teams`, `teamScores` and `ownScores` (what each player earned; null in Hissa); `scores[id]` is the
  team's pooled score. `contestTeamResult` ends it: both partners win, places 1 and 2, a tie puts everyone 1st. A
  leaver's partner plays on; a team with nobody left loses by walk-out (aborted if its last player was kicked).
- Partner rules: Hadd one land network (no chipping a partner), Hawa and Dhoop no jamming / shading a partner, Jhoomar
  one bead colour per team, Mela partners' stalls may touch, Raat Bazaar a stall's pay splits between teams, Hissa
  pooled baskets. Secrets go to partners only in Khota Sikka (`partnerForgery`, `partnerJugaad`) and Mirchi
  (`partnerChillies`). Bots never hurt their partner.

### Barsaat (`config.game: 'barsaat'`, `src/games/barsaat/`)

- 2–5 players, lock-in. `opts.mode`: `nadi` (Nadi Chor, default) or `baandh`. Unlocked seats at the deadline get the
  weakest bot's choice (`auto`); equal points share a place; leavers keep their points and score no more.
- Nadi Chor: a round island (`barsaatIsland`), heights 0–9, high inland; the fairest of 24 draws (most even starting
  drainage) is kept. 10 rounds at 2–3 players, 8 at 4–5. Each round every seat locks one action on a land square that
  isn't rock within 20 s: dig −1, pile +1 or dam +3 (once a game). All actions apply together (summed, clamped 0–9); 3
  changes turn a square to rock. Rain after every round: each seat scores `barsaatDrain` for its coast (to one decimal).
- Baandh: a 6/7/8/8 square hillside, heights 0–3 with four-fold symmetry, the edge drains. Snake-order field draft from
  the starter (3 fields each, 2 at five; turns, `turnId`), then 8 lock-in rounds of 2 mud blocks (+1 each, repeats stack,
  cap 9); everyone tied for last at a round's start gets 3 (not when all are tied). Monsoons after rounds 3, 6, 8 score
  `barsaatFieldWater` ×1, ×2, ×3.

### Hadd (`config.game: 'hadd'`, `src/games/hadd/`)

- 2–5 players, lock-in (after AtCoder AHC061). Board 8 × 8 (2–3 players) / 9 × 9 (4–5), cell values 1–5 mirrored on
  both axes (3 players: the bottom start gets the top-left start's 3 × 3; 5: the centre 3 × 3 is all 1). Each seat
  starts on its `haddStarts` cell at level 1.
- 24/28/30/30 turns; each turn every seat locks one cell from `haddReach` (own land joined to the piece, or one step
  outside) within 12 s. `haddResolve` plays all picks together: clashes bounce (except the cell's owner); empty = claim at
  level 1; own = +1 level (3 at most, then just move); a rival cell with a piece = blocked; else −1 level, captured at 0.
- Score = value × level; ties go to more cells, then share. Unlocked seats get the weakest bot's pick (`auto`). A
  leaver's piece is removed; their cells stay and can be chipped.

### Hawa Ka Rukh (`config.game: 'hawa'`, `src/games/hawa/`)

- 2–5 players, lock-in. Balloons can't steer. A strip 8 rows high that wraps east–west (24 columns at 2–4 players, 30 at
  five) with three wind layers: a fast eastbound jet up high, cross-winds in the middle, slow eddies low down round the
  villages. One sector of wind and 4 villages (worth 1–3) is copied once per seat; each seat's balloons (3 in a duel,
  else 2) start in its own sector on the middle layer.
- 12 rounds, each a 15 s lock-in: up, hold or down per balloon (`set`, private to the seat, unset = hold), then lock. At
  the deadline a seat that set choices plays its sets, one that set nothing gets the weakest bot's choice (both auto).
- Reveal: each balloon changes layer (kept to 0..2), then moves by that layer's wind (`hawaStep`). From round 7 the high
  jet blows west. A balloon blown off the north or south edge scores nothing that round and relaunches at home.
- Every round each village goes to the nearest balloon within 2 cells (king distance, wrapping); rival balloons tied
  nearest jam it. After round 12 the top score wins, equal scores share. A leaver keeps their score, places below
  everyone still in, and their balloons leave the sky.
- Bots: Normal one round ahead with noise, Hard two rounds with rivals holding, Expert three rounds against holding and
  greedy rivals, valuing jams (120 duels: Hard beat Normal 91–24, Expert beat Hard 81–18).

### Jhoomar (`config.game: 'jhoomar'`, `src/games/jhoomar/`)

- 2–5 players, turns (partisan Hackenbush). A chandelier of beads on threads: a 6 × 5 lattice at 2–3 players, 7 × 6 at
  4–5, with 4 / 3 / 6 / 2 gold beads (2 / 3 / 4 / 5 players), the rest shared evenly; threads join lattice neighbours
  and top-row beads to the ceiling. Mirror-symmetric (2 or 4 players: the mirror swaps seat pairs); the fairest of 40
  tries hangs.
- A turn: snip one alive thread touching one of your alive beads (no such thread or no snips left: skipped). Every bead
  no longer joined to the ceiling falls: rival beads +1 each, gold +2 into your basket; your own fallen beads are lost.
- Snips each 8 / 7 / 6 / 6; the game ends when nobody can snip. Score = basket + 1 per own bead still hanging; equal
  points share. Leavers' beads stay (others can still drop them) and they place last; one player left wins.
- `opts.duel` (2 players): `score` (default) or `lastcut`: no snip limit, every cut +1, no hanging points; who can't snip
  loses. Bots: Normal greedy with noise, Hard Best-Reply Search depth 2, Expert depth 3 with alpha-beta (120 ms); Last
  cut by negamax.

### Khota Sikka (`config.game: 'khotasikka'`, `src/games/khotasikka/`)

- 2–5 players. Coins 1..12 (2–3 players) or 1..15 (4–5); each player is dealt 3 secret coins and forges one heavy or
  light (a 20 s lock-in; timed out: a random forge). Then turns from the starter: load 1–4 coins on each pan (same count,
  none caught) and weigh; the needle moves one notch toward each heavy forgery on a pan and away from each light one
  (`khotaReading`), public in `history`.
- After every weighing an 8 s claim lock-in for everyone: name one coin heavy or light, or pass (timed out: pass). A
  hidden forgery named right is caught (`caught`): +3 to a lone right claimer, +2 each if several; every other claim −1.
  Not your own coin, not a caught one.
- Ends after a claim window when nobody still in has weighings left (4 each at 2 players, 3 at 3–4, 2 at 5) or every
  forgery is caught; each forgery never caught pays its forger +4. Equal points share a place.
- `opts.expert`: `off` | `jugaad` | `scales` | `both`. Jugaad: one armed flip reads the forger's coin the other way on
  the next weighing it is on (hidden until the end, `history[].flipped`). Scales: twice a game, three equal pans asking
  `heaviest` or `middle` (`khotaThreePan`); uses a weighing.
- Secrets (dealt coins, forgery, Jugaad, my lock) go to the seat only; watchers see none before the end. A leaver is
  out; their forgery stays (it can still be caught) and pays nothing. Bots: Normal random, Hard lists every rival forgery
  set that fits (claims at ≥ 70 %), Expert weighs by expected information minus a leak penalty (claims at ≥ 42 %).

### Bandar Aaya! (`config.game: 'bandar'`, `src/games/bandar/`)

- 2–5 players, lock-in. A 9 × 9 courtyard (11 × 11 at 4–5) with tree trunks; each kid starts at its own gate; one more
  monkey than players at the monkey homes in the middle; 2n + 5 mangoes on free squares (topped up every round).
- Each round (12 s) everyone locks one of nine moves (eight directions or stay) and may throw their one banana; at the
  deadline a stand-in move (Normal bot), marked auto.
- Reveal: bananas pin every monkey within 4 squares for this step and the next; kids move; a kid stepping onto a monkey
  is caught; each unpinned monkey takes one straight step strictly closer to its nearest uncaught kid (ties: more
  mangoes, then lower seat); monkeys sharing a square squabble (all but the lowest climb home); a monkey on a kid catches
  it; a kid alone on a mango takes it. A caught kid loses up to 3 mangoes (scattered within 2) and restarts at its gate.
- After rounds 4, 8, 12, 16 one more monkey joins while there are fewer than 2 per player. After 20 rounds the most
  mangoes wins; equal scores share. A leaver's kid leaves the yard; they place below everyone still in.

### Mirchi Maidan (`config.game: 'mirchi'`, `src/games/mirchi/`)

- 2–5 players, lock-in. Field 8 × 8 / 9 × 9 / 10 × 10 (2 / 3 / 4–5 players); the bottom row is home, the 3 × 3 centre
  starts open; gold cells (4/5/6/6) are shown, never hide a chilli and yield 3 baskets.
- Plant (20 s lock-in): everyone secretly picks `MIRCHI_PLANT` closed cells (not home, centre or gold); a clash moves both
  chillies to random free cells. Then 3/4/4/5 wild chillies join and home and centre open with their numbers.
- 25 rounds of 15 s: each digger (3 at 2 players, else 2) gets one order; orders resolve together (pickups and plants,
  sniffs, digs, walks, then dropped-basket pickups and banking). Walk up to 2 king steps over open cells; dig a closed
  neighbour (safe: it opens with its frozen number, +1 basket, gold 3, carry 3 at most); a chilli burns the digger (its
  baskets drop, it goes home, a rival planter gets +2). Pick up a spare (2 a game) on the home row and plant it later;
  sniff once a game (only the owner learns which closed neighbours hide chillies).
- A digger ending a round on the home row banks what it carries (1 point a basket). After 25 rounds the most points
  wins; equal scores share. Leavers keep their score; unlocked seats get the weakest bot's choice (auto). Pair up:
  partners set separate diggers (`set`), the first lock counts.

### Raat Bazaar (`config.game: 'raatbazaar'`, `src/games/raatbazaar/`)

- 2–5 players, lock-in. A night market of junctions and lanes, new each market, a rotated copy round the centre for
  every seat; `RAAT_JUNCTIONS` (14/16/16/18) plus one gate per seat, `RAAT_STALLS` (10/12/14/14) stalls rated 2–9 (7+
  never next to each other or a gate). Two runners each start at the seat's gate.
- Every minute (1..20) is a lock-in of up to 4 s: a standing order per runner (a stall or junction); both runners
  ordered = locked, and orders can change until the minute resolves. Each runner walks one lane toward its order, or
  opens its unopened stall. A stall opened at minute t pays rate × (20 − t); seats opening one stall together split it.
- `opts.advanced` (setup stalls): about a third take 2 minutes of work and pay double; walking away resets. A market
  ends after minute 20 or when every stall is open; `opts.markets` 3 (default, scores add up) or 1. Equal totals share.
- Unlocked seats get a stand-in (Normal brain fills runners with no order). A leaver's runners leave; their score stays,
  placed last. Bots: Normal rate per lane, Hard splits runners over the best stalls, Expert plays plans out to the end.

### Hissa (`config.game: 'hissa'`, `src/games/hissa/`)

- 2–5 players, turns. Each round a new strip of 7 / 9 / 12 / 15 tiles (2 / 3 / 4 / 5 players): a good (mango, chilli,
  onion, coconut, banana) with 1–3 baskets, or spoiled (about 13 %, at most a third). The cutter rotates from the
  starter: 6 rounds at 2–3 players, 4 at 4, 5 at 5.
- `opts.split`: `strip` (Knives, default: players − 1 knives in distinct gaps) or `free` (one non-empty pile per player).
  Everyone else still in takes one piece in seat order from the cutter's left; the cutter keeps the last.
- Score (`hissaScores`): per good, everyone tied on the most baskets gets 6, the next value 3; each spoiled tile −2.
  Equal points share. A cut has 45 s (`HISSA_CUT_MS`, then the Normal bot's cut, `auto`); takes use the turn timer; a
  2.5 s pause (`HISSA_DEAL_MS`) between rounds. Nothing is secret (no `watchView`).
- Leavers' baskets still count for majorities; they take no more and place last. A cutter leaving before cutting passes
  the strip on; a leaving chooser is skipped (two or more pieces left: the cutter takes one).

### Imli Daana (`config.game: 'imli'`, `src/games/imli/`)

- 2–5 players, turns. One shared ring of pits (`IMLI_SETUP`: 7 pits / 20 seeds at 2, 9 / 27 at 3, 10 / 32 at 4,
  12 / 40 at 5), every pit dealt 2–4 seeds (`imliDeal`). A turn: sow any non-empty pit clockwise with the shared
  `imliSow` (types.ts; the apps preview with it): while more than one seed is in hand a pit holding 5 pays the seed to the
  sower (a toll); the last seed captures a pit holding 1–4 (those seeds + itself + the kitty), on 0 or 5 it strays (2
  players: to the rival's bank; 3–5: into the kitty). A game ends when the ring is empty; a kitty left over is lost.
- `opts.games` match (default): one game per seat, the first mover rotating from the starter; the empty ring holds
  `IMLI_DEAL_MS` (2.5 s, `auto()`) before the next deal; banks add up. single: one game. Most seeds wins, ties share.
- Leavers go into `ImliView.out`, keep their banked seeds and place after everyone still in; turns skip them. Bots:
  Normal greedy with noise, Hard net gain minus 0.8 × the next reply, Expert solves 2 players exactly, else three sows
  ahead.

### Dhoop Chhaon (`config.game: 'dhoop'`, `src/games/dhoop/`)

- 2–5 players, lock-in, no options. A solar park 7 × 7 at 2–3 players, 8 × 8 at 4–5 (`DHOOP_SIZE`); heights 0 pole, 1
  panel, 2 array, 3 tower. Each seat starts with an array and a pole beside it (`dhoopStarts`) and 4 sunshine; the
  tariff starts at 20.
- 12 phases (4 days of morning, noon, evening), each a 20 s lock-in (`DHOOP_LOCK_MS`): 0–2 actions on different cells
  paid from sunshine in order (`dhoopCost`): plant a pole within 2 king steps of a piece (cost = own poles), grow a piece
  (1 / 3 / 7 + own pieces already at that height), sell a tower (4). Locking nothing waits.
- Resolve: every sale scores the same tariff (+2 on a centre cell), then the tariff drops by the number of sales; grows;
  plants (a clash plants nothing, pays nothing). Then the phase's shadow (`DHOOP_SHADOW`: morning west, noon north,
  evening east): a piece of height h shades the next h cells, darkening pieces no taller; unshaded pieces earn their
  height in sunshine.
- After phase 12 everyone still in adds floor(sunshine / 3). Equal scores share. A leaver keeps their score and places
  below everyone still in; their pieces stay (still shading) and earn nothing.
- Bots: Normal loose random, Hard the Spring Challenge heuristics, Expert plays the best dozen pairs out with every seat
  on Hard (60 duels: Expert beat Hard 60–0).

### Mela Maidan (`config.game: 'mela'`, `src/games/mela/`)

- 2–5 players, turns (Snort / Col). A fairground of 16/21/28/35 plots (`MELA_SHAPE` grid minus slots, jittered, redrawn
  if not connected); paths right/down plus one diagonal per grid square; coins from `MELA_COINS`.
- `opts.rule`: `snort` (Mela, default: no rival stall next to yours), `col` (Bikhre: your own stalls may not touch),
  `ekrang` (Ek Rang: no stalls touch). A player with no legal plot is passed by the server (`auto()`, 0.9 s); the game
  ends when nobody still in can place.
- 3+ players: the i-th mover from the starter gets min(i, 2) bonus coins. 2 players: pie rule, the second player's first
  turn may `swap`. Score = coins under own stalls + bonus; ties share. Leavers' stalls stay.

## Shared seats ("Pair up", `config.pairs`)

Two people can play one game seat (a side of up to 2) in every turn-based game; either of them makes the side's moves.
Off by default (older apps don't send it). It takes effect only in turn-based games (`pairsAllowed`: not `GameInfo.realtime`,
i.e. not Ank, Bomb, Fruit, Spikes, Sprint, Word Hunt), never with 2v2 teams on (`Room.pairsOn`);
otherwise the setting stays on but the room plays one person per seat. A cup match room has it only when a Pair up team cup
sets it (see Cups).

- **Lobby**: seats hold twice the game's seats (`Room.seatCap`). Sides: as many as the game's seats at most, 2 at least,
  about one per 2 people (`min(max, max(2, ceil(people / 2)))`; 4 in a 2-player game: 2 vs 2, 3: 2 vs 1, 5 in a 4-seat game:
  2, 2, 1). Newcomers go to the emptiest side; no side stays empty while another has 2. `RoomView.sides` lists the member
  ids per side in seat order, people first (the first person owns the seat; a bot owns only a side with no person).
  `room:side` moves you, the host's `room:pairs` deals everyone again at random (a new pairing when there is one).
  To team up with someone on another side, `room:swap` asks them to swap sides with you (`room:swapAnswer`; yes swaps the two
  people, so every side keeps its count; bots say yes at once; "You're already on the same side"). Asks are forgotten on side
  moves, shuffles, Pair up off, leaving and the start (`RoomView.swapAsks`, the same as 2v2's).
  Turning pairs off (or picking a game that seats fewer) is refused until enough people watch (`... Move N to watching first`).
- **Start**: one seat per side (its owner's member id, so games, replays and bots work unchanged); the game's player count
  is the number of sides. A start with a shared seat waits for apps that connect without `auth.pairs: true`
  (`Asha must update the app (reload it) to play shared seats`). Bluff bets are off when a seat is shared.
- **Moves**: every game event (`game:*`, `c7:*`, `rang:*`, `game:move`) acts for `Room.seatOf(me)`; "Not your turn" when it
  isn't your side's turn. Any partner's move clears the seat's turn misses (away). A peek's card goes to the peeker (ack)
  and to the seat's other people (`game:peeked`).
- **Views**: `RoomView.seatId` is the seat I play (my own id; my side's owner while sharing; null when watching); every
  private part (hand, Crazy 7 / Rang choices, registry `view`, calls, peeks, shields) is the seat's, and partners never get
  the watchers' hands. In a game the seat's `players` entry is named for the side ("Asha & Ravi", only those still in it)
  with `partners` (the others' member ids); `RoomView.mates` carries the partners who aren't an entry (own name, avatar,
  live voice); `sides[i][0]` is the seat id. Secret cards: one each, done by the seat's play.
- **Bot partner**: lives in the side, never in the game's order, so bots never move it; on that side's turn the turn clock
  runs even with the timer off (30 s), and when it runs out the Hard stand-in plays the seat's move ("⏰ Raju played for
  Asha"; nobody becomes away). A bot partner doesn't lower the stake (`Room.seatBots`) and adds nothing to the pot.
- **Leaving**: a partner leaving, or the owner leaving while a person still plays the seat, only unshares it ("Asha left the
  game. Ravi plays on"; the seat id stays); the leaver is saved as a loser who pays (never a winner), a removed partner
  (kick, admin, vote kick) as removed (pays nothing). The last person of a seat leaving is the usual leave or forfeit.
  A seat is offline (SeatGuard) only when everyone playing it is; Stop on a strict table gives up the seat.
- **Remove vote**: a partner counts as seated (`Room.seatedNow` by `seatOf`): they may start a vote and vote like the seat's
  owner, and anyone else in the game (a partner too) may be the target; the app's `canStartRemoveVote` reads `RoomView.mates`.
- **Results**: one saved player per person of each seat (never a bot partner) with the seat's place and result, and
  `side` (the seat's index) so partners are never counted as each other's rivals. Everyone pays the stake; the winners
  split the pot (both partners); stats, missions, league and pass XP count for both. Chess with a shared seat is unrated.

## Cups (`src/cups/`)

Tournaments that live outside rooms (logged-in players only; free to enter unless the host asks an entry, the top three win coins): knockout, points table (+ playoffs), groups + knockout or an open cup, solo or teams of 2, one game or a mix. The rules are the shared engine (`src/cups/engine/`, copied to both apps by `tools/sync-cups.sh`); the server runs them:

- **Store**: one `cups` document per cup (`CupDoc`), every write guarded on `rev` (a clash re-reads and re-runs the change, 5 tries, then "The cup is busy, try again"); room game ids already counted in `applied`; a finished cup is deleted 60 days later (TTL on `purgeAt`). Trophies and `stats.cupsPlayed` / `cupsWon` go on the accounts once, when the champion is crowned.
- **Runner** (`CupRunner`, built in `createBluffServer` when there is a store): every lobby and running cup in memory (loaded at boot; the regular check, every 30 s, reads a cup again when the saved one is newer: a deploy's old server plays on for a while, or a write landed though its answer was lost); changes run one at a time per cup on a copy that counts only once saved; `cup:update` to the cup's followers at most every 300 ms; timers for the time to join, a lobby nobody started (1 day) and a quiet running cup (5 days with no finished game). Timings: `ServerDeps.cupTimes`.
- **Match rooms**: opened by the first player's `cup:play` (`Room.cupMatch`, shown as `RoomView.cupMatch`); free, turn timer on, `strict` (Stop is your own forfeit); rank points move as in any game, chess ratings don't. Only the match's players get seats (repeated names get a number), everyone else watches; bots, settings, seats, host changes, PIN, votes, kicks, Start, End game, Play again and room invites are refused ("This is a cup match: the cup decides who plays"). Once every player is seated and connected the game starts by itself; a best-of series, a replay or the decider starts in the same room a few seconds after the last game. A result counts only for the game its table is on, once; a game that ends early counts against those who left (chess: the side that never moved), else it is played again (twice), then the coin decides.
- **Teams**: a team match plays its game one of four ways (`cupTeamPlay`): one 2v2 room (`duo`), one room of 4 adding up places (`four`), two one-v-one boards then maybe the captains' decider (`boards`), or, with **Pair up** on (`CupSettings.pairs`, team cups only; missing: off; `cupPairsOn`), one game for 2 where each team shares one seat (`pairs`: turn-based games that take 2, `cupPairsFits`; the others play the usual way). A Pair up room has `pairs: true` (2v2 off); its sides follow the cup (`cupMatch.players` A0, B0, A1, B1: team A on side 0, B on side 1, the captains own the seats), so `room:side`, `room:pairs` and swaps are refused. Either partner moves; both partners of the winning seat win (places by account count every person of a seat, live or from the record's `side`), draws tie. A team with one person here is here at the time to join, and once that time has run out (or after the match's first game) its seat starts with whoever is connected (`seatsFor`); partners sharing a seat need an app with `auth.pairs` (else "... must update the app (reload it) to play shared seats" and they sit out once the time has run out).
- **Time to join**: when a match is ready its players get `cup:ready` (and a push when they aren't in its room). At the deadline the sides whose players are all seated (connected, or seen in the last minute) play; the others lose this match; nobody there is void in a points table, and in a knockout the host decides. A player still in another cup's live match holds the clock. A live table whose room is gone (or no longer playing) for 3 minutes goes back to waiting.
- **Prizes** (`engine/prize.ts`, `CUP_PRIZE_FIRST` in `src/types.ts`): the platform gives the top three coins (new money, ledger reason `cup_prize`), whatever the entry is. 1st place by people playing, 3 to 16: 17,000, 20,000, 24,000, 30,000, 39,000, 50,000 (8 people), 63,000, 78,000, 95,000, 115,000, 140,000, 170,000, 205,000, 250,000; 2nd gets half and 3rd a quarter (to the nearest 500), 3rd only with 3 sides or more. A team of 2 counts as two people and splits its prize; players who share a place split the places they fill. While the cup is in the lobby the amount follows who is in; once it runs, a side that finished no game and no longer can (a no-show) stops counting (`prizeSides`). Under 3 people, or a cup its host ends early: no coins. Someone who left or never played gets none. Paid when the cup finishes, once per cup and account, at most 3 a day (IST, `CUP_PRIZE_DAILY`; more shows as `limit`); `CupView.prizes` says who won what and its state, the winner's open apps get `cup:prize` (else a push). Prizes a restart or a failed write cut short (`CupDoc.prizeDue`) are paid at boot or on the regular check; one that can't be paid yet holds up nobody else's.
- **Finish prize** (`CUP_FINISH_PRIZE`, 1,000): in a cup that gives prizes, everyone outside the top three who stayed and played to the end (`cupFinishers`: turned up every time, walked out of nothing, at least one real game; open cup: 3 real games). `CupView.prizes` shows it as place 0; at most 3 a day (`CUP_FINISH_DAILY`), apart from the top prizes' limit.
- **Entry** (`CupSettings.entry`, `src/cups/entry.ts`): free, or 10 coins up to the admin's most (`coins.cupEntryMax`, 10,000; 0: always free), fixed when the cup is made. Everyone who comes in pays it, the host too, each partner of a team; the coins are held for the cup (`users.cupEntries`, `CupDoc.paid`). At the finish all of them go to the winners on top of the prizes: 4 : 2 : 1 for 1st, 2nd and 3rd (`potByPlace`, `potWinners`), all to 1st in a cup too small for prizes, never limited by the day; ledger reasons `cup_entry` and `cup_pot`. An entry goes back in full (`cup:entry`) when someone leaves the lobby or an open cup they haven't played in, is taken out by the host, never played before an open cup closed, or when the cup ends without a winner (then also to those who left). Leaving after the start keeps it in the pot; coming back into an open cup is free then. Each entry is settled once, by its id, before that person's prize; what a restart or a failed write cut short is done at boot and on the regular check; entries over 10 minutes old whose player never got in are given back at boot and every 15 minutes. While cups with an entry are on, don't put a server version from before entries back: it would end them without giving the coins back.
- **Open cups** (`format: 'open'`, solo): on from the moment they're made until `settings.closeAt` (20 minutes to 24 hours ahead), up to `maxSides` people who join and leave whenever they like. `cup:queue` = "Play now": as soon as enough people wait, a table is made and they get `cup:ready`; a full table goes at once, a smaller one (or the same two again while others are playing) after 30 s. Not coming in time drops the game without points and puts whoever came first in line. A game under 15 s gives nothing. The table counts each player's best 5 games; 3 real games are needed for a prize or the finish prize. At closing time games already on still count (30 minutes at most), then the top three win. The host can take someone out (they can't come back) but can't give points.
- **Start times** (`settings.startAt`, up to 7 days ahead): everyone in the cup hears about it 15 minutes before (`cup:soon`, or a push when the app is closed), then the lobby starts by itself. Too few people: "2 more players and it starts", and it goes soon after they've joined. If the server was asleep at that moment the host starts it. In an open cup the time is only when everyone meets.
- **Friends' cups**: a cup whose host left "Friends can find it" on (`settings.findable`, missing = on) is in the host's friends' `GET /api/me/cups` (`friends`) while it takes people.

## Rules worth knowing

- **Fair play on staked tables and in cups** (`Room.strict`, `RoomView.strict`): Stop (`room:lobby`) from a player still in the game is their forfeit (`FORFEIT_TEXT.stopped`) and the rest play on; anyone else's Stop is refused (`STRICT_STOP_TEXT`). The turn timer always runs there (`STRICT_TURN_SEC`, 30 s, when the host left it off), and in every game that counts for rank (`Room.ranked`; `Room.timerOn` / `turnSeconds` are the one rule, `RANKED_TIMER_TEXT`); games with their own clocks are untouched. Other tables keep the plain Stop: back to the lobby, no coins moved, the stopper last in rank. Rated chess (`ChessTable.rated`) counts too (`Room.fairLocked`): the host's Stop is their resign, and the host can't remove a player still in a locked game (`room:kick`); a passed remove vote there is a kick, nothing paid. **Ending a staked game before anyone is 1st** (`Room.stopEndsAll`, `RoomView.stopEndsAll`; not rated chess, whose Stop stays the rated forfeit): a player's Stop ends the game for everyone and puts them last in rank, it is saved as stopped with `stakesLost`, and every player's held stake is lost (nobody gets it; removed players still get theirs back). Once someone has finished 1st (`Room.firstPlaced`: Bluff's first out, Ludo's or Saanp Seedhi's first home, Darts' first checkout, a settled Sadak Sprint finish), Stop is the stopper's forfeit again and 1st keeps the win. Server errors, admin closes, real draws, chess aborted before the first move and removed players still give stakes back.
- **Removing someone from a ranked game** (`Room.ranked`, no stake): the host can't remove who they are losing to. Remove works only on someone who holds the game up (else `VOTE_ERROR_TEXT.rankedKick`): nobody has moved for `RANK_KICK_WAIT_MS` (2 minutes) and it isn't someone else's turn. Being offline is no reason: their seat forfeits by itself after 90 s (`SEAT_GRACE`) and they come last, so a losing host can't cancel the game the moment a phone drops. Neither the host nor a vote removes a player whose last Bluff cards can still be called (`.lastCards`). A passed vote is a kick there. A removed player isn't rated, and nobody gains or loses rank to them.
- **Held seats** (`src/seatGuard.ts`): a seated player who goes offline mid-game keeps the seat for `SEAT_GRACE` (90 s; 60 s on staked tables and in cups), shown to others as `PublicPlayer.seatMsLeft`; then they forfeit as if they had left (`Room.forfeit`: out of the game, still in the room, a staked loss still pays). Seats are held only while another person is connected.
- **Crash guard** (`src/safe.ts`): every timer and callback that runs game code goes through `safe(room, …)`. An unexpected error is logged with the room code, game and stack, and stops only that room's game (back to the lobby, no coins moved, an `Announcement` with `error: true`).
- **Restarts**: on SIGTERM every app gets `server:restarting`, then the server waits (8 s at most) for game saves and chess settlements and snapshots the rooms before it exits.
- **Bots** (`src/bots/`): the host adds them in the lobby (`room:addBot`). A person must be seated to start; when the last person leaves, the bots go and the room closes; once no person holds cards and the last play can't be called any more, the game ends at once (2v2 plays on), so a person who puts down every card still gets called. Bots can't host, watch or be invited; in 2v2 they accept swaps at once. They pause while no person is connected.
- **Bot level** (`config.botLevel`: `normal`, `hard` or `expert`, the default; Bluff only, `src/bots/levels.ts`): how sharp the reads are, how much saved habits count, how mixed the calls are near the line, how many tricks a bot plays and how far its plans swing. Every level lies often and changes plans; Normal ignores saved habits, never reads a round as a whole (so the fake-then-real trap still works on it) and is sloppier. Older apps that don't send it get expert bots.
- **Bot engine**: each bot draws its own numbers from one of six styles (shark, maniac, rock, detective, trickster, gambler; never two of the same at a table) and drifts a little every game. It decides only from `room.view(botId)` (exactly what a seated player gets), its own memory of public events, and each person's saved habits from past games (below). Choices are weighted at random, and think time is drawn before deciding, so a pause never gives a lie away.
- **Plans** (`planOf` in `brain.ts`): every 1 to 4 rounds, and right after being caught or calling wrong, a bot draws a new plan: a mode (straight, pressure: heavy on fakes, tricky: slow-plays and fake now / real later, tight: honest with sharper calls; how often each comes up depends on its style), a little noise on it, and which ranks it fancies opening. So the pattern someone spots in one round says little about the next.
- **Lie detector** (`src/bots/detector.ts`): for the last play it works out the chance of 0, 1, 2… fake cards. Card counting from the bot's seat (its cards, its partner's, its own cards in the pile and in discards, how many decks) sets the fewest fakes a claim must hold; the claimer's hand is dealt from the cards nobody can see that aren't in this pile or thrown away, minus the real cards earlier plays probably held. Hard and expert bots keep that last part as a spread (`goneSpread`): every way the earlier claims of the round (and thrown-away piles) could have gone is weighed by how likely it makes the new claim, so a claim they believed can turn out to have been the lie. A claim that clashes with the round (everyone's claims go past the copies in the game, or other people's do with the copies only the bot knows of) is then weighed against the player's record on such claims (`over`: lies, or real cards springing a trap). A real card seen in a play (turned over or peeked) counts as a sprung trap only when the bot's own cards prove it: the copies it's sure of, those real cards and the player's earlier claims that round add up to more than exist (`noteTrap`). That is weighed against how the player tends to play (`src/bots/profile.ts`): slipping fakes in, pushing fakes instead of passing, opening with ranks they hold (bigger groups far more often), faking the last cards to finish, how many fakes a lie usually holds, and where in the tap order fakes sit. Every card turned over (anyone's call, or the bot's peek) is checked against what the read expected, and the read on that player is scaled to match, so called plays (the suspicious ones) don't make an honest player look like a liar; plays that clash with the round or spring a proven trap are left out of that check, since they're about the whole round. Under "pick one" a real card turned over counts as 1/n of an honest play, clashing ones included. A bot never peeks at the same card twice: what it already saw counts when it weighs the play again on its own turn.
- **Calls** (`brain.ts`): call when the chance of finding a fake times what it gains (they take the pile; far more if the play would finish them) beats being wrong (I take the pile, worse when I'm close to going out), with the style's leaning and the plan's. Near the line the answer is mixed (a logistic on the call's worth, `callTemp`), so there's no fixed point where it stops calling; it gets steadier with a big pile and with more players around. Now and then it tests a claim that looks fine while the pile is small (`audit`, shared round the table), so no lie is ever free. Under "pick one" it turns over the card most likely to be fake. A player's **last cards** (a play that empties their hand) are always called, at every level: if the play stands they're out. There, under "pick one", it turns over any card at random, likelier fakes more often, so real cards placed first or last can't dodge the check; hard and expert bots with a peek left look first. A claim card counting proves false is always called under "show all". With 1 deck a claim of 5+ of a rank is always a lie, and 6+ card claims get called almost every time; 2 decks move the line up on their own (8 copies).
- **Peeks**: expert and hard bots weigh what a peek could change (a fake seen means a sure call with that card; a real one sharpens the rest) against keeping a scarce peek for later (`peekCost`), and look at the likeliest fake. Normal bots peek on a whim.
- **The bots' own play** (`open` / `follow` in `brain.ts`): every turn it scores each way to play: all its real cards, some held back, fakes slipped in, fakes now with the real ones kept for later (the trap, used on people too), a rank it hasn't got, a pass even while holding the rank. Each is worth the cards it sheds (junk that's hard to shed honestly counts extra at hard and expert) minus the pile it may cost when a call finds a fake, plus the pile a wrong call hands the caller, plus a clean last play kept ready, plus the plan's leanings; the pick is weighted at random. How likely a call is comes from each person's call rate, and from saved habits on how often they call bots' lies and truths (someone who trusts bots gets lied to more; under "show all" a heavy caller gets almost none). It never claims more than could exist from its side, thinks about who could prove a claim false from their own cards (fully at hard and expert, half at normal), now and then keeps its real cards back anyway (half the time by passing while holding the rank, though most passes still mean it has none; never instead of a play that goes out), doesn't hand the next opening to someone about to go out (hard and expert), makes no long-shot test calls when it's 3 cards from going out, and fakes its last cards to go out when it's worth the risk (up to 1 / 2 / 3 fakes by level).
- **Time to call**: after any play, people get at least 2 s (more for big plays and a player going out) to call it before a bot's own move can close it (`CALL_WINDOW` in `bots/driver.ts`). Bot calls on someone going out come quicker.
- **Saved habits** (`Habits` in `models.ts`, recorded in `game.ts` with `src/habits.ts`): every Bluff play and pass is counted with the true cards (lies by opening / following, pushes and passes with none of the rank, fakes per lie, finishing lies, fakes by tap position, real cards held back while honest or lying, claims that took the round past the copies and whether they were lies, and how often the person calls bots' plays, lies and truths apart, counting only bot plays they had their chance at: it stood, or they called it; the ways people play around bots). `GameRecorder.save` merges a game's counts into `users.habits` for logged-in players (finished or stopped games; Crazy 7 never; a game with nothing counted changes nothing; the counts aren't kept in the saved game, older games still have them): the old totals fade by `HABIT_DECAY` (0.96) first, and are scaled down to `HABIT_TURN_LIMIT` (1,000) turns at most, so the last ~25 games carry most of the weight (old : new about 24 : 1) and a player who changes style is read by the new one (`mergeHabits` / `habitsPipeline` in `src/habits.ts`). They're read with the account into `Member.habits` at join and before each Bluff deal with bots, never during a game, and never sent to any app (not in `PublicUser`, profiles or `RoomView`). Normal bots ignore them.
- Tune the engine with simulations, not by eye: `test/bots-detector.test.ts` covers big claims by deck count, finishing lies, the tap position from habits, smart peeks, the call window, a 5-to-7-card dumper and levels against each other; `test/bots-tricks.test.ts` covers the fake-then-real trap (from saved habits, within a room, through a peek, and a lying over-claim under "pick one" that isn't a trap), how much bots lie and hold back, plan changes, lying more to people who trust bots, and a person playing around the bots; `test/bots.test.ts` plays hundreds of games through the real rules. A bot's decision must not change when only the hidden cards of the play change (tested).
- New lifetime stats `plays` and `chances` (plays by others you could have called) feed the bots' read on each player; older accounts fall back to estimates.
- A player can call **Bluff at most 2 times in a row**; after that the call is refused until they play or pass on their own turn (`MAX_BLUFF_CALLS_IN_A_ROW` in `src/types.ts`). A player's last cards can always be called, even then (`Game.goingOut`). No limit once only 2 players hold cards (incl. one whose last cards are still open).
- New rooms start on the **pick one card** bluff rule; the host can switch to show all in the lobby.
- **Saza for the loser** (`config.saza`, Bluff only, off by default): at game over (`Room.settleSaza`, called from `afterMove`) whoever won takes their badge off, and the one player left holding cards gets a random badge from `SAZA_BADGES` (`PublicPlayer.saza`, bots too); when the game closed with only bots holding cards (`endIfOnlyBots`) or the host used End game, last place by card value (`losers()`, one of them at random on a tie). Both lines are `room` notes: shown, not spoken, so the game-over lines read just before aren't cut off. The winner may swap it with `room:saza` while `RoomView.sazaPick` is set (game over, cleared back in the lobby). It stays on through other games until its wearer wins a Bluff game in the room (a team win and the host's End game count). 2v2 and walk-outs leave no single last player, so nobody gets a new one then. Switching Saza off takes every badge off; while Crazy 7 is picked they're hidden. Badges live in the room only, never saved.
- **Lie reveal** (Bluff; `config.secretLies` is off by default, so lies are shown): `Game` logs every lying play with its true cards and marks it at `callBluff` (called, caught). Once the game is over, `RoomView.lieRecap` (`Game.lieRecap()`) lists up to 6 uncaught lies, most fake cards first (ties in play order; `survivedCall` when a call turned over a real card), how many got away in all, and each player's plays, lies and lies caught (from `PlayerStats`). It's null while the game runs, when the host keeps lies secret, and in Crazy 7. Tapping a name asks `room:plays` for that player's every play (truths too) and leftover cards (`Game.playsOf`, from the same log of every play). Not saved.

`/health` answers `{"ok":true,"accounts":"on","guests":true}` when the database is connected (`guests` is false while an admin has guest play turned off).

- **Guest play switch:** with guest play off, guests get "Guest play is off right now. Log in to play" on `room:create` / `room:join`. Guests already in a room keep their seat and can `room:rejoin`.

## Accounts API

All bodies are JSON. Protected routes need `Authorization: Bearer <token>` (the token from register/login).

| Method & path | Who | Body / query | Returns |
|---|---|---|---|
| `POST /api/auth/register` | anyone | `{ username, password, displayName?, invitedBy? }` | `{ token, user }` (201); `invitedBy`: the username in a friend's link: they get a friend request and both can earn the friend reward (`invitedBy` in the answer is their name; an unknown one is ignored); a display name with a blocked word: 400 `BLOCKED_NAME_TEXT` (usernames are not checked) |
| `POST /api/auth/login` | anyone | `{ username, password }` | `{ token, user, bonus }`. On top of the per-network limit, per username (the lower-cased text typed, real account or not; `src/loginGuard.ts`, in memory): `LOGIN_GUARD.tries` (5) wrong tries in `windowMin` (15) minutes, then 429 `LOGIN_GUARD_TEXT(minutes)` "Too many wrong tries for this account. Try again in N minutes" with `Retry-After`, without a look at the password; a login clears it. Tries that didn't log in (wrong or refused) are counted per IST day after the answer has gone: at `alertAt` (15) an existing account gets `LOGIN_ALERT_TEXT` once a day (`users.loginAlertDay`) as a notice in its Support thread (live as `dm` from `support`) |
| `POST /api/auth/reset` | anyone (rate limited like login) | `ResetPasswordBody` `{ username, code, password }` | `AuthResponse` (logged in, with the login bonus): forgot password with the admin's 6-digit code; the new password follows the sign-up rules (their own 400s); every other failure (unknown, blocked, deleted or admin account, no code, expired, wrong) is 400 `RESET_TEXT.wrong`, with a dummy hash compare so it takes as long; a wrong code counts a try: per network (the rate limiter's client address, kept as a short hash in `resetCode.nets`) `RESET_CODE.tries` (5), then that network is refused with the same text and the code stays, so a stranger can't end it; `RESET_CODE.maxTries` (50) wrong codes in all delete it. Success: one guarded write sets the password and removes the code, every session ends, every open app is disconnected, audit `password` "Password reset with an admin code" (by the player) |
| `POST /api/auth/password-request` | anyone (rate limited like login, and 5 an hour per network) | `PasswordRequestBody` `{ username }` | `{ ok: true }` for any username, at the same speed (400 only without one): forgot password and can't log in. A real account that isn't blocked or deleted, and hasn't asked in `PASSWORD_REQUEST_EVERY_H` (24) hours, sends `PASSWORD_FORGOT_TEXT` (it says it came without a login) to every admin as a private message (sent just after the answer, live as `dm`); see support chats. Its once-a-day mark is its own (`users.forgotAskAt`), so it never uses up the owner's own message to the admins |
| `POST /api/auth/logout` | logged in | – | 204, token revoked |
| `POST /api/auth/handoff` | logged in, or a guest with a seat | `HandoffBody` `{ key, seat? }`: `key` = 32 random bytes as base64url (43 characters), made by the app being left; `seat` = `{ code, token, name }` | 204: opening the other app (Wide ↔ Upright). The key stands for this login and seat for `HANDOFF_SECONDS` (120); kept in memory by its hash, never in the database or a log. 400 bad key or seat, 401 a login that isn't valid, or neither login nor seat, 409 key already open. 120 per 15 min per network |
| `POST /api/auth/handoff/use` | the app that opens (its own login, if any, in the header) | `{ key }` | `HandoffResponse` `{ login, same, here, seat }`, once per key: `login` = a new `AuthResponse` of its own for that account (null when this app has the same account already, `same`, or a guest came over), `here` = the account this app is logged in to (`name`, `username`, the `room` it sits in), `seat` = null too when a guest's seat would take that account out of its room. 400 bad key, 404 when unknown, used, too old, or the login that asked has ended (logged out, blocked, new password). 600 per 15 min per network |
| `GET /api/me` | logged in | – | `{ user, bonus, friendRequests, gifts? }` (bonus = daily +200 if just paid; `gifts`: `GiftClaim[]`, admin gifts paid just now, only when there are any) |
| `GET /api/me/games` | logged in | `?limit=20&page=1&game=ludo` (`game` optional: one catalog game; older games saved without a name are Bluff; unknown → 400) | `GamePage`: `{ games, total, page, size, game, byGame }`, newest first, with per-game stats and coins (`hasReplay` when a replay was saved); a page past the end comes back as the last page; `byGame` counts every saved game per game (for filter chips). Older apps read only `games` |
| `GET /api/me/games/:id/replay` | a player of that game, or admin | – | `ReplayResponse`: players and up to 800 steps (lines, turn, card counts, pile, Bluff claim/call, Crazy 7 top card; Bluff's real cards only when lies weren't secret); games with no player who has an account keep no replay; 404 for others, older games, or games older than `REPLAY_KEEP_DAYS` (7; the server clears them every 6 hours, `GameRecorder.clearOldReplays`) |
| `GET /api/me/overview` | logged in | – | `{ coinRank, players, friends, loginBonusToday, gameBonusToday }` for the profile page |
| `GET /api/me/invites` | logged in | – | `MyInvitesResponse`: the people I brought (`games`, `days`, `done`), `spins` waiting, `monthLeft` |
| `POST /api/me/friend-spin` | logged in | – | `FriendSpinResponse` `{ index, coins, user }`; 409 without a spin waiting |
| `GET /api/me/missions` | logged in | – | `MissionsResponse`: today's and this week's missions (`{ id, progress, done }`), `rerollLeft`, `dailyResetAt`, `weeklyResetAt`; a new day or week gets a fresh set |
| `GET /api/me/league` | logged in | – | `LeagueResponse`: this week's board of me and my friends, the crowns, last week's final board, `resetAt`, `hidden` |
| `POST /api/me/league/hide` | logged in | `{ hidden: boolean }` | `LeagueResponse`; hidden players are left off their friends' boards |
| `GET /api/me/rivals` | logged in | – | `RivalsResponse`: my record against every friend I've finished a game with |
| `GET /api/chess/ratings/:userId` | logged in | `me` or an account id | `ChessRatingsResponse` `{ userId, perfs }`: every perf played (`ChessRating`: r, rd, vol, games, w/l/d, peak, streak, bestStreak, history `[ms, r][]`) |
| `GET /api/chess/leaderboard/:perf` | logged in | a `ChessPerf` | `ChessLeaderboard` `{ perf, top, me }`: top 50 non-provisional, my rank (null while provisional) and rating; 400 for an unknown perf |
| `GET /api/chess/games` | logged in | `?user=me\|<id>&limit=30&before=<endedAt ms>` | `{ games: ChessGameSummary[] }` newest first |
| `GET /api/chess/games/:id` | logged in | – | `{ game: ChessGameRecord }` with UCI moves, start FEN and PGN (rebuilt from the moves for newer games); 404 when not kept |
| `GET /api/players/:username/rival` | logged in | – | `{ record }`: my record against that friend, or null (not a friend, or no games together) |
| `GET /api/me/presets` | logged in | `?game=` (optional) | `PresetsResponse` `{ presets: RoomPreset[] }`, newest first |
| `POST /api/me/presets` | logged in | `{ name, config, bots? }` | `{ preset, presets }` (that game's); `config` as `room:config`; the same name (any case) for the same game replaces it; 409 past `PRESETS_PER_GAME` (5) per game; 400 bad name (1–24), settings or bots |
| `DELETE /api/me/presets/:id` | logged in | – | `{ presets }` of that game; 404 when not yours |
| `GET /api/me/cups` | logged in (60 a minute) | – | `MyCupsResponse` `{ cups: CupCard[], trophies: CupTrophy[], friends?: CupCard[] }`: `friends`: friends' cups I can join (at most 6); my lobby and running cups and those that ended in the last 30 days, newest first, at most 30; `CupCard.mine` (`ready`, `playing`, `waiting`, `out`, `champion`, `lobby`) and `next` (`{ label, deadline }` of my next match); `CupCard.won`: coins I won in it (my part of the entries too), `entry` and `pot`: what coming in costs and the entries so far (both missing: free); `prizesToday`: cup prizes I was paid today (3 at most) |
| `GET` | `/api/admin/cups` | admin: every cup in the lobby or running (`AdminCupsResponse`: cards with `liveMatches`, `doneMatches`, `totalMatches`), running first |
| `GET /api/cups/:code` | anyone (60 a minute per network; a bearer token adds `mine`) | – | `CupCard` (name, host, format, games, players, status, `prizeSides`: the sides its prize goes by now; `mine` null when logged out); 404 "No cup with that code" |
| `POST /api/me/missions/hard` | logged in | `{ price }` (as the app showed it) | `HardMissionResponse`: `MissionsResponse` and `coins` (what I have left). Buys this week's hard mission: 7 days to finish it, XP only. `MissionsResponse.hard` is the one I bought, else the one on offer (missing: switched off). 400 when it's switched off, costs more than `price`, I have too few coins, or the last one's 7 days still run |
| `POST /api/me/missions/swap` | logged in | `{ id }` | `MissionsResponse`; once a day, an unfinished mission is swapped for another; 400 "You already swapped a mission today", "That mission is done", "That isn't one of your missions" |
| `GET /api/me/pass` | logged in | – | `PassResponse`: the free season pass on now: `season`, `cycle`, `startedAt` and `endsAt` (always set: `endsAt` is the cycle's end, or the booked season's start), pass `xp`, `tier`, all 30 `tiers` (`{ tier, reward, reached, claimed }`) and `claimable`; a new season or cycle starts it again. Pass XP comes from games that count (`PASS_XP`: per game, per win, per mission finished) |
| `POST /api/me/pass/claim` | logged in | `{ tier }` | `PassClaimResponse` `{ pass, got, shieldSwapped, user }`; pays one reached tier once (coins, bonus XP, or a Rank Shield; `PASS_SHIELD_COINS` instead when holding `MAX_SHIELDS`); 400 "Reach tier N first" or not a tier, 409 "You already claimed that tier" |
| `POST /api/me/pass/claim-all` | logged in | – | `PassClaimAllResponse` `{ pass, tiers, coins, xp, shields, shieldsSwapped, user }`; pays every reached, unclaimed tier at once (shields up to `MAX_SHIELDS`; each one over it gives `PASS_SHIELD_COINS`, already in `coins`); 409 "Nothing to claim right now" |
| `GET /api/me/shop` | logged in | – | `ShopResponse`: coins, running rentals (`{ id, until }`), and the look worn per kind |
| `POST /api/me/shop/buy` | logged in | `{ id }` | `{ shop, user }`; pays and rents (or adds time); a look is worn at once and shows in their room; 400 not enough coins, another XP or coin boost still running, over 28 days ahead |
| `POST /api/me/shop/wear` | logged in | `{ kind: 'aura' \| 'win' \| 'entry', id \| null }` | `{ shop, user }`; wear another running look of that kind, or none. Look changes (`/avatar`, `/back`, `/table`, `/shop/wear`) share a limit of 20 a minute per user (429) |
| `POST /api/me/spin` | logged in | – | `{ index, prize, user }`: today's free spin (IST day), coins or bonus XP from `SPIN_PRIZES`; 409 once spun today |
| `POST /api/me/name` | logged in | `{ displayName }` | `{ user }`: changes your own display name; the first change any time, then one every `NAME_CHANGE_DAYS` (60), 409 with the date until then (`PublicUser.nameChangeAt`); admins any time; logged in your history; a blocked word: 400 `BLOCKED_NAME_TEXT`; your seat in a live room shows the new name at once |
| `POST /api/me/password-request` | logged in | – | `PasswordRequestResponse` `{ ok, nextAt }`: asks the admins for a password change; every admin (not blocked or deleted, never yourself) gets `PASSWORD_REQUEST_TEXT` from you as a private message (live as `dm`), which opens a support chat with each. One ask every `PASSWORD_REQUEST_EVERY_H` (24) hours per account (shared with the logged-out ask; 429 "You asked already. Try again after 8 Dec, 9:30 pm"); `PublicUser.passwordRequestAt` says when. Since the one Support thread: kept for older apps, it is `POST /api/me/contact` with kind `password` (the same message of the day; no longer shared with the logged-out ask) |
| `POST /api/me/contact` | logged in (10 a minute) | `ContactBody` `{ kind: 'password' \| 'report' \| 'other', text }` (text trimmed, `CONTACT_MIN_LENGTH` 3 to `DM_MAX_LENGTH` 300; may be left out for `password`) | `ContactResponse` `{ ok, nextAt, message }`: one message to the admins per account every `PASSWORD_REQUEST_EVERY_H` (24) hours, whatever it is about (429 "You asked already. Try again after …"). Every admin gets a copy starting `CONTACT_START[kind]` ("🔑 Password help: ", "🚩 Report: ", "💬 Message: "; no text: `PASSWORD_REQUEST_TEXT`), blocked words as `***`; `message` is how the sender's Support thread shows it (`to: 'support'`; null for an admin). 400 `CONTACT_TEXT.kind` / `CONTACT_TEXT.short` / the private-message text errors. Works while `chat.dm` is off |
| `POST /api/me/avatar` | logged in | `{ avatar: "face.bg" \| null }` (ids in `AVATAR_FACES` / `AVATAR_BACKGROUNDS`) | `{ user }`; 400 "Reach level N for that avatar" when locked; null goes back to the first letter. Rooms they're in update at once; `avatar` shows on players, watchers, friends, search and profiles |
| `POST /api/me/back` | logged in | `{ back: id \| null }` (ids in `CARD_BACKS`) | `{ user }`; 400 "Reach level N for that card back" when locked; null goes back to the classic one. Rooms they're in update at once; every seat carries its player's `back`, and `pileTopBy` says who played each of the top Bluff pile cards, so everyone sees each player's cards in that player's back |
| `POST /api/me/table` | logged in | `{ table: id \| null }` (ids in `TABLE_THEMES`) | `{ user }`; 400 "Reach level N for that table" when locked; null goes back to classic green. Rooms they're in update at once; every seat carries its player's `table`, so everyone sees that player's seat box in their table style |
| `POST /api/me/tutorial` | logged in | `{ game: GameKind }` (any `GAME_CATALOG` kind, else 400 'Unknown game') | `{ user }`; that game's practice tutorial is done (finished or skipped), so it isn't offered again (`user.tutorials`) |
| `POST /api/me/favourite-game` | logged in | `{ game, on: boolean }` | `{ user }`; stars or unstars a game for this account (`user.favGames`, any number). The apps list favourites first on the home page (most played by me first), then most played by everyone; NEW games have their own chip and every other turn in the big banner |
| `GET /api/friends` | logged in | – | `{ friends, incoming, outgoing }` (blocked accounts left out, also from the profile's friend count) with `online`, `lastSeen` (when an offline friend last had the app open; `null` while online and for requests), `inRoom` and `roomPhase` (the stage of a friend's other room) |
| `GET /api/players/:username` | logged in | – | `{ profile }`: name, level, joined date, online (friends and yourself only, else `null`), `lastSeen` (an offline friend's last online time, else `null`), game stats and friend status; never coins, role or login times |
| `GET /api/friends/search` | logged in | `?q=` (2+ letters; the start of the username, the display name or any word of it, `users.nameWords`) | `{ players }` with `level`, `online` and `lastSeen` (friends only, else `null`), `status` |
| `POST /api/friends/request` | logged in | `{ username }` | `{ result: 'sent' \| 'accepted' }` |
| `POST /api/friends/:id/accept` | logged in | – | 204 |
| `POST /api/friends/:id/favourite` | logged in | `{ on: boolean }` | 204; stars or unstars an accepted friend for me alone (any number of favourites; the friend never sees it; unfriending drops it). `GET /api/friends` returns `favourite` on each friend and lists favourites first, then online friends, then by name |
| `POST /api/friends/:id/remove` | logged in | – | 204 (decline, cancel or unfriend); also deletes every private message between the two and sends `dm:cleared` `{ by, other }` to both |
| `GET /api/friends/unread` | logged in | – | `DmUnreadResponse` `{ total, byFriend, bySupport }`: unread private messages from current friends (`byFriend`) and support chats (`bySupport`); `total` counts both. A player's `bySupport` is `{ support: n }` (every admin's messages and the game's notices together); an admin's is per player, plus `support` for notices to their own account |
| `GET /api/friends/support` | logged in | – | `SupportChatsResponse` `{ chats }`: support chats, private messages between an admin and someone who isn't their friend (any message in the last `DM_KEEP_DAYS`; deleted accounts left out), newest first: the other person, `admin`, `last`, `unread`, the player's `passwordRequestAt` (while open) and `open`. An admin can write to anyone any time; the player can write back while the chat is open: their password request or that admin's last message to them within `SUPPORT_OPEN_DAYS` (7); a closed chat says "This help chat has closed. Ask for help again from Settings", one that never started reads like any stranger's. History, read and delete work as for friends (the player can read once there's a message); `chat.dm` off refuses sends here too. **Since the one Support thread (`src/services/support.ts`) this row describes the admin's side only.** A player never learns who the admins are: they get at most ONE chat, `{ id: 'support', username: 'support', displayName: 'Support', avatar: null, admin: true, last, unread, passwordRequestAt, open }` (`open`: their message of the day isn't used yet), and use `support` as the `:id` of the four message routes below: history is one merged thread (what they sent the admins, each message once with `to: 'support'` and read once any admin read it; every admin's messages and the game's notices with `from: 'support'`), `POST` is the reply box of older apps and counts as `POST /api/me/contact` with kind `other` (201 `{ message }`, 429 when the day's message is used), read marks the thread, delete removes their own message from every admin. For a player any real admin id that isn't a friend's answers like a stranger's on all four (403 "You can only message friends", read 204, delete 404), started chat or not; the "help chat has closed" answer is gone. An admin's own list also has a `support` chat when the game sent their account a notice (notices only, `open` false). Messages carry `sup` (whose thread) and `fan` (the copies of one passed-on message) in storage; chats from before are marked at start (`SupportService.backfill`) |
| `GET /api/friends/:id/messages` | logged in, friends or a support chat | `?before=<ISO time>` (optional) | `DmHistoryResponse` `{ messages, more }`: the newest `DM_PAGE_SIZE` (50) before that time, oldest first |
| `POST /api/friends/:id/messages` | logged in, friends or a support chat | `{ text }` (trimmed, 1–`DM_MAX_LENGTH` = 300) | 201 `{ message }`; also sent live as `dm` to both people's open apps. 20 a minute per sender (429); a blocked friend can't be messaged; the newest 200 per pair are kept, none older than `DM_KEEP_DAYS` (180 days; TTL index on `messages.at`); 403 "Private messages are turned off for now" while an admin has `chat.dm` off (reading, unread, read marks and deleting still work); blocked words are saved and sent as `***` |
| `POST /api/friends/:id/messages/read` | logged in | – | 204; marks what that friend sent me as read and sends `dm:read` to both |
| `POST /api/friends/:id/messages/:messageId/delete` | logged in | – | 204; deletes my own message for both of us and sends `dm:deleted` `{ id, from, to }` to both people's open apps. 403 "You can only delete your own messages", 404 "That message was already deleted" (also when it isn't in this chat), 400 "Invalid message" |
| `GET /api/admin/stats` | admin | – | `AdminStats` (counts only, no names, emails or IPs): `now` (sockets, users, guests, rooms by game, players, watchers, bots, saved rooms waiting; from memory), `today` (IST: finished by game, stopped, new, active, coins won/lost), `days` (14 IST days: games, top-5 `byGame`, new, active), `topKinds`, `totals` (accounts, saved games, top 5 over 7 days, rated chess over 7 days), `server` (uptime, memory MB, node, commit, rooms restored, `safe()` errors caught, most sockets on one IP), `space` (`AdminDbSpace`, `services/dbSpace.ts`: dbStats data, index and on-disk bytes and document count; "used" = data + indexes against `DB_SPACE_LIMIT_MB` (512), the apps turn red above `DB_SPACE_WARN_PCT` (80); the 5 biggest collections by data + index bytes from `$collStats`, names and bytes only; `stats` / `top` are null (unknown) when the server refuses that call). The database part, `space` included, is cached 60 s (`dbAt`) |
| `GET /api/admin/rooms` | admin | – | `AdminRoomsResponse` `{ at, rooms }` from memory (`src/adminRooms.ts`): code, game, phase, stake, ranked (2 or more logged-in people play), `locked` (PIN on; never the PIN), opened/started time, watchers, seats `{ id, name, accountId (null for guests and bots), bot, host, connected, away }`; playing first, newest first `watcherList` (who is watching: id, name, accountId, connected, byChoice); `POST /api/admin/rooms/:code/remove` removes a watcher the same way as a seat. Hidden admins (`admin:watch`) are in `watchers` / `watcherList` here and in a close's count of people, and can be removed (nobody in the room is told); Admin Stats does not count them |
| `POST /api/admin/rooms/:code/close` | admin | – | `{ ok }`; 404 if not open. Everyone gets `room:kicked` `{ code, admin: 'closed' }`, the room is gone; a running game is saved as stopped (`ended_early`: no coins, stats, missions or rank points move). One `admin_audit` line (`action: 'room'`) |
| `POST /api/admin/rooms/:code/remove` | admin | `{ playerId }` (member id) | `{ ok }`; 404 if not there. The host's kick (`Room.adminRemove`, the host too): mid-game they leave the game and pay nothing; they get `room:kicked` `{ code, admin: 'removed' }`. One `admin_audit` line |
| `GET /api/admin/users` | admin | `?search=&limit=50&skip=0` | `{ users, total }`; sorted online now first, then the latest seen (or signed in), then the newest; each `AdminUser` has `online` (app open now, live presence) and `lastSeen` (when the app was last open, else the last sign-in; null while online) beside `lastLoginAt` (last password sign-in only), here and on every admin answer that carries an `AdminUser` |
| `GET /api/admin/users/:id` | admin | – | `{ user, games, gamePage, history, historyTotal, friends, activeSessions }` (first `GamePage` of 10 games, first page of admin changes) |
| `GET /api/admin/users/:id/games` | admin | `?page=1&game=ludo` | `GamePage` of that account's saved games, 10 per page (`GAME_PAGE_SIZE`), as `/api/me/games` |
| `GET /api/admin/users/:id/friends` | admin | – | `AdminFriendsResponse`: `{ friends, incoming, outgoing, blocked, friendBan }` (`since` = accepted or asked) |
| `POST /api/admin/users/:id/friends/:otherId/remove` | admin | – | 204; ends the friendship or request, deletes their chat (`dm:cleared`), `friends:changed` to both, a `friends` line in both accounts' admin history; 404 when there's none |
| `POST /api/admin/users/:id/friend-ban` | admin | `{ on }` | `AdminFriendsResponse`; on: the account can't send or accept friend requests (403 "You can't add friends right now" / "This player can't add friends right now"), its open requests are dropped, friends it has stay |
| `POST /api/admin/users/:id/friend-blocks` | admin | `{ otherId, block }` | `AdminFriendsResponse`; block: kept on both accounts (`users.friendBlocks`), ends their friendship or request and chat; requests either way get 403 "You can't be friends with this player" until unblocked |
| `GET /api/admin/users/:id/history` | admin | `?page=1` | `{ history, total }`, 10 admin changes per page, newest first |
| `POST /api/admin/users/:id` | admin | any of `{ displayName, username, role: 'user' \| 'admin', blocked }`, `lockName?` with `displayName` | `AdminUserChangeResponse` `{ user, warning? }`; a new name also sets `nameWords` (search) and shows on their seat in a live room at once; `lockName: true` holds it for `NAME_CHANGE_DAYS` (history `Name: A → B (locked 60 days)`); a blocked word is allowed with `warning: BLOCKED_NAME_WARNING`; a new username follows the sign-up rules (409 if taken), keeps them logged in and is logged as `Username: @old → @new`; blocking logs them out everywhere; role and block not on yourself |
| `POST /api/admin/users/:id/password` | admin | `{ password }` | 204; logs them out everywhere |
| `POST /api/admin/users/:id/reset-code` | admin | `AdminResetCodeBody` `{ on }` | `AdminResetCodeResponse` `{ code, until }`: on makes a new random 6-digit code valid `RESET_CODE.hours` (24 h), replacing any old one; the code is answered once and only its scrypt hash is kept (`users.resetCode`); off deletes it (`{ code: null, until: null }`). 400 `RESET_TEXT.adminOnly` for admin accounts, 404 for deleted ones; audit `password` (`Reset code made, valid until 8 Dec, 9:30 pm` / `Reset code turned off`). `AdminUser.resetCodeUntil` while it runs |
| `POST /api/admin/users/:id/delete` | admin | `AdminDeleteBody` `{ confirm }` (the username) | `{ user }` (`deleted: true`): erases personal data for good: username `deleted_<last 6 of id>`, name `DELETED_NAME`, no password, looks, habits, shop, tutorials, reset code or friend settings, blocked; sessions, friendships and requests, DMs, push phones and presets deleted; saved games keep rows, coins and stats with the name replaced; the coin ledger is untouched; open apps disconnected; audit `delete`. 400 `DELETE_TEXT.self` / `.admin` / `.confirm`. Logging in with the old or new username: "Wrong username or password" |
| `POST /api/admin/users/:id/coins` | admin | `{ amount, reason? }` (negative takes coins) | `{ user }` |
| `GET /api/admin/settings` | admin | – | `{ settings, audit }`: settings `{ guestsAllowed, pushInvites, rankedSeason, rankedSeasonStartedAt, nextSeasonAt, games, banner, maintenance, updatedBy, updatedAt }`, audit: the latest 20 `admin_audit` lines |
| `POST /api/admin/ranked/season` | admin | `{ from?: number }` (the season the admin saw) | `{ season, nextSeasonAt }`: books the next season 7 days out; 409 if the season already changed or one is booked; logged in the admin's history, every open app gets `settings:changed` |
| `POST /api/admin/ranked/season/cancel` | admin | – | 204: calls off the booked season; 409 if none is booked; logged |
| `GET /api/settings` | anyone (also guest-only servers) | – | `PublicSettings` `{ games: { [kind]: { enabled, hidden, isNew, defaults? } }, banner, maintenance, chat: { room, quick, dm }, season: { number, startedAt, nextAt }, coins?: { games: { [kind]: coins }, emoji, ready, typed, cupEntryMax, guestsFree }, updatedAt }`; `Cache-Control: public, max-age=60`; `coins` = what games (those not in it are free), messages and cup entries cost now, missing on older and guest-only servers = everything is free, pushed again whenever a price changes; `season` (the season strip on Home and in lobbies) is also pushed as `settings:update` when a season is booked, called off or starts; an expired banner is left out; `chat` missing (older servers) = all on |
| `PUT /api/admin/settings` | admin | `SettingsPatch`: any of `{ games: { [kind]: { enabled?, hidden?, isNew?: boolean \| null, defaults?: opts \| null } }, banner: { text, textHi?, kind: 'info' \| 'warn', until? } \| null, maintenance: { on, text?, textHi? }, chat: { room?, quick?, dm?, voice? }, blockedWords: string[], coins: { allFree?, top?, low?, share?, fixed?: { [kind]: number \| null }, emoji?, ready?, typed?, cupEntryMax?, guestsFree?, [extra]?: number } }` | `AdminSettingsResponse` `{ settings, audit }`; every field checked (400 on unknown games, fields, option choices, past `until`, text over 200), markup stripped; each change is a line in `admin_audit` (who, what, when) and every socket gets `settings:update`. `coins` changes only the fields sent (`CoinRules`, up to `COIN_RULES_MAX`; `fixed`: a game's own price, 0 = always free, `null` = by how much it's played again; an extra, one of `EXTRA_KINDS`: 0 to 1,000,000, 0 = switched off); lobbies hear about a new price, and a higher one asks for Ready again. Enforced: a disabled game can't be created, switched to or started (running games finish); hidden only hides it in apps; maintenance blocks `room:create`, `room:join`, `friend:join` (not rejoins); `defaults` go into a new room's opts through `parseConfig` (a choice that costs coins is refused); chat off (missing in older documents: on): `room` refuses `room:say` ("Chat is turned off for now"), `quick` refuses `chat:send` (emoji, quick lines, pile emoji; bots stay quiet too; `chat:throw` stays on), `dm` refuses `POST /api/friends/:id/messages` with 403, `voice` refuses `voice:live` on and `rtc:signal` ("Voice is turned off for now") and turning it off drops live voice in every room at once. `blockedWords` replaces the list (trimmed, lower case, no repeats; each 2–`BLOCKED_WORD_LEN` 30 characters, at most `BLOCKED_WORDS_MAX` 300), audited as `blockedWords: +n (added) −m (removed)`, shown only in the admin `settings` (never `PublicSettings`); matched after `normalizeForBlock` (`src/blockedWords.ts`: lower case, 0→o 1→i 3→e 4→a 5→s 7→t @→a $→s, only letters and numbers, repeats as one): names with one are refused (sign-up, own rename, guest names on `room:create` / `room:join`), room chat and DMs show them as `***` |
| `GET /api/admin/analytics` | admin | `?days=7\|30\|90` | `GameAnalytics`: per game created, started, finished, stopped, abandoned, forfeits by reason, finish rate, minutes, rematch rate, players 2/3/4, bot share, unique players (HyperLogLog, no IDs), share, daily trend; busy IST hours; `lowPlay` (under 2% of starts and under 20 games over 30 days). From `game_daily` (one document per IST day and game, `$inc` every 30 s) |
| `GET /api/admin/economy` | admin | `?days=1..90` (30) | `EconomyReport`: `coin_daily` in/out by reason per IST day, net, totals, balances held (total, median, top 1%; cached 10 min) and warnings. Sources and sinks: `docs/economy.md` `byGame` (per game from saved games, accounts only: games, staked, won, lost, bets, rewards, `net` = coins put into accounts, top gainer, biggest win; most coins in first) from `byGameFrom` (saved games are kept 30 days) |
| `GET /api/admin/usage`, `PUT /api/admin/usage/limits` | admin | –; `Partial<UsageLimits>` | `AdminUsage`: how close Render, MongoDB and Vercel are to their limits, with a guess for the month. Counted here (`services/usageMeter.ts`: bytes of every connection, database calls, processor, memory), saved every minute in `usage_daily` (one document per UTC day; the limits are its `limits` document). With `RENDER_API_KEY` Render's own data number is read every 15 minutes (`services/renderUsage.ts`). Vercel is a guess: phones that got a new version × `USAGE_BUILD` |
| `POST /api/usage/build` | – | `{ app: 'wide' \| 'upright' }` | 204; a phone says once per version that it downloaded an app; only counted |
| `GET /api/admin/gifts` | admin | – | `AdminGiftsResponse` `{ gifts }`: the latest 20 admin gifts, newest first (coins, audience, message, by, sent, expires, stopped, eligible, claimed, status) |
| `POST /api/admin/gifts` | admin | `GiftRequest` `{ coins: 1..GIFT_MAX_COINS (1,000,000), audience: { kind: 'all' } \| { kind: 'active', days: 7 \| 30 }, message: 1..120 chars }` | `AdminGiftsResponse`; 400 on bad input (markup stripped), 409 when `MAX_LIVE_GIFTS` (10) are running. Writes one `gifts` document (for `active`, the ids of accounts seen in the window then), never every account; each eligible account (existed then, in the audience then, not blocked) is paid on its next `GET /api/me` in one guarded write (`users.giftsClaimed`: ids of gifts that ended are pruned first, so a live gift never drops off and pays twice; at most 20), ledger reason `admin_gift`; claimable for `GIFT_CLAIM_DAYS` (30). A line in `admin_audit` |
| `POST /api/admin/gifts/:id/stop` | admin | – | `AdminGiftsResponse`; ends the gift early (unclaimed accounts get nothing); 404 unknown, 409 already ended. A line in `admin_audit` |
| `GET /api/admin/alerts` | admin | – | `CoinAlertsReport` (`services/coinAlerts.ts`, cached 5 min, read only): over the last 7 days of finished `games` and friend gifts (`audit_log`, via `player`), people with accounts only: pair farming (8+ staked games together, 80%+ of their coin flow one way, 5,000+ net), gift funnelling (1,000+ received from 2+ friends, 80%+ one way) unusual gains (20,000+ net and 5× the typical player's swing) and stake funnelling (a `funnel` alert with `via: 'stakes'`: 3+ accounts at most 7 days old each lose 80%+ of their staked losses to one account, 2,000+ in all). Thresholds in `COIN_ALERT_RULES` |
| `POST /api/admin/settings` | admin | any of `{ guestsAllowed, pushInvites }` | `{ settings }`; saved in the `settings` collection, logged in the admin's history, every open app gets `settings:changed` |
| `GET /api/push/key` | anyone | – | `{ publicKey, enabled }`: null key = notifications not set up; `enabled` false = an admin switched invites off |
| `POST /api/push/subscribe` | logged in | the browser's `PushSubscription.toJSON()` | 204; this phone gets the account's invite notifications (503 while switched off). An account keeps its newest 5 phones; invites go out 3 at a time, titled `${fromName} invited you to play ${game name}`; a phone is forgotten on 404/410 or after 3 failed sends in a row |
| `POST /api/push/unsubscribe` | logged in | `{ endpoint }` | 204 |
| `POST /api/admin/make-admin` | admin, or header `X-Admin-Key` | `{ username }` | `{ user }` |

Rules: usernames are 3–20 lowercase letters, numbers or `_`; passwords 8–128 characters; display names follow the in-game name rules (1–16 characters). Coins never go below zero. Login, register and make-admin allow 20 attempts per IP per 15 minutes. Search, player profiles and friend actions share a limit of 20 per minute per account (429 after that).

**Make the first admin:** sign up in the app, then in MongoDB (e.g. Atlas → Browse Collections → `users`) change your document's `role` from `"user"` to `"admin"`. After that, admins promote others from the app's Admin screen.

(Alternative without touching the database: set an `ADMIN_API_KEY` env var and call `POST /api/admin/make-admin` with header `X-Admin-Key: <key>` and body `{"username":"…"}`.)

## Security notes

- Passwords: scrypt with a random salt per user. Tokens: 256-bit random; only their SHA-256 hash is stored, and they expire via a TTL index.
- Logged-in players are identified from the socket handshake token; a missing or bad token just means guest.
- Admin actions are written to the audit collection with who did them and how (admin login or API key).
- Game saving runs in the background; a database error is logged and never stops a game.
- One room per account: joining or creating a room releases your old seat, unless it's open on another connection or you still hold cards in a running game there.
- Per network (client IP from `cf-connecting-ip`, else the last `X-Forwarded-For` entry, else the socket address): 50 connections, 10 new rooms per 10 minutes and 5 open rooms. Tune with `createBluffServer({ limits })`.
- Watchers see every hand, so after a game starts newcomers must be let in by the host (see `room:admit`).
- Chat is quick messages and emoji only (no free text); live voice goes phone to phone and never touches the server or its logs. Socket messages may be up to 128 KB (`maxHttpBufferSize`), with at most one binary part per message (a custom `socket.io-parser` decoder), and a guest connection that sends anything over 16 KB is cut off.

## Good to know

- Free instances sleep after 15 min without traffic; the first connection after that takes up to about a minute.
- Rooms live in memory: a redeploy or restart ends running games, and players land back on the home screen. Don't deploy while friends are playing.
- Without `CLIENT_ORIGIN` only localhost and home-network (192.168.x / 10.x / 172.16–31.x) pages can connect.
- Limits: 5 players + up to 7 watchers per room (12 people, bots included), 200 rooms, 40 events per 10 s per connection, one chat message per 0.7 s, names up to 16 characters.
- When 5 are seated, newcomers watch; they take free seats when the room returns to the lobby. After a game has started, a join becomes a request the host approves; anyone still waiting is let in when the room returns to the lobby.
- Chat only sends an index into the table's fixed lists (`chatSetOf(game)`: every game has its own `ChatSet`) in `src/types.ts`, so there is no free text to moderate.

## Code map

| File | What it does |
|---|---|
| `src/game.ts` | Game rules: deal, play, pass, bluff (both rules), finishing order, per-player stats |
| `src/crazy7/` | Crazy 7: `game.ts` (rules), bots (`driver.ts`, `brain.ts`, `memory.ts`) |
| `src/games/` | The game registry: `module.ts` (`GameModule`), `registry.ts` (`MODULES`), `driver.ts` (automatic steps, bots, game time for every registry game); `ludo/` (`game.ts` rules, `brain.ts` bots, `module.ts`); `snakes/` and `rmcs/` (`game.ts` rules, `module.ts` with bots and timed steps); `darts/`, `dots/`, `colorwar/` (`game.ts` rules, `brain.ts` bots, `module.ts`; Colour Wars' burst chain in `board.ts`); `fruit/` and `spikes/` (real-time: `game.ts` rules and timeline, Spikes' `brain.ts`, `module.ts`); `carrom/` (`rules.ts`, `game.ts`, `brain.ts` sim-searching bots), `bomb/` (`tasks.ts`, real-time `game.ts`), `seabattle/` (`game.ts`, `view.ts` hidden fleets, `brain.ts`); `gomoku/` (`shape.ts` lines and threats, `game.ts`, `brain.ts` threat bots), `uttt/` (`core.ts` fast rules shared with the bots, `game.ts`, `brain.ts` alpha-beta), `wordhunt/` (`dictionary.ts` SCOWL trie, `dictFile.ts` its prebuilt file from `tools/build-dict.mjs`, `blocklist.ts`, `grid.ts` dice and solver, real-time `game.ts`, `brain.ts`); `sikka/` (`core.ts` board helpers and the bots' play/undo board, `game.ts`, `brain.ts` threat and alpha-beta bots); `goti/` (`rules.ts` legal paths for the three styles and play/undo, `game.ts`, `brain.ts` alpha-beta bots); `kanche/` (`game.ts` on the shared tilt simulator in `types.ts`, `brain.ts` evaluation and play-on bots, `module.ts`) |
| `src/bots/` | Bluff bots: `personality.ts` (styles, names), `levels.ts` (Normal / Hard / Expert), `memory.ts` (what a bot saw), `profile.ts` (how a player tends to play), `detector.ts` (how many fakes a play likely holds, and where), `brain.ts` (calls, peeks, its own plays), `driver.ts` (timers, the 2 s call window, moves through the same rules) |
| `src/habits.ts` | Counts each player's true plays for the bots' saved habits |
| `src/rooms.ts` | Rooms, seats and watchers, host, lobby settings, chat throttle, game snapshots, spoken announcements |
| `src/awards.ts` | End-of-game awards (Biggest liar, Best detective, …) |
| `src/socket.ts` | Socket events, per-player state, login token check, saving finished games |
| `src/http/` | Express app, CORS (GET, POST, PUT, DELETE, OPTIONS for the allowed app origins), rate limit, `/api` routes |
| `src/services/` | `UserService` (accounts, sessions, coins, admin), `GameRecorder` (games + stats), `MissionService` (missions), `LeagueService` (weekly friends league), `RivalService` (records between friends) and `RankedService` (rank points, seasons) |
| `src/cups/` | Cups (tournaments outside rooms): `engine/` (pure rules shared with both apps), `runner.ts` (every unfinished cup: queued changes, match rooms, deadlines, notices, the champion), `store.ts` (the `cups` collection, trophies, entries on the accounts), `lobby.ts`, `entry.ts` (what coming in costs, entries that go back, the winners' parts), `rooms.ts` (match-room settings, seats, Pair up tables, results by account), `view.ts`, `socket.ts` (`cup:*` events), `text.ts`, `model.ts` |
| `src/rating.ts` | The ranked skill rating (Plackett-Luce) |
| `src/secrets.ts` | Secret mission cards: dealing and progress |
| `src/db/` | MongoDB connection, indexes, document shapes |
| `src/validate.ts` | Checks every incoming payload |
| `src/types.ts` | Shapes shared with the frontend (copy kept in `bluff-frontend/src/types.ts`) |

## Socket events

| Client → server | Payload |
|---|---|
| `room:create` | `{ name }` → `{ code, token }` (name ignored when logged in; a guest name with a blocked word: `BLOCKED_NAME_TEXT`, also on `room:join`) |
| `room:join` | `{ code, name, watch?, pin? }` → `{ code, token }`, or `{ code, pending: true }` once a game has started (waits for the host). `watch`: join the lobby as a watcher. A locked room needs `pin` (`PIN_TEXT`: "This room needs a PIN", "Wrong PIN"; 5 wrong PINs from one network lock it out for 10 minutes). Someone voted out of the room waits 10 minutes |
| `room:pin` | `{ pin: '1234' \| null }` (host only): lock the room with a 4-digit PIN, change it, or unlock it. Only the host's `RoomView.pin` carries it; everyone sees `locked`. `room:rejoin` never needs it |
| `room:voteRemove` | `{ target }`: a seated person (a shared seat's partner too) who isn't the host (`VOTE_ERROR_TEXT.hostStarts`; watchers `.watcher`) against another person, seated or watching, never a bot; the host as target only with 3+ seated people (`.hostTwo`, so never 1v1). A 30 s vote with the starter's yes; one per room, the same target waits 2 minutes after a failed or declined vote. `RoomView.vote` shows it (`canStartRemoveVote` is the app's check); announcements carry `vote` (`VOTE_TEXT` in English and Hindi) |
| `room:vote` | `{ yes }`: voters are seated, connected people, never watchers (`.watcherVote`), bots or the target, and not the host unless the host is the target; recounted live. Any no fails it at once. Everyone yes: a non-host target waits for the host (`awaitingHost`, 30 s, `VOTE_TEXT.approve`); the host as target is removed at once and the host role moves on (`👑 name is the host now`). Removed: `room:kicked` `{ code, vote: true, banMin: 10, forfeit? }`, kept out 10 minutes; mid-game a kick (nothing paid, not rated) with a stake, in rated chess and in any game that moves rank points (`Room.ranked`), else a forfeit like leaving (`forfeit.reason` `removed`) |
| `room:voteApprove` | `{ yes }` (host only, while `vote.awaitingHost`; else `VOTE_ERROR_TEXT.notWaiting`): yes removes the target as above, no (or no answer in 30 s) keeps them (`VOTE_TEXT.declined`). A new host is asked if the host left |
| `room:watchTalk` | `{ on: boolean }` (host only, any phase): watchers may (on, the default) or may not use `room:say`, `chat:send`, `chat:throw` and `voice:live` (`WATCH_TALK_TEXT.refused`); off drops watchers from live voice at once. `RoomView.watchTalk`; room note `WATCH_TALK_TEXT.on` / `.off` |
| `friend:join` | `{ userId, watch? }` (logged in, friends only) → `{ code, pending: true, askedOf }`: never straight in; a request that friend answers with `room:admit` (shown to them in `RoomView.watchRequests` with `watch` and `viaFriend`), or the host once that friend has left; a yes lets them in to play or watch as asked and clears the wait, a no starts it. Room codes and invite links still join directly |
| `admin:watch` | `{ code }` (admins only, role read at the time) → `{ code, token }`: a watcher seat in any room, PIN-locked or mid-game, without the host's yes (admin Rooms' Watch); the app keeps the token like a join. Never a playing seat. The seat is **hidden** (`ADMIN_WATCH` in `src/types.ts`): kept in `Room.unseen`, never in `Room.members`, so no note, list, count, limit, vote, voice, host line or friend's list knows it; only the admin's own view lists them and carries `adminWatch: { shown: false }`. They see what a watcher sees, and every hand in Bluff, Crazy 7 and Rang at staked tables and cup matches too. Every action but `room:leave`, `room:messages`, `room:plays` and `admin:show` is refused with `ADMIN_WATCH_TEXT.first`. A room with only hidden admins left closes; they get `room:kicked` with a `cup` text. An admin who comes in with `room:join`, `room:create` or an invite is a normal member |
| `admin:show` | `{ on: boolean }` (only a seat that came in through `admin:watch`, else "Admins only"): on makes them a normal watcher everyone sees (room note "… is watching", `adminWatch: { shown: true }`, refused with "Room is full" at the member limit); off hides them again (room note "… left", live voice dropped). Shares the seat-move limit (4 in 10 s, `SEAT_SLOW_TEXT`). Sitting down to play ends it: a normal member from then on |
| `room:addBot` | – (host, lobby, free seat: a bot sits down; a stake over 100 drops to 100) |
| `room:cancelRequest` | – (withdraw a pending join request) |
| `room:admit` | `{ requestId, accept }` (host: let a pending request in to watch, or turn it down). After asking, or a no, the same account (a guest: network + name) waits 10 s before asking again |
| `room:rejoin` | `{ code, token }` |
| `room:config` | `{ game: 'bluff' \| 'crazy7', decks: 1 \| 2, bluffRule: 'all' \| 'one', stake, peeks: 0–3, bets: boolean, teams: boolean, handSize: 5 \| 7, maxPicks: 1–7, stack7: boolean, botLevel: 'normal' \| 'hard' \| 'expert', saza: boolean, secretLies: boolean, voice: boolean, kismat: boolean, seedhi: boolean, turnTimer: boolean, turnSec: 15 | 30 | 45, pairs: boolean }` (host, lobby; `pairs`: shared seats, see above, missing: off; missing fields: Bluff, off, 7 cards, 1 pick, stacking on, expert bots, no saza, lies revealed, live voice on, no twists, no turn timer (30 s when on); an older app's `ranked` is ignored, every game is ranked; Crazy 7 ignores Bluff's extras and keeps them for switching back) |
| `room:nudge` | → `{ count }` (host, lobby): buzzes every seated person not ready yet; once every `NUDGE_COOLDOWN_MS` (10 s) (`Wait Ns to buzz again`, `Everyone is ready`) |
| `ludo:look` | `LudoLookChoice` (your Ludo token look, shown to everyone as `PublicPlayer.ludoLook`) |
| `game:looks` | `GameLooks` (your picks for any of the games in `GAME_LOOKS`, from this phone; sent on entering, reconnecting, level-up and every change; watchers too). Kept: games with looks, their known slots, strings of 1–24 characters; the rest is ignored, a non-object is "Invalid looks". Each game sent replaces your picks for that game. Everyone sees your look in the room's current game as `PublicPlayer.look` (only for games in `GAME_LOOKS`), resolved at each view against your level now (a locked or unknown design shows the free one; guests level 1; bots `botGameLook`, designs up to `BOT_LOOK_LEVEL`); a state goes out only when that look changes |
| `room:ready` | `{ ready: boolean }` (lobby, seated, not the host: ready to start, or "wait a minute"; Start and Play again are refused until every other person is ready; a new stake or game, or turning a twist on or off, clears everyone's ready; apps that connect with `auth.ready: true` have the button, older apps always count as ready; `PublicPlayer.ready`). It sends the room to everyone, so each person gets 8 in 10 s (`SEAT_SLOW_TEXT`, `Room.tapCheap`); the same limit, counted apart, is on `voice:live` (turning it off always works), `ludo:look` and `game:looks` (only changes count; past the limit the pick is kept and goes out with the room's next change), `room:pin` and `room:watchTalk` |
| `room:start` / `room:lobby` / `room:leave` | `room:start` `{ fee? }`: the game's price the host's app showed; refused only when it costs more now (`COIN_TEXT.priceUp`: tap again), or when a guest or someone short of coins is seated (`COIN_TEXT.guests`, `short`). The others – (`room:leave` mid-game with cards is a forfeit: a loss that still pays the stake; a player already out just leaves). Start refuses while settings change under it (`Settings changed, tap Start again`); settings, bots and seats are refused while Start checks coins (`The game is starting. Try again in a moment`). `room:lobby` while a game runs (Stop): the host, or with the host offline for `HOST_AWAY_STOP_SEC` (60 s, from the host's `lastSeen`) someone still playing that game; before that `STOP_TEXT.hostAway(seconds left)`, a watcher or someone already out `STOP_TEXT.playersOnly` (`Room.assertCanStop`). Such a Stop says "… stopped the game: the host was away", and `GameRecord.stoppedBy` is the host when the host still played that game (`Room.stopBlame`), else the stopper. Staked tables, cups and rated chess keep their own rules |
| `room:rematch` | `{ fee? }` (host, after game over: same table, same settings, dealt again; `fee` as in `room:start`, checked before the result page goes) |
| `room:end` | – (host, once someone finished 1st: game over, 1st wins; the rest are ranked by the value of cards left (A 1 … K 13, lower is better) and only the last place loses; 2v2: 1st place's team wins) |
| `room:plays` | `{ playerId }` → `{ plays, hand }` (Bluff game over, lie reveal on: every play that player made, in order, with the real cards and `called`/`caught`, and the cards they still held; refused while the game runs or when lies are kept secret) |
| `room:saza` | `{ badge }` (game over with Saza on: the winner swaps the last player's badge for another from `SAZA_BADGES`, until the room goes back to the lobby) |
| `room:host` | `{ memberId }` (host, lobby only: make an online member the host) |
| `room:teams` | – (host, lobby, 2v2 with 4 players: give slot 1 a different partner) |
| `room:slot` | `{ slot: 0–3 }` (2v2 lobby: move yourself to a free slot; 🔵 0 & 2, 🟠 1 & 3) |
| `room:swap` | `{ memberId }` (2v2 lobby: ask someone to swap places; Pair up lobby: ask someone on another side to swap sides, "You're already on the same side"; bots say yes at once; notes "Asha asked Ravi to swap sides" / "Asha and Ravi swapped sides"; refused in cup rooms) |
| `room:swapAnswer` | `{ memberId, accept }` (answer a swap request from `memberId`; "Ravi said no to swapping"; Pair up asks are forgotten on side moves, shuffles, Pair up off, leaving and the start) |
| `room:side` | `{ side: 0–4 }` (shared seats lobby: move yourself to a side with room; "Sides can only change in the lobby", "Turn on Pair up first", "You're watching. Switch to Play to take a seat", "Invalid side", "That side is full", "Your side would be left empty"). A bot now owning a seat may lower the stake (room note) |
| `room:pairs` | – (host, shared seats lobby: deal everyone onto the sides again at random, a new pairing when there is one; "Pairs need at least 3 players"; note "Asha shuffled the pairs") |
| `room:watch` | `{ watching: boolean, memberId? }` (lobby only: sit out and watch, or take a free seat; with `memberId` the host moves someone else; chosen watchers aren't seated automatically) |
| `game:play` | `{ cardIds, rank?, shield? }` (rank only when starting a round; `shield: true` uses a Card Shield) |
| `game:pass` | – |
| `game:bluff` | `{ playId, cardIndex?, bet? }` (`cardIndex` for the "pick one" rule; `bet` from `BET_STEPS`, at most the stake, coin games with bets on) |
| `game:peek` | `{ playId, cardIndex }` → `{ card }` only to the player who peeks (rooms with peeks on); at a shared seat the seat's other people get `game:peeked` (`SeatPeekEvent` `{ by, playId, cardIndex, card }`) |
| `c7:play` | `{ cardId, suit? }` (Crazy 7, your turn: one card of the top card's suit or number; only a 7 while a pick waits) |
| `c7:pick` | – (Crazy 7, your turn: pick one card, up to `maxPicks` a turn; while a 7's pick waits, take it) |
| `c7:pass` | – (Crazy 7, your turn: stop picking early; only after a pick and while more picks are allowed) |
| `c7:call` | – (Crazy 7: "last card", with one card left, or on your turn with two) |
| `rang:play` | `{ cardId, color?, targetId? }` (Rang, your turn: a card that fits; `color` for a wild, `targetId` for a 7 with 7-0 on) |
| `rang:pick` | – (Rang: pick one card, or take the waiting +2/+4) |
| `rang:pass` | – (Rang: end the turn after picking) |
| `rang:call` | – (Rang: "last card") |
| `rang:challenge` | – (Rang: challenge the single +4 that hit you) |
| `game:move` | `PluggedMove` `{ kind, move }` (registry games; `kind` must be the game on, else "That move is for another game"). Ludo: `{ kind: 'ludo', move: { type: 'roll' } }` or `{ kind: 'ludo', move: { type: 'move', token: 0..3 } }` (a goti in `LudoView.movable`; with two dice also `die: 0 \| 1`, a goti in `LudoView.two.movable[die]`). Saanp Seedhi: `{ kind: 'snakes', move: { type: 'roll' } }`. Raja Mantri: `{ kind: 'rmcs', move: { type: 'open' } }` or `{ kind: 'rmcs', move: { type: 'guess', target: memberId } }`. Darts: `{ kind: 'darts', move: { type: 'throw', x, y } }`. Dots and Boxes: `{ kind: 'dots', move: { type: 'line', line } }`. Colour Wars: `{ kind: 'colorwar', move: { type: 'tap', cell } }`. Fruit: `{ kind: 'fruit', move: { type: 'strike', round, reaction } }`. Spike Attack: `{ kind: 'spikes', move: { type: 'move', x, y } }`. Chess: `{ kind: 'chess', move: { type: 'move', uci, ply } }` (`ply` = moves so far), `{ type: 'resign' }`, `{ type: 'draw', offer: boolean }` (offer/accept, or decline/withdraw), `{ type: 'takeback', accept?: boolean }` (ask, or answer), `{ type: 'abort' }`, `{ type: 'claimTimeout' }`. Carrom: `{ kind: 'carrom', move: { type: 'shot', x, dx, dy, power } }` (x 0..1 on my baseline, (dx, dy) unit direction in my frame, dy > 0 into the board). Bomb Pass: `{ kind: 'bomb', move: { type: 'answer', task, choice } }`. Sea Battle: `{ kind: 'seabattle', move: { type: 'place', ships? } }`, `{ type: 'ready' }`, `{ type: 'fire', target, x, y }`, `{ type: 'radar', target, x, y }`, `{ type: 'salvo', target, cells }`, `{ type: 'torpedo', target, row }`. Five in a Row: `{ kind: 'gomoku', move: { type: 'place', at } }` (y × size + x; the first stone on the centre). Ultimate Tic-Tac-Toe: `{ kind: 'uttt', move: { type: 'place', board, cell } }` (0..8 each, in a board of `UtttView.active`). Word Grid Hunt: `{ kind: 'wordhunt', move: { type: 'word', round, path } }` (tile indexes; the answer is in `WordHuntView.lastTry`, at most 4 words a second). Sikka Line: `{ kind: 'sikka', move: { type: 'drop', col } }` (0 = left; "Pick a column on the board", "That column is full"). Goti Kood: `{ kind: 'goti', move: { type: 'move', path } }` (one of `GotiView.legal`; "That move is not allowed", "You must capture", "Take the most pieces you can"), `{ type: 'drawOffer' }` (your turn; "You already offered a draw"), `{ type: 'drawAnswer', yes }` ("No draw offer to answer"), `{ type: 'resign' }`. Kanche Jhatka: `{ kind: 'kanche', move: { type: 'place', cell } }` (an empty edge cell, row × size + col; again to move it), `{ type: 'tilt', dir }` (`'up' | 'down' | 'left' | 'right'`), `{ type: 'turn', cell, dir }` (both at once; `cell` null when no edge cell is free) ("Drop it on an empty edge cell", "Place a marble first", "Pick a way to tilt"). Errors come back in the ack as `{ ok: false, error }` (e.g. "Not your turn", "Roll the dice first", "Move a goti first", "That goti can't move 3", "Pick one of your gotis", "Invalid move"; Raja Mantri: "Your chit is already open", "Wait for everyone to open their chit", "Only the Mantri finds the Chor", "Pick one of the two players left", "This round is over"; Darts: "Aim at the board", "Wait for the next turn"; Dots: "Pick a line between two dots", "That line is already drawn"; Colour Wars: "Tap a cell on the board", "Pick an empty cell to start", "Tap one of your own cells"; Fruit: "Wait for the countdown", "Wait for the item to show", "Too late, that item is over", "You already struck this one", "Too fast to be real, that strike did not count", "That strike doesn't match the clock, it did not count"; Spikes: "Wait for the countdown", "You're out"; Chess: "Illegal move", "The position has changed, try again", "Too late to abort, both sides have moved", "Make a move first", "No takebacks in rated games", "Nothing to take back", "No takeback to answer") |
| `game:move` (Tapu) | `{ kind: 'tapu', move: { type: 'move', to } }` (a cell in `TapuView.steps`), `{ type: 'sink', at }` (a tile with no piece; ends the turn), `{ type: 'turn', to, sink }` (both at once, checked in that order; nothing changes if either is wrong). Errors: "You can't step there", "Sink a tile first" (a step during the sink step), "Step first" (a sink before the step), "Sink an empty tile" |
| `game:move` (Navakankari) | `{ kind: 'nava', move: { type: 'place', to } }` (placing), `{ type: 'move', from, to }` (sliding or flying), `{ type: 'remove', at }` (after a line of three), `{ type: 'resign' }` (any time). Errors: "Place on an empty point", "Place all your gotis first", "Placing is over", "Move one of your gotis to an empty point next to it" (flying: "Move one of your gotis to an empty point"), "Take one of their gotis first", "That goti is in a line of three. Take another", "Pick one of their gotis" |
| `game:move` (mind games) | Nim `{ kind: 'nim', move: { type: 'take', pile, count } }`; Wythoff `{ type: 'take', from: 'a' \| 'b' \| 'both', count }`; Fibonacci Nim `{ type: 'take', count }`; Grundy Split `{ type: 'split', pile, take }`; Staircase Nim `{ type: 'move', step, count }` (step 1-based); Coins in a Row `{ type: 'take', end: 'left' \| 'right', count }`; Row of Piles `{ type: 'take', count }`; Chomp `{ type: 'eat', row, col }`; Domineering `{ type: 'place', cell }` (the top or left square) or, with corners on, `{ type: 'corner', cell, corner }` (cell: the top-left square of the 2 × 2 box; corner: its empty square, 0 top-left, 1 top-right, 2 bottom-right, 3 bottom-left). The same payloads in every format (2 vs 2, knockout); during a knockout hold (`turnId` null) moves are refused ("Not your turn") |
| `game:move` (Aaina Mahal) | `{ kind: 'aaina', move: { type: 'push', side: 'T' \| 'R' \| 'B' \| 'L', index: 1 \| 3 \| 5, tile: 0 \| 1 \| 2 } }` (tile: the spare as it goes in; a mirror may be flipped) |
| `game:move` (Khazana Khoj) | `{ kind: 'khazana', move: { type: 'ask', cell, of, jeep? } }`, `{ type: 'dig', cell, jeep? }` (jeep: drive there first), `{ type: 'leak', cell }` (after a no) |
| `game:move` (Barsaat) | Nadi Chor `{ kind: 'barsaat', move: { type: 'lock', action: { cell, act: 'dig' \| 'pile' \| 'dam' } } }`; Baandh `{ type: 'lock', blocks: number[] }` (length = `blocks[me]`) or `{ type: 'field', cell }` (the draft, on your turn). Errors: "Already locked", "Pick a land square", "That square has turned to rock", "Dig, pile or dam", "You have used your dam", "Drop N mud blocks", "Pick squares on the hillside", "Pick your fields first", "The fields are already picked", "Not your turn", "That square is a field already" |
| `game:move` (Hadd) | `{ kind: 'hadd', move: { type: 'lock', cell } }` ("Already locked", "Pick a cell in your land or one step outside it") |
| `game:move` (Hawa Ka Rukh) | `{ kind: 'hawa', move: { type: 'set', balloon, d: -1 \| 0 \| 1 } }` (one balloon's choice, not locked; the seat's partner sees it) or `{ type: 'lock', d? }` (one per balloon, overrides the sets). Errors: "Already locked", "Pick up, hold or down", "Pick one of your balloons", "Pick a choice for each of your N balloons" |
| `game:move` (Jhoomar) | `{ kind: 'jhoomar', move: { type: 'snip', thread } }` (index into `JhoomarView.threads`; "Not your turn", "That thread is already cut", "Snip a thread touching one of your beads", "Pick a thread to snip") |
| `game:move` (Khota Sikka) | `{ kind: 'khotasikka', move: { type: 'forge', coin, dir: 1 \| -1 } }` (forge step, one of my dealt coins), `{ type: 'weigh', left, right }` (my turn), `{ type: 'scales', pans, ask: 'heaviest' \| 'middle' }` (my turn, expert scales/both), `{ type: 'claim', coin, dir }` or `{ type: 'pass' }` (claim window), `{ type: 'jugaad', armed }` (any time while unused). Errors include "Forge your coin first", "Claims first", "Put 1 to 4 coins on each pan", "Every pan needs the same number of coins", "You can't claim your own fake", "That coin is already caught", "Your Jugaad is used up" |
| `game:move` (Bandar Aaya!) | `{ kind: 'bandar', move: { type: 'lock', move: 0..8, banana? } }` (indexes `BANDAR_MOVES`, 4 = stay; "You can't go there", "Pick one of the nine moves", "Your banana is already thrown", "Already locked") |
| `game:move` (Mirchi Maidan) | `{ kind: 'mirchi', move: { type: 'plant', cells } }` (exactly `MIRCHI_PLANT` cells), `{ type: 'set', digger, order }` (a draft, not locked), `{ type: 'lock', orders? }` (overrides the drafts); `MirchiOrder` `{ kind: 'wait' \| 'pickup' \| 'sniff' }`, `{ kind: 'walk', to }`, `{ kind: 'dig' \| 'plant', cell }`. Errors include "Plant exactly N chillies", "Plant your chillies first", "Your digger can't walk there", "Dig a closed cell next to your digger", "No spare chillies left", "Your sniff is used up", "Give every digger an order" |
| `game:move` (Raat Bazaar) | `{ kind: 'raatbazaar', move: { type: 'order', runner: 0 \| 1, node } }` (a standing order; `null` stops; own junction waits or opens) or `{ type: 'lock' }` (done this minute). Errors: "Pick one of your runners", "Pick a junction on the map", "That stall is already open", "The next market is opening" |
| `game:move` (Hissa) | `{ kind: 'hissa', move: { type: 'cut', knives } }` (Knives: distinct gap indexes, players still in − 1), `{ type: 'split', pieces }` (Free split: one non-empty pile per player still in, every tile once), `{ type: 'take', piece }` (index into `view.pieces`, on your turn). Errors include "Not your turn", "The strip is already cut", "Drop exactly N knives", "One knife per gap", "Make exactly N piles", "Wait for the cut", "That piece is taken" |
| `game:move` (Imli Daana) | `{ kind: 'imli', move: { type: 'sow', pit } }` (pit: index on the ring, any pit with seeds) |
| `game:move` (Dhoop Chhaon) | `{ kind: 'dhoop', move: { type: 'lock', actions: [{ kind: 'plant' \| 'grow' \| 'sell', cell }] } }` (0–2 on different cells; none = wait). Errors: "Already locked", "At most 2 actions a phase", "Two actions on one cell", "Plant on an empty cell near your pieces", "Grow one of your pieces below a tower", "Sell one of your towers", "Not enough sunshine", "Lock in up to 2 actions", "Pick a cell in the park" |
| `game:move` (Mela Maidan) | `{ kind: 'mela', move: { type: 'place', plot } }` or `{ type: 'swap' }` (2 players: the second player's first turn). Errors: "Not your turn", "Pick a plot on the fairground", "That plot already has a stall", "A rival's stall is next to that plot" / "Your own stall is next to that plot" / "A stall is next to that plot" (by rule), "You can swap only on your first turn after the first stall" |
| game:move (Rasta Rok) | `{ kind: 'rasta', move: { type: 'step', to } }` (a cell from `RastaView.steps`; "You can't step there") or `{ type: 'wall', r, c, o }` (`o` `'h'` / `'v'`; "No walls left", "That wall doesn't fit there", "That wall would shut someone in") |
| `game:move` (Sadak Sprint) | `{ kind: 'sprint', move: { type: 'input', tick, lane, boost, gas, use } }` (my controls from race step `tick` on, `use: true` presses Power on that step; clamped to the server step, at most `SPRINT_BACKDATE` back and never before my last input; "Invalid move", "You're not in this race", "You've already finished", "The race is over"). Counts against `moveRate` 120 per 10 s |
| `chat:send` | `{ kind: 'reaction' \| 'message', index, on? }` (`on: 'pile'`, reactions only, while a game is on: the emoji lands on the last play instead of floating up; a Quick Chat line also goes into the room's chat list) → `{ coins? }`: what I have left, when it cost coins (also from `room:say` and `chat:throw`). Refused with "You need N coins to send this", "Log in to send this: it costs N coins" (guests) or "Finish your staked game first" |
| `room:say` | `{ text }` (1–`ROOM_CHAT_LENGTH` 200 characters, one line): a typed line for everyone in the room, sent to all as `room:msg` (blocked words as `***`, kept that way), which apps also show over the sender's seat like a ready line; costs the typed price |
| `room:messages` | → `{ messages }`: the room's chat list, oldest first (last `ROOM_CHAT_MAX` 500 lines, kept in memory only and gone when the room closes) |
| `chat:throw` | `{ to: memberId, index }` (index into `THROWS`; shares the chat speed limit; costs an emoji) |
| `room:sound` | `{ index, price }` (index into `SOUNDS`) → `{ coins }`: everyone in the room gets `sound`. One at a time (`SOUND_GAP_MS`) |
| `room:big` | `{ text, price }` (1–`BIG_MAX` 40 characters) → `{ coins }`: everyone gets `big`, and the line goes into the room's chat list (`RoomMessage.big`). Not at a staked or cup table, nor during a real-time game; the next one waits `BIG_GAP_MS` |
| `chat:throwAll` | `{ index, price }` (index into `THROWS`; `price`: for everyone hit together) → `{ coins }`: one `throw` for each other seat |
| `chat:throwBack` | `{ price, to? }` (`to`: the member I think threw last) → `{ coins }`: three of the emoji that just hit me fly back (within `THROW_BACK_MS`; "Too late to throw back", also when `to` isn't who threw last) |
| `extra:buy` | `{ kind: 'comeback' \| 'rethrow' \| 'radar', price }` → `{ coins }`: only while `RoomView.extra` offers it, once a game. Not at a staked or cup table |
| `voice:live` | `{ on: boolean, mic?: boolean }` → `{ iceServers }` (live voice on or off; on only for logged-in people while `config.voice` is on: seated players, and watchers while `RoomView.watchTalk` is on; who's in shows as `PublicPlayer.live` / `WatcherView.live`, mic on as `.mic`; a new connection starts with it off; refused with "Voice is turned off for now" while the admin's `chat.voice` is off, and in cup match rooms with "Voice is turned off in cups for now" while `chat.cupVoice` is off) |
| `cup:voice` | `{ id, on: boolean, mic?: boolean }` → `{ iceServers, state }` (cup voice: one channel per cup for everyone who opened it, players and watchers, across its match rooms and its page; one cup's voice per account, the newest connection wins; a mic is refused for someone the host muted, or a watcher while the host lets only players talk; refused while `chat.voice` or `chat.cupVoice` is off). Everyone in it gets `cup:voiceState` (`CupVoiceState`) |
| `cup:rtc` | `{ id, to: accountId, sdp }` (a cup voice connection message to one account in the same cup's voice; arrives as `cup:rtc` `{ cupId, from, sdp }`) |
| `cup:voiceHost` | `{ id, watchTalk?: boolean, mute?: accountId, unmute?: accountId }` (the cup's host only: watchers may talk or not; one person's mic off for the cup or back on; saved with the cup, so a restart keeps them) |
| `rtc:signal` | `{ to: memberId, sdp: { type: 'offer' \| 'answer', sdp } }` (live voice: one offer or answer, up to `RTC_MAX_SDP`, passed only between two players in live voice as `rtc:signal` `{ from, sdp }`; audio goes phone to phone, never through the server) |
| `friend:gift` | `{ memberId \| userId, amount }` (logged in, friends only; amount from `GIFT_STEPS`; at most `DAILY_GIFT_LIMIT` = 100 coins given per IST day in total) → `{ coins, giftLeft }` |
| `room:kick` | `{ memberId }` (host only; mid-game the player's cards leave the game, nothing paid). Refused while a staked or rated chess game runs and the target is still in it (`VOTE_ERROR_TEXT.strictKick`); in every other ranked game only someone who holds it up can go (`.rankedKick`); watchers and players already out are fine |
| `friend:invite` | `{ userId }` (logged in, friends only, not already in a room; once per friend per 30 s) → `{}` when online (popup), `{ pushed: true }` when offline and a notification went to their phone(s). The `invite` event (`InviteEvent`) carries the room's `game` |
| `cup:create` | `{ settings: CupSettings }` → `{ cup: CupView }` (logged in; 20 a minute with `cup:join` and `cup:invite`): a lobby with me in it, a 5-letter code; `settings.pairs` (Pair up) counts only in team cups (solo or missing: off; not true or false: "Turn Pair up on or off"); `settings.entry` (missing: free) is paid at once ("You need 500 coins to make this cup. You have 120"); refused with the first of `cupSettingsProblems` (switched-off games too), `CUP_TEXT.hostLimit` (2 cups hosted) / `.memberLimit` (in 6), maintenance. The socket follows the cup (`cup:update`) |
| `cup:open` | `{ code }` → `{ cup }` and follow it (send again after a reconnect: followers are per connection); `cup:close` `{ id }` stops following |
| `cup:queue` | `{ id, on: boolean }` → `{ cup }`: open cups: in line for the next game, or out of it |
| `cup:join` | `{ code, entry? }` → `{ cup }` (lobby, or an open cup until it closes, room for `maxSides` × (teams ? 2 : 1) people, member limit; already in: the cup, free). `entry`: the coins the app showed; costs more than that: "This cup costs 500 coins to join. Reload the app and join again"; too few coins: "You need 500 coins to join. You have 120" |
| `cup:leave` | `{ id }`: the lobby lets me go (host: the earliest joined takes over; alone, the cup ends); a running cup counts me out (my team too): my matches ahead are walkovers and a game I'm in is my forfeit. The entry goes back from a lobby, or from an open cup I haven't played in |
| `cup:settings` / `cup:teams` / `cup:seeds` / `cup:remove` | host, lobby: `{ id, settings }` (refused below who joined; teams or format changing clears teams and the order; the entry stays what it was) / `{ id, pairs: [userId, userId][] }` (team order) / `{ id, order: userId[] }` (draw `host`, solo: every player once) / `{ id, entrant }` (an open cup too, while it is on; their entry goes back) |
| `cup:start` | `{ id }` (host): unpaired players paired at random (an even count), the draw (crypto random, or the host's order), the plan, first matches ready (`cup:ready`) |
| `cup:play` | `{ id, match }` → `{ code, token }`: my seat at my table of a ready or live match (opened by the first player, one tap at a time per table; already in it: the same seat back; its room gone: a new one). Refused: not my match (`CUP_TEXT.notYours`, `.boardDone`, `.captains`), paused, switched off, an app without the game, maintenance for a new room |
| `cup:watch` | `{ id, match, board? }` → `{ code, token }`: a watcher seat in that table's room (no host's yes; `CUP_TEXT.noRoom` before one is open; 12 people at most) |
| `cup:host` | `{ id, match, action: 'startNow' \| 'walkover' \| 'replay', side?, absent? }` (host, ready or live match): `walkover` gives the match to `side` (or `absent: sideId[]` lose it); `startNow` plays with whoever is here (the others lose it; nobody here: refused); `replay` plays the current game again (a game on stops and won't count). Not on my own match before its time to join runs out |
| `cup:end` | `{ id }` (host): ended (`endedWhy: 'host'`), its rooms close (`room:kicked { cup }`), every entry goes back |
| `cup:again` | `{ id, entry? }` → `{ cup }` (host of a done or ended cup): a new lobby with the same rules (the same entry, at most what the admin allows today; `entry`: what the app showed, as in `cup:join`); the old cup's `nextCode`; everyone still in gets `cup:invited` |
| `cup:invite` | `{ id, userId }` (in the lobby, friends only, once per friend per 30 s) → `{}` (`cup:invited` on their open apps) or `{ pushed: true }` (a notification, `/?cup=CODE`) |
| `cup:nudge` | `{ id, match }` → `{ count }` (a player of the match or the host; once a minute per match): the missing players get `cup:ready` and a push again |

Connect with `io(url, { auth: { token, ready: true, games: ['ludo'] } })` to play as a logged-in account (`ready: true`: this app has the lobby's Ready button; `games`: the registry games this app has, `PLUGGED_GAMES`; `pairs: true`: this app shows shared seats; `coins: true`: this app shows what games and messages cost, an app that doesn't send it is never charged for them and never refused; `extras: true`: this app has the paid extras and Ludo's two dice, and Ludo with two dice waits until everyone seated has it). Server → client: `server:info` (`{ accounts, guestsAllowed }`, on every connection and to a guest who is turned away, so the app shows Log in and the guest lock even when its `/health` check is blocked), `settings:update` (`PublicSettings`, on every connection and whenever an admin saves the remote switches), `state` (that player's `RoomView`), `announce` (`{ kind, text }`, read aloud), `chat` (`{ from, kind, index }`), `invite` (`{ fromId, fromName, code, pin? }`: `pin` when the host invites to a locked room; never in push notifications), `friend:online` (`{ id, name, username, avatar }`: a friend's app opened after 15+ seconds away, not sent within the same room; see below), `friends:changed` (a friend request was sent, accepted or removed; both people's open apps get it, so the lobby reloads its friend buttons only then instead of polling), `throw` (`ThrowEvent` `{ from, to, index, delay?, pack? }`: `delay` ms later, `pack` `'all'` or `'back'` for the paid ones), `sound` (`SoundEvent` `{ from, name, index }`), `big` (`BigEvent` `{ from, name, text }`), `voice` (`{ from, audio, mime, ms }`: someone else's voice note, binary), `gift` (`{ from, to, amount }`, member ids, only when both are in the same room), `gift:received` (`{ fromName, amount }`, to whoever got coins), `coins:back` (`CoinsBackEvent` `{ game, coins }`: a game's price came back to someone who is no longer at its table), `dm` (`DirectMessage`: a private message, to every open app of both people; a player's apps get `support` wherever an admin's id would be, in `dm`, `dm:read` and `dm:deleted`, and their own message to the admins once with `to: 'support'`; admins get the real ids), `dm:read` (`{ reader, other }`: `reader` read everything `other` sent them), `dm:deleted` (`DmDeletedEvent` `{ id, from, to }`: the sender deleted that message for both), `dm:cleared` (`DmClearedEvent` `{ by, other }`: the friendship ended and the chat was deleted), `room:msg` (`RoomMessage`: a new line in the room's chat list), `room:nudged` (`{ from }`: the host's name, to each person the host buzzed with `room:nudge`; phones vibrate), `watch:admitted` (`{ code, token, name }`: the host let you in, rejoin with it), `watch:denied` (`{ code, reason? }`), `room:kicked` (`RoomKickedEvent`; `cup`: why a cup closed that match room), `cup:update` (`CupView`, to everyone following that cup, at most every 300 ms, not for presence alone), `cup:ready` (`CupReadyEvent`: my match is ready, before every game of it; plus a push when I'm not in its room), `cup:soon` (`CupSoonEvent`: a cup I'm in starts soon, or its meeting time is here), `cup:call` (`CupCallEvent`: someone in an open cup is waiting for a game), `cup:friends` (`{ cupId }`: a friend made a cup I can find), `friend:spin` (`FriendSpinEvent`: my friend spin is ready), `cup:invited` (`CupInviteEvent`, with the cup's `entry` when it has one), `cup:prize` (`CupPrizeEvent`: a cup prize, and `pot`: my part of the entries), `cup:entry` (`CupEntryEvent`: my entry is back on my account, and why), `cup:mine` (`CupMineEvent` `{ ready, lobby }`, when my counts change), `game:peeked` (`SeatPeekEvent`: my partner peeked for our shared seat), `session:replaced`, `server:restarting` (`ServerRestarting`: `{ at, text }`, just before a restart; rejoin once it's back). A logout disconnects the game connection made with that login, and blocking an account or resetting its password disconnects all of its connections. `RoomView.fee` is what each player pays for the next game, two dice included (missing: free); `RoomView.extra` is what I can buy in this game right now (`ExtraOffer`); what a game cost, or gave back, is in each player's `coinResults` (`fee`, `feeBack`). `RoomView.crazy7` carries the Crazy 7 table (top card, deck and pile counts, waiting pick, my playable cards and choices, who said last card, the last move). The host's `RoomView.watchRequests` lists pending requests (empty for everyone else). `RoomView.leftPlayers` lists who used Leave game in the current game (for names, the pot and the results), cleared back in the lobby.
