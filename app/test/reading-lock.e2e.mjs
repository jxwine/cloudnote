/** 阅读锁真实 UI 回归；独立数据库、独立无头浏览器，不复用用户浏览器。 */
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { bootEnv, shutdown } from './harness.mjs'
import { until, sleep } from './cdp.mjs'
import * as ui from './app.mjs'

if (!process.argv.includes('--headless')) process.argv.push('--headless')
const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const PASSWORD = 'account123456'
// 明确列出界面期望值，不在测试里复制生产脱敏算法。
const MASKED_TITLES = {
  '私人笔记': '私**记', '个人资料': '个**料', '账号文档': '账**档',
  '重要账号': '重**号', '已删除的私密目录': '已**录', '日记': '日*', '密': '*',
}
let dev, token
const checks = []
const pass = (name) => { checks.push(name); console.log(`PASS: ${name}`) }
const api = async (path, body, method = 'POST') => {
  const response = await fetch(`${ui.SERVER}/api/${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}`, 'x-client-id': 'lock-e2e-other-device' } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const value = await response.json()
  assert.ok(response.ok, `${method} ${path}: ${JSON.stringify(value)}`)
  return value
}
const exists = (selector) => dev.evaluate((s) => !!document.querySelector(s), selector)
const text = (selector) => dev.evaluate((s) => document.querySelector(s)?.textContent || '', selector)
const wait = (selector) => until(() => exists(selector), { what: selector })
const click = (selector) => dev.evaluate((s) => {
  const element = document.querySelector(s)
  if (!element) throw new Error(`找不到 ${s}`)
  element.click()
}, selector)
const clickText = (selector, label) => dev.evaluate((s, label) => {
  const element = [...document.querySelectorAll(s)].find((el) => el.textContent.trim() === label)
  if (!element) throw new Error(`找不到 ${s}: ${label}`)
  element.click()
}, selector, label)
const selectRecentView = (view) => dev.evaluate((value) => {
  const select = document.querySelector('.recent-view select')
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
}, view)
const fill = async (selector, value, index = 0) => {
  await dev.evaluate((s, i) => { const el = document.querySelectorAll(s)[i]; if (!el) throw new Error(s); el.focus(); el.select() }, selector, index)
  await dev.type(value)
}
const openRow = async (title) => {
  await until(() => dev.evaluate((t) => [...document.querySelectorAll('.tree-label')].some((el) => el.textContent === t), title), { what: `树节点 ${title}` })
  await dev.evaluate((t) => [...document.querySelectorAll('.tree-label')].find((el) => el.textContent === t).closest('.tree-row').click(), title)
}
const openTreeMenu = async (title) => {
  await dev.evaluate((t) => {
    const row = [...document.querySelectorAll('.tree-label')].find((el) => el.textContent === t)?.closest('.tree-row')
    if (!row) throw new Error(`找不到 ${t}`)
    row.querySelector('[title="更多"]').click()
  }, title)
  await wait('.menu')
}
const menu = async (title, action) => {
  await openTreeMenu(title)
  await clickText('.menu-item', action)
}
const submit = async (selector) => { await dev.evaluate((s) => document.querySelector(s).requestSubmit(), selector); await sleep(150) }
const unlock = async (password, expectedBody) => {
  await wait('.reading-lock-form')
  await fill('.reading-lock-form input', password)
  await submit('.reading-lock-form')
  if (expectedBody) {
    await until(async () => (await ui.body(dev)).includes(expectedBody), { what: `解锁正文 ${expectedBody}` })
    const original = { PRIVATE_CONTENT: '私人笔记', NESTED_SECRET: '重要账号', RESTORED_SECRET: '恢复的秘密笔记', SHORT_SECRET: '日记' }[expectedBody]
    assert.equal(await dev.evaluate(() => document.querySelector('.note-title')?.value), original, '解锁后编辑器应恢复完整标题')
    if (await exists('.tree')) await assertTreeTitle(original, original)
  }
}
const assertTreeTitle = async (display, original) => {
  const row = await dev.evaluate((name) => {
    const el = [...document.querySelectorAll('.tree-label')].find((el) => el.textContent === name)?.closest('.tree-row')
    return el ? { text: el.querySelector('.tree-label').textContent, title: el.getAttribute('title') } : null
  }, display)
  assert.deepEqual(row, { text: display, title: display }, `树节点文本及悬停 title 应为 ${display}`)
  if (display !== original) assert.ok(!(await ui.sidebar(dev)).includes(original), '未解锁树中不得显示完整标题')
}
const locked = async (name) => {
  assert.ok(MASKED_TITLES[name], `请为 ${name} 指定明确脱敏期望值`)
  await until(async () => (await text('.reading-lock-form h1')) === MASKED_TITLES[name], { what: `脱敏锁页 ${MASKED_TITLES[name]}` })
  assert.equal(await exists('.ProseMirror'), false, '锁页不能挂载正文编辑器')
  assert.ok(!(await text('.reading-lock-pane')).includes(name), '未解锁页面不得显示完整名称')
  const exposedTooltips = await dev.evaluate((original) => [...document.querySelectorAll('[title]')].filter((el) => el.getAttribute('title').includes(original)).map((el) => el.getAttribute('title')), name)
  assert.deepEqual(exposedTooltips, [], '悬停 title 属性不得泄露锁定名称')
}
const fillDialogField = (index, value) => fill('.reading-lock-dialog input', value, index)
const dialogFill = async (values) => {
  await wait('.reading-lock-dialog')
  for (let i = 0; i < values.length; i++) await fillDialogField(i, values[i])
  await submit('.reading-lock-dialog')
}
const dialogDone = () => until(async () => !(await exists('.reading-lock-dialog')), { what: '密码弹框关闭' })
const assertSetupPrompt = async () => {
  await wait('.reading-lock-dialog')
  const prompt = await dev.evaluate(() => {
    const dialog = document.querySelector('.reading-lock-dialog')
    return {
      message: dialog.innerText.includes('请先设置阅读密码！'),
      buttons: [...dialog.querySelectorAll('button')].map((el) => ({ label: el.innerText.trim(), disabled: el.disabled })),
      inputs: dialog.querySelectorAll('input').length,
      settings: !!document.querySelector('.settings'),
    }
  })
  assert.deepEqual(prompt, {
    message: true, buttons: [{ label: '取消', disabled: false }, { label: '前往设置', disabled: false }], inputs: 0, settings: false,
  }, '首次加锁应先让用户选择取消或前往设置')
}
const editPasswordFromSettings = async (action) => {
  await wait('.settings')
  assert.equal(await text('.settings-nav-item.is-active'), '账号')
  await clickText('.settings-row button', action)
  await wait('.reading-lock-dialog')
}
const closeSettings = () => click('.settings [title="关闭"]')
const usePhone = async () => {
  await dev.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await dev.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await dev.send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }] })
  await dev.reload()
  await ui.waitReady(dev)
  await wait('.m-home')
}
const setColorScheme = async (theme) => {
  await dev.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
  await until(() => dev.evaluate((expected) => document.documentElement.dataset.theme === expected, theme), { what: `应用${theme}主题` })
}
const assertFieldError = async (index, message) => {
  const result = await dev.evaluate((i) => {
    const form = document.querySelector('.reading-lock-dialog')
    const input = form.querySelectorAll('input')[i]
    const ids = (input.getAttribute('aria-describedby') || '').split(/\s+/)
    const error = ids.map((id) => document.getElementById(id)).find((el) => el?.matches('.reading-lock-field-error'))
    if (!error || !form.contains(error)) return null
    // 让浏览器把主题色和提示文字色都解析成同一种计算值。
    const probe = document.createElement('span')
    probe.hidden = true
    probe.style.color = 'var(--danger)'
    form.append(probe)
    const danger = getComputedStyle(probe).color
    probe.remove()
    const rect = error.getBoundingClientRect()
    return {
      noValidate: form.noValidate, invalid: input.getAttribute('aria-invalid'), id: error.id, text: error.textContent,
      color: getComputedStyle(error).color, danger, token: getComputedStyle(form).getPropertyValue('--danger').trim(),
      visible: error.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rect.width > 0 && rect.height > 0 &&
        rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
    }
  }, index)
  assert.ok(result, '输入框应通过 aria-describedby 关联本表单内的字段错误')
  assert.equal(result.noValidate, true, '表单应由应用显示验证错误')
  assert.equal(result.invalid, 'true')
  assert.match(result.text, message)
  assert.ok(result.token, '提示应有主题错误色')
  assert.equal(result.color, result.danger)
  assert.equal(result.visible, true, '字段错误应在当前视口内可见')
  return result
}
const assertFieldCorrected = async (index, errorId) => {
  const cleared = await dev.evaluate((i, id) => {
    const input = document.querySelector('.reading-lock-dialog').querySelectorAll('input')[i]
    const error = document.getElementById(id)
    const ids = (input.getAttribute('aria-describedby') || '').split(/\s+/)
    return input.getAttribute('aria-invalid') !== 'true' && !ids.includes(id) &&
      (!error?.textContent.trim() || !error.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
  }, index, errorId)
  assert.equal(cleared, true, '修正输入后应清除错误文本、状态和描述关联')
}
const shot = async (name) => {
  mkdirSync(join(root, 'tasks'), { recursive: true })
  const { data } = await dev.send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(root, `tasks/${name}.png`), Buffer.from(data, 'base64'))
}

try {
  const env = await bootEnv({ tmpDir: join(tmpdir(), `cloudnote-reading-lock-${process.pid}`), browsers: 1 })
  await env.register('reading-lock@test.local', PASSWORD, '阅读锁测试')
  token = (await api('auth/login', { email: 'reading-lock@test.local', password: PASSWORD })).token
  await api('notes', { title: '公开笔记', content: '<p>PUBLIC_CONTENT</p>' })
  const secret = await api('notes', { title: '私人笔记', content: '<h1>隐私标题</h1><p>PRIVATE_CONTENT</p>', excerpt: 'PRIVATE_CONTENT' })
  const outer = await api('folders', { name: '个人资料' })
  const inner = await api('folders', { name: '账号文档', parentId: outer.id })
  const nested = await api('notes', { title: '重要账号', folderId: inner.id, content: '<p>NESTED_SECRET</p>', excerpt: 'NESTED_SECRET' })
  const checkUnlocked = async () => {
    const snapshot = await api('sync/pull?since=0', undefined, 'GET')
    assert.equal(snapshot.notes.find((note) => note.id === secret.id).readingLock, null)
    assert.equal(snapshot.folders.find((folder) => folder.id === outer.id).readingLock, null)
    return snapshot.readingPassword
  }
  dev = await env.device('A')
  await ui.login(dev, 'reading-lock@test.local', PASSWORD)
  await ui.waitReady(dev)
  await usePhone()
  await click('.m-top [aria-label="目录"]')
  await wait('.m-sheet-more')
  await click('.m-sheet-more')
  await clickText('.menu-item', '加锁')
  await assertSetupPrompt()
  await clickText('.reading-lock-dialog button', '取消')
  await dialogDone()
  assert.equal(await exists('.m-sheet'), true, '取消后应保留手机目录面板')
  assert.equal(await exists('.settings'), false)
  assert.equal(await checkUnlocked(), null)
  pass('手机目录首次加锁显示设置提示，取消后保留目录面板和原有锁状态')
  await dev.send('Emulation.clearDeviceMetricsOverride')
  await dev.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await dev.send('Emulation.setEmulatedMedia', { features: [] })
  await dev.reload()
  await ui.waitReady(dev)
  await openRow('私人笔记')
  await until(async () => (await ui.body(dev)).includes('PRIVATE_CONTENT'), { what: '初始正文' })
  await menu('私人笔记', '加锁')
  await assertSetupPrompt()
  await clickText('.reading-lock-dialog button', '取消')
  await dialogDone()
  assert.equal(await exists('.settings'), false)
  assert.ok((await ui.body(dev)).includes('PRIVATE_CONTENT'), '取消后应保留当前笔记正文')
  assert.equal(await checkUnlocked(), null)
  pass('桌面笔记首次加锁显示双按钮提示，取消后仍可阅读当前笔记')
  await menu('个人资料', '加锁')
  await assertSetupPrompt()
  await clickText('.reading-lock-dialog button', '前往设置')
  await wait('.settings')
  assert.equal(await exists('.reading-lock-dialog'), false)
  assert.equal(await text('.settings-nav-item.is-active'), '账号')
  assert.ok((await text('.settings-panel')).includes('设置阅读密码'))
  assert.equal(await checkUnlocked(), null)
  await closeSettings()
  assert.ok((await ui.body(dev)).includes('PRIVATE_CONTENT'))
  pass('桌面目录选择前往设置后进入账号页，关闭设置仍回到原笔记，目录和笔记均保持未加锁')
  await menu('私人笔记', '加锁')
  await assertSetupPrompt()
  await clickText('.reading-lock-dialog button', '前往设置')
  await editPasswordFromSettings('设置阅读密码')
  await setColorScheme('light')
  await fillDialogField(1, 'private123')
  await fillDialogField(2, 'private123')
  await submit('.reading-lock-dialog')
  const missingAccount = await assertFieldError(0, /账号.*密码|登录密码/)
  await setColorScheme('dark')
  const darkError = await assertFieldError(0, /账号.*密码|登录密码/)
  assert.notEqual(missingAccount.color, darkError.color, '深浅主题应使用各自的提示色')
  await setColorScheme('light')
  await fillDialogField(0, PASSWORD)
  await assertFieldCorrected(0, missingAccount.id)
  await dialogFill([PASSWORD, 'short', 'short'])
  const shortPassword = await assertFieldError(1, /6.*128/)
  await fillDialogField(1, 'private123')
  await assertFieldCorrected(1, shortPassword.id)
  await dialogFill([PASSWORD, 'private123', 'different123'])
  const mismatch = await assertFieldError(2, /不一致|相同/)
  await fillDialogField(2, 'private123')
  await assertFieldCorrected(2, mismatch.id)
  pass('账号密码必填、阅读密码长度及确认错误逐项显示，提示随深浅主题变色，修正后自动清除')
  await submit('.reading-lock-dialog')
  await dialogDone()
  await closeSettings()
  assert.ok(await checkUnlocked(), '设置好全局密码后仍应手动选择要加锁的项目')
  pass('首次保存账号阅读密码后，笔记和目录均保持未加锁')
  await menu('私人笔记', '加锁')
  await locked('私人笔记')
  await assertTreeTitle('私**记', '私人笔记')
  pass('桌面菜单一键加锁后立即隐藏正文，树标题及悬停提示脱敏')
  await unlock('wrong123')
  await until(async () => (await text('.reading-lock-error')).includes('不正确'), { what: '错误密码反馈' })
  await locked('私人笔记')
  await unlock('private123', 'PRIVATE_CONTENT')
  pass('错误密码拒绝，正确密码解锁')
  await openRow('个人资料')
  await openRow('账号文档')
  await openRow('重要账号')
  await menu('重要账号', '加锁')
  await locked('重要账号')
  await menu('个人资料', '加锁')
  await dialogFill([])
  await dialogDone()
  await locked('个人资料')
  assert.equal((await api('sync/pull?since=0', undefined, 'GET')).notes.find((n) => n.id === nested.id).readingLock, null)
  pass('包含已锁笔记的上级目录加锁后立即接管阅读保护，并清除孙级笔记的独立锁')
  await click('.workspace-home')
  await wait('.recent-note')
  let lockedDate
  for (const scope of ['all', 'folders']) {
    for (const layout of ['cards', 'details', 'titles']) {
      await selectRecentView(`${scope}-${layout}`)
      await wait(`.recent-items--${layout}`)
      const home = await dev.evaluate((maskedTitle) => {
        const pane = document.querySelector('.recent-pane')
        const rows = [...pane.querySelectorAll('.recent-note')]
        const row = rows.find((item) => item.querySelector('.recent-item-title').textContent.trim() === maskedTitle)
        const meta = row?.querySelector('.recent-item-meta')
        return {
          markup: pane.outerHTML,
          count: rows.length,
          hasCardLock: !!row?.querySelector('.recent-item-lock-preview svg'),
          hasRowLock: !!meta?.querySelector('.recent-item-lock:first-child svg'),
          excerpt: row?.querySelector('.recent-item-excerpt')?.textContent ?? null,
          date: meta?.querySelector('.recent-item-lock + span')?.textContent ?? null,
          size: meta?.querySelector('.recent-item-size')?.textContent ?? null,
        }
      }, MASKED_TITLES['私人笔记'])
      assert.ok(home.markup.includes('公开笔记') && home.markup.includes('私**记'))
      assert.equal(home.count, 2, '上级目录被锁定时不应显示内部笔记或其元数据')
      for (const privateValue of ['私人笔记', '隐私标题', 'PRIVATE_CONTENT', '重要账号', '重**号', 'NESTED_SECRET', '个人资料']) {
        assert.ok(!home.markup.includes(privateValue), '最近笔记不能泄露锁定笔记与父目录')
      }
      assert.equal(home.hasCardLock, layout === 'cards')
      assert.equal(home.hasRowLock, layout !== 'cards')
      assert.equal(home.excerpt, layout === 'details' ? '内容已锁定' : null)
      if (layout !== 'cards') {
        assert.match(home.date, /^\d{4}\.\d{2}\.\d{2}$/)
        lockedDate ??= home.date
        assert.equal(home.date, lockedDate)
        assert.equal(home.size, `${Buffer.byteLength(secret.content)} B`)
      }
    }
  }
  await clickText('.recent-note .recent-item-title', '私**记')
  await locked('私人笔记')
  await unlock('private123', 'PRIVATE_CONTENT')
  await click('.workspace-home')
  await wait('.recent-pane')
  pass('最近笔记六种显示组合均脱敏，卡片与列表展示锁定状态，点击后可解锁')
  await selectRecentView('folders-cards')
  await wait('.recent-items--cards .recent-folder')
  const lockedFolderMenu = await dev.evaluate(() => {
    const folder = document.querySelector('.recent-folder')
    folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  }).then(async () => {
    await wait('.menu')
    return dev.evaluate(() => Object.fromEntries([...document.querySelectorAll('.menu-item')].map((item) => [item.textContent, item.disabled])))
  })
  for (const label of ['立即上锁', '重命名', '在此新建笔记', '新建子目录', '导出这个目录', '删除目录']) assert.equal(lockedFolderMenu[label], true)
  assert.equal(lockedFolderMenu['取消加锁'], false)
  assert.equal(lockedFolderMenu['重设阅读密码'], undefined)
  await dev.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  await clickText('.recent-folder .recent-item-title', '个**料')
  await locked('个人资料')
  await unlock('private123')
  await until(async () => (await text('#recent-title')) === '个人资料', { what: '最近页目录解锁后浏览' })
  assert.ok((await text('.recent-pane')).includes('账号文档'))
  assert.ok(!(await text('.recent-pane')).includes('NESTED_SECRET'))
  await click('.workspace-home')
  pass('最近笔记隐藏锁定目录的内部笔记，目录模式沿用脱敏与解锁')
  await openRow('公开笔记')
  await openRow('私**记')
  await locked('私人笔记')
  pass('切换到其他笔记后自动重新锁定')
  await clickText('.reading-lock-links button', '取消加锁')
  assert.equal(await dev.evaluate(() => document.querySelectorAll('.reading-lock-dialog input').length), 1)
  await dialogFill(['bad-account-password'])
  await until(async () => !!(await text('.reading-lock-dialog .reading-lock-error')), { what: '账号密码拒绝' })
  await dialogFill([PASSWORD])
  await dialogDone()
  await until(async () => (await ui.body(dev)).includes('PRIVATE_CONTENT'), { what: '取消密码后正文' })
  pass('取消笔记加锁必须验证账号密码，错误账号密码不能取消')
  await menu('私人笔记', '加锁')
  await locked('私人笔记')
  await clickText('.reading-lock-links button', '忘记密码')
  await editPasswordFromSettings('修改阅读密码')
  assert.equal(await dev.evaluate(() => document.querySelectorAll('.reading-lock-dialog input').length), 3)
  await dialogFill(['bad-account-password', 'reset123', 'reset123'])
  await until(async () => !!(await text('.reading-lock-dialog .reading-lock-error')), { what: '重设账号密码拒绝' })
  await dialogFill([PASSWORD, 'reset123', 'reset123'])
  await dialogDone()
  await closeSettings()
  await locked('私人笔记')
  await unlock('private123')
  await until(async () => (await text('.reading-lock-error')).includes('不正确'), { what: '旧密码失效' })
  await unlock('reset123', 'PRIVATE_CONTENT')
  pass('忘记密码验证账号后重设，旧密码失效且新密码可用')
  await openRow('公开笔记')
  await openRow('私**记')
  await dev.offline(true)
  await unlock('reset123', 'PRIVATE_CONTENT')
  await dev.offline(false)
  await ui.waitReady(dev)
  pass('已同步阅读锁支持离线验证解锁')
  const current = await api('sync/pull?since=0', undefined, 'GET')
  await api('reading-password', { password: 'remote123', accountPassword: PASSWORD, baseLockRevision: current.readingPassword.revision }, 'PUT')
  await locked('私人笔记')
  await unlock('reset123')
  await until(async () => (await text('.reading-lock-error')).includes('不正确'), { what: '同步旧密码失效' })
  await unlock('remote123', 'PRIVATE_CONTENT')
  pass('另一设备接口改锁通过实时同步使当前授权立即失效')
  const otherTab = await dev.send('Target.createTarget', { url: 'about:blank', background: false })
  try {
    await dev.send('Target.activateTarget', { targetId: otherTab.targetId })
    await locked('私人笔记')
  } finally {
    await dev.send('Target.closeTarget', { targetId: otherTab.targetId })
    await dev.send('Page.bringToFront', {})
  }
  await unlock('remote123', 'PRIVATE_CONTENT')
  pass('浏览器实际切换标签触发失焦后重新锁定，返回可再次解锁')
  await openRow('个**料')
  await locked('个人资料')
  assert.ok(!(await ui.sidebar(dev)).includes('账号文档'), '未解锁父目录不能展示子目录')
  await assertTreeTitle('个**料', '个人资料')
  await shot('reading-lock-desktop')
  await setColorScheme('dark')
  await shot('reading-lock-dark')
  await setColorScheme('light')
  await unlock('remote123')
  await assertTreeTitle('个人资料', '个人资料')
  await assertTreeTitle('账号文档', '账号文档')
  if (!(await ui.sidebar(dev)).includes('重要账号')) await openRow('账号文档')
  await openRow('重要账号')
  await until(async () => (await ui.body(dev)).includes('NESTED_SECRET'), { what: '目录内笔记直接可读' })
  for (const title of ['重要账号', '账号文档']) {
    await openTreeMenu(title)
    const menuItems = await dev.evaluate(() => Object.fromEntries([...document.querySelectorAll('.menu-item')].map((item) => [item.textContent, item.disabled])))
    assert.equal(menuItems['已由上级目录加锁'], true)
    assert.equal(menuItems['加锁'], undefined)
    await dev.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  }
  pass('统一密码解锁目录后，后代内容可直接阅读，笔记与子目录均禁止重复加锁')
  await openRow('公开笔记')
  assert.ok(!(await ui.sidebar(dev)).includes('重要账号'), '离开范围后锁目录必须收起')
  await openRow('个**料')
  await locked('个人资料')
  pass('离开多层保护范围后所有子级自动隐藏并重新锁定')
  await menu('个**料', '取消加锁')
  await dialogFill([PASSWORD])
  await dialogDone()
  if (!(await ui.sidebar(dev)).includes('账号文档')) await openRow('个人资料')
  if (!(await ui.sidebar(dev)).includes('重要账号')) await openRow('账号文档')
  await openRow('重要账号')
  await until(async () => (await ui.body(dev)).includes('NESTED_SECRET'), { what: '取消目录锁后旧笔记锁不会恢复' })
  pass('取消目录加锁后，原先加锁过的笔记也能直接打开')
  await menu('个人资料', '加锁')
  await dialogFill([])
  await dialogDone()
  await openRow('私**记')
  await unlock('remote123', 'PRIVATE_CONTENT')
  await menu('私人笔记', '删除笔记')
  await until(async () => !(await ui.sidebar(dev)).includes('私人笔记'), { what: '删除受保护笔记' })
  await ui.waitSynced(dev)
  await dev.reload()
  await ui.waitReady(dev)
  await click('.sidebar-tabs [title^="回收站"]')
  await until(async () => (await text('.is-trash')).includes('受密码保护的笔记'), { what: '回收站锁定占位' })
  const trashText = await text('.is-trash')
  assert.ok(!trashText.includes('私人笔记') && !trashText.includes('PRIVATE_CONTENT'), '回收站锁定项不能泄露标题或摘要')
  assert.ok(!trashText.includes('放回去') && !trashText.includes('彻底删除'), '锁定项必须先解锁才能管理')
  await clickText('.trash-actions button', '解锁后管理')
  await wait('[aria-label="解锁回收站笔记"]')
  await unlock('remote123')
  await until(async () => !(await exists('[aria-label="解锁回收站笔记"]')), { what: '回收站解锁弹框关闭' })
  assert.ok((await text('.is-trash')).includes('私人笔记'))
  await clickText('.trash-actions button', '放回去')
  await until(async () => !(await exists('.is-trash')), { what: '恢复受保护笔记' })
  pass('带锁笔记删除并刷新后只显占位，输入阅读密码后可恢复')
  await click('.sidebar-tabs .panel-tab:first-child')
  await openRow('私**记')
  if (await exists('.reading-lock-form')) await unlock('remote123', 'PRIVATE_CONTENT')
  await menu('私人笔记', '删除笔记')
  await ui.waitSynced(dev)
  await dev.reload()
  await ui.waitReady(dev)
  await click('.sidebar-tabs [title^="回收站"]')
  await clickText('.trash-actions button', '解锁后管理')
  await wait('[aria-label="解锁回收站笔记"]')
  await clickText('.reading-lock-links button', '忘记密码')
  await editPasswordFromSettings('修改阅读密码')
  await dialogFill([PASSWORD, 'trashreset123', 'trashreset123'])
  await dialogDone()
  await closeSettings()
  await wait('[aria-label="解锁回收站笔记"] .reading-lock-form')
  await unlock('trashreset123')
  await until(async () => !(await exists('[aria-label="解锁回收站笔记"]')), { what: '重设后解锁回收站笔记' })
  await clickText('.trash-actions button', '放回去')
  await until(async () => !(await exists('.is-trash')), { what: '重设后恢复受保护笔记' })
  pass('回收站解锁弹框支持忘记密码、账号验证重设及恢复')
  await click('.sidebar-tabs .panel-tab:first-child')
  await usePhone()
  assert.ok(!(await text('.m-home')).includes('NESTED_SECRET'))
  assert.ok(!(await text('.m-home')).includes('PRIVATE_CONTENT'))
  assert.ok(!(await text('.m-home')).includes('私人笔记'), '手机锁定卡片不能显示完整标题')
  assert.ok((await text('.m-home')).includes('私**记'), '手机锁定卡片必须显示明确脱敏标题')
  await click('.m-top [aria-label="目录"]')
  await wait('.m-sheet')
  assert.ok(!(await text('.m-sheet')).includes('账号文档'))
  assert.ok(!(await text('.m-sheet')).includes('个人资料'), '手机目录面板不得暴露完整锁定目录名')
  assert.ok((await text('.m-sheet')).includes('个**料'))
  await dev.evaluate(() => [...document.querySelectorAll('.m-sheet-main')].find((el) => el.querySelector('.m-sheet-label')?.textContent === '个**料').click())
  await locked('个人资料')
  assert.equal((await text('.m-title')).trim(), '个**料', '手机目录页顶部标题必须脱敏')
  const geometry = await dev.evaluate(() => {
    const r = document.querySelector('.reading-lock-form').getBoundingClientRect()
    return { width: innerWidth, overflow: document.documentElement.scrollWidth, left: r.left, right: r.right }
  })
  assert.ok(geometry.left >= 0 && geometry.right <= geometry.width && geometry.overflow <= geometry.width, JSON.stringify(geometry))
  await shot('reading-lock-mobile')
  await unlock('trashreset123')
  await until(async () => !(await exists('.reading-lock-form')), { what: '手机目录解锁' })
  assert.equal((await text('.m-title')).trim(), '个人资料', '手机目录解锁后恢复完整标题')
  await click('.m-top [aria-label="返回"]')
  await click('.m-top [aria-label="目录"]')
  await dev.evaluate(() => [...document.querySelectorAll('.m-sheet-main')].find((el) => el.querySelector('.m-sheet-label')?.textContent === '个**料').click())
  await locked('个人资料')
  pass('390px 手机目录入口、锁定摘要保护、无横向溢出、返回后重锁')
  await click('.m-top [aria-label="返回"]')
  await click('.m-top [aria-label="设置"]')
  await clickText('.settings-nav-item', '账号')
  await editPasswordFromSettings('修改阅读密码')
  await dialogFill([PASSWORD, 'mobile123', 'different123'])
  const mobileMismatch = await assertFieldError(2, /不一致|相同/)
  await fillDialogField(2, 'mobile123')
  await assertFieldCorrected(2, mobileMismatch.id)
  pass('390px 手机修改阅读密码时，确认错误在视口内显示并可直接修正')
  await submit('.reading-lock-dialog')
  await dialogDone()
  await closeSettings()
  pass('手机设置页可以修改全账号的阅读密码')
  const archivedFolder = await api('folders', { name: '已删除的私密目录' })
  await api(`folders/${archivedFolder.id}/reading-lock`, { locked: true, baseLockRevision: null }, 'PUT')
  const restoredNote = await api('notes', { title: '恢复的秘密笔记', folderId: archivedFolder.id, content: '<p>RESTORED_SECRET</p>', excerpt: 'RESTORED_SECRET' })
  await api(`folders/${archivedFolder.id}`, undefined, 'DELETE')
  const deletedNote = (await api('sync/pull?since=0', undefined, 'GET')).notes.find((n) => n.id === restoredNote.id)
  await api(`notes/${restoredNote.id}`, { deleted: false, baseVersion: deletedNote.version }, 'PATCH')
  await until(async () => (await text('.m-home')).includes('受密码保护的笔记'), { what: '已删除祖先目录下恢复笔记的匿名入口' })
  assert.ok(!(await text('.m-home')).includes('恢复的秘密笔记') && !(await text('.m-home')).includes('RESTORED_SECRET'), '匿名入口不能暴露标题或摘要')
  await dev.evaluate(() => [...document.querySelectorAll('.m-card')].find((el) => el.textContent.includes('受密码保护的笔记')).click())
  await locked('已删除的私密目录')
  await unlock('mobile123', 'RESTORED_SECRET')
  await click('.m-top [aria-label="返回"]')
  await wait('.m-home')
  assert.ok((await text('.m-home')).includes('受密码保护的笔记'))
  assert.ok(!(await text('.m-home')).includes('恢复的秘密笔记'))
  pass('已删除祖先目录中的单独恢复笔记保留匿名入口，验证目录密码可读且返回重锁')
  console.log(JSON.stringify({ passed: checks.length, checks, screenshots: ['tasks/reading-lock-desktop.png', 'tasks/reading-lock-dark.png', 'tasks/reading-lock-mobile.png'] }, null, 2))
} catch (error) {
  if (dev) {
    console.error('页面状态：', await dev.evaluate(() => document.body.innerText).catch(() => '不可读'))
    await shot('reading-lock-failure').catch(() => {})
  }
  throw error
} finally {
  dev?.close()
  await shutdown()
}
