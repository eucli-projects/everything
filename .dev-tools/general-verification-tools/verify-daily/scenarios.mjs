import assert from 'node:assert/strict'
import {
  evaluate,
  KEY_MAP,
  pressKey,
  reload,
  waitForCondition,
} from '../../common/localinst/index.mjs'

const alpha = Array.from({ length: 47 }, (_, i) => `fwalpha-${String(i).padStart(3, '0')}.txt`)

async function waitForReady(conn, description, predicateExpr, timeoutMs = 5500) {
  const result = await waitForCondition(
    description,
    async () => {
      const state = await evaluate(
        conn,
        `(() => {
          const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map(el => (el.textContent || '').trim()).filter(Boolean)
          if (alerts.length > 0) return { alerts }
          const matched = Boolean(${predicateExpr})
          return matched ? { ok: true } : null
        })()`,
      )
      return state
    },
    { timeoutMs, intervalMs: 100 },
  )
  assert.deepEqual(result.alerts || [], [], '页面返回错误')
}

async function clickButton(conn, name) {
  const ok = await evaluate(
    conn,
    `(() => {
      const buttons = Array.from(document.querySelectorAll('button'))
      const target = buttons.find(btn => (btn.getAttribute('aria-label') || '').trim() === ${JSON.stringify(name)} || (btn.textContent || '').trim() === ${JSON.stringify(name)})
      if (!target || target.disabled) return false
      target.focus()
      target.click()
      return true
    })()`,
  )
  assert.ok(ok, `未找到可点击按钮：${name}`)
}

async function clickTab(conn, name) {
  const ok = await evaluate(
    conn,
    `(() => {
      const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
      const target = tabs.find(el => (el.textContent || '').trim() === ${JSON.stringify(name)})
      if (!target) return false
      target.click()
      return true
    })()`,
  )
  assert.ok(ok, `未找到标签页：${name}`)
}

async function fillSearchInput(conn, value) {
  const ok = await evaluate(
    conn,
    `(() => {
      const input = Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索' && !el.disabled)
      if (!input) return false
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      if (setter) setter.call(input, ${JSON.stringify(value)})
      else input.value = ${JSON.stringify(value)}
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`,
  )
  assert.ok(ok, '搜索输入框不可用')
}

async function pressKeyWithModifiers(conn, keyName, modifiers = 0) {
  const spec = KEY_MAP[keyName] ?? { key: keyName, code: keyName, windowsVirtualKeyCode: 0 }
  await conn.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    modifiers,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
  })
  await conn.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    modifiers,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
  })
}

async function openPageSize(conn) {
  await waitForReady(
    conn,
    '搜索输入框就绪',
    `Array.from(document.querySelectorAll('input')).some(el => el.getAttribute('aria-label') === 'Everything 搜索' && !el.disabled)`,
  )
  await clickButton(conn, '设置')
  await clickTab(conn, '搜索')
  await waitForReady(conn, '每页滑块就绪', `Boolean(document.querySelector('[role="slider"]'))`)
}

async function verifyResults(conn, record) {
  async function checkPage(offset) {
    const end = Math.min(offset + 20, alpha.length)
    const range = `${offset + 1}–${end} · 共 47 项`
    await waitForReady(
      conn,
      `页码 ${range}`,
      `Array.from(document.querySelectorAll('*')).some(el => el.children.length === 0 && (el.textContent || '').trim() === ${JSON.stringify(range)})`,
    )
    const state = await evaluate(
      conn,
      `(() => {
        const names = Array.from(document.querySelectorAll('.everything-result-name')).map(el => el.textContent || '')
        const btnDisabled = (name) => {
          const btn = Array.from(document.querySelectorAll('button')).find(b => (b.getAttribute('aria-label') || '').trim() === name || (b.textContent || '').trim() === name)
          return btn ? Boolean(btn.disabled) : null
        }
        return { names, prevDisabled: btnDisabled('上一页'), nextDisabled: btnDisabled('下一页') }
      })()`,
    )
    assert.deepEqual(state.names, alpha.slice(offset, end), `${range}：文件漏项、重复或错序`)
    assert.equal(state.prevDisabled, offset === 0, `${range}：上一页边界`)
    assert.equal(state.nextDisabled, end === alpha.length, `${range}：下一页边界`)
  }

  async function checkSingle(name) {
    await waitForReady(
      conn,
      `结果 ${name}`,
      `Array.from(document.querySelectorAll('.everything-result-name')).some(el => (el.textContent || '').trim() === ${JSON.stringify(name)})`,
    )
    const state = await evaluate(
      conn,
      `({
        count: (document.querySelector('.everything-results-count')?.textContent || ''),
        names: Array.from(document.querySelectorAll('.everything-result-name')).map(el => el.textContent || ''),
      })`,
    )
    assert.equal(state.count, '共 1 项', `${name} 的匹配总数`)
    assert.deepEqual(state.names, [name], '搜索结果应只保留当前匹配')
  }

  await fillSearchInput(conn, 'fwalpha-')
  await checkPage(0)
  await clickButton(conn, '下一页')
  await checkPage(20)
  await evaluate(conn, `Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索')?.focus()`)
  await pressKeyWithModifiers(conn, 'PageDown', 1)
  await checkPage(40)
  record('输入即搜：47 项分为 20/20/7，按钮和快捷键翻页无重复、边界正确')

  await evaluate(conn, `Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索')?.focus()`)
  await pressKey(conn, 'Enter')
  await checkPage(0)
  record('回车重新搜索并回到首页')

  await evaluate(
    conn,
    `(() => {
      const input = Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索')
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    })()`,
  )
  await fillSearchInput(conn, '中')
  assert.equal(
    await evaluate(conn, `document.querySelector('.everything-results-count')?.textContent || ''`),
    '',
    '输入法组合期间不应进入搜索状态',
  )
  await fillSearchInput(conn, '中文')
  await evaluate(
    conn,
    `(() => {
      const input = Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索')
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
    })()`,
  )
  await checkSingle('north-中文💚,test.txt')
  record('中文输入法组合结束后唯一命中含表情和逗号的文件名')

  await fillSearchInput(conn, alpha[0])
  await fillSearchInput(conn, alpha[46])
  await checkSingle(alpha[46])
  await clickButton(conn, '清空搜索内容')
  const cleared = await evaluate(
    conn,
    `({
      value: Array.from(document.querySelectorAll('input')).find(el => el.getAttribute('aria-label') === 'Everything 搜索')?.value ?? '',
      names: document.querySelectorAll('.everything-result-name').length,
      count: document.querySelector('.everything-results-count')?.textContent || '',
    })`,
  )
  assert.equal(cleared.value, '', '清空后搜索框仍有内容')
  assert.equal(cleared.names, 0, '清空后仍有搜索结果')
  assert.equal(cleared.count, '', '清空与零匹配应有不同状态')

  await fillSearchInput(conn, 'fwalpha- !fwalpha-')
  await pressKey(conn, 'Enter')
  await waitForReady(
    conn,
    '零匹配提示',
    `Array.from(document.querySelectorAll('*')).some(el => el.children.length === 0 && /^没有结果。/.test((el.textContent || '').trim()))`,
  )
  assert.equal(
    await evaluate(conn, `document.querySelector('.everything-results-count')?.textContent || ''`),
    '共 0 项',
    '互斥查询应返回零匹配',
  )
  assert.equal(
    await evaluate(conn, `document.querySelectorAll('.everything-result-name').length`),
    0,
    '空结果不应残留旧条目',
  )
  record('连续输入以末次为准，清空和零匹配状态正确')
}

async function setPanelCheckbox(conn, labelText, desired) {
  const ok = await evaluate(
    conn,
    `(() => {
      const panel = document.querySelector('article[aria-label="索引与内存"]')
      if (!panel) return false
      const boxes = Array.from(panel.querySelectorAll('input[type="checkbox"]'))
      const target = boxes.find(box => {
        const label = box.closest('label')
        return label && (label.textContent || '').trim() === ${JSON.stringify(labelText)}
      })
      if (!target || target.disabled) return false
      if (target.checked !== ${JSON.stringify(desired)}) target.click()
      return target.checked === ${JSON.stringify(desired)}
    })()`,
  )
  assert.ok(ok, `切换复选框失败：${labelText} -> ${desired}`)
}

async function readPanelCheckbox(conn, labelText) {
  return evaluate(
    conn,
    `(() => {
      const panel = document.querySelector('article[aria-label="索引与内存"]')
      if (!panel) return null
      const boxes = Array.from(panel.querySelectorAll('input[type="checkbox"]'))
      const target = boxes.find(box => {
        const label = box.closest('label')
        return label && (label.textContent || '').trim() === ${JSON.stringify(labelText)}
      })
      if (!target) return null
      return { checked: Boolean(target.checked), disabled: Boolean(target.disabled) }
    })()`,
  )
}

async function verifyIndexDraft(conn, rpc, record) {
  await clickButton(conn, '设置')
  await waitForReady(conn, '索引与内存面板', `Boolean(document.querySelector('article[aria-label="索引与内存"]'))`)
  const rules = { node_modules: '4 条', '.git': '4 条', target: '6 条' }
  for (const name of Object.keys(rules)) await setPanelCheckbox(conn, name, true)

  const preState = await evaluate(
    conn,
    `(() => {
      const panel = document.querySelector('article[aria-label="索引与内存"]')
      const rebuildBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '应用并重建索引')
      return {
        rebuildEnabled: Boolean(rebuildBtn && !rebuildBtn.disabled),
        summaryCount: panel ? panel.querySelectorAll('.everything-resource-summary').length : -1,
      }
    })()`,
  )
  assert.ok(preState.rebuildEnabled, '排除范围变化应提示重建')
  assert.equal(preState.summaryCount, 0, '未点击不应显示统计结果')
  assert.equal(rpc.stats.length, 0, '仅编辑草稿不应发起统计')

  await clickButton(conn, '统计资源')
  await waitForReady(
    conn,
    '资源统计摘要',
    `Boolean(document.querySelector('article[aria-label="索引与内存"] .everything-resource-summary'))`,
  )
  assert.ok(rpc.searchObserved, '没有观察到页面实际发出的搜索请求')
  assert.equal(rpc.stats.length, 1, '点击一次应只发送一条统计请求')
  assert.deepEqual([...rpc.stats[0]].sort(), Object.keys(rules).sort(), '统计未使用当前勾选项')

  const summaryInfo = await evaluate(
    conn,
    `(() => {
      const summary = document.querySelector('article[aria-label="索引与内存"] .everything-resource-summary')
      const rows = Array.from(summary.querySelectorAll('li')).map(item => Array.from(item.children, cell => cell.textContent))
      return { rows, text: summary.innerText }
    })()`,
  )
  assert.deepEqual(Object.fromEntries(summaryInfo.rows), rules, '各预设应包含目录自身及其子孙')
  assert.match(summaryInfo.text, /去重后匹配 12 条/, '交叠预设不能直接相加')
  record('按需统计排除规则：独立 4、4、6 条，去重后 12 条')

  await setPanelCheckbox(conn, '文件大小快速排序', true)
  await setPanelCheckbox(conn, '索引文件大小', false)
  const sortState = await readPanelCheckbox(conn, '文件大小快速排序')
  assert.ok(sortState.disabled, '关闭大小索引后应禁用大小快速排序')
  assert.equal(sortState.checked, false, '禁用的快速排序应同步取消')
  assert.equal(
    await evaluate(conn, `document.querySelectorAll('article[aria-label="索引与内存"] .everything-resource-summary').length`),
    0,
    '修改草稿应清除过期统计',
  )

  await clickButton(conn, '撤销修改')
  const sizeAfter = await readPanelCheckbox(conn, '索引文件大小')
  const sortAfter = await readPanelCheckbox(conn, '文件大小快速排序')
  assert.ok(sizeAfter.checked && !sortAfter.disabled, '撤销应恢复元数据和排序可用性')
  for (const name of Object.keys(rules)) {
    const box = await readPanelCheckbox(conn, name)
    assert.equal(box.checked, false, `撤销未清除 ${name}`)
  }
  const undoDisabled = await evaluate(
    conn,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '撤销修改')?.disabled)`,
  )
  assert.ok(undoDisabled, '撤销后不应残留未保存修改')
  record('关闭大小索引联动禁用排序，撤销恢复草稿并丢弃旧统计')
}

export async function verifySearchPage(conn, rpc, record) {
  await openPageSize(conn)
  const initialVal = await evaluate(conn, `document.querySelector('[role="slider"]')?.getAttribute('aria-valuenow')`)
  assert.equal(initialVal, '120', '初始每页应为 120 项')
  await evaluate(conn, `document.querySelector('[role="slider"]')?.focus()`)
  await pressKey(conn, 'Home')
  const updatedVal = await evaluate(conn, `document.querySelector('[role="slider"]')?.getAttribute('aria-valuenow')`)
  assert.equal(updatedVal, '20', 'Home 应切换到每页 20 项')

  rpc.searchObserved = false
  rpc.stats.length = 0

  await reload(conn, { ignoreCache: false })
  await openPageSize(conn)
  const restoredVal = await evaluate(conn, `document.querySelector('[role="slider"]')?.getAttribute('aria-valuenow')`)
  assert.equal(restoredVal, '20', '刷新后每页设置未持久化')
  await clickButton(conn, '返回主页')
  record('设置每页 120 → 20，刷新后仍为 20')

  await verifyResults(conn, record)
  await verifyIndexDraft(conn, rpc, record)
}
