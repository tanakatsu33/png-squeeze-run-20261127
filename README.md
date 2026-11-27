[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/tanakatsu33/png-squeeze-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/tanakatsu33/png-squeeze-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A deterministic, standard-library-only Node PNG encoder comparing colour-type reduction, palette orderings, adaptive row filters, and zlib settings. It preserves every RGBA channel, including RGB values beneath fully transparent pixels.

## How the encoder works

`main.ts` (Node 22, standard library only) handles each `/input/<id>/image.png` in five steps:

1. **Decode** the input PNG to RGBA (any 8-bit, non-interlaced colour type).
2. **Analyse** the pixels in one pass: up to 256 distinct RGBA colours (counted with alpha, so a transparent pixel keeps its hidden colour), whether every pixel is grey, whether it is opaque, and whether a single tRNS colour key is *safe* (binary alpha, one RGB under every transparent pixel, and no opaque pixel with that RGB).
3. **Colour forms.** It builds every colour type that holds the image exactly:
   - palette in three orders (frequency, first appearance, luminance), with non-opaque entries first so tRNS can be trimmed after the last of them;
   - grey, grey with a key, or grey plus alpha;
   - RGB, RGB with a key, or RGBA.

   A colour image that fits a palette skips the RGB/RGBA forms.
4. **Filters.** Each form is filtered five ways: none, Paeth, per-row minimum sum of absolute differences, per-row minimum entropy, and a brute-force pass. The brute-force pass picks each row's filter by deflating all five versions of the row against the previous 32 KiB of the chosen stream as a preset dictionary. It runs only on non-palette forms: on palette forms it never won and took about a quarter of the run time.
5. **Compress.** Every distinct stream goes through zlib level 9, memLevel 9. The two smallest results are retried at memLevel 8 and with `Z_FILTERED`. The smallest file is written as `IHDR [PLTE] [tRNS] IDAT IEND`.

The output is deterministic: there is no clock and no randomness, and ties go to the candidate tried first.

## Practice results

| Instance | Theme | Bytes | Scale bytes | Winning form | Points |
|---|---|---:|---:|---|---:|
| i001 | flat  |  12,496 |  13,547 | palette (frequency), none, m9      | 718.4 |
| i002 | rich  |  51,852 |  55,063 | RGB, none, m8                      | 705.5 |
| i003 | alpha | 106,442 | 107,892 | RGBA, brute force, m8              | 675.6 |
| i004 | grey  | 105,480 | 110,521 | grey, brute force, m8              | 697.1 |
| i005 | flat  |  16,552 |  18,669 | palette (frequency), none, m9      | 742.3 |
| i006 | rich  | 178,327 | 185,295 | RGB, brute force, m8 + Z_FILTERED  | 691.7 |
| i007 | alpha |  60,890 |  64,285 | RGBA, none, m9                     | 701.9 |
| i008 | grey  |  24,897 |  26,807 | grey, none, m8                     | 714.2 |

**Practice score: 705,828**, with all 8 instances answered and exact. The whole set takes about 30 s on one CPU (the budget is 60 s).
