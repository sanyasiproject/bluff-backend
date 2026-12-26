# Coin economy

Every place coins enter or leave an account, with today's amounts. Each one adds to the `coin_daily` ledger
(`services/coinLedger.ts`, by IST day and reason, written with `$inc` every 30 s and at shutdown). The admin
Economy tab reads it through `GET /api/admin/economy`. Amounts live in `src/types.ts`; this file only describes them.

## Sources (coins in)

| Reason | Where | Amount |
|---|---|---|
| `start` | `UserService.register` | `DEFAULT_COINS` (1,000) once per account |
| `login` | `register`, `claimLoginBonus` | streak day 1–7: 200, 250, 300, 400, 500, 650, 1,000 (3,300 a week, about 471 a day) |
| `spin` | `SpinService.spin` | one spin a day: 100 / 250 / 500 / 1,000 / 2,500 / 10,000 coins or XP; no prize twice in a row, 500+ after three small ones; expected about 514 coins a day (was 443 before 2026-11-29) |
| `daily_games` | `GameRecorder.payDailyGameRewards` | at 1, 3, 5, 10, 20, 50 counted games: 100, 300, 500, 1,000, 2,000, 5,000 (8,900 a day at 50 games); Coin Magnet +25% |
| `missions` | `MissionService.change` | 4 daily (150–350 each, about 810 a set) and 4 weekly (1,000–3,000, about 6,450 a set); Coin Magnet +25% |
| `pass` | `SeasonPassService.claim`, `SeasonPassService.claimAll` | 30 tiers, 13,740 coins in all (+750 when a shield tier is swapped for coins) |
| `win` | `GameRecorder.settleStake` | the pot: every seat's stake; a bot's seat stake is new coins |
| `bet` (in) | `GameRecorder.settleBets` | a won bet; won from a bot it is new coins |
| `gift` (in) | `UserService.giftCoins` | up to `DAILY_GIFT_LIMIT` (100) a day from a friend |
| `admin` (in) | `UserService.adjustCoins` | any amount, audited |
| `admin_gift` | `GiftService.claim` (on `GET /api/me`) | an admin's "Gift to everyone": 1–1,000,000 (`GIFT_MAX_COINS`) per account, once per gift, claimable 30 days; new money (counted as a free reward) |
| `cup_prize` | `CupStore.payPrize` (when a cup finishes) | the top three of a cup: 1st 17,000 (3 people) to 250,000 (16 people), 50,000 at 8; 2nd half, 3rd a quarter (`CUP_PRIZE_FIRST`, `cupPrizes`); once per cup, at most 3 a day per account (`CUP_PRIZE_DAILY`); the platform pays it, so all of it is new money (counted as a free reward). A host can also ask an entry: those coins are `cup_entry` and `cup_pot`, never this |
| `cup_finish` | `CupStore.payPrize` with `finish` (when a cup finishes) | 1,000 (`CUP_FINISH_PRIZE`) to everyone outside the top three who played to the end (open cup: 3 real games), only in cups that give prizes; at most 3 a day per account (`CUP_FINISH_DAILY`), its own limit; new money (added 2026-12-22) |
| `cup_pot` | `CupStore.settleEntry` (when a cup with an entry finishes) | the winners' parts of the entries: 4 : 2 : 1 for 1st, 2nd and 3rd, two people: all to 1st (`potWinners`); the same coins as `cup_entry` (out), no daily limit (added 2026-12-23) |
| `rescue` | `RescueService.pay` (when a game is saved, and on `GET /api/me`) | 1,000 (`RESCUE`) to an account with fewer than 1,000 coins, at most 3 times a day; never while a stake is held for a game still on; new money (added 2026-12-25) |
| `game_give` | `GameRecorder.payGive` (when a game is saved) | the mirror of `game_fee`: the least played 30% of the games give coins, 300 for the last down to 50 (`COIN_RULES.giveTop`, `giveLow`, `giveShare`, `gameGives`), to each person with an account who played to the end, win or lose, with **no daily limit**. Only games that count (15 s or longer); none in cup matches. A game that costs coins (two dice in Ludo too) never gives any, the ones between are free, and the amount is the one at Start. An admin can change all of it, or set one game's (`fixed` below 0). A game that gets played a lot climbs the list and stops giving by itself; bots count, so watch this line on the Economy tab; new money (added 2026-12-25) |
| `invite` | `InviteService.count`, `InviteService.spin` | the new friend: 1,000 once, after a first real game with someone; the inviter: one friend spin per friend (500 to 5,000, equal slices, 1,437 on average) after the friend's 5 real games on 2 days, at most 10 a month; new money (added 2026-12-22) |

## Sinks (coins out)

| Reason | Where | Amount |
|---|---|---|
| `stake` | `StakeEscrow.hold` (at Start), `GameRecorder.takeUnheld` (older games without a hold) | the stake (50 to 10 lakh) of each person, held when a staked game starts; lost to a bot it is gone, and so is every player's stake when a player ends a staked game before anyone finished 1st (`GameRecord.stakesLost`, `GameRecorder.settleStake`: the hold is never refunded, so it stays out). A held stake that comes back (stopped game, removed player, orphan after 6 h, a start that failed) is `stake` (in) via `StakeEscrow.refund` |
| `bet` (out) | `GameRecorder.settleBets` | a lost bet; lost to a bot it is gone |
| `game_fee` | `GameFees.take` (at Start, beside any stake), back via `GameFees.settle` | the game's price from every person with an account, bots and cup matches free: the most played half of the games cost coins, 500 for the first down to 50 for the last, about 200 on average (`COIN_RULES`, `gamePrices`: the 30-day play order, worked out again every 15 minutes; an admin can change all of it, set one game's price, or make every game free). Nobody gets these coins. Back in full (`game_fee`, in) to everyone when the game ends in its first minute (`FEE_BACK_SEC`) because it was stopped or someone walked out, and always after a server error, an admin's stop or a chess game called off before both sides moved; to a removed player at once (`GameFees.giveBack`, their app hears `coins:back`). Otherwise it is spent, also when an idle table is cleaned up later (added 2026-12-23) |
| `chat` | `UserService.payTalk` (before a message goes out) | an emoji 10 (also on the pile and thrown), a ready message 20, an own typed one 50; private messages are free. Nobody gets these coins (added 2026-12-23) |
| `extras` | `UserService.payTalk` with `extras` (before it happens), `MissionService.buyHard` | sounds, big messages, throws, second chances in a game and the hard mission: see Extras below. Nobody gets these coins. Back in full (`extras`, in) when it was paid but came too late (added 2026-12-23) |
| `cup_entry` | `CupStore.payEntry` (joining or making a cup whose host asks an entry) | the host's choice, 10 to 10,000 (admin's maximum), or free. Held for the cup: all of it goes to the winners (`cup_pot`), or back (`cup_entry`, in) when they leave before it starts, are taken out, or it ends without a champion (added 2026-12-23) |
| `shop` | `ShopService.buy` | rentals 300–6,000 (looks 1,000–5,000 a week, XP boosts 500–6,000, Coin Magnet 2,000 a week, Rank Shield 300) |
| `gift` (out) | `UserService.giftCoins` | the same coins the friend gets |
| `admin` (out) | `UserService.adjustCoins` | any amount, audited |

Not coins: level-ups, ranked points, league, rivals and chess ratings pay none. Stopped games move no coins, except a staked game a player ended before anyone finished 1st: every player's held stake is lost.
A stake is at most `STAKE_SHARE` (60%) of what the poorest person at the table has (`Room.stakeCap`): it comes down by itself in the lobby, on the result page (`RoomView.nextStake`) and at Start (added 2026-12-25).
Balances never go below zero (a bet takes what is left; a stake is held in full at Start or the start is refused).
While a staked game runs its players can't buy in the shop, buy a hard mission or gift coins (`Finish your staked game first`).

## Extras (added 2026-12-23)

The admin sets each price (`CoinRules`, 0 to 1,000,000). **0 switches it off**: its button goes away in every app and the server refuses it.
"Every game is free" doesn't touch these prices. They are dear on purpose, so people think before they tap.

| Extra | Price | What it buys | Ledger |
|---|---|---|---|
| `sound` | 300 | one of 17 sounds, everyone in the room hears it | `extras` |
| `big` | 1,500 | my own words across every screen for 3 seconds | `extras` |
| `throwAll` | 100 for each person hit | one emoji at everyone at the table | `extras` |
| `throwBack` | 400 | three of the same emoji back at who threw at me, within 10 seconds | `extras` |
| `comeback` | 1,000 | Bomb Pass: back with one heart, once a game | `extras` |
| `rethrow` | 500 | Darts: that dart again, once a game | `extras` |
| `radar` | 1,000 | Sea Battle: a radar, once a game | `extras` |
| `twoDice` | 1,500 for each player | Ludo with two dice, Friday to Sunday in India | `game_fee` |
| `hardMission` | 10,000 | one extra hard mission a week, 3,000 XP and no coins | `extras` |

- Two dice are part of the game's own price: taken at Start with it, and given back by the same rules.
- What is never sold where: `comeback`, `rethrow`, `radar` and big messages are refused at staked and cup tables. Rank is no reason to refuse them: every game is ranked. Two dice can't be picked in a cup, offline, in a saved preset or as an admin's default.
- Only people with an account can buy; bots never do. A server without accounts sells nothing.
- Coins are only spent here, never won back.
- Coins already lost in a running game's bets buy neither extras nor messages, also after leaving that game: the winner gets them when it ends.

## Transfers and new money

`stake`/`win`, `bet`, `gift` and `cup_entry`/`cup_pot` move coins between people and roughly cancel. New money is `start`, `login`,
`spin`, `daily_games`, `missions`, `pass`, `cup_prize`, `cup_finish`, `invite`, `rescue`, `game_give`, and wins against bots. Steady sinks: game prices, messages and extras (since 2026-12-23), the shop,
and stakes and bets lost to bots.

## Findings (from the amounts above, no live data)

- An active player (login streak, spin, 5 games, about half the missions) gets about **2,000–3,500 new coins a day**:
  login 471 + spin 514 + ladder 900 + missions about 400 daily and 460 weekly, plus the pass.
- **Game prices are the main sink since 2026-12-23**: 5 games a day of the most played one cost 2,500, about what that player gets; 5 games at the average price cost about 1,000. The less played half stays free, so nobody is locked out.
- The shop takes at most about **700–1,900 a day** even for a buyer of the top look, an XP boost and Coin Magnet each week; most players buy nothing.
  Before game prices, balances grew every day; watch the in/out ratio on the Economy tab and change the prices there (Admin, switches) when it runs too far either way.
- **Coin Magnet pays for itself:** 2,000 a week for +25% of the ladder and missions (about 3,000–4,600 more a week for an active player).
- **The spin's 10,000 slice** (1 in 100) is 23% of the spin's expected value and 10× a day's login reward.
- **The ladder's late steps** (20 and 50 games: 7,000 coins) reward grinding; games under 15 s don't count, bots do.
- **Bots mint coins:** beating Expert bots at a 1,000 stake pays up to 3,000 new coins a game.
- **Stakes go to 10 lakh** while a new account holds 1,200, so the top stakes only make sense for the richest; watch the top-1% share.

## Recommendations (for the owner to decide; nothing was changed)

1. Watch the Economy tab for 2–4 weeks before any change: the in/out ratio, the free-reward share and the top-1% share.
2. If in/out stays above 1.5: add sinks before cutting rewards (cosmetics that last longer cost more, a small table fee on staked games, rank-shield price tied to division).
3. Lower Coin Magnet to +15% or raise it to 3,000, so it isn't a free profit.
4. Cap the spin's top slice at 5,000, or make it rarer.
5. Make the ladder's 20 and 50 game steps XP or pass XP instead of coins.
6. Count games against bots at half for the ladder, or cap the stake bots pay out per day.
7. Keep amounts in `types.ts` and record any change here, with the date, so the ledger can be read against it.
