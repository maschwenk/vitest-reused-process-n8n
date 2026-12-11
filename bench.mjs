#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
function getArg(name, fallback) {
  const idx = args.indexOf(`--${name}`)
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1]
  return fallback
}

const repoDir = realpathSync(path.resolve(getArg('repo', '.work/n8n')))
const reproDir = path.resolve(import.meta.dirname)
const arms = getArg('arms', 'A,D,R').split(',').map((s) => s.trim().toUpperCase())
const rounds = Number(getArg('rounds', '3'))
const maxWorkers = Number(getArg('max-workers', '12'))
const maxHeapMb = Number(getArg('max-heap-mb', '1024'))
const outDir = path.resolve(getArg('out-dir', path.join(reproDir, 'results', 'run')))
const vitestArgs = getArg('vitest-args', '').split(/\s+/).filter(Boolean)

mkdirSync(outDir, { recursive: true })

const pkgDir = path.join(repoDir, 'packages/nodes-base')
const configPath = path.join(pkgDir, 'vite.config.ts')
const origConfig = readFileSync(configPath, 'utf8')
const resetDest = path.join(pkgDir, 'test/reset-shared-state.ts')
const resetModulesDest = path.join(pkgDir, 'test/reset-modules.ts')

const poolDir = path.join(repoDir, '.repro-pool')
mkdirSync(poolDir, { recursive: true })
copyFileSync(path.join(reproDir, 'recyclingForksPool.ts'), path.join(poolDir, 'recyclingForksPool.ts'))

function restore() {
  writeFileSync(configPath, origConfig)
  rmSync(resetDest, { force: true })
  rmSync(resetModulesDest, { force: true })
  rmSync(poolDir, { recursive: true, force: true })
}

process.on('SIGINT', () => {
  restore()
  process.exit(130)
})
process.on('SIGTERM', () => {
  restore()
  process.exit(143)
})

function replaceOrThrow(src, pattern, replacement, label) {
  const out = src.replace(pattern, replacement)
  if (out === src) throw new Error(`Failed to patch ${label}`)
  return out
}

// A: n8n as is (threads pool, every file isolated)
// C: reused-process pool, no reset file
// D: reused-process pool + reset-shared-state.ts first in setupFiles
// E: plain isolate: false on n8n's threads pool, no reset file
// R: isolate: false on forks, reset-modules.ts (vi.resetModules()) and
//    reset-shared-state.ts first in setupFiles, no custom pool
function applyArm(arm) {
  rmSync(resetDest, { force: true })
  rmSync(resetModulesDest, { force: true })
  if (arm === 'A') {
    writeFileSync(configPath, origConfig)
    return
  }
  if (arm === 'C' || arm === 'D') {
    const header =
      `import { ForksPoolWorker } from 'vitest/node';\n` +
      `import { recyclingForksPool } from '../../.repro-pool/recyclingForksPool.ts';\n`
    let patched = replaceOrThrow(
      origConfig,
      `pool: 'threads',`,
      `isolate: false,\n\t\tpool: recyclingForksPool({ maxHeapUsed: ${maxHeapMb * 1024 * 1024}, isolateFiles: true, Worker: ForksPoolWorker }),`,
      `arm ${arm} pool`,
    )
    if (arm === 'D') {
      copyFileSync(path.join(reproDir, 'reset-shared-state.ts'), resetDest)
      patched = replaceOrThrow(
        patched,
        `setupFiles: ['./test/setup.ts'],`,
        `setupFiles: ['./test/reset-shared-state.ts', './test/setup.ts'],`,
        'arm D setupFiles',
      )
    }
    writeFileSync(configPath, header + patched)
    return
  }
  if (arm === 'E') {
    writeFileSync(
      configPath,
      replaceOrThrow(origConfig, `pool: 'threads',`, `pool: 'threads',\n\t\tisolate: false,`, 'arm E'),
    )
    return
  }
  if (arm === 'R') {
    copyFileSync(path.join(reproDir, 'reset-modules.ts'), resetModulesDest)
    copyFileSync(path.join(reproDir, 'reset-shared-state.ts'), resetDest)
    let patched = replaceOrThrow(origConfig, `pool: 'threads',`, `pool: 'forks',\n\t\tisolate: false,`, 'arm R pool')
    patched = replaceOrThrow(
      patched,
      `setupFiles: ['./test/setup.ts'],`,
      `setupFiles: ['./test/reset-modules.ts', './test/reset-shared-state.ts', './test/setup.ts'],`,
      'arm R setupFiles',
    )
    writeFileSync(configPath, patched)
    return
  }
  throw new Error(`Unknown arm "${arm}". Expected one of A, C, D, E, R.`)
}

function sampleTreeRssKb(rootPid) {
  let entries
  try {
    entries = readdirSync('/proc')
  } catch {
    return 0
  }
  const children = new Map()
  const rssByPid = new Map()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    let status
    try {
      status = readFileSync(`/proc/${pid}/status`, 'utf8')
    } catch {
      continue
    }
    const ppidMatch = status.match(/^PPid:\s+(\d+)/m)
    const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m)
    if (ppidMatch) {
      const ppid = Number(ppidMatch[1])
      let list = children.get(ppid)
      if (!list) {
        list = []
        children.set(ppid, list)
      }
      list.push(pid)
    }
    if (rssMatch) rssByPid.set(pid, Number(rssMatch[1]))
  }
  let rssKb = 0
  const stack = [rootPid]
  const seen = new Set()
  while (stack.length > 0) {
    const pid = stack.pop()
    if (seen.has(pid)) continue
    seen.add(pid)
    if (rssByPid.has(pid)) rssKb += rssByPid.get(pid)
    const kids = children.get(pid)
    if (kids) for (const k of kids) stack.push(k)
  }
  return rssKb
}

const hasGnuTime =
  existsSync('/usr/bin/time') &&
  spawnSync('/usr/bin/time', ['-f', '%U %S %M', 'true']).status === 0

function clearCaches() {
  for (const dir of [repoDir, pkgDir]) {
    for (const sub of ['node_modules/.vite', 'node_modules/.vitest', 'node_modules/.cache/vitest']) {
      rmSync(path.join(dir, sub), { recursive: true, force: true })
    }
  }
  rmSync('/tmp/n8n-tests', { recursive: true, force: true })
}

function runVitest(arm, round, jsonPath = null) {
  applyArm(arm)
  clearCaches()

  const vitestBin = path.join(pkgDir, 'node_modules/.bin/vitest')
  const argv = [vitestBin, 'run', `--maxWorkers=${maxWorkers}`, '--reporter=dot']
  if (jsonPath) argv.push('--reporter=json', `--outputFile=${jsonPath}`)
  argv.push(...vitestArgs)

  const timeFile = `/tmp/n8n-repro-time-${process.pid}-${Date.now()}.txt`
  const cmdArgv = hasGnuTime ? ['/usr/bin/time', '-o', timeFile, '-f', '%U %S %M', ...argv] : argv

  return new Promise((resolve) => {
    const start = performance.now()
    const child = spawn(cmdArgv[0], cmdArgv.slice(1), {
      cwd: pkgDir,
      env: { ...process.env, CI: 'true', NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let output = ''
    const onData = (chunk) => {
      output += chunk.toString('utf8')
      if (output.length > 4_000_000) output = output.slice(-2_000_000)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)

    let peakTreeRssKb = 0
    const poll = setInterval(() => {
      if (child.pid == null) return
      const rss = sampleTreeRssKb(child.pid)
      if (rss > peakTreeRssKb) peakTreeRssKb = rss
    }, 50)

    child.on('close', (status) => {
      clearInterval(poll)
      const wallMs = performance.now() - start
      let cpuMs = null
      let singleRssKb = null
      if (hasGnuTime && existsSync(timeFile)) {
        const parts = readFileSync(timeFile, 'utf8').trim().split('\n').at(-1)?.trim().split(/\s+/) ?? []
        if (parts.length >= 3) {
          cpuMs = (Number(parts[0]) + Number(parts[1])) * 1000
          singleRssKb = Number(parts[2])
        }
        rmSync(timeFile, { force: true })
      }
      const filesLine = output.match(/^\s*Test Files\s+(.+)$/m)?.[1]?.trim() ?? ''
      const testsLine = output.match(/^\s*Tests\s+(.+)$/m)?.[1]?.trim() ?? ''
      const durationLine = output.match(/^\s*Duration\s+(.+)$/m)?.[1]?.trim() ?? ''
      resolve({
        arm,
        round,
        status,
        wallMs,
        cpuMs,
        peakTreeRssKb,
        singleRssKb,
        filesLine,
        testsLine,
        durationLine,
      })
    })
  })
}

function median(vals) {
  const s = vals.slice().sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

// rotate the arm order each round so every arm runs in every position (A,D then D,A, ...)
function buildOrder(roundIndex, list) {
  const rot = roundIndex % list.length
  return [...list.slice(rot), ...list.slice(0, rot)]
}

function loadReport(jsonPath) {
  const raw = JSON.parse(readFileSync(jsonPath, 'utf8'))
  const tests = new Map()
  const files = new Map()
  const dup = new Map()
  for (const file of raw.testResults ?? []) {
    const rel = path.relative(pkgDir, file.name)
    files.set(rel, file.status)
    for (const a of file.assertionResults ?? []) {
      const base = `${rel} :: ${a.fullName}`
      const n = (dup.get(base) ?? 0) + 1
      dup.set(base, n)
      tests.set(n === 1 ? base : `${base} [#${n}]`, a.status)
    }
  }
  return { tests, files }
}

function diffReports(a, other) {
  const testDiffs = []
  for (const [k, v] of a.tests) if (other.tests.get(k) !== v) testDiffs.push({ test: k, A: v, other: other.tests.get(k) ?? 'missing' })
  for (const [k, v] of other.tests) if (!a.tests.has(k)) testDiffs.push({ test: k, A: 'missing', other: v })
  const fileDiffs = []
  for (const [f, v] of a.files) if (other.files.get(f) !== v) fileDiffs.push({ file: f, A: v, other: other.files.get(f) ?? 'missing' })
  for (const [f, v] of other.files) if (!a.files.has(f)) fileDiffs.push({ file: f, A: 'missing', other: v })
  return { tests: a.tests.size, files: a.files.size, testDiffs, fileDiffs }
}

function fmt(s) {
  return (
    `wall=${(s.wallMs / 1000).toFixed(2)}s ` +
    `cpu=${s.cpuMs != null ? (s.cpuMs / 1000).toFixed(2) + 's' : 'n/a'} ` +
    `treeRSS=${(s.peakTreeRssKb / 1024 / 1024).toFixed(2)}GiB | files ${s.filesLine} | tests ${s.testsLine}`
  )
}

async function main() {
  try {
    console.log(
      `Repro: arms=${arms.join(',')} rounds=${rounds} maxWorkers=${maxWorkers} maxHeapMb=${maxHeapMb} vitestArgs=${vitestArgs.join(' ') || '-'}`,
    )
    console.log(`Warming up (1 untimed run of arm ${arms[0]})...`)
    const warmup = await runVitest(arms[0], 0)
    console.log(`  ${fmt(warmup)}`)

    const samples = []
    for (let r = 1; r <= rounds; r++) {
      const order = buildOrder(r - 1, arms)
      console.log(`Round ${r}/${rounds}: ${order.join(' -> ')}`)
      for (const arm of order) {
        const s = await runVitest(arm, r)
        samples.push(s)
        console.log(`  arm=${arm} status=${s.status} ${fmt(s)}`)
        if (s.durationLine) console.log(`    Duration ${s.durationLine}`)
      }
    }
    writeFileSync(path.join(outDir, 'samples.json'), JSON.stringify(samples, null, 2))

    console.log('\n=== Summary (median, min–max) ===')
    const summary = {}
    for (const arm of arms) {
      const rows = samples.filter((s) => s.arm === arm)
      const walls = rows.map((r) => r.wallMs / 1000)
      const cpus = rows.map((r) => (r.cpuMs ?? 0) / 1000)
      const mems = rows.map((r) => r.peakTreeRssKb / 1024 / 1024)
      summary[arm] = { wall: median(walls), cpu: median(cpus), memGiB: median(mems) }
      console.log(
        `Arm ${arm}: wall=${median(walls).toFixed(2)}s (${Math.min(...walls).toFixed(2)}–${Math.max(...walls).toFixed(2)}s) | ` +
          `cpu=${hasGnuTime ? `${median(cpus).toFixed(2)}s (${Math.min(...cpus).toFixed(2)}–${Math.max(...cpus).toFixed(2)}s)` : 'n/a'} | ` +
          `peakTreeRSS=${median(mems).toFixed(2)} GiB (${Math.min(...mems).toFixed(2)}–${Math.max(...mems).toFixed(2)} GiB)`,
      )
    }

    if (arms.includes('A') && arms.length > 1) {
      console.log('\n=== Per-test results vs arm A (separate runs with the JSON reporter) ===')
      const reports = {}
      for (const arm of arms) {
        const p = path.join(outDir, `verify-${arm}.json`)
        const res = await runVitest(arm, 0, p)
        console.log(`  verify arm=${arm} status=${res.status} ${fmt(res)}`)
        reports[arm] = loadReport(p)
      }
      const parity = {}
      for (const arm of arms) {
        if (arm === 'A') continue
        const d = diffReports(reports.A, reports[arm])
        parity[arm] = d
        console.log(
          `  Arm ${arm} vs A: ${d.testDiffs.length} test differences (of ${d.tests}), ${d.fileDiffs.length} file differences (of ${d.files})`,
        )
        for (const f of d.fileDiffs.slice(0, 15)) console.log(`    ${f.file}: A ${f.A}, ${arm} ${f.other}`)
        if (d.fileDiffs.length > 15) console.log(`    ...and ${d.fileDiffs.length - 15} more`)
      }
      writeFileSync(path.join(outDir, 'parity.json'), JSON.stringify(parity, null, 2))
    }
    writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify({ arms, rounds, maxWorkers, maxHeapMb, summary }, null, 2))
    console.log(`\nSaved samples, summary and per-test diffs to ${outDir}`)
  } finally {
    restore()
  }
}

main().catch((err) => {
  console.error(err)
  restore()
  process.exit(1)
})
