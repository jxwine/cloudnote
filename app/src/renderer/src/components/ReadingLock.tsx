import { useEffect, useId, useRef, useState } from 'react'
import { useStore, type ReadingLockDialogMode } from '@/lib/store'
import type { LockTarget } from '@/lib/types'
import { blockedLock, getReadingLock, lockChain, lockKey, readingTitle } from '@/lib/readingLock'
import { changeReadingLock, changeReadingPassword, unlockReadingLock } from '@/lib/readingLockActions'
import type { MenuAction } from './ContextMenu'
import { IconLock } from './Icons'

/** 菜单点击时重新读取状态，避免弹出菜单后同步改变权限。 */
export function readingLockMenuActions(target: LockTarget): MenuAction[] {
  const state = useStore.getState()
  const request = (mode: ReadingLockDialogMode) => useStore.getState().requestReadingLock(target, mode)
  const ownLock = getReadingLock(state, target)
  const hasLockedAncestor = lockChain(state, target).some((item) => lockKey(item) !== lockKey(target))
  if (hasLockedAncestor && !(ownLock && 'hash' in ownLock)) {
    return [{ label: '已由上级目录加锁', icon: <IconLock size={16} />, disabled: true, onSelect: () => {} }]
  }
  if (ownLock) return [
    { label: '立即上锁', icon: <IconLock size={16} />, disabled: !!blockedLock(state, target), onSelect: () => useStore.getState().relock(target) },
    { label: '取消加锁', onSelect: () => request('remove') },
  ]
  const lock = () => {
    if (!useStore.getState().readingPassword) {
      request('password-required')
    } else if (target.kind === 'folder') {
      request('set')
    } else {
      void changeReadingLock(target, true).catch((err) => {
        useStore.getState().showToast({ message: err instanceof Error ? err.message : '加锁失败，请重试' })
      })
    }
  }
  return [{ label: '加锁', icon: <IconLock size={16} />, onSelect: lock }]
}

export function ReadingLockPane({ target }: { target: LockTarget }) {
  const state = useStore()
  const blocking = blockedLock(state, target)
  const item = blocking && (blocking.kind === 'note' ? state.notes[blocking.id] : state.folders[blocking.id])
  const name = blocking ? readingTitle(state, blocking) : ''
  const identity = blocking ? `${lockKey(blocking)}:${item?.readingLock?.revision}:${state.lockEpoch}` : ''
  return <ReadingLockForm key={`${lockKey(target)}:${identity}`} target={blocking} unlockTarget={target} name={name} inherited={!!blocking && lockKey(blocking) !== lockKey(target)} />
}

function ReadingLockForm({ target, unlockTarget, name, inherited }: { target: LockTarget | null; unlockTarget: LockTarget; name: string; inherited: boolean }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!target || busy || !password) return
    setBusy(true)
    setError('')
    try {
      await unlockReadingLock(unlockTarget, password)
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '解锁失败，请重试')
    } finally {
      if (mounted.current) { setBusy(false); setPassword('') }
    }
  }
  return (
    <main className="reading-lock-pane" aria-label="阅读密码保护">
      {target ? <form className="reading-lock-form" onSubmit={(e) => void submit(e)}>
        <IconLock size={34} className="reading-lock-mark" />
        <h1>{name}</h1>
        <p className="reading-lock-hint">{inherited ? '请先解锁所在目录' : '输入阅读密码后查看内容'}</p>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus autoComplete="off" placeholder="请输入阅读密码" aria-label="阅读密码" disabled={busy} />
        <button className="btn-primary" type="submit" disabled={busy || !password}>{busy ? '正在解锁…' : '解锁'}</button>
        {error && <p className="reading-lock-error" role="alert">{error}</p>}
        <div className="reading-lock-links">
          {!inherited && <>
            <button type="button" disabled={busy} onClick={() => useStore.getState().requestReadingLock(target, 'remove')}>取消加锁</button>
            <span />
          </>}
          <button type="button" disabled={busy} onClick={() => useStore.getState().requestReadingLock(target, 'settings')}>忘记密码</button>
        </div>
      </form> : <p className="reading-lock-hint">目录已解锁，请选择笔记</p>}
    </main>
  )
}

export function ReadingLockDialog() {
  const dialog = useStore((s) => s.readingLockDialog)
  if (!dialog || dialog.mode === 'settings') return null
  const close = () => {
    if (useStore.getState().readingLockDialog === dialog) useStore.getState().closeReadingLockDialog()
  }
  if (dialog.mode === 'password-required') {
    return <LockDialogForm key="password-required" title="请先设置阅读密码！" confirmLabel="前往设置" mode="confirm"
      onSave={() => useStore.getState().requestReadingLock(dialog.target, 'settings')} onClose={close} />
  }
  const setting = dialog.mode === 'set'
  const kind = dialog.target.kind === 'folder' ? '目录' : '笔记'
  return <LockDialogForm key={`${lockKey(dialog.target)}:${dialog.mode}`}
    title={setting ? '为目录加锁' : `取消${kind}加锁`}
    hint={setting ? '目录内的笔记和子目录将由此目录统一保护。它们已有的独立锁会清除，取消目录加锁后也不会恢复。' : `输入账号登录密码后，取消此${kind}的阅读锁。`}
    mode={setting ? 'confirm' : 'remove'} onSave={(accountPassword) => changeReadingLock(dialog.target, setting, setting ? undefined : accountPassword)}
    onClose={close} />
}

export function ReadingPasswordDialog({ onClose }: { onClose: () => void }) {
  const configured = useStore((s) => !!s.readingPassword)
  return <LockDialogForm title={configured ? '修改阅读密码' : '设置阅读密码'}
    hint={configured ? '保存后，所有已加锁的笔记和目录都使用新密码。' : '所有已加锁的笔记和目录都将使用这个密码。目录内已有的独立锁会合并到上级目录。'}
    mode="password" onSave={(accountPassword, password) => changeReadingPassword(password, accountPassword)} onClose={onClose} />
}

interface LockDialogProps {
  title: string
  hint?: string
  confirmLabel?: string
  mode: 'password' | 'confirm' | 'remove'
  onSave: (accountPassword: string, password: string) => void | Promise<void>
  onClose: () => void
}

type PasswordFieldName = 'accountPassword' | 'password' | 'confirm'

function PasswordField({ name, label, value, onChange, error, disabled }: {
  name: PasswordFieldName
  label: string
  value: string
  onChange: (value: string) => void
  error?: string
  disabled: boolean
}) {
  const id = useId()
  return <label>
    <span id={id}>{label}</span>
    <input type="password" name={name} aria-labelledby={id} value={value} onChange={e => onChange(e.target.value)}
      autoComplete={name === 'accountPassword' ? 'current-password' : 'new-password'}
      maxLength={name === 'password' ? 128 : undefined} required disabled={disabled}
      aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} />
    {error && <span id={`${id}-error`} className="reading-lock-error reading-lock-field-error" role="alert">{error}</span>}
  </label>
}

function LockDialogForm({ title, hint, confirmLabel = title, mode, onSave, onClose }: LockDialogProps) {
  const [accountPassword, setAccountPassword] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [invalidField, setInvalidField] = useState<PasswordFieldName | null>(null)
  const mounted = useRef(true)
  const formRef = useRef<HTMLFormElement>(null)
  const close = () => { if (!busy) onClose() }
  useEffect(() => {
    mounted.current = true
    formRef.current?.querySelector<HTMLElement>('input, button')?.focus()
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
      if (e.key === 'Tab') {
        const fields = formRef.current?.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)')
        if (!fields?.length) return
        const first = fields[0], last = fields[fields.length - 1]
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])
  const needsNew = mode === 'password'
  const fieldErrors: Partial<Record<PasswordFieldName, string>> = {}
  if (mode !== 'confirm' && !accountPassword) fieldErrors.accountPassword = '请输入账号登录密码'
  if (needsNew) {
    if (!password) fieldErrors.password = '请输入新阅读密码'
    else if (password.length < 6 || password.length > 128) fieldErrors.password = '阅读密码需为 6～128 个字符'
    if (!confirm) fieldErrors.confirm = '请再次输入新阅读密码'
    else if (confirm !== password) fieldErrors.confirm = '两次输入的阅读密码不一致'
  }
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    setError('')
    const [firstInvalid] = Object.keys(fieldErrors) as PasswordFieldName[]
    setInvalidField(firstInvalid ?? null)
    if (firstInvalid) {
      formRef.current?.querySelector<HTMLInputElement>(`input[name="${firstInvalid}"]`)?.focus()
      return
    }
    setBusy(true)
    try {
      await onSave(accountPassword, password)
      if (mounted.current) onClose()
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : '操作失败，请重试')
    } finally { if (mounted.current) setBusy(false) }
  }
  return <div className="overlay reading-lock-overlay" onMouseDown={close}>
    <form ref={formRef} noValidate className="dialog reading-lock-dialog" role="dialog" aria-modal="true" aria-labelledby="reading-lock-dialog-title" onMouseDown={(e) => e.stopPropagation()} onSubmit={(e) => void submit(e)} onChange={() => setError('')}>
      <h2 className="dialog-title" id="reading-lock-dialog-title">{title}</h2>
      {hint && <p className="reading-lock-hint">{hint}</p>}
      {mode !== 'confirm' && <PasswordField name="accountPassword" label="账号登录密码" value={accountPassword} onChange={setAccountPassword}
        error={invalidField === 'accountPassword' ? fieldErrors.accountPassword : undefined} disabled={busy} />}
      {needsNew && <>
        <PasswordField name="password" label="新阅读密码（6～128 个字符）" value={password} onChange={setPassword}
          error={invalidField === 'password' ? fieldErrors.password : undefined} disabled={busy} />
        <PasswordField name="confirm" label="确认阅读密码" value={confirm} onChange={setConfirm}
          error={invalidField === 'confirm' ? fieldErrors.confirm : undefined} disabled={busy} />
      </>}
      {error && <p className="reading-lock-error" role="alert">{error}</p>}
      <div className="dialog-actions"><span className="dialog-spacer" /><button type="button" className="btn-ghost" disabled={busy} onClick={close}>取消</button><button className="btn-primary" disabled={busy} type="submit">{busy ? '正在验证并保存…' : confirmLabel}</button></div>
    </form>
  </div>
}
