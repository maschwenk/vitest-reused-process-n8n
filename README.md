# vitest-reused-process-n8n

runs n8n's `packages/nodes-base` unit tests (pinned at `edb2c67da02478eae95830a6df0592435b1c0355`, Vitest 5.0.1, 1,880 files / 18,637 tests) in reused processes with every file still isolated, for [vitest#11716](https://github.com/vitest-dev/vitest/issues/11716) and [vitest#12236](https://github.com/vitest-dev/vitest/pull/12236). the typescript-eslint version is [vitest-reused-process-tseslint](https://github.com/maschwenk/vitest-reused-process-tseslint).

- `A` runs `packages/nodes-base` as is (`pool: 'threads'`, every file isolated)
- `D` runs every file through `recyclingForksPool.ts` with `isolateFiles: true`, plus `reset-shared-state.ts` first in `setupFiles`. `D` sets `isolate: false` in the config so processes are reused, and the pool rewrites `config.isolate` to `true` in each worker's `start` message so every file gets a fresh module graph and mocks. a worker is recycled when its heap after a file passes `maxHeapUsed` (1 GiB here)
- `R` runs `isolate: false` on stock `forks`, with `reset-modules.ts` (only calls `vi.resetModules()`) and `reset-shared-state.ts` first in `setupFiles`. no custom pool
- `C` (the pool without the reset file) and `E` (plain `isolate: false`) are available via `--arms`

packages Vitest externalizes stay loaded in a reused process, so their state carries from one file to the next. before every file after a worker's first, `reset-shared-state.ts` resets:

- `nock`: reactivates it after a file calls `nock.restore()`, and drops leftover interceptors and listeners
- fake timers a file left on
- `luxon` `Settings`. `n8n-workflow` sets `defaultZone` on every workflow run, and both ESM and CJS copies of `luxon` are loaded
- `moment-timezone`. `snowflake-sdk` ships 0.5.48, whose double-load guard is commented out, so loading it replaces `moment.tz` on the shared `moment` with older tzdata
- the `@n8n/di` container (`Container.reset()`), and `process` `'exit'` listeners its services leave behind

no n8n test or source file is changed. the reset file is specific to this suite and was found by hand. [vitest-reused-process](https://github.com/maschwenk/vitest-reused-process) has a leak report that finds this kind of state, with this suite as its example.

## results

median of 3 alternating runs, 12 workers, AWS m8g.4xlarge (16 vCPU Graviton4, Ubuntu 24.04), Node 26.13.0

| setup | wall | cpu | peak memory |
|---|---|---|---|
| `A`, n8n as is | 171.6s | 1,890s | 6.7 GiB |
| `D`, pool + reset file | 40.7s | 346s | 13.0 GiB |
| `R`, `isolate: false` + `vi.resetModules()` + reset file | 40.1s | 325s | 29.5 GiB |

per-test results are identical across `A`, `D` and `R` (0 of 18,637 tests and 0 of 1,880 files differ). `R` gives the same per-file reset on stock Vitest. the difference is memory. nothing replaces `R`'s 12 workers, while the pool replaces a worker once its heap after a file passes `maxHeapUsed`. in `A`, 63% of Vitest's tracked time is import. without the reset file, the pool (`C`) failed 245 and 310 files in two runs, and plain `isolate: false` (`E`) failed 589 and 650, depending on which files share a worker. console output, samples and per-test diffs are in `results/`.

the 0 differences hold for Vitest's default file order. in shuffled order, `test/lodash-set.patch.test.ts` can leave an own `call` property on `Object.prototype.toString` that fails `nodes/Set/v2/helpers/__tests__/utils.test.ts` later in the same worker. the reset file doesn't cover it.

## run

Linux only (samples memory from `/proc`). needs `git`, Node 26+, `pnpm` 12.4+ (Node 26 no longer bundles corepack), GNU `/usr/bin/time`, ~4 GiB disk, and ~32 GiB memory for `R` at 12 workers, or ~16 GiB for `D`. on a smaller machine pass `--max-workers` or `--max-heap-mb`.

```sh
./run-repro.sh                                   # A, D and R, 3 rounds, 12 workers
./run-repro.sh --arms A,C,E --rounds 1 --out-dir results/broken   # what fails without the reset file
./run-repro.sh --max-workers 8 --max-heap-mb 512
./run-repro.sh --arms A,D --rounds 1 --vitest-args '--sequence.shuffle.files --sequence.seed=101'
```

clones n8n into `.work/`, installs it, builds dependencies for `packages/nodes-base`, runs the arms in turn, and prints medians plus a per-test and per-file diff against `A`. includes `recyclingForksPool.ts` (~150 lines, public `vitest/node` APIs only), `reset-modules.ts`, `reset-shared-state.ts`, `bench.mjs`, and `run-repro.sh`.
