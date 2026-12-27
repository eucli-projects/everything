import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {
  assertAccessPayload,
  assertCorruptAccessError,
  assertHealthPayload,
  assertInvalidPortNormalized,
  assertSetupPayload,
  parseJsonOutput,
} from './run.mjs'

const INSTANCE = 'verify-testdata-1234-demo'
const INSTANCE_NAME = `fast-window-everything-dev-${INSTANCE}`
const SERVICE_NAME = `Everything (${INSTANCE_NAME})`
const DATA_DIR = path.join(os.tmpdir(), 'everything-verify-testdata-unit')

function expectedIdentity(overrides = {}) {
  return {
    channel: 'dev',
    instance: INSTANCE,
    instanceName: INSTANCE_NAME,
    serviceName: SERVICE_NAME,
    dataDir: DATA_DIR,
    ...overrides,
  }
}

function sampleKeys() {
  return [
    { name: 'td-curated-b001-01', key: 'td-ev-key-aaaaaaaa', createdAtMs: 1767312000001 },
    { name: 'td-injected-e2e', key: 'td-ev-key-injected-e2e', createdAtMs: 1767312000000 },
  ]
}

test('parseJsonOutput 解析单行与多行 JSON，空输出与坏 JSON 显式报错', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}\n', '单行输出'), { ok: true })
  assert.deepEqual(parseJsonOutput('{\n  "ok": true\n}\n', '多行输出'), { ok: true })

  assert.throws(() => parseJsonOutput('', '空输出'), /为空/u)
  assert.throws(() => parseJsonOutput('not-json', '坏输出'), /不是合法 JSON/u)
})

test('assertHealthPayload 校验渠道、隔离实例名、服务名与 dataDir', () => {
  const expected = expectedIdentity()
  const summary = assertHealthPayload(
    {
      ok: false,
      channel: 'dev',
      dataDir: DATA_DIR,
      setup: { instanceName: INSTANCE_NAME, serviceName: SERVICE_NAME },
    },
    expected,
  )
  assert.deepEqual(summary, {
    channel: 'dev',
    instanceName: INSTANCE_NAME,
    serviceName: SERVICE_NAME,
    dataDir: DATA_DIR,
    ok: false,
  })

  assert.throws(
    () => assertHealthPayload({ channel: 'release', dataDir: DATA_DIR, setup: {} }, expected),
    /channel 应为 dev/u,
  )
  assert.throws(
    () => assertHealthPayload(
      { channel: 'dev', dataDir: DATA_DIR, setup: { instanceName: 'fast-window-everything-dev' } },
      expected,
    ),
    /隔离实例名应为/u,
  )
  assert.throws(
    () => assertHealthPayload(
      { channel: 'dev', dataDir: DATA_DIR, setup: { instanceName: INSTANCE_NAME, serviceName: SERVICE_NAME } },
      expectedIdentity({ dataDir: path.join(os.tmpdir(), 'another-dir') }),
    ),
    /dataDir 与隔离目录不一致/u,
  )
  assert.throws(() => assertHealthPayload(null, expected), /不是对象/u)
})

test('assertAccessPayload 完整比对密钥集合与监听状态', () => {
  const expected = { accessVersion: 1, keys: sampleKeys() }
  const summary = assertAccessPayload(
    {
      version: 1,
      port: 0,
      listening: false,
      listeningPort: 0,
      keys: [...sampleKeys()].reverse(),
    },
    expected,
  )
  assert.deepEqual(summary, {
    version: 1,
    port: 0,
    listening: false,
    keyCount: 2,
    names: ['td-curated-b001-01', 'td-injected-e2e'],
  })

  assert.throws(
    () => assertAccessPayload({ version: 1, port: 0, listening: true, listeningPort: 1, keys: sampleKeys() }, expected),
    /listening 应为 false/u,
  )
  assert.throws(
    () => assertAccessPayload({ version: 1, port: 18080, listening: false, listeningPort: 0, keys: sampleKeys() }, expected),
    /port 应为 0/u,
  )
  assert.throws(
    () => assertAccessPayload({ version: 1, port: 0, listening: false, listeningPort: 0, keys: [sampleKeys()[0]] }, expected),
    /密钥数量应为 2/u,
  )
  assert.throws(
    () => assertAccessPayload(
      { version: 1, port: 0, listening: false, listeningPort: 0, keys: [sampleKeys()[0], { ...sampleKeys()[1], name: 'other' }] },
      expected,
    ),
    /密钥内容与生成结果不一致/u,
  )
  assert.throws(() => assertAccessPayload(null, expected), /不是对象/u)
})

test('assertSetupPayload 校验隔离服务名且要求未授权默认态', () => {
  const expected = expectedIdentity()
  const summary = assertSetupPayload(
    {
      configured: false,
      state: { instanceName: INSTANCE_NAME, serviceName: SERVICE_NAME, mode: 'global' },
    },
    expected,
  )
  assert.deepEqual(summary, {
    configured: false,
    instanceName: INSTANCE_NAME,
    serviceName: SERVICE_NAME,
    mode: 'global',
  })

  assert.throws(
    () => assertSetupPayload(
      { configured: true, state: { instanceName: INSTANCE_NAME, serviceName: SERVICE_NAME, mode: 'global' } },
      expected,
    ),
    /configured 应为 false/u,
  )
  assert.throws(
    () => assertSetupPayload(
      { configured: false, state: { instanceName: INSTANCE_NAME, serviceName: 'Everything (other)', mode: 'global' } },
      expected,
    ),
    /隔离服务名应为/u,
  )
  assert.throws(() => assertSetupPayload({ configured: false, state: { mode: 'global' } }, expected), /隔离实例名应为/u)
})

test('assertCorruptAccessError 只接受显式读取失败', () => {
  assert.deepEqual(
    assertCorruptAccessError({
      ok: false,
      error: { message: '读取外部访问配置失败：unexpected end of JSON input' },
    }),
    { message: '读取外部访问配置失败：unexpected end of JSON input' },
  )

  assert.throws(() => assertCorruptAccessError({ ok: true, result: {} }), /必须显式返回错误/u)
  assert.throws(() => assertCorruptAccessError({ ok: false, error: {} }), /错误缺少 message/u)
  assert.throws(
    () => assertCorruptAccessError({ ok: false, error: { message: '其他错误' } }),
    /未指向外部访问配置读取失败/u,
  )
})

test('assertInvalidPortNormalized 要求端口回退 0 且不监听', () => {
  assert.deepEqual(
    assertInvalidPortNormalized(
      { version: 1, port: 0, listening: false, listeningPort: 0, keys: [] },
      1,
    ),
    { version: 1, port: 0, listening: false },
  )

  assert.throws(
    () => assertInvalidPortNormalized({ version: 1, port: 70000, listening: false, keys: [] }, 1),
    /归一化为 0/u,
  )
  assert.throws(
    () => assertInvalidPortNormalized({ version: 1, port: 0, listening: true, keys: [] }, 1),
    /listening 应为 false/u,
  )
  assert.throws(
    () => assertInvalidPortNormalized({ version: 1, port: 0, listening: false, keys: [{ key: 'x' }] }, 1),
    /keys 应为空数组/u,
  )
})
