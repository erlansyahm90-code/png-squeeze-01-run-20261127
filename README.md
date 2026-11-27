# Squeeze screenshots into the smallest PNG

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/erlansyahm90-code/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/erlansyahm90-code/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

An entry for the [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty "Squeeze screenshots into the smallest PNG, 27 November 2026" ($100 in USDC).

`main.ts` (TypeScript, Node 22, standard library only, no network) rewrites each screenshot PNG losslessly, as small as possible: it decodes to RGBA, analyses opacity, greyness and colour count, screens candidate forms (palette orders, grey / RGB / grey+alpha / RGBA, tRNS keying) against filter choices with zlib level 6, then writes the winner with the strongest deflate available — zlib level 9 or its own optimal-parse deflate (iterated cost model, per-block Huffman tables over several block splits) — whichever valid stream is smallest. Every choice is a function of the input bytes only, so two runs write byte-identical files.

Practice set (the kit's official scorer): 715,128 points, 8/8 exact lossless, against the house baseline fixed-paeth at 420,401; runtime about 35 seconds of the 60-second budget.

## Run

The harness runs `node /bot/main.ts`: it reads `/input/<id>/image.png` per instance and writes `/output/<id>/image.png`. Locally, point it at any input directory with the same layout:

```sh
MAKEFUN_INPUT_DIR=<input dir> MAKEFUN_OUTPUT_DIR=<output dir> node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
