import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '..', '..')

const PROTOCOL_ID_PATTERN = /^[a-z]+(-[a-z]+)*\.[a-z]+(-[a-z]+)*$/
const STRICT_SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

async function collectFiles(dirPath, predicate) {
  const results = []
  const entries = await fs.readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await collectFiles(fullPath, predicate)))
      continue
    }
    if (entry.isFile() && predicate(fullPath)) {
      results.push(fullPath)
    }
  }
  return results
}

function stripRustUnitTests(source) {
  const marker = source.indexOf('#[cfg(test)]')
  return marker >= 0 ? source.slice(0, marker) : source
}

test('fw-capabilities.json 存在、无 BOM 且符合宿主静态声明契约', async () => {
  const capabilitiesPath = path.join(repoRoot, 'fw-capabilities.json')
  const rawBytes = await fs.readFile(capabilitiesPath)
  assert.equal(
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf,
    false,
    'fw-capabilities.json 不得包含 UTF-8 BOM',
  )
  assert.ok(rawBytes.length <= 256 * 1024, 'fw-capabilities.json 不得超过 256 KiB')

  const doc = JSON.parse(rawBytes.toString('utf8'))
  assert.equal(doc.schemaVersion, '1.0.0', 'schemaVersion 必须为 1.0.0')
  assert.ok(Array.isArray(doc.services), 'services 必须是数组')

  const seen = new Set()
  for (const service of doc.services) {
    assert.equal(typeof service?.protocol, 'string', 'service.protocol 必须是字符串')
    assert.equal(typeof service?.version, 'string', 'service.version 必须是字符串')
    assert.match(service.protocol, PROTOCOL_ID_PATTERN, `protocol 格式不合法: ${service.protocol}`)
    assert.match(service.version, STRICT_SEMVER_PATTERN, `version 必须是严格 SemVer: ${service.version}`)
    const key = `${service.protocol}@${service.version}`
    assert.equal(seen.has(key), false, `禁止重复声明相同协议版本: ${key}`)
    seen.add(key)
  }

  assert.ok(
    doc.services.some(
      service => service.protocol === 'text-selection.actions' && service.version === '1.0.0',
    ),
    'fw-capabilities.json 必须声明 text-selection.actions@1.0.0',
  )
})

test('fw-app.json 仅保留宿主快捷命令，不含旧能力声明残留', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(repoRoot, 'fw-app.json'), 'utf8'))
  const commandIds = (manifest.commands || []).map(command => command.id)
  assert.deepEqual(
    commandIds,
    ['open-search', 'focus-query', 'show-setup'],
    'fw-app.json commands 应仅保留宿主快捷命令',
  )
})

test('fw-app.build.json 的 release 与 dev 装配均包含 fw-capabilities.json', async () => {
  const buildConfig = JSON.parse(await fs.readFile(path.join(repoRoot, 'fw-app.build.json'), 'utf8'))
  for (const profileId of ['release', 'dev']) {
    const files = buildConfig.profiles?.[profileId]?.files || []
    assert.ok(
      files.some(file => file.from === 'fw-capabilities.json' && file.to === 'fw-capabilities.json'),
      `profiles.${profileId}.files 必须包含 fw-capabilities.json -> fw-capabilities.json`,
    )
    assert.ok(
      files.some(file => file.to === 'everything.exe'),
      `profiles.${profileId}.files 必须保留 everything.exe`,
    )
    assert.ok(
      files.some(file => file.to === 'everything-backend.exe'),
      `profiles.${profileId}.files 必须保留 everything-backend.exe`,
    )
    assert.ok(
      files.some(file => file.to === 'vendor/everything/windows-x64'),
      `profiles.${profileId}.files 必须保留 vendor/everything/windows-x64`,
    )
  }
})

test('旧能力协议已彻底退役，且生产代码不存在面向具体消费方的硬编码', async () => {
  const rustFiles = await collectFiles(
    path.join(repoRoot, 'src-tauri', 'src'),
    filePath => filePath.endsWith('.rs'),
  )
  const goFiles = await collectFiles(
    path.join(repoRoot, 'backend-go'),
    filePath => filePath.endsWith('.go') && !filePath.endsWith('_test.go'),
  )
  const tsFiles = await collectFiles(
    path.join(repoRoot, 'src'),
    filePath =>
      (filePath.endsWith('.ts') || filePath.endsWith('.tsx'))
      && !filePath.endsWith('.test.ts')
      && !filePath.endsWith('.test.tsx')
      && !filePath.includes(`${path.sep}testing${path.sep}`),
  )

  const forbiddenPatterns = [
    { token: 'describeCapabilities', reason: '旧运行时能力枚举动作必须退役' },
    { token: 'invokeCapability', reason: '旧能力代理执行动作必须退役' },
    { token: 'queryCapabilityOptions', reason: '旧能力代理选项动作必须退役' },
    { token: 'publish-search', reason: '旧能力编号 publish-search 必须退役' },
    { token: 'PUBLISH_SEARCH_CAPABILITY_ID', reason: '旧能力常量必须退役' },
    { token: 'DECLARATION_KIND_CAPABILITY', reason: '旧能力声明分类必须退役' },
    { token: 'FW_HOST_CAPABILITY_URL', reason: '旧宿主环境变量必须退役' },
    { token: 'FW_HOST_CAPABILITY_TOKEN', reason: '旧宿主环境变量必须退役' },
    { token: 'optionSource', reason: '旧 optionSource 字段必须退役' },
    { token: 'option_source', reason: '旧 option_source 字段必须退役' },
    { token: 'quick-bar', reason: '提供方生产代码禁止针对具体消费方硬编码适配' },
    { token: 'quick_bar', reason: '提供方生产代码禁止针对具体消费方硬编码适配' },
    { token: 'QuickBar', reason: '提供方生产代码禁止针对具体消费方硬编码适配' },
  ]

  for (const filePath of [...rustFiles, ...goFiles, ...tsFiles]) {
    const raw = await fs.readFile(filePath, 'utf8')
    const content = filePath.endsWith('.rs') ? stripRustUnitTests(raw) : raw
    const rel = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    for (const { token, reason } of forbiddenPatterns) {
      assert.equal(
        content.includes(token),
        false,
        `${rel} 出现禁止残留 "${token}"（${reason}）`,
      )
    }
  }
})

test('控制通道与直连业务服务结构完备且隔离边界清晰', async () => {
  const controlServerSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'control_server.rs'), 'utf8'),
  )
  assert.ok(
    controlServerSource.includes('getServiceConnection'),
    'control_server.rs 必须实现 getServiceConnection 控制动作',
  )
  assert.ok(
    controlServerSource.includes('describeHostShortcuts'),
    'control_server.rs 必须保留 describeHostShortcuts 控制动作',
  )
  assert.equal(
    controlServerSource.includes('PUBLISH_SEARCH_COMMAND'),
    false,
    'control_server.rs 不得保留旧 publish 控制动作',
  )

  const fwWindowSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'fw_window.rs'), 'utf8'),
  )
  assert.equal(
    /"publish"\s*=>/.test(fwWindowSource),
    false,
    'fw_window.rs 的 apply_control_action 不得继续受理旧 publish 控制动作',
  )

  const serviceSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'text_selection_service.rs'), 'utf8'),
  )
  for (const token of [
    'text-selection.actions',
    '1.0.0',
    '/fw-services/text-selection.actions/1.0.0',
    'search-files',
    '/actions',
    '/options',
    '/execute',
    'windowFocused',
    'indexConfigured',
  ]) {
    assert.ok(
      serviceSource.includes(token),
      `text_selection_service.rs 必须包含新版协议核心契约标识: ${token}`,
    )
  }
  assert.equal(
    serviceSource.includes('已在 Everything 中搜索'),
    false,
    'text_selection_service.rs 不得将仅提交关键词或未授权状态误述为“已在 Everything 中搜索”',
  )
  assert.equal(
    /"windowShown"\s*:\s*true/.test(serviceSource),
    false,
    'text_selection_service.rs 不得无条件硬编码 "windowShown": true',
  )

  const mainSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'main.rs'), 'utf8'),
  )
  const invokeBlockMatch = mainSource.match(/generate_handler!\[[\s\S]*?\]/)
  assert.ok(invokeBlockMatch, 'main.rs 必须包含 tauri::generate_handler![...]')
  assert.equal(
    /service_connection|text_selection/.test(invokeBlockMatch[0]),
    false,
    'WebView IPC 命令不得暴露直连业务服务连接信息或令牌',
  )

  const shutdownSource = stripRustUnitTests(
    await fs.readFile(path.join(repoRoot, 'src-tauri', 'src', 'shutdown.rs'), 'utf8'),
  )
  assert.ok(
    shutdownSource.includes('text_selection'),
    'shutdown.rs 必须在退出阶段停止直连业务服务并释放端口',
  )
})

test('对外服务文档存在、纳入索引且严禁反向引用内部管理区', async () => {
  const docsIndex = await fs.readFile(path.join(repoRoot, 'docs', 'README.md'), 'utf8')
  assert.ok(
    docsIndex.includes('text-selection-service.md'),
    'docs/README.md 必须链接 docs/text-selection-service.md',
  )

  const serviceDoc = await fs.readFile(path.join(repoRoot, 'docs', 'text-selection-service.md'), 'utf8')
  for (const required of [
    'text-selection.actions',
    '1.0.0',
    'fw-capabilities.json',
    'search-files',
    'windowShown',
    'windowFocused',
    'indexConfigured',
    '首次索引授权',
  ]) {
    assert.ok(serviceDoc.includes(required), `docs/text-selection-service.md 缺少关键说明: ${required}`)
  }
  for (const forbidden of ['management/', 'note_id=', '开发规范' + '仓库']) {
    assert.equal(
      serviceDoc.includes(forbidden),
      false,
      `对外源码文档严禁反向引用内部路径或私仓: ${forbidden}`,
    )
  }
})
