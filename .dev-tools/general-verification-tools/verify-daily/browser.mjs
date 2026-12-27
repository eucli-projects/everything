import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  attachPageTarget,
  captureScreenshot,
  collectDiagnostics,
  evaluate,
  launchHeadlessBrowser,
  navigate,
  resolveBrowserExecutable,
  samePath,
  setViewport,
  waitForPageTarget,
} from '../../common/node-cdp/index.mjs'
import { verifySearchPage } from './scenarios.mjs'

const {
  EVERYTHING_DAILY_EVIDENCE_DIR: evidence,
  EVERYTHING_DAILY_PORT_WEB: port,
  EVERYTHING_DAILY_INSTANCE: instance,
  EVERYTHING_DAILY_DATA_DIR: data,
  EVERYTHING_DAILY_TEMP_DIR: temp,
} = process.env
assert.ok(instance?.startsWith('everything-daily-') && path.isAbsolute(evidence) && path.isAbsolute(data) && path.isAbsolute(temp))
assert.ok(Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535)
const url = `http://127.0.0.1:${port}/`
const report = { ok: false, instance, checks: [], errors: [] }
const record = name => {
  report.checks.push(name)
  console.log(`[daily] ${name}`)
}

const DEV_ENDPOINT_POLL_TIMEOUT_MS = 4_000

async function verify() {
  const response = await fetch(`${url}__everything_dev_endpoint`, { signal: AbortSignal.timeout(DEV_ENDPOINT_POLL_TIMEOUT_MS), redirect: 'error' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') || '', /no-store/)
  const bridge = await response.json()
  assert.ok(samePath(bridge.dataDir, data), '开发桥接目录与隔离会话不一致')
  assert.ok(/^ws:\/\/127\.0\.0\.1:\d+$/.test(bridge.url) && bridge.token, '仅允许本机专属侧车')
  record('开发桥接绑定当前隔离会话')

  const browserPath = resolveBrowserExecutable()
  assert.ok(browserPath, '未找到可用的 Chromium/Edge 可执行文件；可用 FAST_WINDOW_CDP_BROWSER 指定')

  const browser = await launchHeadlessBrowser({
    executablePath: browserPath,
    profileDir: path.join(temp, 'daily-browser-profile'),
  })
  let connection = null
  let diagnostics = null
  try {
    report.browserPid = browser.child.pid
    assert.ok(report.browserPid > 0, '无法确认测试浏览器进程')
    const targets = await waitForPageTarget(browser.port, { timeoutMs: 20_000 })
    connection = await attachPageTarget(targets[0])
    diagnostics = collectDiagnostics(connection)
    await connection.send('Network.enable')

    const rpc = { searchObserved: false, stats: [] }
    const offWs = connection.on('Network.webSocketFrameSent', (params) => {
      const payload = params?.response?.payloadData
      if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.includes('everything.')) return
      try {
        const frame = JSON.parse(payload)
        if (frame.type !== 'request') return
        if (frame.method === 'everything.search') rpc.searchObserved = true
        if (frame.method === 'everything.index.stats') rpc.stats.push(frame.params.excludedFolders)
      } catch {
        // Ignore non-JSON frames.
      }
    })

    const offDialog = connection.on('Page.javascriptDialogOpening', () => {
      report.errors.push('unexpected dialog')
      void connection.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {})
    })

    try {
      await setViewport(connection, 1120, 800)
      await navigate(connection, url, { timeoutMs: 30_000 })
      await verifySearchPage(connection, rpc, record)
      for (const err of diagnostics.consoleErrors) report.errors.push(`console.error: ${err}`)
      for (const err of diagnostics.pageErrors) report.errors.push(`pageerror: ${err.text}`)
      assert.deepEqual(report.errors, [], '页面产生未处理错误')
      const alertCount = await evaluate(connection, `document.querySelectorAll('[role="alert"]').length`)
      assert.equal(alertCount, 0)
    } catch (error) {
      try {
        await captureScreenshot(connection, path.join(evidence, 'failure.png'))
      } catch (e) {
        report.errors.push(`screenshot: ${e.name}`)
      }
      throw error
    } finally {
      offWs()
      offDialog()
    }
  } finally {
    diagnostics?.dispose()
    connection?.close()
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
