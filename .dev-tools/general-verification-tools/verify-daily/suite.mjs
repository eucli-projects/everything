import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const { EUCLI_INST_TEMP_DIR: temp, EUCLI_INST_EVIDENCE_DIR: evidence,
  EUCLI_INST_INSTANCE: instance, EUCLI_INST_LEASE_ID: leaseId } = process.env
assert.ok(instance?.startsWith('everything-daily-') && leaseId && path.isAbsolute(temp) && path.isAbsolute(evidence))
const env = { ...process.env, TEMP: temp, TMP: temp, GOTMPDIR: temp, NO_COLOR: '1' }
const webRoot = path.join(temp, 'ui')
const integrationOnly = process.argv[2] === '--integration-only'
const report = { ok: false, leaseId, instance, integrationOnly, stages: [] }
console.log(`DAILY_LEASE ${JSON.stringify({ leaseId, instance, evidence, ports: { web: Number(process.env.EUCLI_INST_PORT_WEB) } })}`)

async function check(label, exe, args, cwd = repo) {
  const start = performance.now()
  const child = spawn(exe, args, { cwd, windowsHide: true, env, timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', text => { log += text })
  }
  const [exit] = await once(child, 'close')
  const ms = Math.round(performance.now() - start)
  report.stages.push({ label, exit, ms })
  const safe = log.replace(/([?&]token=)[^\s&"']+/g, '$1[redacted]')
  writeFileSync(path.join(evidence, `${label}.log`), safe, { flag: 'wx' })
  if (exit !== 0) {
    const ui = path.join(evidence, 'browser.json')
    const error = label === 'native' && existsSync(ui) ? JSON.parse(readFileSync(ui, 'utf8')).error : ''
    const detail = safe.match(/.*--- FAIL: .*/)?.[0] || safe.slice(-1000)
    throw new Error(`${label} failed (${exit}): ${error || detail}`)
  }
  console.log(`[daily] ${label} PASS ${ms}ms`)
  return safe
}

async function verifyGo() {
  const mandatory = ['TestPortableIndexLifecycle', 'TestPortableIndexStats', 'TestDailySearchUI']
  const selection = integrationOnly ? ['-run', `^(${mandatory.join('|')})$`] : []
  const log = await check('native', 'go', ['-C', 'backend-go', 'test', '-tags', 'everything_integration,everything_daily',
    '-count=1', '-v', '-timeout=95s', ...selection, './...'])
  for (const name of mandatory) {
    assert.ok(log.includes(`--- PASS: ${name} (`), `missing real test: ${name}`)
  }
  report.goTests = (log.match(/^--- PASS: /gm) || []).length
  const ui = JSON.parse(readFileSync(path.join(evidence, 'browser.json'), 'utf8'))
  assert.ok(ui.ok && ui.instance === instance && ui.checks.length > 0, 'missing matching browser evidence')
  report.checks = ui.checks
  assert.ok(existsSync(path.join(evidence, 'fixture.pid')), '缺少测试实例证据')
}

async function verifyUiLogic() {
  const vitest = path.join(webRoot, 'node_modules/vitest/vitest.mjs')
  assert.ok(existsSync(vitest), '缺少已安装的项目开发依赖 vitest')
  for (const [label, config] of [['ui-unit', 'vitest.config.ts'], ['ui-property', 'vitest.property.config.ts']]) {
    const summary = path.join(evidence, `${label}.json`)
    await check(label, process.execPath, [vitest, 'run', '--no-cache', '--config', config, '--reporter=json',
      `--outputFile=${summary}`, '--maxWorkers=2', '--minWorkers=1'], webRoot)
    const stats = JSON.parse(readFileSync(summary, 'utf8'))
    assert.ok(stats.success && stats.numPassedTests > 0, `缺少有效测试：${label}`)
    report[label] = stats.numPassedTests
  }
}

try {
  // Always wait for both lanes, including engine and browser teardown on failure.
  const results = await Promise.allSettled(integrationOnly ? [verifyGo()] : [verifyGo(), verifyUiLogic()])
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length) throw new Error(failures.map(result => result.reason.message).join('\n'))
  report.ok = true
} catch (error) {
  report.error = error.message
  console.error(error.message)
  process.exitCode = 1
} finally {
  writeFileSync(path.join(evidence, 'daily.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
}
