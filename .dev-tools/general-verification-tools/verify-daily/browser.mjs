import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { verifySearchPage } from './scenarios.mjs'

// Use a local Playwright or the SDK already supplied by the Windows CLI.
// An explicit channel uses installed Edge, never a browser download.
function browserEngine() {
  const require = createRequire(import.meta.url)
  if (require.resolve.paths('playwright').some(dir => existsSync(path.join(dir, 'playwright/package.json')))) {
    return require('playwright').chromium
  }
  const shim = execFileSync('where.exe', ['playwright-cli.cmd'], { windowsHide: true, encoding: 'utf8' }).split(/\r?\n/)[0]
  const pkg = path.join(path.dirname(shim), 'node_modules/@playwright/cli/package.json')
  assert.ok(existsSync(pkg), '找不到现有 Playwright SDK，请检查项目依赖或 playwright-cli')
  return createRequire(pkg)('playwright').chromium
}

const { EUCLI_INST_EVIDENCE_DIR: evidence, EUCLI_INST_PORT_WEB: port, EUCLI_INST_INSTANCE: instance,
  EUCLI_INST_DATA_DIR: data } = process.env
assert.ok(instance?.startsWith('everything-daily-') && path.isAbsolute(evidence) && path.isAbsolute(data))
assert.ok(Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535)
const url = `http://127.0.0.1:${port}/`
const report = { ok: false, instance, checks: [], errors: [] }
const record = name => {
  report.checks.push(name)
  console.log(`[daily] ${name}`)
}

async function verify() {
  const response = await fetch(`${url}__everything_dev_endpoint`, { signal: AbortSignal.timeout(4000), redirect: 'error' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') || '', /no-store/)
  const bridge = await response.json()
  assert.equal(path.resolve(bridge.dataDir), path.resolve(data), '开发桥接目录与租约不一致')
  assert.ok(/^ws:\/\/127\.0\.0\.1:\d+$/.test(bridge.url) && bridge.token, '仅允许本机专属侧车')
  record('开发桥接绑定当前租约')
  const browser = await browserEngine().launch({ headless: true, channel: 'msedge', timeout: 10000 })
  try {
    const session = await browser.newBrowserCDPSession()
    const { processInfo } = await session.send('SystemInfo.getProcessInfo')
    report.browserPid = processInfo.find(p => p.type === 'browser')?.id
    assert.ok(report.browserPid > 0, '无法确认测试浏览器进程')
    await session.detach()
    const page = await browser.newPage({ viewport: { width: 1120, height: 800 } })
    page.setDefaultTimeout(5500)
    const failure = kind => report.errors.push(kind)
    page.on('pageerror', error => failure(`pageerror: ${error.name}`))
    page.on('console', msg => { if (msg.type() === 'error') failure('console.error') })
    page.on('crash', () => failure('browser crash'))
    page.on('dialog', dialog => { failure('unexpected dialog'); void dialog.dismiss() })
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      await verifySearchPage(page, record)
      assert.deepEqual(report.errors, [], '页面产生未处理错误')
      assert.equal(await page.getByRole('alert').count(), 0)
    } catch (error) {
      if (!page.isClosed()) {
        await page.screenshot({ path: path.join(evidence, 'failure.png'), timeout: 2500 })
          .catch(e => report.errors.push(`screenshot: ${e.name}`))
      }
      throw error
    }
  } finally {
    await browser.close()
  }
}

try {
  await verify()
  report.ok = true
} catch (error) {
  report.error = String(error.message).replace(/([?&]token=)[^\s&"']+/g, '$1[redacted]').slice(0, 1800)
  console.error(`[daily] ${report.error}`)
  process.exitCode = 1
} finally {
  writeFileSync(path.join(evidence, 'browser.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
}
