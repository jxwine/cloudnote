// 执行真实阅读锁 actions 与锁链，传输和界面存储使用可控替身。
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const assert = require('node:assert/strict')
const { transformSync } = require('../node_modules/esbuild')

const deferred = () => {
  let resolve, reject
  const promise = new Promise((ok, no) => { resolve = ok; reject = no })
  return { promise, resolve, reject }
}
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const protection = revision => ({ salt: '00'.repeat(16), hash: '00'.repeat(32), iterations: 210000, revision })
const noteTarget = { kind: 'note', id: 'N' }
const folderTarget = { kind: 'folder', id: 'inner' }
const plain = value => JSON.parse(JSON.stringify(value))

function harness(options = {}) {
  const context = vm.createContext({ console })
  function load(name, imports = {}) {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/src/lib/' + name + '.ts'), 'utf8')
    const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' }).code
    const module = { exports: {} }
    vm.runInContext('(function(require,module,exports){' + code + '\n})', context)(dep => {
      if (!(dep in imports)) throw new Error('Unexpected import: ' + dep)
      return imports[dep]
    }, module, module.exports)
    return module.exports
  }
  const events = [], calls = [], cached = []
  let epoch = 0, pending = false, queued = false
  const marker = revision => options.legacy ? protection(revision) : { revision }
  let state = {
    folders: {
      outer: { id: 'outer', parentId: null, readingLock: marker('outer-r1') },
      inner: { id: 'inner', parentId: 'outer', readingLock: options.legacy ? marker('inner-r1') : null },
    },
    notes: { N: { id: 'N', folderId: null, content: 'body', readingLock: marker('note-r1') } },
    readingPassword: options.legacy ? null : protection('account-r1'),
    readingPasswordSeq: options.legacy ? 0 : 1,
    lockEpoch: 0, lockGrants: {}, activeNoteId: 'N', activeFolderId: null,
    toggleExpand: (id, value) => events.push(['expand', id, value]),
    relock: target => {
      events.push(['relock', target])
      state = { ...state, lockEpoch: state.lockEpoch + 1, lockGrants: {} }
    },
    flushCache: () => {
      events.push(['cache'])
      cached.push(JSON.stringify({ notes: state.notes, folders: state.folders, readingPassword: state.readingPassword }))
    },
    showToast: toast => events.push(['toast', toast.message]),
  }
  const useStore = {
    getState: () => state,
    setState: patch => { state = { ...state, ...patch } },
  }
  const locks = load('readingLock')
  locks.onBeforeLock(() => events.push(['prepare']))
  const session = { token: 'test-token' }
  const emptyBatch = () => ({
    notes: [], folders: [], readingPassword: state.readingPassword, readingPasswordSeq: state.readingPasswordSeq,
  })
  function recordRequest(target, body) {
    events.push(['request'])
    calls.push({ target: plain(target), body: plain(body) })
  }
  const api = {
    setReadingLock: async (target, body) => {
      recordRequest(target, body)
      if (options.request) return options.request(target, body)
      const collection = target.kind === 'note' ? 'notes' : 'folders'
      const entity = state[collection][target.id]
      return { ...emptyBatch(), [collection]: [{ ...entity, readingLock: body.locked ? { revision: 'new-marker' } : null }] }
    },
    setReadingPassword: async body => {
      recordRequest(null, body)
      if (options.request) return options.request(null, body)
      return { ...emptyBatch(), readingPassword: protection('new-verifier'), readingPasswordSeq: state.readingPasswordSeq + 1 }
    },
  }
  const sync = {
    syncNow: async () => { events.push(['sync']); await options.sync?.() },
    hasPending: () => pending,
    hasQueuedOperations: () => queued,
    applyReadingLockBatch: batch => {
      events.push(['applyBatch'])
      const folders = { ...state.folders }, notes = { ...state.notes }
      for (const folder of batch.folders) folders[folder.id] = folder
      for (const note of batch.notes) notes[note.id] = note
      state = { ...state, folders, notes, readingPassword: batch.readingPassword, readingPasswordSeq: batch.readingPasswordSeq }
    },
    queueSave: () => { throw new Error('密码不得进入草稿队列') },
    enqueue: () => { throw new Error('密码不得进入离线队列') },
  }
  const verifyCalls = []
  const actions = load('readingLockActions', {
    './api': { api, session }, './store': { useStore }, './sync': sync,
    './accountStorage': { getAccountEpoch: () => epoch },
    './readingLock': { ...locks, verifyReadingPassword: async (lock, password) => {
      verifyCalls.push({ lock, password })
      return options.verify ? options.verify(lock, password) : true
    } },
  })
  return {
    actions, events, calls, cached, locks, session, verifyCalls,
    state: () => state,
    setState: useStore.setState,
    setPending: value => { pending = value },
    setQueued: value => { queued = value },
    changeAccount: () => ++epoch,
    changeRevision: revision => useStore.setState({ notes: {
      ...state.notes, N: { ...state.notes.N, readingLock: marker(revision) },
    } }),
  }
}

const tests = []
const test = (name, run) => tests.push({ name, run })

for (const [name, interrupt] of [
  ['换账号', h => h.changeAccount()],
  ['切换页面', h => h.setState({ activeNoteId: 'other', lockEpoch: h.state().lockEpoch + 1 })],
  ['重新上锁', h => h.state().relock(noteTarget)],
  ['远端重新设置实体锁', h => h.changeRevision('remote-new')],
  ['远端修改统一密码且实体锁版本不变', h => h.setState({ readingPassword: protection('account-r2') })],
]) test(`异步密码校验期间${name}不得授予权限`, async () => {
  const gate = deferred()
  const h = harness({ verify: () => gate.promise })
  const unlocking = h.actions.unlockReadingLock(noteTarget, 'reading-password')
  const rejected = assert.rejects(unlocking, /页面或密码已发生变化/)
  interrupt(h)
  gate.resolve(true)
  await rejected
  assert.equal(Object.keys(h.state().lockGrants).length, 0)
  assert.equal(h.events.some(([event]) => event === 'expand'), false)
})

test('错误阅读密码不留下授权', async () => {
  const h = harness({ verify: async () => false })
  await assert.rejects(h.actions.unlockReadingLock(noteTarget, 'wrong'), /阅读密码不正确/)
  assert.equal(Object.keys(h.state().lockGrants).length, 0)
})

test('独立锁仅有标记且尚无统一密码校验值时保持锁定，联网同步后可再次解锁', async () => {
  const h = harness()
  h.setState({ readingPassword: null, readingPasswordSeq: 0 })
  await assert.rejects(h.actions.unlockReadingLock(noteTarget, 'valid-password'), /联网同步阅读密码/)
  assert.equal(h.verifyCalls.length, 0)
  assert.deepEqual(plain(h.locks.blockedLock(h.state(), noteTarget)), noteTarget)
  assert.deepEqual(h.state().lockGrants, {})
  h.setState({ readingPassword: protection('synced-password'), readingPasswordSeq: 2 })
  await h.actions.unlockReadingLock(noteTarget, 'valid-password')
  assert.equal(h.verifyCalls[0].lock.revision, 'synced-password')
  assert.equal(h.state().lockGrants['note:N'], 'note-r1')
})

test('上级目录解锁后子目录和笔记仍继承保护，不能另设独立锁', async () => {
  const h = harness()
  h.setState({ notes: { N: { ...h.state().notes.N, folderId: 'inner', readingLock: null } } })
  await h.actions.unlockReadingLock(noteTarget, 'shared-password')
  assert.equal(h.verifyCalls[0].lock.revision, 'account-r1')
  assert.equal(h.state().lockGrants['folder:outer'], 'outer-r1')
  assert.equal(h.locks.blockedLock(h.state(), noteTarget), null)
  for (const target of [folderTarget, noteTarget])
    await assert.rejects(h.actions.changeReadingLock(target, true), /上级目录保护/)
  assert.equal(h.calls.length, 0)
  assert.equal(h.state().notes.N.readingLock, null)
  assert.equal(h.state().folders.inner.readingLock, null)
})

test('密码校验期间远端移动笔记离开原目录，不授予已离开范围的权限', async () => {
  const gate = deferred()
  const h = harness({ verify: () => gate.promise })
  h.setState({ notes: { N: { ...h.state().notes.N, folderId: 'outer' } } })
  const unlocking = h.actions.unlockReadingLock(noteTarget, 'outer-password')
  const rejected = assert.rejects(unlocking, /页面或密码已发生变化/)
  h.setState({ notes: { N: { ...h.state().notes.N, folderId: null } } })
  gate.resolve(true)
  await rejected
  assert.equal(h.state().lockGrants['folder:outer'], undefined)
  assert.equal(Object.keys(h.state().lockGrants).length, 0)
})

test('旧数据仍可用各自的密码逐层解锁，全部祖先和自身通过后才离开密码页', async () => {
  const h = harness({ legacy: true, verify: (lock, password) =>
    ({ 'outer-r1': 'outer-password', 'inner-r1': 'inner-password' })[lock.revision] === password })
  h.setState({ activeNoteId: null, activeFolderId: 'inner' })
  await h.actions.unlockReadingLock(folderTarget, 'outer-password')
  assert.equal(h.state().lockGrants['folder:outer'], 'outer-r1')
  assert.equal(h.state().lockGrants['folder:inner'], undefined)
  assert.equal(h.state().activeFolderId, 'inner')
  assert.equal(h.events.some(([event]) => event === 'expand'), false)
  await h.actions.unlockReadingLock(folderTarget, 'inner-password')
  assert.equal(h.state().lockGrants['folder:inner'], 'inner-r1')
  assert.equal(h.state().activeFolderId, null)
  assert.deepEqual(h.verifyCalls.map(call => call.lock.revision), ['outer-r1', 'inner-r1'])
  assert.deepEqual(h.events, [['expand', 'inner', true]])
})

test('统一改密先结算草稿并等待同步，应用成功回执后缓存校验值', async () => {
  const gate = deferred()
  const h = harness({ sync: () => gate.promise })
  const changing = h.actions.changeReadingPassword('new-reading-password', 'account-password')
  await tick()
  assert.deepEqual(h.events, [['prepare'], ['sync']])
  assert.equal(h.calls.length, 0)
  gate.resolve()
  await changing
  assert.deepEqual(h.events.map(event => event[0]), ['prepare', 'sync', 'request', 'applyBatch', 'cache', 'toast'])
  assert.deepEqual(h.calls[0], {
    target: null,
    body: { password: 'new-reading-password', accountPassword: 'account-password', baseLockRevision: 'account-r1' },
  })
  assert.equal(h.state().readingPassword.revision, 'new-verifier')
  assert.equal(h.state().notes.N.readingLock.revision, 'note-r1')
  assert.ok(h.cached.every(cache => !cache.includes('new-reading-password') && !cache.includes('account-password')))
})

for (const [name, mark] of [
  ['正文待保存', h => h.setPending(true)],
  ['结构操作待发送', h => h.setQueued(true)],
]) test(`${name}时拒绝密码变更`, async () => {
  const h = harness()
  mark(h)
  await assert.rejects(h.actions.changeReadingPassword('new-reading-password', 'account-password'), /还有改动未同步/)
  assert.equal(h.calls.length, 0)
  assert.equal(h.state().notes.N.readingLock.revision, 'note-r1')
})

test('同步期间切换账号不发送密码请求', async () => {
  const gate = deferred()
  const h = harness({ sync: () => gate.promise })
  const changing = h.actions.changeReadingPassword('new-reading-password', 'account-password')
  const rejected = assert.rejects(changing, /账号已切换/)
  h.changeAccount()
  gate.resolve()
  await rejected
  assert.equal(h.calls.length, 0)
})

test('同步期间远端修改实体锁时不发送过期的取消加锁请求', async () => {
  const gate = deferred()
  const h = harness({ sync: () => gate.promise })
  const changing = h.actions.changeReadingLock(noteTarget, false, 'account-password')
  const rejected = assert.rejects(changing, /阅读锁已在其他设备更新/)
  h.changeRevision('remote-new')
  gate.resolve()
  await rejected
  assert.equal(h.calls.length, 0)
})

test('同步期间其他设备改密时不覆盖新密码', async () => {
  const gate = deferred()
  const h = harness({ sync: () => gate.promise })
  const changing = h.actions.changeReadingPassword('new-reading-password', 'account-password')
  const rejected = assert.rejects(changing, /阅读锁已在其他设备更新/)
  h.setState({ readingPassword: protection('remote-new'), readingPasswordSeq: 2 })
  gate.resolve()
  await rejected
  assert.equal(h.calls.length, 0)
  assert.equal(h.state().readingPassword.revision, 'remote-new')
})

test('密码请求在途切换账号后，旧回执不应用、不重锁、不写缓存', async () => {
  const gate = deferred()
  const h = harness({ request: () => gate.promise })
  const changing = h.actions.changeReadingPassword('new-reading-password', 'account-password')
  await tick()
  assert.equal(h.calls.length, 1)
  h.changeAccount()
  h.setState({ notes: { N: { id: 'N', folderId: null, content: 'new account', readingLock: null } }, readingPassword: null })
  gate.resolve({ notes: [], folders: [], readingPassword: protection('old-account-response'), readingPasswordSeq: 9 })
  await changing
  assert.equal(h.state().notes.N.content, 'new account')
  assert.equal(h.state().notes.N.readingLock, null)
  assert.equal(h.state().readingPassword, null)
  assert.equal(h.cached.length, 0)
  assert.deepEqual(h.events.map(event => event[0]), ['prepare', 'sync', 'request'])
})

test('离线密码变更失败保留原锁且不进入草稿或离线队列', async () => {
  const h = harness({ request: async () => { throw new Error('offline') } })
  await assert.rejects(h.actions.changeReadingPassword('new-reading-password', 'account-password'), /offline/)
  assert.equal(h.state().readingPassword.revision, 'account-r1')
  assert.equal(h.state().notes.N.readingLock.revision, 'note-r1')
  assert.equal(h.cached.length, 0)
  assert.deepEqual(h.events.map(event => event[0]), ['prepare', 'sync', 'request'])
})

test('取消目录加锁以锁版本和账号密码提交，回执保留账号阅读密码', async () => {
  const h = harness()
  await h.actions.changeReadingLock({ kind: 'folder', id: 'outer' }, false, 'account-password')
  assert.deepEqual(h.calls[0].body, { locked: false, accountPassword: 'account-password', baseLockRevision: 'outer-r1' })
  assert.equal(h.state().folders.outer.readingLock, null)
  assert.equal(h.state().readingPassword.revision, 'account-r1')
  assert.deepEqual(h.events.map(event => event[0]), ['prepare', 'sync', 'request', 'applyBatch', 'cache', 'toast'])
})

test('首次在设置中配置统一密码使用空版本，随后给笔记加锁只发送标记', async () => {
  const h = harness()
  h.setState({ readingPassword: null, readingPasswordSeq: 0, notes: { N: { ...h.state().notes.N, readingLock: null } } })
  await assert.rejects(h.actions.changeReadingLock(noteTarget, true), /请先在设置中设置统一阅读密码/)
  assert.deepEqual(h.calls, [])
  await h.actions.changeReadingPassword('new-reading-password', 'account-password')
  await h.actions.changeReadingLock(noteTarget, true)
  assert.deepEqual(h.calls[0], { target: null, body: { password: 'new-reading-password', accountPassword: 'account-password', baseLockRevision: null } })
  assert.deepEqual(h.calls[1], { target: noteTarget, body: { locked: true, baseLockRevision: null } })
  assert.deepEqual(h.state().notes.N.readingLock, { revision: 'new-marker' })
})

test('未登录或密码格式无效时不触发同步和网络请求', async () => {
  const h = harness()
  h.session.token = null
  await assert.rejects(h.actions.changeReadingLock(noteTarget, true), /请先登录账号/)
  await assert.rejects(h.actions.changeReadingPassword('new-reading-password', 'account-password'), /请先登录账号/)
  h.session.token = 'test-token'
  for (const password of ['short', 'x'.repeat(129)])
    await assert.rejects(h.actions.changeReadingPassword(password, 'account-password'), /6～128/)
  assert.equal(h.events.length, 0)
  assert.equal(h.calls.length, 0)
})

;(async () => {
  let failed = 0
  for (const { name, run } of tests) {
    try { await run(); console.log('PASS ' + name) }
    catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.stack) }
  }
  console.log(`reading-lock-actions.unit: ${tests.length - failed}/${tests.length} passed`)
  if (failed) process.exitCode = 1
})().catch(error => { console.error(error); process.exitCode = 1 })
