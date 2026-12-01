import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { mkdtempSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'

const directory = mkdtempSync(join(tmpdir(), 'cloudnote-reading-lock-'))
process.env.CLOUDNOTE_DB = join(directory, 'test.sqlite')
process.env.CLOUDNOTE_SECRET = 'reading-lock-test-only-secret'
// 先建立不含阅读锁的新旧交界数据库，验证真实 ALTER TABLE 迁移保留原有数据。
const legacy = new DatabaseSync(process.env.CLOUDNOTE_DB)
legacy.exec(`
  CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE notes (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, folder_id TEXT,
    title TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', excerpt TEXT NOT NULL DEFAULT '',
    sort_order REAL NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0, conflict_of TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE folders (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT,
    sort_order REAL NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO notes (id,user_id,title,content,seq,created_at,updated_at)
    VALUES ('legacy-note','legacy-user','已有笔记','旧正文',1,1,1);
  INSERT INTO folders (id,user_id,name,seq,created_at,updated_at)
    VALUES ('legacy-folder','legacy-user','已有目录',2,1,1);
`)
legacy.close()
const { default: routes } = await import('../src/routes.js')
const { db } = await import('../src/db.js')
const { join: joinHub } = await import('../src/hub.js')
const app = Fastify()
await app.register(routes)
await app.ready()
after(async () => {
  await app.close()
  db.close()
  for (const file of readdirSync(directory)) unlinkSync(join(directory, file))
  rmdirSync(directory)
})

const accountPassword = 'account-password-123'
async function request(method, url, token, payload) {
  const res = await app.inject({ method, url, headers: token ? {
    authorization: `Bearer ${token}`, 'x-client-id': 'origin',
  } : {}, ...(payload === undefined ? {} : { payload }) })
  return { status: res.statusCode, data: res.json(), headers: res.headers }
}

async function ok(method, url, token, payload) {
  const response = await request(method, url, token, payload)
  assert.equal(response.status, 200, JSON.stringify(response.data))
  return response.data
}

async function register(name) {
  return ok('POST', '/api/auth/register', null, { email: `${name}@test.local`, password: accountPassword })
}

const passwordURL = '/api/reading-password'
const passwordBody = (password = '统一阅读密码-123', baseLockRevision = null) =>
  ({ password, accountPassword, baseLockRevision })
const pull = (token, since = 0) => ok('GET', `/api/sync/pull?since=${since}`, token)
const newFolder = (token, parentId = null) => ok('POST', '/api/folders', token, { name: '目录', parentId })
const newNote = (token, folderId = null) =>
  ok('POST', '/api/notes', token, { title: '私密笔记', content: '原正文', folderId })
const lockURL = (entity) => `/api/${'folderId' in entity ? 'notes' : 'folders'}/${entity.id}/reading-lock`
const lock = (token, entity) => ok('PUT', lockURL(entity), token, { locked: true, baseLockRevision: null })
const remove = (token, entity) => ok('PUT', lockURL(entity), token, {
  locked: false, baseLockRevision: entity.readingLock.revision, accountPassword,
})
const find = (entities, entity) => {
  const hit = entities.find((e) => e.id === entity.id)
  assert.ok(hit, `响应中应包含 ${entity.id}`)
  return hit
}

function listen(t, userId, device) {
  const events = []
  const leave = joinHub(userId, device, { id: `${device}-session` }, '', {
    readyState: 1, send: (raw) => events.push(JSON.parse(raw)),
  })
  t.after(leave)
  return events
}

function checkMarker(marker) {
  assert.deepEqual(Object.keys(marker), ['revision'])
  assert.match(marker.revision, /^[0-9a-f-]{36}$/i)
}

function derive(password, salt) {
  return pbkdf2Sync(password, Buffer.from(salt, 'hex'), 210000, 32, 'sha256').toString('hex')
}

test('升级无锁旧库保留原数据，账号初始没有统一密码', async () => {
  const { token } = await register('schema')
  const initial = await pull(token)
  assert.equal(initial.readingPassword, null)
  assert.equal(initial.readingPasswordSeq, 0)
  const oldNote = db.prepare('SELECT content, reading_lock FROM notes WHERE id=?').get('legacy-note')
  assert.equal(oldNote.content, '旧正文')
  assert.equal(oldNote.reading_lock, null)
  assert.equal(db.prepare('SELECT reading_lock FROM folders WHERE id=?').get('legacy-folder').reading_lock, null)
})

test('设置统一密码校验登录身份、账号密码、参数及实体归属', async () => {
  const { token } = await register('permissions')
  const outsider = await register('outsider')
  const note = await newNote(token)
  const folder = await newFolder(token)
  const set = { locked: true, baseLockRevision: null }
  assert.equal((await request('PUT', passwordURL, null, passwordBody())).status, 401)
  assert.equal((await request('PUT', lockURL(note), null, set)).status, 401)
  assert.equal((await request('PUT', lockURL(note), token, set)).status, 409)
  for (const body of [
    {}, { password: 'secret-123', accountPassword },
    passwordBody(null), passwordBody('short'), passwordBody('x'.repeat(129)), passwordBody(123456),
    passwordBody('secret-123', ''),
  ]) assert.equal((await request('PUT', passwordURL, token, body)).status, 400)
  assert.equal((await request('PUT', passwordURL, token, { ...passwordBody(), accountPassword: 'wrong' })).status, 403)
  assert.equal((await pull(token)).readingPassword, null)
  await ok('PUT', passwordURL, outsider.token, passwordBody())
  for (const entity of [note, folder]) {
    assert.equal((await request('PUT', lockURL(entity), outsider.token, set)).status, 404)
    assert.equal((await request('PUT', lockURL(entity), token, passwordBody())).status, 400)
  }
  assert.equal((await pull(token)).readingPassword, null)
})

test('普通写入拒绝设置锁及密码；必须通过专用接口更改', async () => {
  const { token } = await register('fields')
  const note = await newNote(token)
  const folder = await newFolder(token)
  for (const [collection, entity] of [['notes', note], ['folders', folder]]) {
    for (const field of ['readingLock', 'reading_lock', 'password', 'accountPassword', 'baseLockRevision', 'locked', 'readingPassword']) {
      const body = { [field]: null }
      assert.equal((await request('POST', `/api/${collection}`, token, body)).status, 400, field)
      assert.equal((await request('PATCH', `/api/${collection}/${entity.id}`, token, body)).status, 400, field)
    }
  }
})

test('改密在两个设备间同步，可离线验证；并发改密只提交一个版本', async (t) => {
  const { token, user } = await register('rotation')
  const peer = listen(t, user.id, 'peer')
  const origin = listen(t, user.id, 'origin')
  const setup = await ok('PUT', passwordURL, token, passwordBody())
  const original = setup.readingPassword
  assert.match(original.salt, /^[0-9a-f]{32}$/)
  assert.equal(original.iterations, 210000)
  assert.equal(original.hash, derive(passwordBody().password, original.salt))
  assert.ok(setup.readingPasswordSeq > 0)
  assert.deepEqual(peer.at(-1), { type: 'reading-lock:changed', ...setup })
  assert.equal(origin.length, 0)

  const note = await newNote(token)
  const entry = find((await lock(token, note)).notes, note)
  checkMarker(entry.readingLock)
  assert.equal(entry.version, note.version + 1)
  assert.ok(entry.seq > note.seq)
  const before = await pull(token)
  assert.equal(before.readingPasswordSeq, setup.readingPasswordSeq)
  const attempts = ['new-secret-1', 'new-secret-2']
  const results = await Promise.all(attempts.map((password) =>
    request('PUT', passwordURL, token, passwordBody(password, original.revision))))
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
  const winner = results.findIndex((r) => r.status === 200)
  const changed = results[winner].data
  assert.notEqual(changed.readingPassword.revision, original.revision)
  assert.notEqual(changed.readingPassword.salt, original.salt)
  assert.equal(changed.readingPassword.hash, derive(attempts[winner], changed.readingPassword.salt))
  assert.notEqual(changed.readingPassword.hash, derive(passwordBody().password, changed.readingPassword.salt))
  assert.ok(changed.readingPasswordSeq > before.seq)
  assert.deepEqual(peer.at(-1), { type: 'reading-lock:changed', ...changed })
  const rejected = await request('PUT', passwordURL, token, {
    ...passwordBody('denied-new-password', changed.readingPassword.revision), accountPassword: 'wrong',
  })
  assert.equal(rejected.status, 403)
  const delta = await pull(token, before.seq)
  assert.deepEqual(delta.readingPassword, changed.readingPassword)
  assert.equal(delta.readingPasswordSeq, changed.readingPasswordSeq)
  assert.ok(delta.seq >= delta.readingPasswordSeq)
  assert.deepEqual(find((await pull(token)).notes, note).readingLock, entry.readingLock)
})

test('先锁子项再锁上级会清除后代独立锁，先锁目录后不能单锁后代', async (t) => {
  const { token, user } = await register('hierarchy')
  await ok('PUT', passwordURL, token, passwordBody())
  const parent = await newFolder(token)
  const nested = await newFolder(token, parent.id)
  const childFolder = await newFolder(token, nested.id)
  const note = await newNote(token, nested.id)
  const trashed = await newNote(token, childFolder.id)
  const separate = await newNote(token)
  await lock(token, trashed)
  await ok('DELETE', `/api/notes/${trashed.id}`, token)
  const childBatch = await lock(token, childFolder)
  assert.equal(find(childBatch.notes, trashed).readingLock, null)
  assert.equal(find(childBatch.notes, trashed).deleted, true)
  await lock(token, note)
  const unrelated = find((await lock(token, separate)).notes, separate)
  const before = await pull(token)
  const peer = listen(t, user.id, 'peer')
  const batch = await lock(token, parent)
  const protectedFolder = find(batch.folders, parent)
  checkMarker(protectedFolder.readingLock)
  assert.equal(find(batch.folders, childFolder).readingLock, null)
  assert.equal(find(batch.notes, note).readingLock, null)
  assert.deepEqual(peer, [{ type: 'reading-lock:changed', ...batch }])
  const delta = await pull(token, before.seq)
  assert.deepEqual(find(delta.notes, note), find(batch.notes, note))
  assert.deepEqual(find(delta.folders, childFolder), find(batch.folders, childFolder))
  assert.deepEqual(find(delta.folders, parent), protectedFolder)
  for (const item of [note, childFolder, await newNote(token, nested.id)]) {
    const denied = await request('PUT', lockURL(item), token, { locked: true, baseLockRevision: null })
    assert.equal(denied.status, 409)
  }
  const bad = await request('PUT', lockURL(parent), token, {
    locked: false, baseLockRevision: protectedFolder.readingLock.revision, accountPassword: 'wrong',
  })
  assert.equal(bad.status, 403)
  assert.deepEqual(find((await pull(token)).folders, parent).readingLock, protectedFolder.readingLock)
  assert.equal(find((await remove(token, protectedFolder)).folders, parent).readingLock, null)
  const expired = await request('PUT', lockURL(parent), token, {
    locked: false, baseLockRevision: protectedFolder.readingLock.revision, accountPassword,
  })
  assert.equal(expired.status, 409)
  const after = await pull(token)
  assert.equal(find(after.notes, note).readingLock, null)
  assert.equal(find(after.notes, trashed).readingLock, null)
  assert.equal(find(after.folders, childFolder).readingLock, null)
  assert.deepEqual(find(after.notes, separate).readingLock, unrelated.readingLock)
})

test('笔记及目录树移入带锁目录时清理独立锁，移出后不再继承', async (t) => {
  const { token, user } = await register('moves')
  await ok('PUT', passwordURL, token, passwordBody())
  const destination = await newFolder(token)
  const deepDestination = await newFolder(token, destination.id)
  await lock(token, destination)
  const standalone = await newNote(token)
  await lock(token, standalone)
  const movedNote = await ok('PATCH', `/api/notes/${standalone.id}`, token, { folderId: deepDestination.id })
  assert.equal(movedNote.readingLock, null)
  assert.equal(movedNote.folderId, deepDestination.id)
  const lockedFolder = await newFolder(token)
  await lock(token, lockedFolder)
  const movedLocked = await ok('PATCH', `/api/folders/${lockedFolder.id}`, token, { parentId: deepDestination.id })
  assert.equal(movedLocked.readingLock, null)

  const moving = await newFolder(token)
  const nested = await newFolder(token, moving.id)
  const note = await newNote(token, nested.id)
  await lock(token, note)
  const origin = listen(t, user.id, 'origin')
  const before = await pull(token)
  const moved = await ok('PATCH', `/api/folders/${moving.id}`, token, { parentId: deepDestination.id })
  assert.equal(moved.parentId, deepDestination.id)
  const delta = await pull(token, before.seq)
  assert.equal(find(delta.notes, note).readingLock, null)
  assert.deepEqual(find(moved.readingLockChanges.notes, note), find(delta.notes, note))
  assert.ok(origin.some((event) => event.notes?.some((n) => n.id === note.id && n.readingLock === null) ||
    (event.note?.id === note.id && event.note.readingLock === null)), '发起设备也应收到子笔记锁变更')
  await ok('PATCH', `/api/folders/${moving.id}`, token, { parentId: null })
  const state = await pull(token)
  assert.equal(find(state.notes, note).readingLock, null)
  checkMarker(find(state.folders, destination).readingLock)
  checkMarker(find((await lock(token, note)).notes, note).readingLock)
})

test('正文冲突、历史恢复及软删除保留当前锁，冲突副本沿用来源的保护范围', async () => {
  const { token } = await register('restore')
  const outsider = await register('copyoutsider')
  await ok('PUT', passwordURL, token, passwordBody())
  const folder = await newFolder(token)
  const note = await newNote(token, folder.id)
  const locked = find((await lock(token, note)).notes, note)
  const url = `/api/notes/${note.id}`
  const stale = await request('PATCH', url, token, { baseVersion: note.version, content: '迟到的正文' })
  assert.equal(stale.status, 409)
  assert.deepEqual(stale.data.note.readingLock, locked.readingLock)
  const saved = await ok('PATCH', url, token, { baseVersion: locked.version, content: '新正文' })
  assert.deepEqual(saved.readingLock, locked.readingLock)
  const { revisions } = await ok('GET', `${url}/revisions`, token)
  const restored = await ok('POST', `/api/revisions/${revisions[0].id}/restore`, token, {})
  assert.equal(restored.content, note.content)
  assert.deepEqual(restored.readingLock, locked.readingLock)
  const deleted = await ok('DELETE', url, token)
  assert.deepEqual(deleted.readingLock, locked.readingLock)
  assert.deepEqual((await ok('PATCH', url, token, { deleted: false })).readingLock, locked.readingLock)
  const copy = await ok('POST', '/api/notes', token, { conflictOf: note.id, folderId: null, content: '草稿' })
  assert.equal(copy.folderId, folder.id)
  checkMarker(copy.readingLock)
  assert.equal((await request('POST', '/api/notes', outsider.token, { conflictOf: note.id })).status, 404)
  const parentBatch = await lock(token, folder)
  assert.equal(find(parentBatch.notes, copy).readingLock, null)
  const inherited = await ok('POST', '/api/notes', token, { conflictOf: note.id, folderId: null })
  assert.equal(inherited.readingLock, null)
  assert.equal(inherited.folderId, folder.id)
})

test('首次设置统一密码时迁移旧锁；旧独立密码在成功迁移前继续生效', async (t) => {
  const { token, user } = await register('legacy')
  const folder = await newFolder(token)
  const nested = await newFolder(token, folder.id)
  const note = await newNote(token, nested.id)
  const separate = await newNote(token)
  function seedLegacy(table, id, password) {
    const salt = randomBytes(16).toString('hex')
    const lock = { salt, hash: derive(password, salt), iterations: 210000, revision: randomUUID() }
    db.prepare(`UPDATE ${table} SET reading_lock=? WHERE id=?`).run(JSON.stringify(lock), id)
    return lock
  }
  const oldFolder = seedLegacy('folders', folder.id, 'old-folder')
  seedLegacy('folders', nested.id, 'old-child')
  const oldNote = seedLegacy('notes', note.id, 'old-note')
  const oldSeparate = seedLegacy('notes', separate.id, 'old-other')
  await ok('DELETE', `/api/notes/${note.id}`, token)
  await request('PUT', passwordURL, token, { ...passwordBody(), accountPassword: 'wrong' })
  const before = await pull(token)
  assert.equal(before.readingPassword, null)
  assert.deepEqual(find(before.folders, folder).readingLock, oldFolder)
  assert.deepEqual(find(before.notes, note).readingLock, oldNote)
  assert.deepEqual(find(before.notes, separate).readingLock, oldSeparate)
  const peer = listen(t, user.id, 'peer')
  const result = await ok('PUT', passwordURL, token, passwordBody())
  assert.deepEqual(peer, [{ type: 'reading-lock:changed', ...result }])
  for (const state of [result, await pull(token, before.seq)]) {
    assert.deepEqual(state.readingPassword, result.readingPassword)
    checkMarker(find(state.folders, folder).readingLock)
    checkMarker(find(state.notes, separate).readingLock)
    assert.equal(find(state.folders, nested).readingLock, null)
    assert.equal(find(state.notes, note).readingLock, null)
    assert.equal(find(state.notes, note).deleted, true)
    assert.equal(find(state.notes, note).content, note.content)
    assert.ok(!JSON.stringify(state).includes(oldSeparate.hash))
  }
})

test('并发锁定父目录和子笔记，最终只保留父目录独立锁', async () => {
  const { token } = await register('hierarchyrace')
  await ok('PUT', passwordURL, token, passwordBody())
  const folder = await newFolder(token)
  const note = await newNote(token, folder.id)
  const payload = { locked: true, baseLockRevision: null }
  const [child, parent] = await Promise.all([note, folder].map((entity) => request('PUT', lockURL(entity), token, payload)))
  assert.ok([200, 409].includes(child.status))
  assert.equal(parent.status, 200)
  const state = await pull(token)
  checkMarker(find(state.folders, folder).readingLock)
  assert.equal(find(state.notes, note).readingLock, null)
})

test('连续错误账号密码触发 429，现有登录继续有效', async () => {
  const { token } = await register('rate-limit')
  const body = { ...passwordBody(), accountPassword: 'wrong' }
  for (let i = 0; i < 5; i++) assert.equal((await request('PUT', passwordURL, token, body)).status, 403)
  const limited = await request('PUT', passwordURL, token, body)
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers['retry-after']) > 0)
  assert.equal((await request('GET', '/api/me', token)).status, 200)
})
