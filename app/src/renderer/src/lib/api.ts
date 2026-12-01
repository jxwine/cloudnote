import type { AdminStats, AdminUser, Folder, Note, OnlineDevice, Release, Revision, User, LockTarget, ReadingLockBatch } from './types'
import { getActiveAccountScope, initializeAccountScope, invalidateAccountEpoch } from './accountStorage'

const LS = {
  server: 'cloudnote.server',
  token: 'cloudnote.token',
  user: 'cloudnote.user',
  clientId: 'cloudnote.clientId',
}

/**
 * 默认同步服务地址。打包时可以注入自己的服务器，用户装上就能直接登录：
 *   VITE_CLOUDNOTE_SERVER=https://note.example.com npm run dist
 * 没注入就用本地，方便开发和自建。登录页始终可以手动改。
 */
export const DEFAULT_SERVER = import.meta.env.VITE_CLOUDNOTE_SERVER || 'http://localhost:4471'
initializeAccountScope(DEFAULT_SERVER)

/** 设备标识：用于让服务端跳过变更发起方，避免自己收到自己的广播 */
export const clientId = (() => {
  let id = localStorage.getItem(LS.clientId)
  if (!id) {
    id = 'c-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
    localStorage.setItem(LS.clientId, id)
  }
  return id
})()

export const session = {
  get server() {
    return localStorage.getItem(LS.server) || DEFAULT_SERVER
  },
  set server(v: string) {
    const next = v.replace(/\/+$/, '')
    if (next !== this.server) invalidateAccountEpoch()
    localStorage.setItem(LS.server, next)
  },
  get token() {
    return localStorage.getItem(LS.token)
  },
  get user(): User | null {
    if (!this.token) return null
    const raw = localStorage.getItem(LS.user)
    if (!raw) return null
    const user = JSON.parse(raw) as User
    const scope = getActiveAccountScope()
    if (!scope || scope.userId !== user.id || scope.server !== this.server.replace(/\/+$/, '')) return null
    return user
  },
  save(token: string, user: User) {
    localStorage.setItem(LS.token, token)
    localStorage.setItem(LS.user, JSON.stringify(user))
    invalidateAccountEpoch()
  },
  clear() {
    localStorage.removeItem(LS.token)
    localStorage.removeItem(LS.user)
    invalidateAccountEpoch()
  },
}

/** 版本冲突：服务端已有更新的版本，body 里带着服务端最新内容 */
export class ConflictError extends Error {
  constructor(public note: Note) {
    super('版本冲突')
    this.name = 'ConflictError'
  }
}

/** 网络不可达（区别于服务端返回的业务错误，用于切换到离线模式） */
export class OfflineError extends Error {
  constructor() {
    super('无法连接到同步服务')
    this.name = 'OfflineError'
  }
}

/** 资源不存在；重复彻底删除时可据此完成本地清理。 */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotFoundError'
  }
}

/**
 * 登录凭证不作数了：token 过期（默认 30 天）、密钥换了、账号被停用。
 *
 * 必须和普通业务错误分开：普通错误重试可能会成，这个重试一万次也是同样的结果，
 * 混在一起会一直撞墙，还会把「保存失败」的重试次数耗光——那条路走到头是**丢内容**的。
 */
export class AuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuthError'
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'x-client-id': clientId }
  const token = path === '/api/auth/login' || path === '/api/auth/register' ? null : session.token
  if (token) headers.authorization = 'Bearer ' + token
  if (body !== undefined) headers['content-type'] = 'application/json'

  let res: Response
  try {
    res = await fetch(session.server + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new OfflineError()
  }

  const data = await res.json().catch(() => null)
  if (res.status === 409 && data?.conflict) throw new ConflictError(data.note)
  // 登录接口自己的 401 是「邮箱或密码错误」，那是正常的表单校验结果，不算凭证失效
  if (res.status === 401 && token) throw new AuthError(data?.error || '登录已失效，请重新登录')
  if (res.status === 404) throw new NotFoundError(data?.error || '请求的资源不存在')
  if (!res.ok) throw new Error(data?.error || `请求失败（${res.status}）`)
  return data as T
}

export const api = {
  setReadingPassword: (input: { password: string; accountPassword: string; baseLockRevision: string | null }) =>
    request<ReadingLockBatch>('PUT', '/api/reading-password', input),
  setReadingLock: (target: LockTarget, input: { locked: boolean; accountPassword?: string; baseLockRevision: string | null }) =>
    request<ReadingLockBatch>('PUT', `/api/${target.kind === 'note' ? 'notes' : 'folders'}/${encodeURIComponent(target.id)}/reading-lock`, input),
  register: (email: string, password: string, displayName?: string) =>
    request<{ token: string; user: User }>('POST', '/api/auth/register', {
      email,
      password,
      displayName,
    }),

  login: (email: string, password: string) =>
    request<{ token: string; user: User }>('POST', '/api/auth/login', { email, password }),

  me: () => request<{ user: User; peers: number }>('GET', '/api/me'),

  listDevices: () => request<{ devices: OnlineDevice[] }>('GET', '/api/devices'),

  kickDevice: (id: string) => request<{ ok: true }>('DELETE', `/api/devices/${encodeURIComponent(id)}`),

  pull: (since: number) =>
    request<ReadingLockBatch & { seq: number }>('GET', `/api/sync/pull?since=${since}`),

  createFolder: (input: { id?: string; name: string; parentId?: string | null; sortOrder?: number }) =>
    request<Folder & { readingLockChanges?: ReadingLockBatch }>('POST', '/api/folders', input),

  updateFolder: (
    id: string,
    input: { name?: string; parentId?: string | null; sortOrder?: number; baseVersion?: number }
  ) => request<Folder & { readingLockChanges?: ReadingLockBatch }>('PATCH', `/api/folders/${id}`, input),

  deleteFolder: (id: string) =>
    request<{ folders: Folder[]; notes: Note[] }>('DELETE', `/api/folders/${id}`),

  createNote: (input: {
    id?: string
    folderId?: string | null
    title?: string
    content?: string
    excerpt?: string
    sortOrder?: number
    conflictOf?: string | null
    tags?: string[]
  }) => request<Note>('POST', '/api/notes', input),

  updateNote: (
    id: string,
    input: {
      folderId?: string | null
      title?: string
      content?: string
      excerpt?: string
      sortOrder?: number
      deleted?: boolean
      tags?: string[]
      baseVersion?: number
    }
  ) => request<Note>('PATCH', `/api/notes/${id}`, input),

  deleteNote: (id: string) => request<Note>('DELETE', `/api/notes/${id}`),

  /** 彻底删除，回收站里「不再保留」用 */
  purgeNote: (id: string) => request<{ id: string }>('DELETE', `/api/notes/${id}/purge`),

  revisions: (noteId: string) =>
    request<{ revisions: Revision[] }>('GET', `/api/notes/${noteId}/revisions`),
  revision: (revId: string) =>
    request<{ id: string; noteId: string; title: string; content: string; createdAt: number }>(
      'GET', `/api/revisions/${revId}`
    ),
  restoreRevision: (revId: string) => request<Note>('POST', `/api/revisions/${revId}/restore`),

  changePassword: (oldPassword: string, newPassword: string) =>
    request<{ ok: true }>('POST', '/api/auth/password', { oldPassword, newPassword }),

  /** 图片以 data URL 提交，返回的是服务端相对路径 */
  upload: (dataUrl: string) => request<{ url: string; bytes: number }>('POST', '/api/upload', { dataUrl }),

  /* ---------- 客户端发布包（不需要登录） ---------- */

  /** 最新已发布版本；没有任何版本时返回空对象 */
  latestRelease: (platform = 'win32') =>
    request<Release | Record<string, never>>('GET', `/api/update/latest?platform=${platform}`),

  /* ---------- 后台管理（需要管理员） ---------- */

  adminStats: () => request<AdminStats>('GET', '/api/admin/stats'),

  adminUsers: (q = '', limit = 30, offset = 0) =>
    request<{ total: number; limit: number; offset: number; users: AdminUser[] }>(
      'GET',
      `/api/admin/users?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}`
    ),

  adminSetUser: (id: string, patch: { disabled?: boolean; password?: string }) =>
    request<{ id: string; email: string; disabled: boolean }>('PATCH', `/api/admin/users/${id}`, patch),

  /** 不可恢复。confirmEmail 必须和目标账号一致，服务端会再校验一次 */
  adminDeleteUser: (id: string, confirmEmail: string) =>
    request<{ ok: true; email: string }>('DELETE', `/api/admin/users/${id}`, { confirmEmail }),

  adminReleases: () => request<{ releases: Release[] }>('GET', '/api/admin/releases'),

  adminSetRelease: (id: string, patch: { notes?: string; published?: boolean }) =>
    request<Release>('PATCH', `/api/admin/releases/${id}`, patch),

  adminDeleteRelease: (id: string) =>
    request<{ ok: true; version: string }>('DELETE', `/api/admin/releases/${id}`),
}

/**
 * 上传安装包。
 *
 * 不走 request()：一是 body 是裸二进制不是 JSON，二是要上传进度——
 * fetch 至今没有上传进度事件，只有 XMLHttpRequest 有。
 * 元信息走请求头，中文文件名和换行的更新说明都要 encodeURIComponent。
 */
export function uploadRelease(
  file: File,
  meta: { version: string; notes: string; platform?: string },
  onProgress?: (sent: number, total: number) => void
): Promise<Release> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', session.server + '/api/admin/releases')
    xhr.setRequestHeader('content-type', 'application/octet-stream')
    xhr.setRequestHeader('authorization', 'Bearer ' + session.token)
    xhr.setRequestHeader('x-version', meta.version)
    xhr.setRequestHeader('x-platform', meta.platform || 'win32')
    xhr.setRequestHeader('x-filename', encodeURIComponent(file.name))
    xhr.setRequestHeader('x-notes', encodeURIComponent(meta.notes))

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded, e.total)
    }
    xhr.onload = () => {
      let data: unknown = null
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        /* 服务端没返回 JSON，下面按状态码报错 */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as Release)
      else reject(new Error((data as { error?: string })?.error || `上传失败（${xhr.status}）`))
    }
    xhr.onerror = () => reject(new OfflineError())
    xhr.onabort = () => reject(new Error('上传已取消'))
    xhr.send(file)
  })
}

/** 把服务端返回的相对路径拼成能直接放进 <img src> 的绝对地址 */
export const fileUrl = (path: string) =>
  path.startsWith('http') ? path : session.server + path

export const newLocalId = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
