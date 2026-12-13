import assert from 'node:assert/strict'

const alpha = Array.from({ length: 47 }, (_, i) => `fwalpha-${String(i).padStart(3, '0')}.txt`)
const button = (page, name) => page.getByRole('button', { name, exact: true })

async function ready(page, target) {
  const alert = page.getByRole('alert')
  await target.or(alert).first().waitFor()
  assert.deepEqual(await alert.allTextContents(), [], '页面返回错误')
}

async function openPageSize(page, input) {
  await ready(page, input)
  await button(page, '设置').click()
  await page.getByRole('tab', { name: '搜索', exact: true }).click()
  return page.getByRole('slider')
}

async function verifyResults(page, input, record) {
  const names = page.locator('.everything-result-name')
  const count = page.locator('.everything-results-count')
  const previous = button(page, '上一页')
  const next = button(page, '下一页')
  async function checkPage(offset) {
    const end = Math.min(offset + 20, alpha.length)
    const range = `${offset + 1}–${end} · 共 47 项`
    await ready(page, page.getByText(range, { exact: true }))
    assert.deepEqual(await names.allTextContents(), alpha.slice(offset, end), `${range}：文件漏项、重复或错序`)
    assert.equal(await previous.isDisabled(), offset === 0, `${range}：上一页边界`)
    assert.equal(await next.isDisabled(), end === alpha.length, `${range}：下一页边界`)
  }
  async function checkSingle(name) {
    await ready(page, page.getByText(name, { exact: true }))
    assert.equal(await count.textContent(), '共 1 项', `${name} 的匹配总数`)
    assert.deepEqual(await names.allTextContents(), [name], '搜索结果应只保留当前匹配')
  }

  await input.fill('fwalpha-')
  await checkPage(0)
  await next.click()
  await checkPage(20)
  await input.press('Alt+PageDown')
  await checkPage(40)
  record('输入即搜：47 项分为 20/20/7，按钮和快捷键翻页无重复、边界正确')

  // 末页不改关键词再提交，只有回车触发的查询才会回到首页。
  await input.press('Enter')
  await checkPage(0)
  record('回车重新搜索并回到首页')

  await input.dispatchEvent('compositionstart')
  await input.fill('中')
  assert.equal(await count.textContent(), '', '输入法组合期间不应进入搜索状态')
  await input.fill('中文')
  await input.dispatchEvent('compositionend', { data: '中文' })
  await checkSingle('north-中文💚,test.txt')
  record('中文输入法组合结束后唯一命中含表情和逗号的文件名')

  await input.fill(alpha[0])
  await input.fill(alpha[46])
  await checkSingle(alpha[46])
  await button(page, '清空搜索内容').click()
  assert.equal(await input.inputValue(), '', '清空后搜索框仍有内容')
  assert.equal(await names.count(), 0, '清空后仍有搜索结果')
  assert.equal(await count.textContent(), '', '清空与零匹配应有不同状态')
  await input.fill('fwalpha- !fwalpha-')
  await input.press('Enter')
  await ready(page, page.getByText(/^没有结果。/))
  assert.equal(await count.textContent(), '共 0 项', '互斥查询应返回零匹配')
  assert.equal(await names.count(), 0, '空结果不应残留旧条目')
  record('连续输入以末次为准，清空和零匹配状态正确')
}

async function verifyIndexDraft(page, rpc, record) {
  await button(page, '设置').click()
  const panel = page.getByRole('article', { name: '索引与内存' })
  const checkbox = name => panel.getByRole('checkbox', { name, exact: true })
  const summary = panel.locator('.everything-resource-summary')
  const rules = { node_modules: '4 条', '.git': '4 条', target: '6 条' }
  for (const name of Object.keys(rules)) await checkbox(name).check()
  assert.ok(await button(page, '应用并重建索引').isEnabled(), '排除范围变化应提示重建')
  assert.equal(await summary.count(), 0, '未点击不应显示统计结果')
  assert.equal(rpc.stats.length, 0, '仅编辑草稿不应发起统计')
  await button(page, '统计资源').click()
  await ready(page, summary)
  assert.ok(rpc.searchObserved, '没有观察到页面实际发出的搜索请求')
  assert.equal(rpc.stats.length, 1, '点击一次应只发送一条统计请求')
  assert.deepEqual([...rpc.stats[0]].sort(), Object.keys(rules).sort(), '统计未使用当前勾选项')
  const rows = await summary.getByRole('listitem').evaluateAll(items =>
    items.map(item => Array.from(item.children, cell => cell.textContent)))
  assert.deepEqual(Object.fromEntries(rows), rules, '各预设应包含目录自身及其子孙')
  assert.match(await summary.innerText(), /去重后匹配 12 条/, '交叠预设不能直接相加')
  record('按需统计排除规则：独立 4、4、6 条，去重后 12 条')

  const size = checkbox('索引文件大小')
  const sort = checkbox('文件大小快速排序')
  await sort.check()
  await size.uncheck()
  assert.ok(await sort.isDisabled(), '关闭大小索引后应禁用大小快速排序')
  assert.equal(await sort.isChecked(), false, '禁用的快速排序应同步取消')
  assert.equal(await summary.count(), 0, '修改草稿应清除过期统计')
  await button(page, '撤销修改').click()
  assert.ok(await size.isChecked() && await sort.isEnabled(), '撤销应恢复元数据和排序可用性')
  for (const name of Object.keys(rules)) assert.equal(await checkbox(name).isChecked(), false, `撤销未清除 ${name}`)
  assert.ok(await button(page, '撤销修改').isDisabled(), '撤销后不应残留未保存修改')
  record('关闭大小索引联动禁用排序，撤销恢复草稿并丢弃旧统计')
}

export async function verifySearchPage(page, record) {
  const input = page.getByRole('textbox', { name: 'Everything 搜索', disabled: false })
  const slider = await openPageSize(page, input)
  assert.equal(await slider.getAttribute('aria-valuenow'), '120', '初始每页应为 120 项')
  await slider.press('Home')
  assert.equal(await slider.getAttribute('aria-valuenow'), '20', 'Home 应切换到每页 20 项')

  // 在刷新前订阅新连接，只观察页面实际发出的统计请求，不接管传输。
  const rpc = { searchObserved: false, stats: [] }
  const sockets = new Set()
  function sent({ payload }) {
    if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.includes('everything.')) return
    const frame = JSON.parse(payload)
    if (frame.type !== 'request') return
    if (frame.method === 'everything.search') rpc.searchObserved = true
    if (frame.method === 'everything.index.stats') rpc.stats.push(frame.params.excludedFolders)
  }
  function observe(socket) {
    sockets.add(socket)
    socket.on('framesent', sent)
  }
  page.on('websocket', observe)
  try {
    await page.reload({ waitUntil: 'domcontentloaded' })
    const restored = await openPageSize(page, input)
    assert.equal(await restored.getAttribute('aria-valuenow'), '20', '刷新后每页设置未持久化')
    await button(page, '返回主页').click()
    record('设置每页 120 → 20，刷新后仍为 20')
    await verifyResults(page, input, record)
    await verifyIndexDraft(page, rpc, record)
  } finally {
    page.off('websocket', observe)
    for (const socket of sockets) socket.off('framesent', sent)
  }
}
