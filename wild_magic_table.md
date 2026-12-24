# Wild Magic surges — demo table

A small invented table that ships with the demo, so the surge button on a Wild Magic
sorcerer's sheet has something to roll on. Replace it with your own: keep the headings
and the column layout, and the server uses the new table at the next roll (no restart).

The file is read on the server only and is never sent to a browser. A player sees one
result at a time, and only after the DM has approved the roll.

How it is read:

- `## Main table (dN)` starts the main table; N is the die.
- A row may name a subtable in its last column (`[S3](#s3) (d6)`); the result then
  offers one follow-up roll on it.
- `### S3 — Title (dN)` starts a subtable. A subtable row can lead on to another one by
  naming its title: `(roll on Cloud colour)`.
- The main table runs from the worst results at the low numbers to the best at the high
  numbers. The bands below only describe that order.

## Bands

| Band | Rolls | Meaning |
| --- | --- | --- |
| 1 - Bad | 1-5 | works against the caster |
| 2 - Odd | 6-14 | harmless and strange |
| 3 - Good | 15-20 | works for the caster |

## Main table (d20)

| Roll | Band | Effect | Subtable |
| --- | --- | --- | --- |
| 1 | 1 - Bad | You swap places with the nearest creature. | |
| 2 | 1 - Bad | Your next spell this hour is cast at the lowest level it allows. | |
| 3 | 1 - Bad | A small cloud forms over your head and follows you for an hour  (roll S3) | [S3](#s3) (d6) |
| 4 | 1 - Bad | Everything you carry in your hands slips to the ground. | |
| 5 | 1 - Bad | You can only whisper until the end of your next turn. | |
| 6 | 2 - Odd | Your shadow walks one step behind you for a day. | |
| 7 | 2 - Odd | Every candle within 30 feet relights or goes out, whichever it was not. | |
| 8 | 2 - Odd | You grow a fine beard of moss. It falls off when you sneeze. | |
| 9 | 2 - Odd | An animal answers you  (roll S9) | [S9](#s9) (d4) |
| 10 | 2 - Odd | Your voice echoes as if in a great hall for 10 minutes. | |
| 11 | 2 - Odd | Small flowers grow in your footprints for an hour. | |
| 12 | 2 - Odd | You know the exact time of day until your next long rest. | |
| 13 | 2 - Odd | Your hair stands on end and gives off faint sparks for a minute. | |
| 14 | 2 - Odd | The last word you said hangs in the air as glowing letters for a minute. | |
| 15 | 3 - Good | You regain 1d6 hit points. | |
| 16 | 3 - Good | You may take one extra step of 10 feet at once, without provoking. | |
| 17 | 3 - Good | Your next attack roll or saving throw this hour has advantage. | |
| 18 | 3 - Good | You gain 5 temporary hit points. | |
| 19 | 3 - Good | You regain one spent 1st-level spell slot. | |
| 20 | 3 - Good | Luck turns  (roll S20) | [S20](#s20) (d4) |

### S3 — The cloud (d6)

| d6 | Result |
| --- | --- |
| 1 | it drizzles on you alone |
| 2 | it rumbles whenever you tell a lie |
| 3 | it snows lightly; you leave white footprints |
| 4 | it hides your face from anyone more than 30 feet away |
| 5 | it changes colour with your mood  (roll on Cloud colour) |
| 6 | it is a perfectly ordinary cloud, and seems embarrassed |

### S3.1 — Cloud colour (d4)

| d4 | Result |
| --- | --- |
| 1 | storm grey |
| 2 | sunset pink |
| 3 | pale green |
| 4 | gold, with a silver lining |

### S9 — The animal (d4)

| d4 | Result |
| --- | --- |
| 1 | a crow lands on your shoulder and repeats your last sentence |
| 2 | a cat appears, judges you, and leaves |
| 3 | every dog within 100 feet howls once |
| 4 | a frog in your pocket wishes you good luck |

### S20 — Luck (d4)

| d4 | Result |
| --- | --- |
| 1 | one ally you can see regains 1d6 hit points as well |
| 2 | your next damage roll this hour is rolled twice; keep the higher |
| 3 | you find a silver coin in your boot |
| 4 | until your next long rest, your first failed saving throw may be rolled again |
