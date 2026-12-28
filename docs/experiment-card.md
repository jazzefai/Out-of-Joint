# Experiment Card: Does saying "you vote individually" surface dissent?

**Version:** classic, teams mode, velocity-weighted voting, ghost round available
**Audience / date / room code:** ____________________

## Research question (ask after the game, before the debrief)
"Was there a round where you wanted to vote differently from your team but didn't?"

## Change from the last sessions
1. **Opening line, said before Round 1:** "You each vote individually. You can vote differently from your teammates."
2. Teams of 3 or more where possible. A team of 1 or 2 makes unanimity trivial.
3. Join check: before Round 1, confirm everyone is on a team. The host lobby shows a total joined and a count per team, so check that the team counts add up to the total.

Not changing: the cards, stats, 60-second window, velocity weighting.

## Hypothesis
If we say the line out loud, then more players will vote against their team, because in Gateway/Artemis one player did not know she could until Round 3.

## Baseline (two earlier sessions, from the database)

| | Gateway/Artemis (56X7KA) | Vegas/TacOhio (HEEX7Q) |
|---|---|---|
| Teams / players | 2 / 8 | 5 / 21 |
| Players with no team | 0 | 4 |
| Live team-rounds | 6 | 17 |
| Team-rounds with a split vote | 1 (Gateway R3) | 0 |
| Cities collapsed | both, by Round 4 | TacOhio after Round 1 |

Combined baseline: 1 split in 23 live team-rounds (about 4%). TacOhio's Round 2 split happened after the city collapsed, so it is a ghost vote and does not count.

## What to record during play
- Players with no team at Round 1 (target: 0)
- Per team and round: vote split, from the database after the session
- Seating: did teams sit near each other, and was there cross-table talk?
- Anyone saying they were outvoted or overruled

## Decision rule
- Splits rise well above 4% and the answers to the research question name specific rounds: keep the spoken line, and consider also showing it on the player screen.
- Splits stay near 4% and people say they did not know or did not want to: show the line on the player screen, because speaking it did not stick.
- Splits stay near 4% and people say they simply agreed: the convergence is real, and the design is not suppressing dissent.

## Pull the data afterward
```sql
select t.name as team, v.round, v.choice, count(*) as votes
from votes v
join teams t on t.id = v.team_id
join rooms r on r.id = v.room_id
where r.code = 'ROOMCODE'
group by t.name, v.round, v.choice
order by v.round, t.name, v.choice;
```
