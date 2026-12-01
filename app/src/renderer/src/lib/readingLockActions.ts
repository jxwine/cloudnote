import { api, session } from './api'
import { getAccountEpoch } from './accountStorage'
import { useStore } from './store'
import * as sync from './sync'
import { blockedLock, getReadingLock, lockChain, lockKey, prepareToLock, readingVerifier, verifyReadingPassword } from './readingLock'
import type { LockTarget, ReadingLockBatch } from './types'

export async function unlockReadingLock(target: LockTarget, password: string): Promise<void> {
  const before = useStore.getState()
  const blocked = blockedLock(before, target)
  if (!blocked) return
  const lock = getReadingLock(before, blocked)!
  const epoch = getAccountEpoch()
  const verifier = readingVerifier(before, blocked)
  if (!verifier) throw new Error('请联网同步阅读密码后重试')
  const valid = await verifyReadingPassword(verifier, password)
  const current = useStore.getState()
  const currentBlocked = blockedLock(current, target)
  if (epoch !== getAccountEpoch() || current.lockEpoch !== before.lockEpoch || getReadingLock(current, blocked)?.revision !== lock.revision
    || readingVerifier(current, blocked)?.revision !== verifier.revision || !currentBlocked || lockKey(currentBlocked) !== lockKey(blocked)) {
    throw new Error('页面或密码已发生变化，请重新解锁')
  }
  if (!valid) throw new Error('阅读密码不正确')
  useStore.setState({ lockGrants: { ...current.lockGrants, [lockKey(blocked)]: lock.revision } })
  if (target.kind === 'folder' && !blockedLock(useStore.getState(), target)) {
    useStore.getState().toggleExpand(target.id, true)
    useStore.setState({ activeFolderId: null })
  }
}

/** 先结算草稿，再按用户开始操作时的版本提交；密码和加锁操作均不进入离线队列。 */
async function saveReadingChange(
  target: LockTarget | null,
  submit: (revision: string | null) => Promise<ReadingLockBatch>,
  message: string,
) {
  if (!session.token) throw new Error('请先登录账号')
  const epoch = getAccountEpoch()
  const currentRevision = () => {
    const state = useStore.getState()
    return (target ? getReadingLock(state, target) : state.readingPassword)?.revision ?? null
  }
  const revision = currentRevision()
  prepareToLock()
  await sync.syncNow()
  if (epoch !== getAccountEpoch()) throw new Error('账号已切换，请重新操作')
  if (sync.hasPending() || sync.hasQueuedOperations()) throw new Error('还有改动未同步，请联网完成同步后再操作')
  if (currentRevision() !== revision) throw new Error('阅读锁已在其他设备更新，请重新操作')
  const batch = await submit(revision)
  if (epoch !== getAccountEpoch()) return
  sync.applyReadingLockBatch(batch)
  useStore.getState().flushCache()
  useStore.getState().showToast({ message })
}

export function changeReadingLock(target: LockTarget, locked: boolean, accountPassword?: string) {
  return saveReadingChange(target, (baseLockRevision) => {
    const state = useStore.getState()
    if (locked && !state.readingPassword) throw new Error('请先在设置中设置统一阅读密码')
    if (locked && lockChain(state, target).some(item => lockKey(item) !== lockKey(target))) {
      throw new Error('该项目已由上级目录保护')
    }
    return api.setReadingLock(target, { locked, accountPassword, baseLockRevision })
  }, locked ? '已加锁' : '已取消加锁')
}

export async function changeReadingPassword(password: string, accountPassword: string) {
  if (password.length < 6 || password.length > 128) throw new Error('阅读密码需为 6～128 个字符')
  await saveReadingChange(null, (baseLockRevision) =>
    api.setReadingPassword({ password, accountPassword, baseLockRevision }), '统一阅读密码已保存')
}
