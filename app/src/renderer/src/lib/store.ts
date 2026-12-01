import { create } from 'zustand'
import type { ConflictNotice, Folder, Note, PromptRequest, SyncStatus, Toast, User, LockTarget, ReadingPasswordState } from './types'
import { blockedLock, lockChain, lockKey, retainedGrants, prepareToLock } from './readingLock'
import { session } from './api'
import { SHORTCUTS, resolveBindings, type ShortcutId, type ShortcutOverrides } from './shortcuts'
import { readViewport, type Viewport } from './viewport'

const CACHE_KEY = 'cloudnote.cache'
const UI_KEY = 'cloudnote.ui'

interface CacheShape extends ReadingPasswordState {
  lastSeq: number
  folders: Record<string, Folder>
  notes: Record<string, Note>
}

/**
 * 用户在设置里选的外观，要记住。
 * 和下面那个 theme 不是一回事：这是「选择」，theme 是「当下实际生效的配色」——
 * 选了 system 时 theme 会跟着系统在 light/dark 之间来回变，themeMode 始终是 system。
 */
export type ThemeMode = 'system' | 'light' | 'dark'

/** 只使用本机字体；缺少某种字体时由系统选择同类字体。 */
export const FONT_OPTIONS = [
  { value: 'system', label: '系统默认', family: 'var(--font-ui)' },
  { value: 'sans', label: '黑体', family: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", sans-serif' },
  { value: 'serif', label: '宋体', family: 'SimSun, "Songti SC", "Noto Serif CJK SC", serif' },
  { value: 'kai', label: '楷体', family: 'KaiTi, STKaiti, "Kaiti SC", cursive, serif' },
  { value: 'mono', label: '等宽字体', family: 'var(--font-mono)' },
] as const
export type FontFamily = (typeof FONT_OPTIONS)[number]['value']
const validFontFamily = (value: unknown): FontFamily =>
  FONT_OPTIONS.find((font) => font.value === value)?.value ?? 'system'

/**
 * 编辑器排版。行距是 line-height 的倍数，段间距是段落之间空多少个 em。
 * 段间距默认 1em 就是原来实际生效的值（被浏览器默认的 1em 外边距顶着）；
 * 行距原来是 1.8，用户嫌松，改成 1.5。
 */
export const TYPOGRAPHY = {
  fontSize: { min: 12, phoneMin: 16, max: 32, step: 0.5, default: 15.5 },
  lineHeight: { min: 1, max: 3, step: 0.1, default: 1.5 },
  paragraphSpacing: { min: 0, max: 2, step: 0.1, default: 1 },
} as const

const clamp = (v: number, r: { min: number; max: number; default: number }) =>
  Number.isFinite(v) ? Math.min(r.max, Math.max(r.min, v)) : r.default

export const LEFT_PANEL_WIDTH = { min: 208, max: 420, default: 248 } as const

interface UiShape {
  leftOpen: boolean
  rightOpen: boolean
  expanded: Record<string, boolean>
  activeNoteId: string | null
  leftWidth: number
  rightWidth: number
  themeMode: ThemeMode
  fontFamily: FontFamily
  fontSize: number
  lineHeight: number
  paragraphSpacing: number
  /** 只存用户改过的那几条快捷键，没改的走 shortcuts.ts 里的默认 */
  shortcuts: ShortcutOverrides
}

/** 系统当前是不是深色。网页端和桌面端都能用，桌面端启动后会被主进程的结果覆盖 */
const systemPrefersDark = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches

export const resolveTheme = (mode: ThemeMode): 'light' | 'dark' =>
  mode === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : mode

const readCache = (): CacheShape => {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (raw) {
      const cache = JSON.parse(raw) as CacheShape & { cursorVersion?: number }
      // 旧版把单条回执的 seq 当作拉取游标，需要重新对账一次补回漏掉的数据。
      return { ...cache, readingPassword: cache.readingPassword ?? null, readingPasswordSeq: cache.readingPasswordSeq ?? 0,
        lastSeq: cache.cursorVersion === 2 ? cache.lastSeq : 0 }
    }
  } catch {
    /* 缓存损坏就当没有，下次全量拉取即可 */
  }
  return { lastSeq: 0, folders: {}, notes: {}, readingPassword: null, readingPasswordSeq: 0 }
}

const readUi = (): UiShape => {
  const fallback: UiShape = {
    leftOpen: true,
    rightOpen: true,
    expanded: {},
    activeNoteId: null,
    leftWidth: LEFT_PANEL_WIDTH.default,
    rightWidth: 232,
    themeMode: 'system',
    fontFamily: 'system',
    fontSize: TYPOGRAPHY.fontSize.default,
    lineHeight: TYPOGRAPHY.lineHeight.default,
    paragraphSpacing: TYPOGRAPHY.paragraphSpacing.default,
    shortcuts: {},
  }
  try {
    const raw = localStorage.getItem(UI_KEY)
    if (!raw) return fallback
    const ui = { ...fallback, ...(JSON.parse(raw) as Partial<UiShape>) }
    ui.leftWidth = clamp(ui.leftWidth, LEFT_PANEL_WIDTH)
    ui.fontFamily = validFontFamily(ui.fontFamily)
    ui.fontSize = clamp(ui.fontSize, TYPOGRAPHY.fontSize)
    // 存的东西可能被手改过或者来自以后放宽了范围的版本，读回来时按现在的范围夹一下
    ui.lineHeight = clamp(ui.lineHeight, TYPOGRAPHY.lineHeight)
    ui.paragraphSpacing = clamp(ui.paragraphSpacing, TYPOGRAPHY.paragraphSpacing)
    // 快捷键只认现在还存在的 id，值必须是字符串；以后删掉某条快捷键，旧存档不会留下垃圾
    const shortcuts: ShortcutOverrides = {}
    for (const def of SHORTCUTS) {
      const v = (ui.shortcuts as Record<string, unknown> | undefined)?.[def.id]
      if (typeof v === 'string' && v && v !== def.default) shortcuts[def.id] = v
    }
    ui.shortcuts = shortcuts
    return ui
  } catch {
    return fallback
  }
}

export type ReadingLockDialogMode = 'set' | 'remove' | 'settings' | 'password-required'

interface State extends CacheShape, UiShape {
  activeFolderId: string | null
  lockGrants: Record<string, string>
  lockEpoch: number
  lockScope: LockTarget | null
  readingLockDialog: { target: LockTarget; mode: ReadingLockDialogMode } | null
  openFolder(id: string): void
  relock(target?: LockTarget): void
  requestReadingLock(target: LockTarget, mode: ReadingLockDialogMode): void
  closeReadingLockDialog(): void
  user: User | null
  status: SyncStatus
  manualSyncing: boolean
  peers: number
  presenceVersion: number
  /** 当前笔记是否有尚未落库的改动——决定收到远端更新时是热更新还是生成冲突副本 */
  dirtyNoteId: string | null
  notices: ConflictNotice[]
  search: string
  /**
   * 登录凭证失效了（token 过期 / 账号被停用）。
   *
   * 单独一个状态而不是直接踢回登录页：用户手里可能还有没同步上去的内容，
   * 一脚踢走顺手 reset() 就把本地缓存清了。先停下来告诉他，
   * 让他自己点「重新登录」，缓存和待发队列原样留着。
   */
  authExpired: string | null

  /** 侧栏当前视图：目录树 / 标签 / 回收站 */
  sidebarView: 'tree' | 'tags' | 'trash'
  tagFilter: string | null
  theme: 'light' | 'dark'
  savingAt: number | null
  toast: Toast | null
  dialog: PromptRequest | null
  /** 每点一次搜索结果就加新，用来触发正文跳到命中处——点的可能正是已打开的那篇 */
  searchJump: number
  /**
   * 网页版的屏幕档位（见 lib/viewport.ts）。桌面端恒为 desktop。
   * 不持久化：它由窗口尺寸决定，记下来没有意义。
   */
  viewport: Viewport
  /**
   * 手机 / 平板上正打开的那个覆盖式抽屉。
   * 故意和 leftOpen / rightOpen 分开：那两个是桌面三栏的持久化偏好，
   * 手机上进来就两边全开会把编辑区盖死，所以抽屉状态独立、不落盘、默认关。
   */
  drawer: 'left' | 'right' | null

  setUser(user: User | null): void
  setStatus(status: SyncStatus, peers?: number): void
  setManualSyncing(syncing: boolean): void
  setDirty(noteId: string | null): void
  applyFolder(folder: Folder): void
  applyNote(note: Note): void
  applyBatch(folders: Folder[], notes: Note[], seq?: number, passwordState?: ReadingPasswordState): void
  dropLocal(kind: 'note' | 'folder', id: string): void
  setActive(id: string | null): void
  toggleExpand(id: string, value?: boolean): void
  setPanel(side: 'left' | 'right', open: boolean): void
  setPanelWidth(side: 'left' | 'right', px: number): void
  setViewport(v: Viewport): void
  setDrawer(d: 'left' | 'right' | null): void
  setSearch(q: string): void
  setSidebarView(view: 'tree' | 'tags' | 'trash'): void
  setAuthExpired(reason: string | null): void
  setTagFilter(tag: string | null): void
  jumpToSearchHit(noteId: string): void
  /** 只改「当下生效的配色」，不动用户的选择。系统主题变化走这条 */
  setTheme(theme: 'light' | 'dark'): void
  /** 用户在设置里改外观：记住选择，并立刻按新选择推一个生效值出去 */
  setThemeMode(mode: ThemeMode): void
  setFontFamily(family: FontFamily): void
  setFontSize(v: number): void
  /** 编辑器行距 / 段间距，越界值会被夹回范围内 */
  setLineHeight(v: number): void
  setParagraphSpacing(v: number): void
  /** 改绑一条快捷键；传 null 恢复默认。撞车检查在调用方做，这里只管记 */
  setShortcut(id: ShortcutId, combo: string | null): void
  resetShortcuts(): void
  /** 弹出输入框，返回用户输入；取消返回 null，点额外按钮返回空串 */
  prompt(opts: Omit<PromptRequest, 'resolve'>): Promise<string | null>
  closeDialog(value: string | null): void
  showToast(t: Omit<Toast, 'id'>): void
  hideToast(): void
  pushNotice(n: ConflictNotice): void
  dismissNotice(copyId: string): void
  markSaved(): void
  flushCache(): boolean
  reloadCache(): void
  reset(): void
}

let cacheTimer: ReturnType<typeof setTimeout> | null = null
let uiTimer: ReturnType<typeof setTimeout> | null = null

export const useStore = create<State>((set, get) => {
  const ui = readUi()

  const flushCache = () => {
    if (cacheTimer) clearTimeout(cacheTimer)
    cacheTimer = null
    const { lastSeq, folders, notes, readingPassword, readingPasswordSeq } = get()
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ lastSeq, folders, notes, readingPassword, readingPasswordSeq, cursorVersion: 2 }))
      return true
    } catch {
      return false
    }
  }
  const persistCache = () => {
    if (cacheTimer) clearTimeout(cacheTimer)
    cacheTimer = setTimeout(flushCache, 400)
  }

  const writeUi = () => {
    const {
      leftOpen, rightOpen, expanded, activeNoteId, leftWidth, rightWidth,
      themeMode, fontFamily, fontSize, lineHeight, paragraphSpacing, shortcuts,
    } = get()
    localStorage.setItem(
      UI_KEY,
      JSON.stringify({
        leftOpen, rightOpen, expanded, activeNoteId, leftWidth, rightWidth,
        themeMode, fontFamily, fontSize, lineHeight, paragraphSpacing, shortcuts,
      })
    )
  }

  /** 拖宽度、开合侧栏这类会连着来的，攒一下再写 */
  const persistUi = () => {
    if (uiTimer) clearTimeout(uiTimer)
    uiTimer = setTimeout(writeUi, 300)
  }

  return {
    ...readCache(),
    ...ui,
    user: session.user,
    status: 'offline',
    manualSyncing: false,
    peers: 0,
    presenceVersion: 0,
    dirtyNoteId: null,
    notices: [],
    search: '',
    sidebarView: 'tree',
    tagFilter: null,
    authExpired: null,
    // 先按记住的选择推一个出来，别等主进程回话——否则深色用户每次启动都要闪一下白
    theme: resolveTheme(ui.themeMode),
    savingAt: null,
    toast: null,
    dialog: null,
    searchJump: 0,
    viewport: readViewport(),
    drawer: null,
    activeFolderId: null,
    lockGrants: {},
    lockEpoch: 0,
    lockScope: null,
    readingLockDialog: null,

    requestReadingLock: (target, mode) => set({ readingLockDialog: { target, mode } }),
    closeReadingLockDialog: () => set({ readingLockDialog: null }),
    relock: (target) => {
      // 未使用阅读锁时保持原有标题结算时机，普通窗口失焦不触发额外保存。
      if (Object.keys(get().lockGrants).length) prepareToLock()
      set((s) => {
        const lockGrants = { ...s.lockGrants }
        const expanded = { ...s.expanded }
        for (const key of Object.keys(lockGrants)) {
          const item: LockTarget = { kind: key.startsWith('folder:') ? 'folder' : 'note', id: key.slice(key.indexOf(':') + 1) }
          if (!target || key === lockKey(target) || lockChain(s, item).some((t) => lockKey(t) === lockKey(target))) {
            delete lockGrants[key]
            if (item.kind === 'folder') expanded[item.id] = false
          }
        }
        return { lockGrants, expanded, lockEpoch: s.lockEpoch + 1, readingLockDialog: null }
      })
    },
    openFolder: (id) => {
      const s = get()
      if (!s.folders[id] || s.folders[id].deleted) return
      const target: LockTarget = { kind: 'folder', id }
      prepareToLock()
      const lockGrants = retainedGrants(s, target)
      const locked = blockedLock({ ...s, lockGrants }, target)
      set({ activeNoteId: null, activeFolderId: locked ? id : null, lockScope: target, lockGrants, lockEpoch: s.lockEpoch + 1 })
      if (!locked) get().toggleExpand(id)
      persistUi()
    },

    prompt: (opts) =>
      new Promise<string | null>((resolve) => set({ dialog: { ...opts, resolve } })),

    closeDialog: (value) => {
      const dialog = get().dialog
      set({ dialog: null })
      dialog?.resolve(value)
    },

    setUser: (user) => {
      if (user?.id !== get().user?.id) get().relock()
      set({ user })
    },
    setStatus: (status, peers) =>
      set((s) => peers === undefined ? { status } : { status, peers, presenceVersion: s.presenceVersion + 1 }),
    setDirty: (dirtyNoteId) => set({ dirtyNoteId }),
    setManualSyncing: (manualSyncing) => set({ manualSyncing }),

    applyFolder: (folder) => {
      set((s) => {
        const next = { ...s, folders: { ...s.folders, [folder.id]: s.folders[folder.id]?.version > folder.version ? s.folders[folder.id] : folder } }
        return { folders: next.folders, lockGrants: retainedGrants(next, s.lockScope) }
      })
      persistCache()
    },

    applyNote: (note) => {
      set((s) => {
        const next = { ...s,
        notes: { ...s.notes, [note.id]: s.notes[note.id]?.seq > note.seq
          ? { ...s.notes[note.id], version: Math.max(note.version, s.notes[note.id].version) }
          : note },
        }
        return { notes: next.notes, lockGrants: retainedGrants(next, s.lockScope) }
      })
      persistCache()
    },

    applyBatch: (folders, notes, seq, passwordState) => {
      set((s) => {
        const nextFolders = { ...s.folders }
        const nextNotes = { ...s.notes }
        for (const f of folders) {
          if (!nextFolders[f.id] || f.version >= nextFolders[f.id].version) nextFolders[f.id] = f
        }
        for (const n of notes) {
          // 正在编辑的笔记不被后台批量拉取覆盖，避免吞掉用户正在敲的字
          if (n.id === s.dirtyNoteId && !n.deleted) {
            if (n.seq >= (nextNotes[n.id]?.seq ?? 0) && nextNotes[n.id]) {
              nextNotes[n.id] = { ...nextNotes[n.id], folderId: n.folderId, readingLock: n.readingLock, seq: n.seq }
            }
            // 未确认的草稿不能借用远端版本号，冲突必须由同步引擎处理。
            continue
          } else if (!nextNotes[n.id] || (n.version >= nextNotes[n.id].version && n.seq >= nextNotes[n.id].seq)) {
            nextNotes[n.id] = n
          }
        }
        const acceptPassword = passwordState && passwordState.readingPasswordSeq > s.readingPasswordSeq
        return { folders: nextFolders, notes: nextNotes,
          readingPassword: acceptPassword ? passwordState.readingPassword : s.readingPassword,
          readingPasswordSeq: acceptPassword ? passwordState.readingPasswordSeq : s.readingPasswordSeq,
          lockEpoch: acceptPassword ? s.lockEpoch + 1 : s.lockEpoch,
          lockGrants: acceptPassword ? {} : retainedGrants({ ...s, folders: nextFolders, notes: nextNotes }, s.lockScope),
          lastSeq: seq === undefined ? s.lastSeq : Math.max(s.lastSeq, seq) }
      })
      persistCache()
    },

    dropLocal: (kind, id) => {
      set((s) => {
        if (kind === 'note') {
          const notes = { ...s.notes }
          delete notes[id]
          return { notes, activeNoteId: s.activeNoteId === id ? null : s.activeNoteId }
        }
        const folders = { ...s.folders }
        delete folders[id]
        return { folders }
      })
      persistCache()
    },

    setActive: (activeNoteId) => {
      const s = get()
      if (activeNoteId !== s.activeNoteId || s.activeFolderId) prepareToLock()
      set({ activeNoteId, activeFolderId: null,
        lockScope: activeNoteId ? { kind: 'note', id: activeNoteId } : null,
        lockGrants: retainedGrants(s, activeNoteId ? { kind: 'note', id: activeNoteId } : null),
        lockEpoch: s.lockEpoch + 1 })
      persistUi()
    },

    toggleExpand: (id, value) => {
      const s = get()
      const next = value ?? !s.expanded[id]
      if (next && blockedLock(s, { kind: 'folder', id })) {
        get().openFolder(id)
        return
      }
      if (!next) get().relock({ kind: 'folder', id })
      set((s) => ({ expanded: { ...s.expanded, [id]: next } }))
      persistUi()
    },

    setPanel: (side, open) => {
      set(side === 'left' ? { leftOpen: open } : { rightOpen: open })
      persistUi()
    },

    setPanelWidth: (side, px) => {
      const width = Math.round(px)
      const clamped = side === 'left' ? clamp(width, LEFT_PANEL_WIDTH) : Math.min(420, Math.max(180, width))
      set(side === 'left' ? { leftWidth: clamped } : { rightWidth: clamped })
      persistUi()
    },

    setViewport: (viewport) => set({ viewport }),
    setDrawer: (drawer) => set({ drawer }),

    setSearch: (search) => set({ search }),
    setSidebarView: (sidebarView) => {
      if (get().sidebarView === 'trash' && sidebarView !== 'trash') get().relock()
      set({ sidebarView, tagFilter: null })
    },
    setAuthExpired: (authExpired) => { if (authExpired) get().relock(); set({ authExpired }) },
    // 筛选结果显示在标签视图里，返回时能退回标签总览；
    // 同时清掉搜索词，免得两种过滤叠在一起看不出当前在看什么
    setTagFilter: (tagFilter) => {
      if (get().sidebarView === 'trash') get().relock()
      set({ tagFilter, sidebarView: 'tags', search: '' })
    },

    jumpToSearchHit: (noteId) => {
      get().setActive(noteId)
      set({ searchJump: Date.now() })
      persistUi()
    },
    setTheme: (theme) => set({ theme }),

    setThemeMode: (themeMode) => {
      set({ themeMode, theme: resolveTheme(themeMode) })
      // 立刻写，不走防抖：改完主题随手关掉标签页的话，攒着的那次写就没了。
      // 这个动作一次只来一下，不像拖宽度那样连着触发，没有攒的必要
      writeUi()
    },

    setFontFamily: (family) => {
      set({ fontFamily: validFontFamily(family) })
      writeUi()
    },
    setFontSize: (v) => {
      set({ fontSize: clamp(v, TYPOGRAPHY.fontSize) })
      // 外观数据很小，即时保存，调完字号就关闭也能保留。
      writeUi()
    },

    // 行距、段间距沿用原有防抖保存
    setLineHeight: (v) => {
      set({ lineHeight: clamp(v, TYPOGRAPHY.lineHeight) })
      persistUi()
    },
    setParagraphSpacing: (v) => {
      set({ paragraphSpacing: clamp(v, TYPOGRAPHY.paragraphSpacing) })
      persistUi()
    },

    setShortcut: (id, combo) => {
      const next = { ...get().shortcuts }
      const def = SHORTCUTS.find((s) => s.id === id)
      if (!combo || combo === def?.default) delete next[id]
      else next[id] = combo
      set({ shortcuts: next })
      writeUi()
    },
    resetShortcuts: () => {
      set({ shortcuts: {} })
      writeUi()
    },

    showToast: (t) => set({ toast: { ...t, id: Date.now() } }),
    hideToast: () => set({ toast: null }),

    pushNotice: (n) => set((s) => ({ notices: [...s.notices.filter((x) => x.copyId !== n.copyId), n] })),
    dismissNotice: (copyId) => set((s) => ({ notices: s.notices.filter((n) => n.copyId !== copyId) })),

    markSaved: () => set({ savingAt: Date.now(), dirtyNoteId: null }),
    flushCache,
    reloadCache: () => {
      if (cacheTimer) clearTimeout(cacheTimer)
      cacheTimer = null
      set({ ...readCache(), activeNoteId: null, activeFolderId: null, lockScope: null, lockGrants: {}, lockEpoch: get().lockEpoch + 1, readingLockDialog: null, dirtyNoteId: null, notices: [], authExpired: null, toast: null, manualSyncing: false })
    },

    reset: () => {
      if (cacheTimer) clearTimeout(cacheTimer)
      cacheTimer = null
      localStorage.removeItem(CACHE_KEY)
      set({
        lastSeq: 0,
        readingPassword: null,
        readingPasswordSeq: 0,
        folders: {},
        notes: {},
        activeNoteId: null,
        activeFolderId: null,
        lockScope: null,
        lockGrants: {},
        lockEpoch: get().lockEpoch + 1,
        readingLockDialog: null,
        user: null,
        status: 'offline',
        manualSyncing: false,
        notices: [],
        dirtyNoteId: null,
        toast: null,
        dialog: null,
        sidebarView: 'tree',
        tagFilter: null,
        authExpired: null,
        drawer: null,
      })
    },
  }
})

/* ---------------- 选择器 ---------------- */

export interface TreeNode {
  folder: Folder
  children: TreeNode[]
  notes: Note[]
}

const byOrder = <T extends { sortOrder: number; updatedAt: number }>(a: T, b: T) =>
  a.sortOrder === b.sortOrder ? b.updatedAt - a.updatedAt : a.sortOrder - b.sortOrder

/** 把扁平的目录/笔记组装成侧栏需要的树；已软删的条目在这里被过滤掉 */
export function buildTree(
  folders: Record<string, Folder>,
  notes: Record<string, Note>
): { tree: TreeNode[]; rootNotes: Note[] } {
  const live = Object.values(folders).filter((f) => !f.deleted)
  const liveNotes = Object.values(notes).filter((n) => !n.deleted)
  const nodes = new Map<string, TreeNode>()
  for (const f of live) nodes.set(f.id, { folder: f, children: [], notes: [] })

  for (const n of liveNotes) {
    if (n.folderId && nodes.has(n.folderId)) nodes.get(n.folderId)!.notes.push(n)
  }

  const roots: TreeNode[] = []
  for (const node of nodes.values()) {
    const parent = node.folder.parentId ? nodes.get(node.folder.parentId) : undefined
    if (parent) parent.children.push(node)
    else roots.push(node)
  }

  const sortNode = (n: TreeNode) => {
    n.children.sort((a, b) => byOrder(a.folder, b.folder))
    n.notes.sort(byOrder)
    n.children.forEach(sortNode)
  }
  roots.sort((a, b) => byOrder(a.folder, b.folder))
  roots.forEach(sortNode)

  const rootNotes = liveNotes
    .filter((n) => !n.folderId || !nodes.has(n.folderId))
    .sort(byOrder)

  return { tree: roots, rootNotes }
}

/** 当前生效的完整快捷键表（默认叠上改过的）。给 keydown 分发和 tooltip 用 */
export const currentBindings = () => resolveBindings(useStore.getState().shortcuts)
export const useBindings = () => {
  const overrides = useStore((s) => s.shortcuts)
  return resolveBindings(overrides)
}
