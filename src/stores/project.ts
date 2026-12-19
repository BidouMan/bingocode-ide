import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { isProjectCodePath, baseName, normalizeComparePath } from '../utils/projectPath'

export interface ProjectState {
  root: string
  name: string
  bingoPath: string | null
  runTarget: string
  codeDirty: boolean
  resourceDirty: boolean
}

export const useProjectStore = defineStore('project', () => {
  const root = ref('')
  const name = ref('')
  const bingoPath = ref<string | null>(null)
  const runTarget = ref('')
  const codeDirty = ref(false)
  const resourceDirty = ref(false)
  const initialized = ref(false)
  // 最近一次项目保存 / 打开失败的原因，供界面弹窗展示（避免失败后界面看起来“什么都没发生”）
  const lastError = ref('')

  // 编辑器（角色 / 地图）注册的「立即落盘」回调：
  // 它们平时靠防抖自动保存，切换项目 / 关闭窗口前必须先冲刷一次，
  // 否则最后 0.3~1.5 秒内的修改还没写进工作区，保存项目时就会漏掉。
  const editorFlushers = new Set<() => Promise<void> | void>()
  function registerEditorFlush(fn: () => Promise<void> | void) {
    editorFlushers.add(fn)
    return () => editorFlushers.delete(fn)
  }
  async function flushEditors() {
    // 不能用 allSettled 静默忽略失败：任何编辑器没落盘都不能继续打包，
    // 否则界面显示“保存成功”，重新打开后却会丢最后一段修改。
    for (const flush of Array.from(editorFlushers)) await flush()
  }

  // 「打开最近项目」记录：只记保存过 .bc 的项目路径（默认临时项目没有可重开的路径）
  const RECENT_PROJECTS_KEY = 'bingo-ide-recent-projects'
  const MAX_RECENT_PROJECTS = 10
  function loadRecentProjects(): string[] {
    try {
      const raw = localStorage.getItem(RECENT_PROJECTS_KEY)
      if (!raw) return []
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? arr.filter((p): p is string => typeof p === 'string') : []
    } catch {
      return []
    }
  }
  function persistRecentProjects(list: string[]) {
    try { localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(list)) } catch {}
  }
  const recentProjects = ref<string[]>(loadRecentProjects())

  function addRecentProject(path: string) {
    if (!path) return
    const idx = recentProjects.value.indexOf(path)
    if (idx >= 0) recentProjects.value.splice(idx, 1)
    recentProjects.value.unshift(path)
    if (recentProjects.value.length > MAX_RECENT_PROJECTS) {
      recentProjects.value.length = MAX_RECENT_PROJECTS
    }
    persistRecentProjects(recentProjects.value)
  }

  function removeRecentProject(path: string) {
    const idx = recentProjects.value.indexOf(path)
    if (idx >= 0) {
      recentProjects.value.splice(idx, 1)
      persistRecentProjects(recentProjects.value)
    }
  }
  /**
   * 工作区版本号：新建 / 打开项目时递增。
   * 各编辑器按「项目内相对路径 / 素材 id」缓存的图片、纹理必须监听它并整体丢弃：
   * 新项目会复用同名地图目录（地图1/images/绘制地图.png），路径与旧项目完全相同，
   * 不清缓存就会把上一个项目的画面画到新地图上（缩略图是新的、进去却是旧图）。
   */
  const workspaceEpoch = ref(0)
  function bumpWorkspaceEpoch() {
    workspaceEpoch.value++
  }

  const projectName = computed(() => name.value || '未命名项目')
  const isDirty = computed(() => codeDirty.value || resourceDirty.value)

  function setProject(projectRoot: string, projectName: string) {
    root.value = projectRoot
    name.value = projectName
    codeDirty.value = false
    resourceDirty.value = false
    bumpWorkspaceEpoch()
  }

  // 启动初始化只跑一次：慢机器上用户可能在初始化未结束时点「打开项目」，
  // 并发调用 init_default_project 会重复清空同一个工作区，和随后的解包抢文件
  let initPromise: Promise<string> | null = null

  async function initProject() {
    if (initialized.value) return root.value
    if (initPromise) return initPromise
    // 启动永远是全新默认项目状态（不自动恢复上次打开的项目）
    initPromise = (async () => {
      try {
        const projectRoot = await invoke<string>('init_default_project')
        root.value = projectRoot
        // 多窗口时目录名可能是 default-2 等，按实际目录名显示
        name.value = baseName(projectRoot) || 'default'
        initialized.value = true
        bumpWorkspaceEpoch()
        return projectRoot
      } catch (e) {
        console.error('[Project] 初始化失败:', e)
        // 失败后允许重试
        initPromise = null
        return ''
      }
    })()
    return initPromise
  }

  async function newProject() {
    // 先递增代次：正在进行的自动保存 / 序列化会据此中止，不会写进即将清空的工作区
    bumpWorkspaceEpoch()
    const projectRoot = await invoke<string>('init_default_project')
    root.value = projectRoot
    name.value = '未命名项目'
    bingoPath.value = null
    codeDirty.value = false
    resourceDirty.value = false
    lastError.value = ''
    bumpWorkspaceEpoch()
    return projectRoot
  }

  /** 将代码标签页写入工作目录的 code/ 文件夹 */
  async function flushCodeTabs() {
    const { useEditorStore } = await import('../stores/editor')
    const editor = useEditorStore()
    const codeDir = `${root.value}/code`
    await invoke('create_dir', { path: codeDir })

    // 只写项目自己的代码：以 gameTabs 为准，代码模式的标签只是它自己的视图，
    // 绝不能把代码模式打开/编辑的文件写进项目 code/（否则保存后重新打开项目，
    // 这些文件就会变成游戏模式的标签并被一起运行）
    const written = new Set<string>()

    for (const tab of [...editor.gameTabs]) {
      if (!tab.name) continue
      if (tab.path && !isProjectCodePath(tab.path, root.value)) continue
      let targetPath = tab.path
      if (!targetPath) {
        // 还没落盘的新标签：挑一个不冲突的文件名并回填路径。
        // 不回填的话，首次运行会再按“同名文件已存在”生成 xxx_1.py，项目里多出重复文件
        const fileName = tab.name.endsWith('.py') ? tab.name : `${tab.name}.py`
        const stem = fileName.slice(0, -3)
        let finalName = fileName
        let counter = 1
        while (await invoke<boolean>('path_exists', { path: `${codeDir}/${finalName}` })) {
          finalName = `${stem}_${counter}.py`
          counter++
        }
        targetPath = `${codeDir}/${finalName}`
        tab.path = targetPath
        tab.name = finalName
      }
      const key = normalizeComparePath(targetPath)
      if (written.has(key)) continue
      written.add(key)
      await invoke('write_file', { path: targetPath, content: tab.content })
    }

    // 项目清单：只声明当前游戏模式的项目代码文件名。
    // 下次打开这个项目时按清单载入，不再扫描 code/ 目录，
    // 代码模式另存为进该目录的文件也就永远不会变成游戏代码。
    await editor.writeGameManifest(root.value)
  }

  async function saveProject(): Promise<boolean> {
    if (!bingoPath.value || !root.value) return false
    try {
      // 所有保存入口（菜单、Ctrl/Cmd+S、切换前、关闭前）都统一冲刷编辑器，
      // 避免最后 0.3~1.5 秒的防抖修改没有进入项目包。
      await flushEditors()
      await flushCodeTabs()
      await invoke('pack_bingo', {
        workspaceDir: root.value,
        outputPath: bingoPath.value,
      })
      codeDirty.value = false
      resourceDirty.value = false
      lastError.value = ''
      const { useEditorStore } = await import('../stores/editor')
      useEditorStore().clearAllModified()
      return true
    } catch (e) {
      lastError.value = String(e instanceof Error ? e.message : e)
      console.error('[Project] 保存失败:', e)
      return false
    }
  }

  async function saveProjectAs(outputPath: string): Promise<boolean> {
    if (!root.value) return false
    try {
      // 所有保存入口（菜单、Ctrl/Cmd+S、切换前、关闭前）都统一冲刷编辑器，
      // 避免最后 0.3~1.5 秒的防抖修改没有进入项目包。
      await flushEditors()
      await flushCodeTabs()
      await invoke('pack_bingo', {
        workspaceDir: root.value,
        outputPath,
      })
      bingoPath.value = outputPath
      // Windows 路径是反斜杠，不能 split('/') 取文件名
      const fileName = baseName(outputPath).replace(/\.bc$/, '') || '未命名项目'
      name.value = fileName
      addRecentProject(outputPath)
      codeDirty.value = false
      resourceDirty.value = false
      lastError.value = ''
      const { useEditorStore } = await import('../stores/editor')
      useEditorStore().clearAllModified()
      return true
    } catch (e) {
      lastError.value = String(e instanceof Error ? e.message : e)
      console.error('[Project] 另存为失败:', e)
      return false
    }
  }

  async function openProject(bingoFilePath: string): Promise<boolean> {
    try {
      const projectRoot = root.value || await initProject()
      if (!projectRoot) throw new Error('项目工作目录未就绪')
      // 解包前先递增代次：正在进行的自动保存 / 地图序列化会立刻放弃写盘，
      // 否则旧项目的数据可能写进刚解压出来的新工作区
      bumpWorkspaceEpoch()
      await invoke('unpack_bingo', {
        bingoPath: bingoFilePath,
        targetDir: projectRoot,
      })
      // 关键：解包完成后必须把工作目录写回 root，否则 MainLayout 拿空 root 直接中断
      root.value = projectRoot
      bingoPath.value = bingoFilePath
      // Windows 路径是反斜杠，不能 split('/') 取文件名
      const fileName = baseName(bingoFilePath).replace(/\.bc$/, '') || '未命名项目'
      name.value = fileName
      addRecentProject(bingoFilePath)
      codeDirty.value = false
      resourceDirty.value = false
      lastError.value = ''
      bumpWorkspaceEpoch()
      return true
    } catch (e) {
      lastError.value = String(e instanceof Error ? e.message : e)
      console.error('[Project] 打开项目失败:', e)
      return false
    }
  }

  function setRunTarget(path: string) {
    runTarget.value = path
  }

  function markCodeDirty(dirty = true) {
    codeDirty.value = dirty
  }

  function markResourceDirty(dirty = true) {
    resourceDirty.value = dirty
  }

  function resetDirty() {
    codeDirty.value = false
    resourceDirty.value = false
  }

  return {
    root,
    name,
    bingoPath,
    runTarget,
    codeDirty,
    resourceDirty,
    initialized,
    lastError,
    workspaceEpoch,
    registerEditorFlush,
    flushEditors,
    recentProjects,
    removeRecentProject,
    bumpWorkspaceEpoch,
    projectName,
    isDirty,
    setProject,
    initProject,
    newProject,
    saveProject,
    saveProjectAs,
    openProject,
    setRunTarget,
    markCodeDirty,
    markResourceDirty,
    resetDirty,
    flushCodeTabs,
  }
})
