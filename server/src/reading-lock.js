import { pbkdf2, randomBytes, randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { httpError, verifyAccountPassword } from './auth.js'
import { db, nextSeq } from './db.js'
import { allow, bump } from './guard.js'

const derive = promisify(pbkdf2)
export const READING_LOCK_ITERATIONS = 210000

export const parseReadingLock = (raw) => raw ? JSON.parse(raw) : null

export function rejectReadingLockFields(body) {
  if (body && ['readingLock', 'reading_lock', 'locked', 'readingPassword', 'readingPasswordSeq', 'password', 'accountPassword', 'baseLockRevision']
    .some((key) => Object.hasOwn(body, key)))
    throw httpError(400, '请使用专用阅读密码接口修改密码')
}

export function validateReadingLockInput(body, settingPassword = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Object.hasOwn(body, 'baseLockRevision'))
    throw httpError(400, '缺少锁版本')
  const allowed = [settingPassword ? 'password' : 'locked', 'baseLockRevision', 'accountPassword']
  if (Object.keys(body).some(key => !allowed.includes(key))) throw httpError(400, '阅读锁参数不正确')
  if (settingPassword && (typeof body.password !== 'string' ||
      body.password.length < 6 || body.password.length > 128))
    throw httpError(400, '阅读密码需要 6–128 个字符')
  if (!settingPassword && typeof body.locked !== 'boolean') throw httpError(400, '请选择是否加锁')
  if (body.baseLockRevision !== null && (typeof body.baseLockRevision !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.baseLockRevision)))
    throw httpError(400, '锁版本格式不正确')
  if (body.accountPassword !== undefined && (typeof body.accountPassword !== 'string' ||
      body.accountPassword.length > 1024))
    throw httpError(400, '账号密码格式不正确')
}

export async function createReadingPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const hash = await derive(password, Buffer.from(salt, 'hex'), READING_LOCK_ITERATIONS, 32, 'sha256')
  return { salt, hash: hash.toString('hex'), iterations: READING_LOCK_ITERATIONS, revision: randomUUID() }
}

/** 每个账号最多 30 次/分钟；账号密码连续试错最多 5 次/5 分钟。 */
export function readingLockLimiter(req, reply, done) {
  const key = `reading-lock:${req.user.id}`
  const gate = allow(`reading-lock-failed:${req.user.id}`, 5, 300_000)
  const requestGate = gate.ok ? allow(key, 30, 60_000) : gate
  if (!requestGate.ok) return reply.code(429).header('retry-after', requestGate.retryAfter)
    .send({ error: `尝试过于频繁，请 ${requestGate.retryAfter} 秒后再试` })
  bump(key, 60_000)
  done()
}

export async function confirmAccountPassword(uid, password) {
  try { await verifyAccountPassword(uid, password) }
  catch (err) { bump(`reading-lock-failed:${uid}`, 300_000); throw err }
}

const accountState = db.prepare('SELECT seq, reading_password, reading_password_seq FROM users WHERE id=?')
const setPassword = db.prepare('UPDATE users SET reading_password=?, reading_password_seq=? WHERE id=?')
const updateLocks = Object.fromEntries(['folders', 'notes'].map(table => [table, db.prepare(
  `UPDATE ${table} SET reading_lock=?, version=version+1, seq=?, updated_at=? WHERE user_id=? AND id=?`
)]))

export function readingSyncState(uid) {
  const row = accountState.get(uid)
  if (!row) throw httpError(404, '账号不存在')
  return { seq: row.seq, readingPassword: parseReadingLock(row.reading_password), readingPasswordSeq: row.reading_password_seq }
}

// 包含软删除目录。UNION 也能在旧数据意外成环时结束遍历。
const ancestorLock = db.prepare(`
  WITH RECURSIVE ancestors(id, parent_id, reading_lock) AS (
    SELECT id, parent_id, reading_lock FROM folders WHERE user_id=$uid AND id=$parent
    UNION
    SELECT f.id, f.parent_id, f.reading_lock FROM folders f JOIN ancestors a ON f.id=a.parent_id WHERE f.user_id=$uid
  )
  SELECT 1 FROM ancestors WHERE reading_lock IS NOT NULL AND id IS NOT $self LIMIT 1
`)
export function inheritsReadingLock(uid, parent, self = null) {
  return parent != null && !!ancestorLock.get({ uid, parent, self })
}

export function writeReadingLock(uid, table, id, locked) {
  const value = locked ? JSON.stringify({ revision: randomUUID() }) : null
  updateLocks[table].run(value, nextSeq(uid), Date.now(), uid, id)
}

const lockedDescendants = db.prepare(`
  WITH RECURSIVE tree(id) AS (
    SELECT $root UNION SELECT f.id FROM tree JOIN folders f ON f.parent_id=tree.id WHERE f.user_id=$uid
  )
  SELECT 'folders' AS entity, id FROM folders
    WHERE user_id=$uid AND reading_lock IS NOT NULL AND id IN tree AND id!=$root
  UNION ALL
  SELECT 'notes' AS entity, id FROM notes
    WHERE user_id=$uid AND reading_lock IS NOT NULL AND folder_id IN tree
`)
export function clearDescendantLocks(uid, root) {
  const rows = lockedDescendants.all({ uid, root })
  for (const row of rows) writeReadingLock(uid, row.entity, row.id, false)
  return rows.length
}

const existingLocks = db.prepare(`
  SELECT 'folders' AS entity, id, parent_id AS parent FROM folders WHERE user_id=? AND reading_lock IS NOT NULL
  UNION ALL
  SELECT 'notes' AS entity, id, folder_id AS parent FROM notes WHERE user_id=? AND reading_lock IS NOT NULL
`)
export function saveReadingPassword(uid, password, firstSetup) {
  setPassword.run(JSON.stringify(password), nextSeq(uid), uid)
  if (!firstSetup) return
  // 首次启用时只保留最外层的锁，遍历顺序不会改变无环目录树的结果。
  for (const row of existingLocks.all(uid, uid)) {
    const self = row.entity === 'folders' ? row.id : null
    writeReadingLock(uid, row.entity, row.id, !inheritsReadingLock(uid, row.parent, self))
  }
}
