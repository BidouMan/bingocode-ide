<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onUnmounted, watch, watchEffect, shallowRef } from 'vue'
import type { Component } from 'vue'
import { invoke, convertFileSrc } from '@tauri-apps/api/core'
import { open, save, ask, message } from '@tauri-apps/plugin-dialog'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import JSZip from 'jszip'
import { useEditorStore } from '../../stores/editor'
import { useResourceStore } from '../../stores/resource'
import { useProjectStore } from '../../stores/project'
import { useMapStore } from '../../stores/map'
import { useRenderStore } from '../../stores/render'
import { useTerminalStore } from '../../stores/terminal'
import { useEngine } from '../../composables/useEngine'
import { useUpdater, toDisplayVersion } from '../../composables/useUpdater'
import { cleanStaleBuiltinAssets } from '../../utils/builtinAssets'
import GameCanvas from '../canvas/GameCanvas.vue'
import CodeEditor from '../editor/CodeEditor.vue'
import SpriteEditorView from '../sprite-editor/SpriteEditorView.vue'
import MapEditorView from '../map-editor/MapEditorView.vue'
import TerminalPanel from '../terminal/TerminalPanel.vue'
import UploadDrawer from '../resource-panel/UploadDrawer.vue'
import SpriteLibPage from '../resource-panel/SpriteLibPage.vue'
import MapLibraryPage from '../resource-panel/MapLibraryPage.vue'
import MapResourceLibPage from '../resource-panel/MapResourceLibPage.vue'
import SoundLibPage from '../resource-panel/SoundLibPage.vue'
import PaintEditorPage from '../paint-editor/PaintEditorPage.vue'
import FramePickerPage from '../resource-panel/FramePickerPage.vue'
import {
  appendFramesToSprite,
  writePaintSidecarAt,
  deletePaintSidecarAt,
  type PaintSidecarFrame,
} from '../../composables/appendSpriteFrames'
import { useTileAssetImport } from '../../composables/useTileAssetImport'
import HelpPanel from '../help/HelpPanel.vue'
import PythonHelpPanel from '../help/PythonHelpPanel.vue'
import AiChatPanel from '../help/AiChatPanel.vue'
import { openHelpDocs } from '../help/HelpDocsOpener'
import PluginManager from '../common/PluginManager.vue'
import AccountManagerDialog from '../common/AccountManagerDialog.vue'
import UpdateDialog from '../common/UpdateDialog.vue'
import FileExplorer from '../file-explorer/FileExplorer.vue'
import SnippetPanel from '../sidebar/SnippetPanel.vue'
import LearnPanel from '../sidebar/LearnPanel.vue'
import SearchPanel from '../sidebar/SearchPanel.vue'
import OutlinePanel from '../sidebar/OutlinePanel.vue'
import { useFileExplorerStore } from '../../stores/fileExplorer'
import { isProjectCodePath, samePath, baseName } from '../../utils/projectPath'
import iconLogo from '../../assets/icons/logo.svg'
import iconFile from '../../assets/icons/icon--file.svg'
import iconCodeEdit from '../../assets/icons/代码编辑.svg'
import iconSprite from '../../assets/icons/角色精灵.svg'
import iconMap from '../../assets/icons/addons.svg'
import iconNewMap from '../../assets/icons/新建地图.svg'
import iconCodeOpen from '../../assets/icons/codemode_打开.svg'
import iconCodeSave from '../../assets/icons/codemode_保存.svg'
import iconCodeRun from '../../assets/icons/codemode_运行.svg'
import iconCodeStop from '../../assets/icons/codemode_停止.svg'
import iconSettings from '../../assets/icons/icon--settings.svg'
import iconHelp from '../../assets/icons/help.svg'
import iconPlay from '../../assets/icons/icon--play.svg'
import iconStop from '../../assets/icons/icon--stop-all.svg'
import iconFullscreen from '../../assets/icons/icon--fullscreen.svg'
import iconUnfullscreen from '../../assets/icons/icon--unfullscreen.svg'
import iconFps from '../../assets/icons/fps.svg'
import iconCollision from '../../assets/icons/hitbox.svg'
import iconStats from '../../assets/icons/performance.svg'
import iconPython from '../../assets/icons/python_file_1.svg'
import iconUndo from '../../assets/icons/undo.svg'
import iconRedo from '../../assets/icons/redo.svg'
import iconSoundIcon from '../../assets/icons/sound_icon.svg'
import iconCodeFormat from '../../assets/icons/code_fomat.svg'
import iconAddOne from '../../assets/icons/add-one.svg'
import iconReduceOne from '../../assets/icons/reduce-one.svg'
import { useThemeStore } from '../../stores/theme'
import { useSettingsStore } from '../../stores/settings'
import { defaultMapGridSize } from '../../utils/coords'
import { normalizeSpriteThumb } from '../../utils/spriteThumb'

const editorStore = useEditorStore()
const resourceStore = useResourceStore()
const projectStore = useProjectStore()
const mapStore = useMapStore()
const renderStore = useRenderStore()
const terminalStore = useTerminalStore()
const themeStore = useThemeStore()
const settingsStore = useSettingsStore()
const fileExplorerStore = useFileExplorerStore()
const engine = useEngine()
const { importTileImage } = useTileAssetImport()

// 启动加载页收起时通知引擎开跑：引擎在 GAME_READY 后一直等待这个信号，
// 保证加载页还盖着时角色不动（不能只靠 pause，学生代码里的 move() 仍会执行）
watch(() => renderStore.startupPending, (pending, wasPending) => {
  if (wasPending && !pending && editorStore.isRunning) engine.sendStart()
})

// 启动进度由布局自己的帧循环推进，不依赖 GameCanvas 的 ticker：
// 准备阶段和杀死旧进程阶段游戏还没进入 running 状态，画布 ticker 是停着的，
// 靠它推进进度会让进度条在这段时间卡住不动
watchEffect((onCleanup) => {
  if (!renderStore.isLoadingTextures) return
  let raf = 0
  const step = () => {
    renderStore.tickStartupProgress()
    raf = requestAnimationFrame(step)
  }
  raf = requestAnimationFrame(step)
  onCleanup(() => cancelAnimationFrame(raf))
})

// loading进度：由 render store 按启动阶段平滑推进，不再只按贴图数量算（会卡 0% 后跳满）
const loadingProgress = computed(() => Math.round(renderStore.startupProgress))

// change_page: 0=编辑器, 1=全屏, 2=地图库, 3=角色库, 4=素材库, 5=声音库, 6=角色绘制器, 7=造型选帧库, 8=素材整理(dev)
const currentPage = ref(0)
// 库页面用 v-show 常驻挂载，key 递增强制每次打开时重建组件：
// 重置默认 tab/分类，并让 onMounted 的目录重扫真正生效
const mapLibPageKey = ref(0)
const mapResLibPageKey = ref(0)
/** 内置资源库打开范围：图层面板只给图像资源，图块面板只给图块资源 */
const mapResLibScope = ref<'image' | 'tile'>('image')
// 开发工具页 + 菜单：只在 dev 构建里动态引入，正式包的 dist 里不会有这些 chunk
const AssetStudioPage = shallowRef<Component | null>(null)
const DevMenu = shallowRef<Component | null>(null)
if (import.meta.env.DEV) {
  import('../resource-panel/AssetStudioPage.vue').then(mod => { AssetStudioPage.value = mod.default })
  import('./DevMenu.vue').then(mod => { DevMenu.value = mod.default })
}
const assetStudioKey = ref(0)
const spriteLibPageKey = ref(0)
const paintPageKey = ref(0)
const framePickerKey = ref(0)
/** 绘制页编辑目标（造型抽屉/双击帧时非空；资源抽屉「绘制角色」时为 null = 新建） */
const paintTarget = ref<{ id: string; name: string; path: string } | null>(null)
/** 绘制页打开方式：edit = 双击帧（选中该帧）；newFrame = 抽屉（自动新建空白帧） */
const paintOpenMode = ref<'edit' | 'newFrame'>('newFrame')
const paintInitialFrameIndex = ref(0)
/** 地图绘制目标：从地图编辑器「绘制图层」/双击图像图层进入时非空（null = 角色绘制） */
const mapPaintTarget = ref<{
  mapId: string
  mapName: string
  /** 已有图片的项目相对路径；空 = 新建图像图层 */
  imagePath: string
  width: number
  height: number
  /** 新建时的插入位置（当前激活图层索引；-1 = 顶层） */
  insertIndex: number
} | null>(null)
/** 资源抽屉「绘制地图」：空白画板绘制，保存后生成一张新地图（不插入当前地图） */
const mapPaintNewMap = ref(false)
/** 绘制页模式：地图绘制目标存在或新建地图绘制时视为地图图像模式 */
const paintMode = computed<'sprite' | 'mapImage'>(() => (mapPaintTarget.value || mapPaintNewMap.value ? 'mapImage' : 'sprite'))
/** 绘制页画板尺寸：编辑地图图像用目标尺寸，新建地图绘制用默认一屏大小 */
const paintBoardSize = computed(() => mapPaintTarget.value
  ? { w: mapPaintTarget.value.width, h: mapPaintTarget.value.height }
  : { w: 640, h: 480 })
/** 再次编辑已有地图图像时的绝对路径 */
const mapPaintExistingAbs = computed(() => {
  const t = mapPaintTarget.value
  return t && t.imagePath ? `${projectStore.root}/${t.imagePath}` : null
})
/** 角色编辑器实例：追加帧后强制重载帧列表 */
const spriteEditorRef = ref<{ reload: () => Promise<void> } | null>(null)
/** 地图编辑器实例：内置资源库选图后直接放置为图片图层 / 素材整理页进入绘制测试 */
const mapEditorRef = ref<{
  placeImageResource: (path: string) => Promise<void>
  startTileTest: (items: Array<{ path: string; name: string; assetKind?: 'tile' | 'tileset' }>) => Promise<void>
  reloadImages: () => void
  renderNow: () => Promise<void>
  refreshTransformBox: () => void
} | null>(null)
/** 绘制页实例：顶部菜单切页前先自动保存 */
const paintPageRef = ref<{ saveBeforeLeave: () => Promise<boolean> } | null>(null)
watch(currentPage, (page) => {
  if (page === 2) mapLibPageKey.value++
  else if (page === 4) mapResLibPageKey.value++
  else if (page === 8) assetStudioKey.value++
  else if (page === 3) spriteLibPageKey.value++
  else if (page === 6) paintPageKey.value++
  else if (page === 7) framePickerKey.value++
})
// 控制台面板可见性：状态在 terminal store 中（引擎有输出自动弹出、手动停止收回）
const consoleVisible = computed({
  get: () => terminalStore.consoleVisible,
  set: (v) => { terminalStore.consoleVisible = v },
})
// 切换游戏/代码模式时自动停止运行中的程序，避免两套模式的运行状态串台
watch(() => editorStore.isGameMode, () => {
  if (editorStore.isRunning) {
    engine.stop()
  }
})

/**
 * 顶部模式开关。两种模式完全隔离：切换时不做任何跨模式的标签读写、磁盘刷新或
 * 项目代码补加载，各自保留自己的标签与状态，绝不互相污染。
 * 运行中的程序会在 isGameMode 变化时自动停止。
 */
function onToggleGameMode() {
  closeFileMenu()
  closeIdeProjectMenu()
  editorStore.toggleGameMode()
}
const canvasOffsetX = ref(0)
/** 全屏页实际游戏画面矩形：加载遮罩只覆盖这块，不铺满整个窗口 */
const canvasRect = ref<{ left: number; top: number; width: number; height: number } | null>(null)
function onCanvasRectUpdate(rect: { left: number; top: number; width: number; height: number }) {
  canvasOffsetX.value = rect.left
  canvasRect.value = rect
}
/** 全屏加载遮罩定位到游戏画面区域；矩形未知时退化为铺满 */
const fullscreenLoadingStyle = computed(() => {
  const r = canvasRect.value
  if (!r || r.width <= 0 || r.height <= 0) return {}
  return {
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
  }
})
const consoleExpanded = ref(true)
const fileMenuVisible = ref(false)
/** 游戏模式「打开最近项目」二级菜单 */
const fileRecentSubmenuVisible = ref(false)
/** 代码模式的「项目」下拉面板（与游戏模式的项目菜单结构对齐） */
const ideProjectMenuVisible = ref(false)
const ideRecentSubmenuVisible = ref(false)
const settingsMenuVisible = ref(false)
const settingsSubmenu = ref<string | null>(null)
/** 引擎设置内的二级菜单（默认图块尺寸） */
const engineSubmenu = ref<string | null>(null)
const selectedResource = ref<string | null>(null)
const helpVisible = ref(false)
const aiChatVisible = ref(false)
const pluginManagerVisible = ref(false)
const accountManagerVisible = ref(false)
const ideExplorerVisible = ref(true)
const hasUpdate = ref(false)
const ideActivePanel = ref<'files' | 'search' | 'outline' | 'snippets' | 'learn'>('files')
const sidePanelWidth = ref(240)
const isResizingSidePanel = ref(false)

// 角色缩略图缓存（缩略图已按固定画布烤好，列表里再按格子尺寸缩小显示，走平滑即可）
const spriteThumbnails = ref<Record<string, string>>({})
// 地图缩略图缓存
const mapThumbnails = ref<Record<string, string>>({})
// 角色右键菜单
const spriteContextMenu = ref<{ show: boolean; x: number; y: number; item: { id: string; name: string } | null }>({ show: false, x: 0, y: 0, item: null })
const spriteRenameId = ref<string | null>(null)

// 代码资源管理
const codeContextMenu = ref<{ show: boolean; x: number; y: number; item: { id: string; name: string } | null }>({ show: false, x: 0, y: 0, item: null })
const codeRenameId = ref<string | null>(null)

// 标签页右键菜单
const tabContextMenu = ref<{ show: boolean; x: number; y: number; index: number }>({ show: false, x: 0, y: 0, index: -1 })

function onTabContextMenu(e: MouseEvent, index: number) {
  e.preventDefault()
  e.stopPropagation()
  tabContextMenu.value = { show: true, x: e.clientX, y: e.clientY, index }
}

function closeTabCtxMenu() {
  tabContextMenu.value.show = false
}

function tabCtxClose() {
  const idx = tabContextMenu.value.index
  closeTabCtxMenu()
  editorStore.closeTab(idx)
}

function tabCtxCloseOthers() {
  const idx = tabContextMenu.value.index
  closeTabCtxMenu()
  editorStore.closeOtherTabs(idx)
}

function tabCtxCloseToRight() {
  const idx = tabContextMenu.value.index
  closeTabCtxMenu()
  editorStore.closeTabsToRight(idx)
}

function tabCtxCloseAll() {
  closeTabCtxMenu()
  editorStore.closeAllTabs()
}
const codeRenameValue = ref('')
const spriteRenameValue = ref('')

// 地图右键菜单
const mapContextMenu = ref<{ show: boolean; x: number; y: number; item: { id: string; name: string } | null }>({ show: false, x: 0, y: 0, item: null })
const mapRenameId = ref<string | null>(null)
const mapRenameValue = ref('')

// 声音右键菜单
const soundContextMenu = ref<{ show: boolean; x: number; y: number; item: { id: string; name: string } | null }>({ show: false, x: 0, y: 0, item: null })
const soundRenameId = ref<string | null>(null)
const soundRenameValue = ref('')

// 角色列表变化时立即加载缩略图
async function loadAllSpriteThumbnails() {
  const promises = resourceStore.sprites
    .filter(item => item.path && !spriteThumbnails.value[item.id])
    .map(item => loadSpriteThumbnail(item))
  await Promise.all(promises)
}

watch(() => [...resourceStore.sprites], loadAllSpriteThumbnails)

onMounted(loadAllSpriteThumbnails)

// 地图缩略图：只在切换到地图标签时刷新（不用实时）
async function loadAllMapThumbnails() {
  const promises = resourceStore.maps
    .filter(item => item.path)
    .map(item => loadMapThumbnail(item))
  await Promise.all(promises)
}

// 判断文件名是否为图片扩展名（用于精灵资源重载时区分图片角色与 .bgs 目录）
const IMAGE_FILE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp']
function isImageFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase()
  return IMAGE_FILE_EXTS.some(ext => lower.endsWith(ext))
}

/** 工作区切换计数：新建/打开项目时递增，用于中断上一次未完成的资源加载 */
let workspaceEpoch = 0

/**
 * 新建/打开项目时清空编辑器内存状态（地图场景、缩略图缓存、选中项），
 * 避免上一个项目的数据在新项目里残留或被读到。
 * 调用前需保证 resourceStore 已清空。
 */
function resetEditorWorkspaces() {
  workspaceEpoch++
  mapStore.newMap()
  selectedResource.value = null
  mapThumbnails.value = {}
  spriteThumbnails.value = {}
  terminalStore.clear()
  resetPaintTargets()
}

/**
 * 新建 / 打开项目时绘制页可能还挂着上一个项目的目标（地图图像 / 角色）。
 * 不清掉的话保存会按旧的名字写进新项目的同名目录，凭空造出一份不属于新项目的地图。
 * 项目已切换，画板内容也不再属于任何项目，直接丢弃并回到主页面。
 */
function resetPaintTargets() {
  mapPaintTarget.value = null
  mapPaintNewMap.value = false
  paintTarget.value = null
  if (currentPage.value === 6) switchPage(0)
}

/**
 * 从工作目录预加载项目资源（代码/地图/精灵/声音）。
 * 供文件菜单"打开项目"成功后调用。
 * 调用前需保证 projectStore.root 已指向有效工作目录、旧数据已清空。
 */
async function loadProjectResources(root: string) {
  if (!root) return
  // 加载期间工作区被切换（新建/再打开项目）时立即终止，避免旧项目资源混进新项目
  const epoch = workspaceEpoch
  const stale = () => epoch !== workspaceEpoch
  // 把游戏模式切到「代码编辑」子页面
  editorStore.setActiveEditorMode('code')
  editorStore.setResourceTab('sprite')

  // ── 预加载代码文件 ──
  // 项目代码只归游戏模式：代码模式是独立 IDE，只显示它自己打开的工作区文件，
  // 打开 / 新建项目绝不能把项目代码灌进代码模式的标签页。
  // 只按项目清单载入，不扫描目录，避免代码模式写进 code/ 的文件被当成游戏代码
  try {
    await editorStore.loadGameProjectTabs(root)
  } catch { /* code 目录可能不存在 */ }

  // ── 预加载地图资源 ──
  try {
    const mapEntries = await invoke<string[]>('list_dir', { path: `${root}/assets/maps` })
    for (const entry of mapEntries) {
      if (stale()) return
      const mapName = entry.replace(/\/$/, '')
      const jsonPath = `${root}/assets/maps/${mapName}/map.json`
      const exists = await invoke<boolean>('path_exists', { path: jsonPath })
      if (stale()) return
      if (!exists) continue
      const json = await invoke<string>('read_file', { path: jsonPath })
      if (stale()) return
      const saveData = JSON.parse(json)
      const { deserializeMap } = await import('../../utils/mapSerializer')
      const mapData = deserializeMap(saveData)
      // 目录名为准：旧存档内部 name 可能是改名前的残留，会导致保存写回旧目录
      mapData.name = mapName
      if (stale()) return
      const mapId = resourceStore.addItem({ name: mapName, type: 'map', path: `${root}/assets/maps/${mapName}` })
      resourceStore.setCachedMapData(mapId, mapData)
    }
  } catch { /* assets/maps 可能不存在 */ }

  // ── 预加载精灵资源 ──
  try {
    const spriteEntries = await invoke<string[]>('list_dir', { path: `${root}/assets/sprites` })
    for (const entry of spriteEntries) {
      if (stale()) return
      const dirName = entry.replace(/\/$/, '')
      if (!dirName) continue
      const dirPath = `${root}/assets/sprites/${dirName}`
      // 图片角色（单文件）store 名去掉扩展名，与上传时的命名保持一致
      const name = isImageFileName(dirName) ? dirName.replace(/\.[^.]+$/, '') : dirName
      resourceStore.addItem({ name, type: 'sprite', path: dirPath })
    }
  } catch { /* assets/sprites 可能不存在 */ }

  // ── 预加载声音资源 ──
  try {
    const soundFiles = await invoke<string[]>('list_dir', { path: `${root}/assets/sounds` })
    for (const file of soundFiles) {
      if (stale()) return
      if (file.endsWith('.wav') || file.endsWith('.mp3') || file.endsWith('.ogg')) {
        const name = file.replace(/\.\w+$/, '')
        resourceStore.addItem({ name, type: 'sound', path: `${root}/assets/sounds/${file}` })
      }
    }
  } catch { /* assets/sounds 可能不存在 */ }

  if (stale()) return

  // 刷新缩略图（并行加载，不阻塞后续流程）
  Promise.all([loadAllSpriteThumbnails(), loadAllMapThumbnails()])

  // 切换到第一个代码标签（如有）
  if (editorStore.currentTabs.length > 0) {
    editorStore.setActiveTab(0)
  }
  // 确保回到主页面
  currentPage.value = 0
}

// 地图列表变化时不自动加载缩略图（改为切换标签时刷新）
watch(() => editorStore.resourceTab, (tab) => {
  if (tab === 'map') {
    // 切换到地图标签时补齐还没加载的缩略图（不清空缓存：清空后重读可能撞上保存写盘，读到空白/残缺图）
    loadAllMapThumbnails()
  }
})

// 新增地图资源时立即加载缩略图（不需要等切换标签）
watch(() => resourceStore.maps.length, () => {
  if (editorStore.resourceTab === 'map') {
    loadAllMapThumbnails()
  }
})

// 监听编辑器模式切换（从地图编辑器返回时补齐缩略图）
watch(() => editorStore.activeEditorMode, (mode) => {
  if (mode !== 'map' && editorStore.resourceTab === 'map') {
    // 已缓存的缩略图直接保留：保存完成时会通过 onMapThumbnailUpdated 写入最新快照，
    // 清空缓存重读反而会在保存写盘期间读到空/残缺的 thumbnail.png，导致缩略图变空白
    loadAllMapThumbnails()
  }
})

onMounted(loadAllMapThumbnails)

// 启动时静默检查更新，只显示圆点提示，不弹窗
// 窗口标题原样显示当前版本（含 -beta.N），不做映射/截断，方便按用户截图确认具体版本
onMounted(async () => {
  try {
    const { getVersion } = await import('@tauri-apps/api/app')
    await getCurrentWebviewWindow().setTitle(`BingoCode IDE v${toDisplayVersion(await getVersion())}`)
  } catch (_e) {
    // 静默失败，保留 tauri.conf.json 里的静态标题
  }
})

onMounted(async () => {
  // 多窗口：只有主窗口做后台检查更新，避免每个窗口各查一遍、各弹一次
  if (getCurrentWebviewWindow().label !== 'main') return
  try {
    const { check } = await import('@tauri-apps/plugin-updater')
    const update = await check()
    if (update) {
      hasUpdate.value = true
    }
  } catch (_e) {
    // 静默失败
  }
})

// 新项目不预创建地图，用户通过按钮创建
onMounted(async () => {
  const t0 = performance.now()
  themeStore.initTheme()
  // 记录初始化前的代次：如果初始化期间用户已经打开 / 新建了项目（慢机器上启动清理较慢时
  // 完全可能发生），下面的「重置成默认空项目」必须立刻放弃，否则会把刚打开的项目
  // 的资源卡片、代码标签整个清掉，只剩一个空的默认脚本。
  const alreadyInitialized = projectStore.initialized
  const epochBeforeInit = projectStore.workspaceEpoch
  await projectStore.initProject()
  // 首次初始化会推进一次代次；已初始化（如开发时热更新重挂载）则以当前代次为基准
  const startupEpoch = alreadyInitialized ? epochBeforeInit : epochBeforeInit + 1
  if (projectStore.workspaceEpoch !== startupEpoch || projectStore.bingoPath) {
    console.log('[Perf] Startup: 用户已切换项目，跳过默认项目重置')
    return
  }

  // 启动永远是全新默认项目：清空游戏模式的残留状态。
  // default 目录每次启动都会被 init_default_project 清空，
  // localStorage 里恢复的旧标签都是指向已删文件的幽灵，全部丢弃。
  // 代码模式是独立 IDE，启动时保持空白，不受项目初始化影响。
  resourceStore.clearAllResources()
  resetEditorWorkspaces()
  renderStore.clearAll()
  editorStore.gameTabs.splice(0, editorStore.gameTabs.length)
  editorStore.gameActiveTabIndex = 0

  // 创建默认空代码文件（与"新建项目"一致，只保留一个 游戏脚本_1.py）
  // 该文件只属于游戏模式；代码模式是独立 IDE，未打开文件夹时保持空白，
  // 不能在这里把游戏模式的默认项目代码读进代码模式
  if (projectStore.root) {
    const projectRoot = projectStore.root
    const name = '游戏脚本_1.py'
    editorStore.setActiveEditorMode('code')
    await invoke('create_dir', { path: `${projectRoot}/code` })
    // 每次 await 后都检查代次：中途打开项目时绝不能继续写默认文件/清单
    if (projectStore.workspaceEpoch !== startupEpoch) return
    await invoke('write_file', { path: `${projectRoot}/code/${name}`, content: '' })
    if (projectStore.workspaceEpoch !== startupEpoch) return
    // 只给默认文件挂上路径，绝不扫描 code/ 目录：那里可能残留上一个会话、
    // 代码模式或旧项目包写进去的文件，一旦被扫描进来就会被游戏运行一起执行
    editorStore.resetGameTabsToDefault(projectRoot, name)
    await editorStore.writeGameManifest(projectRoot)
  }
  console.log(`[Perf] Startup: ${(performance.now() - t0).toFixed(0)}ms`)

  // 后台清理覆盖安装残留的旧内置素材（不阻塞启动，无写权限时静默跳过）
  void cleanStaleBuiltinAssets()
})

// 代码编辑器右键菜单事件
window.addEventListener('editor-run', () => { toggleRun() })
window.addEventListener('editor-format', () => { ideFormatCode() })
window.addEventListener('editor-save', () => { ideSaveFile() })
window.addEventListener('click', () => { closeTabCtxMenu() })
window.addEventListener('contextmenu', () => { closeTabCtxMenu() })

// 游戏模式：Cmd/Ctrl+S 保存项目（未保存过弹保存窗口，已保存过直接覆盖旧文件）
// Monaco 编辑器内按键被其自身命令拦截（不冒泡到 window），因此编辑器内
// 通过 game-save 事件、编辑器外通过 keydown 监听，两个入口汇合到这里
let _savingProject = false
// 项目操作必须串行：快速双击“打开最近项目”或在打开途中按 Ctrl+S，
// 不能让两个解包 / 打包流程交错使用同一个工作区。
let fileMenuBusy = false
async function runGameSave() {
  if (_savingProject) return
  _savingProject = true
  try {
    await fileMenuAction('save')
  } finally {
    _savingProject = false
  }
}
window.addEventListener('game-save', () => { runGameSave() })
function onGameSaveShortcut(e: KeyboardEvent) {
  if (!editorStore.isGameMode) return
  if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 's') return
  e.preventDefault()
  runGameSave()
}
onMounted(() => window.addEventListener('keydown', onGameSaveShortcut))
onUnmounted(() => window.removeEventListener('keydown', onGameSaveShortcut))

// 退出保护：有未保存代码时弹窗提示（Tauri 原生窗口关闭；纯浏览器 dev 环境静默跳过）
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _appWindow: any = null
try {
  _appWindow = getCurrentWebviewWindow()
} catch {
  /* 非 Tauri 环境忽略（浏览器 dev 模式仍可用；桌面端正常注册） */
}
let pendingClose = false

if (_appWindow) {
  _appWindow.onCloseRequested(async (e: { preventDefault: () => void }) => {
    if (pendingClose) return
    // 保存 / 打开还在进行时不能关闭，否则用户会在项目包尚未写完时退出
    if (fileMenuBusy) {
      e.preventDefault()
      await message('正在保存或打开项目，请完成后再关闭窗口。', { title: '项目操作进行中' })
      return
    }
    if (editorStore.hasUnsavedTabs || projectStore.resourceDirty) {
      e.preventDefault()
      const shouldSave = await ask('有未保存的代码或素材，是否保存？', { title: '未保存的内容', kind: 'warning' })
      if (shouldSave) {
        // 游戏模式里「+」新建但还没运行过的标签没有路径，先落到项目 code/ 再保存其余文件，
        // 否则这类标签的内容会随窗口关闭直接丢掉
        await projectStore.flushCodeTabs().catch(() => {})
        await editorStore.saveAllModifiedTabs()
        // saveProject / saveProjectAs 内部会先冲刷角色 / 地图编辑器再打包。
        // 保存失败或用户取消另存为时必须中止关闭，不能“选了保存却仍丢数据”。
        let saved = true
        if (projectStore.bingoPath) {
          saved = await projectStore.saveProject()
        } else if (
          hasUnsavedProjectResources() ||
          editorStore.gameTabs.some(tab => tab.content.trim().length > 0)
        ) {
          const path = await save({
            title: '保存项目',
            filters: [{ name: 'BingoCode 项目', extensions: ['bc'] }],
            defaultPath: `${projectStore.name || '未命名项目'}.bc`,
          })
          if (!path) return
          saved = await projectStore.saveProjectAs(path)
        }
        if (!saved) {
          await message(projectStore.lastError || '保存失败，请重试。窗口未关闭。', {
            title: '保存项目失败',
            kind: 'error',
          })
          return
        }
      }
    }
    pendingClose = true
    await _appWindow.close?.()
  })
}

// 自动选中第一个资源
function autoSelectFirst() {
  const tab = editorStore.resourceTab
  if (tab === 'sprite') {
    if (resourceStore.sprites.length > 0 && !resourceStore.selectedSpriteId) {
      resourceStore.selectedSpriteId = resourceStore.sprites[0].id
    }
  } else if (tab === 'map') {
    if (resourceStore.maps.length > 0 && !selectedResource.value) {
      selectedResource.value = resourceStore.maps[0].id
    }
  } else if (tab === 'sound') {
    if (resourceStore.sounds.length > 0 && !selectedResource.value) {
      selectedResource.value = resourceStore.sounds[0].id
    }
  }
}

// 切换标签时自动选中第一个
watch(() => editorStore.resourceTab, autoSelectFirst)

// 列表变化时保持选中有效
watch(() => [...resourceStore.maps], () => {
  if (editorStore.resourceTab === 'map') {
    if (resourceStore.maps.length > 0 && !resourceStore.maps.find(m => m.id === selectedResource.value)) {
      selectedResource.value = resourceStore.maps[0].id
    } else if (resourceStore.maps.length === 0) {
      selectedResource.value = null
    }
  }
})

watch(() => [...resourceStore.sounds], () => {
  if (editorStore.resourceTab === 'sound') {
    if (resourceStore.sounds.length > 0 && !resourceStore.sounds.find(s => s.id === selectedResource.value)) {
      selectedResource.value = resourceStore.sounds[0].id
    } else if (resourceStore.sounds.length === 0) {
      selectedResource.value = null
    }
  }
})

watch(() => [...resourceStore.sprites], () => {
  if (editorStore.resourceTab === 'sprite') {
    if (resourceStore.sprites.length > 0 && !resourceStore.sprites.find(s => s.id === resourceStore.selectedSpriteId)) {
      resourceStore.selectedSpriteId = resourceStore.sprites[0].id
    } else if (resourceStore.sprites.length === 0) {
      resourceStore.selectedSpriteId = null
    }
  }
})

// 初始化时也自动选中
onMounted(autoSelectFirst)

function toggleFileMenu() {
  fileMenuVisible.value = !fileMenuVisible.value
  if (!fileMenuVisible.value) fileRecentSubmenuVisible.value = false
}

function closeFileMenu() {
  fileMenuVisible.value = false
  fileRecentSubmenuVisible.value = false
}

function toggleSettingsMenu() {
  settingsMenuVisible.value = !settingsMenuVisible.value
  settingsSubmenu.value = null
  engineSubmenu.value = null
}

function closeSettingsMenu() {
  settingsMenuVisible.value = false
  settingsSubmenu.value = null
  engineSubmenu.value = null
}

/** 性能模式：切换后立刻通知正在运行的引擎，未运行则下次启动生效 */
function onTogglePerfMode() {
  const next = !settingsStore.perfMode
  settingsStore.setPerfMode(next)
  if (editorStore.isRunning) engine.sendPerfMode(next)
}

// ─── 开发模式菜单（仅 dev 构建可见，菜单 UI 在 DevMenu.vue）───
/** 开发工具：内置素材整理页（独立页面，支持多选批量操作） */
function openAssetStudio() {
  currentPage.value = 8
}

// 侧边栏拖拽调整宽度
function startResizeSidePanel(e: MouseEvent) {
  e.preventDefault()
  isResizingSidePanel.value = true
  const startX = e.clientX
  const startWidth = sidePanelWidth.value
  const minW = 180
  const maxW = 480

  function onMove(ev: MouseEvent) {
    const delta = ev.clientX - startX
    const newWidth = Math.min(maxW, Math.max(minW, startWidth + delta))
    sidePanelWidth.value = newWidth
  }
  function onUp() {
    isResizingSidePanel.value = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}

function onHelpClick(e: MouseEvent) {
  if (e.metaKey || e.ctrlKey) {
    // Cmd/Ctrl + 点击 → 打开 AI 助手
    aiChatVisible.value = true
    helpVisible.value = false
  } else {
    // 普通点击 → 打开帮助文档
    helpVisible.value = !helpVisible.value
    aiChatVisible.value = false
  }
}

async function onOpenHelpDocs() {
  closeSettingsMenu()
  try {
    await openHelpDocs()
  } catch (error) {
    console.error('打开帮助文档失败:', error)
  }
}

// 内置更新日志随安装包一起分发，离线也能看到当前版本的更新说明
async function readBundledChangelog(): Promise<string> {
  try {
    const mod = await import('../../../CHANGELOG_USER.md?raw')
    return (mod.default as string) || ''
  } catch {
    return ''
  }
}

// 从内置日志中提取某个版本（如 "v0.7.0"、"未发布"）的章节内容
function extractChangelogSection(content: string, key: string): string {
  if (!content || !key) return ''
  const target = key.replace(/^v/, '')
  const lines = content.split('\n')
  const start = lines.findIndex((line) => {
    if (!line.startsWith('## ')) return false
    const name = line.slice(3).trim().split(/[\s（(]/)[0]
    return name === key || name.replace(/^v/, '') === target
  })
  if (start < 0) return ''
  const body: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break
    body.push(lines[i])
  }
  return body.join('\n').trim()
}

// 找不到对应版本时回退到最新一条（静默修复版本沿用上一版的说明，不单独对外写）
function extractChangelogNotes(content: string, key: string): string {
  const exact = extractChangelogSection(content, key)
  if (exact) return exact
  if (!content) return ''
  const lines = content.split('\n')
  const start = lines.findIndex((line) => line.startsWith('## '))
  if (start < 0) return ''
  const body: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break
    body.push(lines[i])
  }
  return body.join('\n').trim()
}

async function checkUpdate() {
  closeSettingsMenu()
  try {
    const changelog = await readBundledChangelog()

    // 开发预览：优先展示「未发布」章节，方便随时预览更新日志的排版效果
    if (import.meta.env.DEV) {
      const preview = extractChangelogSection(changelog, '未发布')
      if (preview) {
        hasUpdate.value = true
        window.dispatchEvent(new CustomEvent('app-update-available', {
          detail: { version: '未发布', body: preview },
        }))
        return
      }
    }

    // 走 Tauri 更新插件：请求由 Rust 侧发起，不受网页跨域（CORS）限制。
    // 注意：不能改用网页 fetch() 取 latest.json，正式包里会被 GitHub 的 CORS 拦截而报「无法获取更新信息」。
    const { check } = await import('@tauri-apps/plugin-updater')
    const update = await check()

    if (update) {
      const version = update.version.replace(/^v/, '')
      hasUpdate.value = true
      window.dispatchEvent(new CustomEvent('app-update-available', {
        detail: {
          version,
          // 优先用服务端 notes（latest.json），读不到时回退到内置日志
          body: update.body || extractChangelogNotes(changelog, toDisplayVersion(version)),
        },
      }))
      return
    }

    // 已是最新版：展示当前安装版本的更新说明（读内置日志，不联网）
    let currentVersion = ''
    try {
      const { getVersion } = await import('@tauri-apps/api/app')
      currentVersion = await getVersion()
    } catch { /* ignore */ }

    hasUpdate.value = false
    window.dispatchEvent(new CustomEvent('app-update-none', {
      detail: {
        version: currentVersion || '当前版本',
        notes: extractChangelogNotes(changelog, toDisplayVersion(currentVersion)),
      },
    }))
  } catch (e: unknown) {
    console.error('检查更新失败:', e)
    window.dispatchEvent(new CustomEvent('app-update-error', {
      detail: { message: '暂时连不上更新服务器，请稍后再试。当前版本可以正常使用。' },
    }))
  }
}

function openSettingsSubmenu(name: string) {
  settingsSubmenu.value = name
  engineSubmenu.value = null
}

// ====== 引擎设置：新建地图的默认图块尺寸 ======
const defaultTileSizeChoices = [16, 32, 64]

// 当前工作区里是否有「只存在于工作区」的素材（上传的角色 / 地图 / 音效）。
// 这些素材只有在保存项目打进 .bc 后才能恢复，切换项目前必须确保已经保存。
function hasUnsavedProjectResources(): boolean {
  return (
    resourceStore.sprites.length > 0 ||
    resourceStore.maps.length > 0 ||
    resourceStore.sounds.length > 0
  )
}

async function fileMenuAction(action: string, payload?: { path?: string }) {
  // 退出 / 新建窗口不触碰当前工作区，不需要进入项目 IO 锁
  if (action === 'exit' || action === 'newWindow') {
    await runFileMenuAction(action, payload)
    return
  }
  if (fileMenuBusy) return
  fileMenuBusy = true
  try {
    await runFileMenuAction(action, payload)
  } finally {
    fileMenuBusy = false
  }
}

async function runFileMenuAction(action: string, payload?: { path?: string }) {
  closeFileMenu()

  // 打开最近项目：路径可能已失效，先检查；失效就清理记录，不打断当前项目
  if (action === 'openRecent') {
    const target = payload?.path
    if (!target) return
    const exists = await invoke<boolean>('path_exists', { path: target })
    if (!exists) {
      projectStore.removeRecentProject(target)
      await message('项目文件已不存在，已从「打开最近项目」中移除。', { title: '打开最近项目' })
      return
    }
  }

  // 新建窗口只是再开一个独立窗口，不碰当前项目，绝不能停止当前正在运行的游戏
  if (action === 'newWindow') {
    try {
      await invoke('create_window')
    } catch (e) {
      console.error('[MainLayout] 新建窗口失败:', e)
    }
    return
  }

  // 任何项目操作都先停止运行
  if (editorStore.isRunning) {
    if (action === 'new' || action === 'open' || action === 'openRecent') {
      // 新建/打开项目会清空并重写工作目录：先等停止请求真正发到后端，
      // Windows 上文件被运行中的 Python 占用时会删除失败，导致旧项目文件残留
      await engine.stop()
      renderStore.clearAll()
    } else {
      // 保存/另存为只是写文件 + 打包，保留最后一帧定格，
      // 与学生点「停止」按钮的体验一致（原先无条件 clearAll，导致运行中保存时画布被清空）。
      engine.stop()
    }
  }

  // 切换项目前：新建/打开会用新的工作区整体替换当前项目（同一目录会被清空）。
  // 已经保存过 .bc 的项目先无条件写回该文件——上传的角色 / 地图 / 音效只存在于工作区，
  // 必须打进 .bc 才能在下次打开时恢复；只判断「代码标签有没有改动」会漏掉这些素材，
  // 导致「资源面板里看得到、重新打开项目后运行却说找不到角色 / 地图」。
  if (action === 'new' || action === 'open' || action === 'openRecent') {
    // 慢机器上启动初始化可能还没结束：先等它就绪，避免和启动清理抢同一个工作区
    await projectStore.initProject().catch(() => {})
    if (projectStore.bingoPath) {
      const saved = await projectStore.saveProject()
      if (!saved) {
        const proceed = await ask(
          `当前项目保存失败：${projectStore.lastError || '未知原因'}。\n继续操作会替换当前项目，未保存的素材可能丢失。是否继续？`,
          { title: '保存失败', kind: 'warning' },
        )
        if (!proceed) return
      }
      // 代码模式的未保存文件不属于项目包，也各自存回自己的路径，避免切换项目时丢掉
      if (editorStore.hasUnsavedTabs) {
        await editorStore.saveAllModifiedTabs()
      }
    } else if (editorStore.hasUnsavedTabs || hasUnsavedProjectResources()) {
      const proceed = await ask(
        '当前项目还没有保存过，直接新建 / 打开项目会丢失已有的代码和素材。是否继续？',
        { title: '切换项目', kind: 'warning' },
      )
      if (!proceed) return
    }
  }

  switch (action) {
    case 'new': {
      const projectRoot = await projectStore.newProject()
      if (!projectRoot) break
      // 清空游戏模式的旧数据；代码模式的标签属于独立 IDE，保持原样
      resourceStore.clearAllResources()
      resetEditorWorkspaces()
      renderStore.clearAll()
      editorStore.gameTabs.splice(0, editorStore.gameTabs.length)
      editorStore.gameActiveTabIndex = 0
      await nextTick()
      // 创建新项目默认代码文件
      // 默认项目代码只进游戏模式；代码模式不接收项目文件
      const name = '游戏脚本_1.py'
      await invoke('create_dir', { path: `${projectRoot}/code` })
      await invoke('write_file', { path: `${projectRoot}/code/${name}`, content: '' })
      editorStore.setActiveEditorMode('code')
      // 不扫描 code/：新项目目录已经在 init_default_project 里清空，
      // 这里只挂一个默认文件，避免任何残留文件被当成游戏代码
      editorStore.resetGameTabsToDefault(projectRoot, name)
      await editorStore.writeGameManifest(projectRoot)
      editorStore.setResourceTab('sprite')
      currentPage.value = 0
      break
    }

    case 'open':
    case 'openRecent': {
      let path: string | null = payload?.path ?? null
      if (!path) {
        path = await open({
          title: '打开项目',
          filters: [{ name: 'BingoCode 项目', extensions: ['bc'] }],
        })
      }
      if (!path) break
      const openOk = await projectStore.openProject(path)
      // 打开失败时中止，避免误清空当前工作区；必须明确告知用户，
      // 否则界面仍停留在上一个项目，运行起来会提示找不到角色 / 地图
      if (!openOk) {
        await message(projectStore.lastError || '打开项目失败，请重试', {
          title: '打开项目失败',
          kind: 'error',
        })
        break
      }
      const root = projectStore.root
      if (!root) break

      // 清空游戏模式的旧数据；代码模式的标签属于独立 IDE，保持原样
      resourceStore.clearAllResources()
      resetEditorWorkspaces()
      renderStore.clearAll()
      editorStore.gameTabs.splice(0, editorStore.gameTabs.length)
      editorStore.gameActiveTabIndex = 0
      await nextTick()

      // 预加载项目资源（代码/地图/精灵/声音）
      await loadProjectResources(root)
      break
    }

    case 'save': {
      if (projectStore.bingoPath) {
        // 已有保存路径，直接保存
        const ok = await projectStore.saveProject()
        if (!ok) {
          await message(projectStore.lastError || '保存失败，请重试', {
            title: '保存项目失败',
            kind: 'error',
          })
        }
      } else {
        // 首次保存，弹窗选择路径
        const path = await save({
          title: '保存项目',
          filters: [{ name: 'BingoCode 项目', extensions: ['bc'] }],
          defaultPath: `${projectStore.name || '未命名项目'}.bc`,
        })
        if (!path) break
        const ok = await projectStore.saveProjectAs(path)
        if (!ok) {
          await message(projectStore.lastError || '保存失败，请重试', {
            title: '保存项目失败',
            kind: 'error',
          })
        }
      }
      break
    }

    case 'saveAs': {
      const path = await save({
        title: '另存为',
        filters: [{ name: 'BingoCode 项目', extensions: ['bc'] }],
        defaultPath: `${projectStore.name || '未命名项目'}.bc`,
      })
      if (!path) break
      const ok = await projectStore.saveProjectAs(path)
      if (!ok) {
        await message(projectStore.lastError || '保存失败，请重试', {
          title: '保存项目失败',
          kind: 'error',
        })
      }
      break
    }

    case 'exit':
      window.close()
      break
  }
}

let _toggling = false
let _lastToggleTime = 0
const TOGGLE_COOLDOWN_MS = 400
async function toggleRun() {
  // 启动加载期间忽略运行点击（停止按钮不受影响）：防止还没准备好就反复重启
  if (renderStore.startupPending) return
  // 防抖 + 冷却：小学生狂点时只生效一次，避免反复杀进程/重启把界面拖垮
  const now = Date.now()
  if (_toggling || now - _lastToggleTime < TOGGLE_COOLDOWN_MS) return
  _toggling = true
  _lastToggleTime = now
  try {
    // 如果当前在角色/地图编辑器，自动切回代码模式（GameCanvas 只在代码模式下挂载）
    if (editorStore.activeEditorMode === 'sprite' || editorStore.activeEditorMode === 'map') {
      editorStore.setActiveEditorMode('code')
    }
    // 控制台不在此处强制弹出：引擎有打印信息时自动弹出（见 useEngine）
    await nextTick()
    // 点击运行 = 重新开始：正在运行也直接重启。
    // Rust 的 run_script / run_script_file 在启动前会先杀掉旧进程，不会出现两个程序同时跑。
    await engine.run()
  } finally {
    _toggling = false
  }
}

// ─── 调试工具 ───
function toggleShowFps() {
  renderStore.showFps = !renderStore.showFps
  engine.sendShowFps(renderStore.showFps)
}
function toggleShowCollision() {
  renderStore.showCollision = !renderStore.showCollision
  engine.sendShowCollision(renderStore.showCollision)
}
function toggleShowStats() {
  renderStore.showStats = !renderStore.showStats
}

async function openResource(item: { id: string; name: string; type: string; content?: string; path?: string }) {
  if (item.type === 'code') {
    // 优先按 id 查找，其次按 path 查找
    let idx = editorStore.gameTabs.findIndex(t => t.id === item.id)
    if (idx < 0 && item.path) {
      idx = editorStore.gameTabs.findIndex(t => t.path && samePath(t.path, item.path!))
    }
    if (idx < 0) {
      // 标签已关闭，重新创建；复用资源 id，保持重命名/删除联动
      idx = editorStore.createTab(item.name, item.path || '', item.content || '', item.id)
    }
    editorStore.setGameMode(true)
    editorStore.setActiveTab(idx)
  } else if (item.type === 'map') {
    // 只设置路径，实际加载由 MapEditorView 的 switchToMap 统一处理
    mapStore.setMapPath(item.id)
    editorStore.setGameMode(true)
    editorStore.setActiveEditorMode('map')
    editorStore.setResourceTab('map')
  }
}

function onResourceUploaded(type: string, name: string, content?: string) {
  editorStore.setResourceTab(type as any)
  // 上传的文件只写进了工作区：标记为未保存，关闭 / 切换项目时才能提醒保存
  projectStore.markResourceDirty()
}

function onOpenLibrary(type: string) {
  if (type === 'sprite') {
    currentPage.value = 3  // sprite_lib page
  } else if (type === 'map') {
    currentPage.value = 2  // map_lib page
  } else if (type === 'sound') {
    currentPage.value = 5  // sound_lib page
  }
}

function onOpenPaint(type?: string) {
  // 资源抽屉「绘制地图」= 空白画板画一张新地图，保存后生成地图并进入编辑器
  mapPaintNewMap.value = type === 'map'
  mapPaintTarget.value = null
  paintTarget.value = null
  paintOpenMode.value = 'newFrame'
  currentPage.value = 6  // paint editor page
}

/** 造型列表抽屉「绘制新帧」：载入当前角色全部帧 + 自动新建空白帧 */
function onOpenPaintAppend() {
  const id = resourceStore.selectedSpriteId
  const item = id ? resourceStore.getItem(id, 'sprite') : null
  if (!item) return
  mapPaintTarget.value = null
  paintTarget.value = { id: item.id, name: item.name, path: item.path }
  paintOpenMode.value = 'newFrame'
  currentPage.value = 6
}

/** 双击帧卡片：载入全部帧并选中被双击的帧 */
function onOpenPaintEdit(index: number) {
  const id = resourceStore.selectedSpriteId
  const item = id ? resourceStore.getItem(id, 'sprite') : null
  if (!item) return
  mapPaintTarget.value = null
  paintTarget.value = { id: item.id, name: item.name, path: item.path }
  paintOpenMode.value = 'edit'
  paintInitialFrameIndex.value = index
  currentPage.value = 6
}

/** 造型列表抽屉「内置素材帧」：选一个内置角色，其全部帧追加到当前角色 */
function onOpenFramePicker() {
  if (!resourceStore.selectedSpriteId) return
  currentPage.value = 7
}

async function onFramePicked(blobs: Blob[]) {
  const id = resourceStore.selectedSpriteId
  const item = id ? resourceStore.getItem(id, 'sprite') : null
  currentPage.value = 0
  if (!item || blobs.length === 0) return
  try {
    const res = await appendFramesToSprite(item.path, blobs)
    if (res.newPath) {
      resourceStore.updateItemPath(item.id, res.newPath)
    }
    resourceStore.bumpSpriteThumb(item.id)
    await nextTick()
    spriteEditorRef.value?.reload()
  } catch (e) {
    console.error('[MainLayout] 追加内置素材帧失败:', e)
  }
}

function onPaintSaved(id: string, _name: string) {
  // 保存后自动进入角色编辑器：选中角色并切到 sprite 编辑模式。
  // 追加模式下 id 不变 → selectedSpriteId watch 不触发，需手动重载帧列表
  const isAppend = resourceStore.selectedSpriteId === id
  projectStore.markResourceDirty()
  resourceStore.selectedSpriteId = id
  editorStore.setResourceTab('sprite')
  editorStore.setGameMode(true)
  editorStore.setActiveEditorMode('sprite')
  currentPage.value = 0
  if (isAppend) {
    nextTick(() => spriteEditorRef.value?.reload())
  }
}

/** 地图编辑器请求进入绘制页：新建空白图像图层 / 再次编辑已有图像 */
function onOpenMapImagePaint(req: { imagePath: string; width: number; height: number; insertIndex?: number }) {
  if (!mapStore.currentMapPath) return
  mapPaintNewMap.value = false
  mapPaintTarget.value = {
    mapId: mapStore.currentMapPath,
    mapName: mapStore.mapData.name || '未命名地图',
    imagePath: req.imagePath || '',
    width: Math.max(1, Math.round(req.width)),
    height: Math.max(1, Math.round(req.height)),
    insertIndex: req.insertIndex ?? -1,
  }
  paintTarget.value = null
  currentPage.value = 6
}

// 绘制页保存地图图像：写回项目素材目录，再登记资源 / 建立图像图层
/**
 * 地图图像旁的绘制侧车（image.png.paint.json）：保留矢量对象结构，
 * 再次进绘制页时能恢复为可分别选中的图形；无矢量内容时删除过期侧车。
 */
async function persistMapPaintSidecar(imageAbsPath: string, sidecar: PaintSidecarFrame[] | null) {
  const file = `${imageAbsPath}.paint.json`
  try {
    if (sidecar && sidecar.length > 0) await writePaintSidecarAt(file, sidecar)
    else await deletePaintSidecarAt(file)
  } catch (e) {
    // 侧车失败不影响图像本身保存（仅退化为整张位图编辑）
    console.warn('[MainLayout] 地图绘制侧车写入失败:', e)
  }
}

async function onMapImageSaved(
  blob: Blob,
  width: number,
  height: number,
  sidecar: PaintSidecarFrame[] | null
) {
  projectStore.markResourceDirty()
  const target = mapPaintTarget.value
  const projectRoot = projectStore.root
  if (!projectRoot) {
    console.warn('[MainLayout] 项目目录未就绪，无法保存地图图像')
    return
  }
  // ─── 资源抽屉「绘制地图」：保存为一张新地图（图像模式） ───
  if (mapPaintNewMap.value) {
    try {
      const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
      editorStore.setGameMode(true)
      editorStore.setActiveEditorMode('map')
      editorStore.setResourceTab('map')
      const created = await createImageMapProject('绘制地图.png', { bytes })
      // 新地图的绘制侧车写到图像旁，之后从地图里再次进入绘制页仍可分别编辑图形
      if (created) await persistMapPaintSidecar(`${projectRoot}/${created.imageRelPath}`, sidecar)
      mapPaintNewMap.value = false
      currentPage.value = 0
    } catch (e) {
      console.error('[MainLayout] 保存绘制地图失败:', e)
      await message(`保存绘制地图失败：${e instanceof Error ? e.message : String(e)}`, {
        title: '地图绘制',
        kind: 'error',
      })
    }
    return
  }
  if (!target) {
    console.warn('[MainLayout] 地图绘制目标已丢失，无法保存')
    return
  }

  try {
    const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))

    if (target.imagePath) {
      // 再次编辑：覆盖原素材并刷新地图画布纹理
      await invoke('write_binary', { path: `${projectRoot}/${target.imagePath}`, data: bytes })
      await persistMapPaintSidecar(`${projectRoot}/${target.imagePath}`, sidecar)
      const res = mapStore.mapData.resources.find(r => r.path === target.imagePath)
      if (res) {
        res.tileWidth = width
        res.tileHeight = height
      }
      const layer = mapStore.mapData.layers.find(l => l.type === 'image' && l.image.imagePath === target.imagePath)
      if (layer && layer.type === 'image') {
        layer.image.width = width
        layer.image.height = height
      }
      mapStore.imageRevision++
      await nextTick()
      mapEditorRef.value?.reloadImages()
    } else {
      // 新建：写入地图素材目录 → 登记资源 → 在当前图层上方插入图像图层
      const imagesDir = `${projectRoot}/assets/maps/${target.mapName}/images`
      try {
        await invoke('create_dir', { path: imagesDir })
      } catch { /* 目录已存在 */ }
      const usedPaths = new Set(mapStore.mapData.resources.map(r => r.path))
      let name = '绘制图层'
      let seq = 1
      while (usedPaths.has(`assets/maps/${target.mapName}/images/${name}.png`)) {
        seq++
        name = `绘制图层${seq}`
      }
      const relPath = `assets/maps/${target.mapName}/images/${name}.png`
      await invoke('write_binary', { path: `${projectRoot}/${relPath}`, data: bytes })
      await persistMapPaintSidecar(`${projectRoot}/${relPath}`, sidecar)
      mapStore.addResource({
        name,
        path: relPath,
        resourceType: 'image',
        tileWidth: width,
        tileHeight: height,
        collisionType: '图像',
        collisionEnabled: false,
      })
      mapStore.addImageAt(target.insertIndex, {
        imagePath: relPath,
        position: [0, 0],
        rotation: 0,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        opacity: 1,
        width,
        height,
        collisionType: '图像',
        collisionEnabled: false,
      }, name)
    }

    mapPaintTarget.value = null
    currentPage.value = 0
    // 回页后图层重建是异步的：等下一拍再强制出一帧，保证新图层立即可见
    await nextTick()
    // 画布尺寸改过时，选中图片的变换框先按最新宽高重建（不能等用户重新点选）
    mapEditorRef.value?.refreshTransformBox()
    await mapEditorRef.value?.renderNow()
  } catch (e) {
    console.error('[MainLayout] 保存地图图像失败:', e)
    // 失败时不跳页，并给出可见提示（避免"点保存没反应"）
    await message(`保存地图图像失败：${e instanceof Error ? e.message : String(e)}`, {
      title: '地图绘制',
      kind: 'error',
    })
  }
}

/** 绘制页关闭：清空地图绘制目标后回到编辑器 */
function onClosePaintPage() {
  mapPaintTarget.value = null
  mapPaintNewMap.value = false
  switchPage(0)
}

async function onCreateMap() {
  const projectRoot = projectStore.root
  if (!projectRoot) return

  const name = resourceStore.nextSequentialName('map', '地图')

  // 创建地图目录
  const mapDir = `${projectRoot}/assets/maps/${name}`
  await invoke('create_dir', { path: mapDir })

  // 保存空地图数据：扁平图层模型，进入编辑页后自动创建默认图像图层
  const mapData = {
    name,
    version: 5,
    ...defaultMapGridSize(settingsStore.defaultTileSize),
    tileSize: settingsStore.defaultTileSize,
    gravity: false,
    boundaryCollision: false,
    stopOnSlope: true,
    collisionType: '图像',
    collisionEnabled: false,
    resources: [],
    layers: [],
    tilesets: [],
  }
  await invoke('write_file', {
    path: `${mapDir}/map.json`,
    content: JSON.stringify(mapData, null, 2),
  })

  // 添加到资源管理器并直接进入地图编辑页
  const id = resourceStore.addItem({ name, type: 'map', path: mapDir })
  projectStore.markResourceDirty()
  editorStore.setGameMode(true)
  editorStore.setActiveEditorMode('map')
  editorStore.setResourceTab('map')
  currentPage.value = 0
  mapStore.setMapPath(id)
}

function onSpriteLibImported(id: string, name: string, bgsUrl: string) {
  projectStore.markResourceDirty()
  resourceStore.selectedSpriteId = id
  editorStore.setResourceTab('sprite')
  currentPage.value = 0
}

function onSoundLibImported(id: string, name: string) {
  projectStore.markResourceDirty()
  selectedResource.value = id
  editorStore.setResourceTab('sound')
  currentPage.value = 0
}

async function onMapLibImported(bgmUrl: string, name: string) {
  const projectRoot = projectStore.root
  if (!projectRoot) return

  // 获取引擎素材目录，找到 .bgm 文件
  const engineAssetsDir = await invoke<string>('get_engine_assets_dir')
  const bgmPath = `${engineAssetsDir}/maps/packages/${name}.bgm`

  // 默认名字统一为「地图N」顺序名（磁盘目录名与 store 名字保持一致）
  const mapName = resourceStore.nextSequentialName('map', '地图')

  // 解压 .bgm 到项目目录
  try {
    await invoke<string>('extract_bgm_to_project', {
      bgmPath,
      projectRoot,
      mapName,
    })
  } catch (e) {
    console.error('[MapLib] 解压失败:', e)
    return
  }

  const projectPath = `${projectRoot}/assets/maps/${mapName}`
  const id = resourceStore.addItem({ name: mapName, type: 'map', path: projectPath })
  projectStore.markResourceDirty()

  // .bgm 内 map.json 的路径嵌入了原地图名（assets/maps/<原名>/...），且 Rust zip 解压
  // 可能损坏 map.json（layers/tilesets 被清空）——直接用 JSZip 从原始 .bgm 读 map.json，
  // 重写路径后写入项目目录，避免瓦片集图片路径指向不存在的目录
  try {
    const data = await invoke<number[]>('read_binary', { path: bgmPath })
    const zip = await JSZip.loadAsync(new Uint8Array(data))
    const entry = zip.file('map.json')
    if (entry) {
      const json = await entry.async('text')
      const fixed = json.replace(/assets\/maps\/[^/]+\//g, `assets/maps/${mapName}/`)
      await invoke('write_file', { path: `${projectPath}/map.json`, content: fixed })
    }
  } catch (e) {
    console.warn('[MapLib] 修复 map.json 失败:', e)
  }

  editorStore.setResourceTab('map')
  // 在编辑器内选择地图时直接切到新导入的地图并进入编辑页
  if (editorStore.activeEditorMode === 'map') mapStore.setMapPath(id)
  currentPage.value = 0
}

// ====== 图片作为地图导入（上传图片 / 内置资源库选图共用） ======

// 用前端 Image 对象测量图片真实尺寸（图像渲染偏移依赖 width/height）
// 中文路径下 convertFileSrc 生成的 asset URL 会加载失败，统一走 data URL
async function measureImageSize(absPath: string): Promise<{ w: number; h: number }> {
  let src: string
  try {
    src = await invoke<string>('read_image_as_data_url', { path: absPath })
  } catch {
    src = convertFileSrc(absPath)
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ w: img.naturalWidth || 640, h: img.naturalHeight || 480 })
    img.onerror = () => resolve({ w: 640, h: 480 })
    img.src = src
  })
}

// 为图片创建图像模式地图：复制图片 → 生成 map.json（单个图像图层，图片自动放置于原点）
async function createImageMapProject(fileName: string, opts: { bytes?: number[]; srcPath?: string }) {
  const projectRoot = projectStore.root
  if (!projectRoot) return

  const baseName = fileName.replace(/\.[^.]+$/, '') || '图片地图'
  // 默认名字统一为「地图N」顺序名（磁盘目录名与 store 名字保持一致）
  const mapName = resourceStore.nextSequentialName('map', '地图')

  const mapDir = `${projectRoot}/assets/maps/${mapName}`
  await invoke('create_dir', { path: `${mapDir}/images` })

  const imageRelPath = `assets/maps/${mapName}/images/${fileName}`
  if (opts.bytes) {
    await invoke('write_binary', { path: `${projectRoot}/${imageRelPath}`, data: opts.bytes })
  } else if (opts.srcPath) {
    await invoke('copy_file_to_project', { src: opts.srcPath, projectRoot, relativePath: imageRelPath })
  }

  const { w, h } = await measureImageSize(`${projectRoot}/${imageRelPath}`)

  const imageResource = {
    name: baseName,
    path: imageRelPath,
    resourceType: 'image',
    tileWidth: 64,
    tileHeight: 64,
    collisionType: '图像',
    collisionEnabled: false,
  }
  const mapData = {
    name: mapName,
    ...defaultMapGridSize(settingsStore.defaultTileSize),
    tileSize: settingsStore.defaultTileSize,
    gravity: false,
    boundaryCollision: false,
    stopOnSlope: true,
    collisionType: '图像',
    collisionEnabled: false,
    resources: [imageResource],
    layers: [
      {
        id: 0,
        name: mapName,
        type: 'imagelayer',
        visible: true,
        locked: false,
        images: [
          {
            imagePath: imageRelPath,
            position: [0, 0],
            rotation: 0,
            scale: 1,
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            width: w,
            height: h,
            collisionType: '图像',
            collisionEnabled: false,
          },
        ],
        // 兼容旧版本与引擎的层内镜像
        resources: [imageResource],
      },
    ],
    tilesets: [],
  }
  await invoke('write_file', {
    path: `${mapDir}/map.json`,
    content: JSON.stringify(mapData, null, 2),
  })

  // 生成缩略图（模拟画布快照：底色 + 图片绘制在原点），
  // 必须在 addItem 之前写好，资源列表首次读取即可命中
  const thumbDataUrl = await writeMapThumbnail(mapDir, `${projectRoot}/${imageRelPath}`, 40 * 16, 30 * 16)

  const newItemId = resourceStore.addItem({ name: mapName, type: 'map', path: mapDir })
  projectStore.markResourceDirty()
  editorStore.setResourceTab('map')
  currentPage.value = 0
  // 从地图编辑器内选图时直接载入新地图，否则进入编辑页后图层为空
  if (editorStore.activeEditorMode === 'map') mapStore.setMapPath(newItemId)
  // 等 watch（切 tab 清空 / maps.length 变化重载）执行完，再直接把已生成的
  // dataURL 写进缩略图缓存——不依赖二次文件读取，确保第一时间显示
  await nextTick()
  if (thumbDataUrl) {
    mapThumbnails.value[newItemId] = thumbDataUrl
  }
  // 兜底：缓存已有会直接短路返回
  await loadMapThumbnail({ id: newItemId, path: mapDir })
  return { mapName, mapDir, imageRelPath }
}

// 用 2D canvas 生成地图缩略图快照（与编辑器画布快照语义一致：底色 + 图层内容），
// 返回 dataURL 供调用方直接写入缩略图缓存
async function writeMapThumbnail(mapDir: string, imageAbsPath: string, width: number, height: number): Promise<string | null> {
  try {
    // 必须经 Rust 读成 dataURL 再画 canvas：asset:// 协议图片会污染 canvas，
    // 导致 toDataURL() 抛 SecurityError，缩略图静默失败
    const srcDataUrl = await invoke<string>('read_image_as_data_url', { path: imageAbsPath })
    const img = new Image()
    img.src = srcDataUrl
    await new Promise<void>((resolve) => {
      img.onload = () => resolve()
      img.onerror = () => resolve()
    })
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#1e1e1e'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    if (img.naturalWidth) ctx.drawImage(img, 0, 0)
    const dataUrl = canvas.toDataURL('image/png')
    const raw = Uint8Array.from(atob(dataUrl.split(',')[1]), c => c.charCodeAt(0))
    await invoke('write_binary', { path: `${mapDir}/thumbnail.png`, data: Array.from(raw) })
    return dataUrl
  } catch (e) {
    console.warn('[MainLayout] 生成地图缩略图失败:', e)
    return null
  }
}

// 上传图片作为地图（UploadDrawer，data 为图片字节数组）
async function onImportMapImage(name: string, data: number[]) {
  await createImageMapProject(name, { bytes: data })
}

// 从内置资源库选择图片作为地图（路径为引擎 assets 相对路径，如 /maps/images/x.png）
async function onMapLibImportedImage(engineRelPath: string) {
  const engineAssetsDir = await invoke<string>('get_engine_assets_dir')
  const absPath = `${engineAssetsDir}${engineRelPath}`
  const fileName = engineRelPath.split('/').pop() || 'image.png'
  await createImageMapProject(fileName, { srcPath: absPath })
}

async function onResLibImported(path: string, kind?: 'tile' | 'tileset', tileSize?: number) {
  const fileName = path.split('/').pop() || 'resource.png'
  const name = fileName.split('.')[0] || '资源'
  // 图层面板打开的资源库固定按图像导入；图块面板打开时才作为图块集
  const isImageLayer = mapResLibScope.value === 'image'

  if (isImageLayer) {
    // 图像模式：复制资源文件到项目地图目录
    let relativePath = path
    try {
      const engineDir = await invoke<string>('get_engine_assets_dir')
      const fullSrc = `${engineDir}${path}`
      const projectRoot = projectStore.root
      const mapName = mapStore.mapData.name || '未命名地图'
      relativePath = `assets/maps/${mapName}/images/${fileName}`
      await invoke<string>('copy_file_to_project', {
        src: fullSrc,
        projectRoot,
        relativePath,
      })
    } catch (e) {
      console.error('复制资源到项目目录失败:', e)
    }

    mapStore.addResource({
      name,
      path: relativePath,
      resourceType: 'image',
      tileWidth: 64,
      tileHeight: 64,
      collisionType: '图像',
      collisionEnabled: false,
    })
    projectStore.markResourceDirty()
    editorStore.setActiveEditorMode('map')
    editorStore.setResourceTab('map')
    currentPage.value = 0
    await mapEditorRef.value?.placeImageResource(relativePath)
    return
  }

  // 图块模式：单图块会按整数倍缩放适配；图集若在素材库里设定了图块尺寸，就按设定值切
  const engineDir = await invoke<string>('get_engine_assets_dir')
  const imported = await importTileImage(`${engineDir}${path}`, { fileName, kind, tileSize })
  if (!imported) return
  projectStore.markResourceDirty()
  const resourceId = mapStore.addResource({
    name,
    path: imported.path,
    resourceType: 'tileset',
    tileWidth: imported.tileWidth,
    tileHeight: imported.tileHeight,
    collisionType: '图像',
    collisionEnabled: false,
    originPath: imported.originPath,
    nativeTileSize: imported.nativeTileSize,
    assetKind: imported.assetKind,
  })
  // 默认选中新导入的图块（切片异步生成，由调色板刷新完成后落实）
  mapStore.pendingTileSelectResourceId = resourceId
  editorStore.setActiveEditorMode('map')
  editorStore.setResourceTab('map')
  currentPage.value = 0
}

function editorUndo() {
  // Monaco 内部处理，通过 CodeEditor 组件暴露
  window.dispatchEvent(new CustomEvent('editor-undo'))
}

function editorRedo() {
  window.dispatchEvent(new CustomEvent('editor-redo'))
}

/** 素材整理页「绘制测试」：带着选中图块进入地图编辑器试画，全程不写任何地图文件 */
async function onTileTest(items: Array<{ path: string; name: string; assetKind?: 'tile' | 'tileset' }>) {
  editorStore.setGameMode(true)
  editorStore.setActiveEditorMode('map')
  switchPage(0)
  await nextTick()
  await mapEditorRef.value?.startTileTest(items)
}

function switchPage(page: number) {
  // 从全屏切回小窗口时，关闭调试面板
  if (currentPage.value === 1 && page !== 1) {
    renderStore.showStats = false
    renderStore.showCollision = false
  }
  currentPage.value = page
}

/** 顶部菜单切换编辑页：绘制角色页有未保存内容时先自动保存，再完成切换 */
async function switchEditorMode(mode: 'code' | 'sprite' | 'map') {
  if (currentPage.value === 6 && paintPageRef.value) {
    const ok = await paintPageRef.value.saveBeforeLeave()
    if (!ok) return
  }
  switchPage(0)
  if (mode === 'map') {
    // 资源管理器中选中的地图同步给编辑器：否则顶部菜单切回地图页时仍显示上次编辑的那张
    const selectedMap = resourceStore.maps.find(m => m.id === selectedResource.value)
    if (selectedMap && selectedMap.id !== mapStore.currentMapPath) {
      mapStore.setMapPath(selectedMap.id)
    }
  }
  editorStore.setActiveEditorMode(mode)
}

// 双击角色跳转到角色编辑页面
function openSpriteEditor(item: { id: string; name: string; path: string }) {
  resourceStore.selectedSpriteId = item.id
  editorStore.setGameMode(true)
  editorStore.setActiveEditorMode('sprite')
}

// 加载角色缩略图（通过 Rust 命令从解压目录读取；.bsf sheet 目录由前端裁剪）
async function loadSpriteThumbnail(item: { id: string; path: string }) {
  if (spriteThumbnails.value[item.id]) return
  if (!item.path) return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    // .bsf 文件或含 manifest.json 的 sheet 目录 → 前端从 sheet 裁第一帧
    if (/\.bsf$/i.test(item.path)) {
      const { getBsfThumbnail } = await import('../../composables/useSpriteData')
      // 已是归一化画布（与动画预览同一尺寸基准），不要再裁一遍
      spriteThumbnails.value[item.id] = (await getBsfThumbnail(item.path)).dataUrl
      return
    }
    const isImage = /\.(png|jpe?g|gif|bmp|webp)$/i.test(item.path)
    if (!isImage) {
      const hasManifest = await invoke<boolean>('path_exists', {
        path: `${item.path}/manifest.json`,
      }).catch(() => false)
      if (hasManifest) {
        const { getBsfThumbnail } = await import('../../composables/useSpriteData')
        // 已是归一化画布（与动画预览同一尺寸基准），不要再裁一遍
        spriteThumbnails.value[item.id] = (await getBsfThumbnail(item.path)).dataUrl
        return
      }
    }
    const dataUrl = await invoke<string>('get_sprite_thumbnail', {
      path: item.path,
    })
    // 裁到内容框：不同尺寸/留白的素材在列表里视觉大小一致
    spriteThumbnails.value[item.id] = await normalizeSpriteThumb(dataUrl)
  } catch (e) {
    console.warn('Failed to load sprite thumbnail:', e)
  }
}

// 编辑器修改默认渲染帧后（写盘完成 → bump），重载对应角色缩略图
watch(
  () => resourceStore.spriteThumbVersions,
  (versions, oldVersions) => {
    for (const [id, ver] of Object.entries(versions)) {
      if (oldVersions && oldVersions[id] === ver) continue
      delete spriteThumbnails.value[id]
      const item = resourceStore.sprites.find(s => s.id === id)
      if (item) loadSpriteThumbnail(item)
    }
  },
  { deep: true }
)

async function loadMapThumbnail(item: { id: string; path: string }) {
  if (mapThumbnails.value[item.id]) return
  if (!item.path) return
  try {
    // 用 Tauri invoke 直接读取图片（与角色缩略图同理，避免 convertFileSrc 权限问题）
    const thumbUrl = await invoke<string>('read_image_as_data_url', { path: `${item.path}/thumbnail.png` })
    // 保存正在写 thumbnail.png 时可能读到空文件/残缺 PNG，这种数据不写入缓存，
    // 否则会一直显示空白（缩略图都是 PNG，base64 头固定为 iVBORw0KGgo）
    if (!thumbUrl.startsWith('data:image/png;base64,iVBORw0KGgo')) return
    mapThumbnails.value[item.id] = thumbUrl
  } catch {
    // thumbnail load failed
  }
}

// 地图保存后用刚生成的快照直接更新缩略图缓存——
// 编辑完成后资源列表立即显示最新图，无需切 tab 触发文件重读
function onMapThumbnailUpdated(itemId: string, dataUrl: string) {
  mapThumbnails.value[itemId] = dataUrl
}

// 角色右键菜单
function onSpriteContextMenu(e: MouseEvent, item: { id: string; name: string }) {
  e.preventDefault()
  e.stopPropagation()
  spriteContextMenu.value = { show: true, x: e.clientX, y: e.clientY, item }
}

function closeSpriteContextMenu() {
  spriteContextMenu.value.show = false
}

function deleteSpriteFromContext(id: string) {
  const item = resourceStore.sprites.find(i => i.id === id)
  resourceStore.removeItem(id, 'sprite')
  projectStore.markResourceDirty()
  if (resourceStore.selectedSpriteId === id) resourceStore.selectedSpriteId = null
  spriteContextMenu.value.show = false
  // 同步删除项目目录中的文件（失败必须留痕：磁盘残留会让引擎按名字解析到已删除的旧角色）
  if (item?.path) invoke('delete_path', { path: item.path }).catch(e => console.error('[MainLayout] 删除角色文件失败:', item.path, e))
}

function deleteMapFromContext(id: string) {
  const item = resourceStore.maps.find(i => i.id === id)
  // 删掉的正好是编辑器当前打开的地图：必须先让编辑器从这张地图上摘下来，
  // 否则它会继续对着已删除的目录绘制，绘制写盘会把删掉的目录重新造出来
  const wasOpen = mapStore.currentMapPath === id
  resourceStore.removeItem(id, 'map')
  projectStore.markResourceDirty()
  // 目录已删除，之后的「新建 / 绘制地图」可能复用同名目录（地图N）：
  // 侧车标记一次工作区变更，让编辑器丢掉该路径的图片缓存，避免新地图显示旧画面
  projectStore.bumpWorkspaceEpoch()
  if (selectedResource.value === id) {
    selectedResource.value = resourceStore.maps.length > 0 ? resourceStore.maps[0].id : null
  }
  mapContextMenu.value.show = false
  if (wasOpen) {
    // 先清空画布状态（同时丢弃未落盘的绘制会话），有其它地图就切过去
    mapStore.newMap()
    const next = resourceStore.maps[0]
    if (next) mapStore.setMapPath(next.id)
  }
  // 同步删除项目目录中的文件（失败必须留痕：磁盘残留会让引擎按名字解析到已删除的旧地图）
  if (item?.path) invoke('delete_path', { path: item.path }).catch(e => console.error('[MainLayout] 删除地图文件失败:', item.path, e))
}

// 导出角色：.bgs/.bsf 目录 → 对应扩展名的精灵包；图片角色 → 原图片文件
async function exportSpriteFromContext(id: string) {
  const item = resourceStore.sprites.find(i => i.id === id)
  spriteContextMenu.value.show = false
  if (!item?.path) return

  try {
    const path = item.path
    // 图片角色：直接导出原图（blob/data 等内存地址走 fetch 读取）
    if (isImageFileName(path) || /^(blob:|data:|https?:)/.test(path)) {
      const ext = path.match(/\.[^.]+$/)?.[0].toLowerCase() || '.png'
      const dest = await save({
        title: '导出角色',
        defaultPath: `${item.name}${ext}`,
        filters: [{ name: '图片', extensions: [ext.slice(1)] }],
      })
      if (!dest) return
      const data = /^(blob:|data:|https?:)/.test(path)
        ? Array.from(new Uint8Array(await (await fetch(path)).arrayBuffer()))
        : await invoke<number[]>('read_binary', { path })
      await invoke('write_binary', { path: dest, data })
      return
    }

    // 目录角色：含 manifest.json 为 .bsf（sheet 图集），否则为 .bgs（逐帧）
    const isBsf = await invoke<boolean>('path_exists', { path: `${path}/manifest.json` })
    const ext = isBsf ? 'bsf' : 'bgs'
    const dest = await save({
      title: '导出角色',
      defaultPath: `${item.name}.${ext}`,
      filters: [{ name: isBsf ? 'BSF 精灵包' : 'BGS 精灵包', extensions: [ext] }],
    })
    if (!dest) return
    await invoke('pack_bingo', { workspaceDir: path, outputPath: dest })
  } catch (e) {
    console.error('[MainLayout] 导出角色失败:', e)
  }
}

// 导出地图：项目目录（map.json + 素材）打包为 .bgm
async function exportMapFromContext(id: string) {
  const item = resourceStore.maps.find(i => i.id === id)
  mapContextMenu.value.show = false
  if (!item?.path) return

  try {
    const dest = await save({
      title: '导出地图',
      defaultPath: `${item.name}.bgm`,
      filters: [{ name: 'BGM 地图包', extensions: ['bgm'] }],
    })
    if (!dest) return
    await invoke('pack_bingo', { workspaceDir: item.path, outputPath: dest })
  } catch (e) {
    console.error('[MainLayout] 导出地图失败:', e)
  }
}

function startSpriteRename(id: string) {
  const item = resourceStore.sprites.find(i => i.id === id)
  if (!item) return
  spriteRenameId.value = id
  spriteRenameValue.value = item.name
  spriteContextMenu.value.show = false
  // 等两轮 tick 确保 DOM 更新完毕
  nextTick(() => nextTick(() => {
    const input = document.querySelector('.sprite-rename-input') as HTMLInputElement | null
    if (input) {
      input.focus()
      input.select()  // 默认全选，方便一键删除重写
    }
  }))
}

// 角色改名：返回 ok=false 表示磁盘迁移失败（目标已存在 / 无权限），此时不能改内存路径，
// 否则 item.path 会指向别人的角色目录，编辑后自动保存会覆盖掉那个角色的内容
async function migrateSpriteDir(oldName: string, newName: string): Promise<{ ok: boolean; path: string | null }> {
  if (!projectStore.root) return { ok: false, path: null }
  const base = `${projectStore.root}/assets/sprites`
  try {
    // .bgs / .bsf 角色：目录形式，整体改名
    const oldDir = `${base}/${oldName}`
    if (await invoke<boolean>('path_exists', { path: oldDir })) {
      const newDir = `${base}/${newName}`
      if (await invoke<boolean>('path_exists', { path: newDir })) {
        console.warn('[MainLayout] 目标角色目录已存在，放弃改名:', newDir)
        return { ok: false, path: null }
      }
      await invoke('rename_path', { oldPath: oldDir, newPath: newDir })
      return { ok: true, path: newDir }
    }
    // 图片角色：文件形式（保留原扩展名），按扩展名逐个尝试改名
    for (const ext of ['.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp']) {
      const oldFile = `${base}/${oldName}${ext}`
      if (await invoke<boolean>('path_exists', { path: oldFile })) {
        const newFile = `${base}/${newName}${ext}`
        // macOS 的 rename 会静默覆盖同名文件（Windows 会失败），必须先挡住
        if (await invoke<boolean>('path_exists', { path: newFile })) {
          console.warn('[MainLayout] 目标角色文件已存在，放弃改名:', newFile)
          return { ok: false, path: null }
        }
        await invoke('rename_path', { oldPath: oldFile, newPath: newFile })
        return { ok: true, path: newFile }
      }
    }
    // 磁盘上本来就没有（只有内存记录）：改名本身是安全的
    return { ok: true, path: null }
  } catch (e) {
    console.error('[MainLayout] 迁移角色资源失败:', e)
    return { ok: false, path: null }
  }
}

function confirmSpriteRename() {
  if (!spriteRenameId.value) return
  const val = spriteRenameValue.value.trim()
  if (!val) { spriteRenameId.value = null; return }

  const renameId = spriteRenameId.value
  const item = resourceStore.sprites.find(i => i.id === renameId)
  const oldName = item?.name
  if (!item || !oldName || oldName === val) { spriteRenameId.value = null; return }

  // 先执行磁盘迁移，再改名字（立即收掉输入框，避免回车 + blur 触发两次迁移）
  spriteRenameId.value = null
  migrateSpriteDir(oldName, val).then((res) => {
    if (!res.ok) return
    resourceStore.renameItem(renameId, val)
    projectStore.markResourceDirty()
    // 优先用迁移返回的真实路径（图片角色带扩展名）
    if (res.path) {
      item.path = res.path
    } else if (projectStore.root) {
      item.path = `${projectStore.root}/assets/sprites/${val}`
    }
    // 绘制页打开的是该角色时同步目标快照，否则保存回写旧路径会复活旧文件
    if (paintTarget.value?.id === item.id) {
      paintTarget.value = { id: item.id, name: val, path: item.path }
    }
  })
}

function cancelSpriteRename() {
  spriteRenameId.value = null
}

function closeSpriteContextMenus() {
  spriteContextMenu.value.show = false
  mapContextMenu.value.show = false
  codeContextMenu.value.show = false
  soundContextMenu.value.show = false
}

// 地图右键菜单
function onMapContextMenu(e: MouseEvent, item: { id: string; name: string }) {
  e.preventDefault()
  e.stopPropagation()
  mapContextMenu.value = { show: true, x: e.clientX, y: e.clientY, item }
}

function startMapRename(id: string) {
  const item = resourceStore.maps.find(i => i.id === id)
  if (!item) return
  mapRenameId.value = id
  mapRenameValue.value = item.name
  mapContextMenu.value.show = false
  nextTick(() => nextTick(() => {
    const input = document.querySelector('.map-rename-input') as HTMLInputElement | null
    if (input) {
      input.focus()
      input.select()  // 默认全选，方便一键删除重写
    }
  }))
}

function confirmMapRename() {
  if (!mapRenameId.value) return
  const val = mapRenameValue.value.trim()
  if (!val) { mapRenameId.value = null; return }

  const item = resourceStore.maps.find(i => i.id === mapRenameId.value)
  const oldName = item?.name
  if (!item || !oldName || oldName === val) { mapRenameId.value = null; return }

  const renameId = mapRenameId.value
  // 先执行目录迁移，再改名字
  migrateMapDir(oldName, val).then((ok) => {
    mapRenameId.value = null
    // 目录迁移失败（例如目标目录已存在）时不能继续改内存路径，
    // 否则所有图片路径都会指向一个不存在的目录，图层缩略图变“？”、内容消失、绘制失效
    if (!ok) return
    resourceStore.renameItem(renameId, val)
    projectStore.markResourceDirty()
    // 更新 item.path
    if (projectStore.root) {
      item.path = `${projectStore.root}/assets/maps/${val}`
    }
    // 同步预解析缓存与正在编辑的地图内存，
    // 否则自动保存仍写回旧目录：旧地图复活成双份，新地图丢重力/碰撞等后续修改
    syncRenamedMapState(renameId, oldName, val)
  })
}

// 替换地图路径中的旧目录名前缀（兼容相对 assets/maps/ 与绝对路径两种格式）
function replaceMapPathPrefix(p: string | undefined, oldName: string, newName: string): string | undefined {
  if (!p) return p
  const oldRel = `assets/maps/${oldName}/`
  if (p.startsWith(oldRel)) return `assets/maps/${newName}/` + p.slice(oldRel.length)
  if (projectStore.root) {
    const oldAbs = `${projectStore.root}/assets/maps/${oldName}/`
    if (p.startsWith(oldAbs)) return `${projectStore.root}/assets/maps/${newName}/` + p.slice(oldAbs.length)
  }
  return p
}

// 改名后同步内存态：预解析缓存 + 正在编辑的地图数据（名称与资源路径）
function syncRenamedMapState(id: string, oldName: string, newName: string) {
  const fixData = (data: any) => {
    if (!data) return
    data.name = newName
    for (const res of data.resources || []) {
      res.path = replaceMapPathPrefix(res.path, oldName, newName) ?? res.path
    }
    for (const ts of data.tileSets || []) {
      ts.imagePath = replaceMapPathPrefix(ts.imagePath, oldName, newName) ?? ts.imagePath
    }
    for (const layer of data.layers || []) {
      if (layer.image) {
        layer.image.imagePath = replaceMapPathPrefix(layer.image.imagePath, oldName, newName) ?? layer.image.imagePath
        // 矢量图层的底图也要跟着改名，否则改名后矢量内容会指向旧目录里的文件
        layer.image.vectorBasePath = replaceMapPathPrefix(layer.image.vectorBasePath, oldName, newName) ?? layer.image.vectorBasePath
      }
    }
  }
  const cached = resourceStore.getCachedMapData(id)
  if (cached) {
    fixData(cached)
    resourceStore.setCachedMapData(id, cached)
  }
  if (mapStore.currentMapPath === id) {
    fixData(mapStore.mapData)
  }
}

async function migrateMapDir(oldName: string, newName: string): Promise<boolean> {
  if (!projectStore.root) return false
  const oldDir = `${projectStore.root}/assets/maps/${oldName}`
  const newDir = `${projectStore.root}/assets/maps/${newName}`
  try {
    const exists = await invoke<boolean>('path_exists', { path: oldDir })
    // 目录本来就不在（只有内存态）：没什么可迁移的，改名本身是安全的
    if (!exists) return true

    // 目标目录已存在时 rename 在 macOS 上会直接失败（非空目录无法覆盖）：
    // 必须先挡住，否则调用方会把所有图片路径改到那个不存在/别人的目录里
    if (await invoke<boolean>('path_exists', { path: newDir })) {
      console.warn('[MainLayout] 目标地图目录已存在，放弃改名:', newDir)
      return false
    }

    // 原子重命名整个目录
    await invoke('rename_path', { oldPath: oldDir, newPath: newDir })

    // 更新 map.json 中的地图名与资源路径（旧名→新名）
    const jsonPath = `${newDir}/map.json`
    const jsonExists = await invoke<boolean>('path_exists', { path: jsonPath })
    if (jsonExists) {
      const json = await invoke<string>('read_file', { path: jsonPath })
      const data = JSON.parse(json)
      // 内部 name 必须与目录名一致，否则下次加载后自动保存会写回旧目录
      data.name = newName
      for (const res of data.resources || []) {
        res.path = replaceMapPathPrefix(res.path, oldName, newName) ?? res.path
      }
      for (const layer of data.layers || []) {
        for (const res of layer.resources || []) {
          res.path = replaceMapPathPrefix(res.path, oldName, newName) ?? res.path
        }
        for (const img of layer.images || []) {
          img.imagePath = replaceMapPathPrefix(img.imagePath, oldName, newName) ?? img.imagePath
        }
      }
      // 更新 tilesets 中的 image 路径
      for (const ts of data.tilesets || []) {
        ts.image = replaceMapPathPrefix(ts.image, oldName, newName) ?? ts.image
      }
      await invoke('write_file', { path: jsonPath, content: JSON.stringify(data) })
    }
    return true
  } catch (e) {
    console.error('[MainLayout] 迁移地图目录失败:', e)
    return false
  }
}

function cancelMapRename() {
  mapRenameId.value = null
}

// 声音右键菜单
function onSoundContextMenu(e: MouseEvent, item: { id: string; name: string }) {
  e.preventDefault()
  e.stopPropagation()
  soundContextMenu.value = { show: true, x: e.clientX, y: e.clientY, item }
}

function startSoundRename(id: string) {
  const item = resourceStore.sounds.find(i => i.id === id)
  if (!item) return
  soundRenameId.value = id
  soundRenameValue.value = item.name
  soundContextMenu.value.show = false
  nextTick(() => nextTick(() => {
    const input = document.querySelector('.sound-rename-input') as HTMLInputElement | null
    if (input) {
      input.focus()
      input.select()  // 默认全选，方便一键删除重写
    }
  }))
}

// 声音是单文件资源：按支持的扩展名逐个尝试改名。
// ok=false 表示迁移失败（目标已存在 / 无权限），调用方不能改内存名字
async function migrateSoundFile(oldName: string, newName: string): Promise<{ ok: boolean; path: string | null }> {
  if (!projectStore.root) return { ok: false, path: null }
  const base = `${projectStore.root}/assets/sounds`
  try {
    for (const ext of ['.wav', '.mp3', '.ogg']) {
      const oldFile = `${base}/${oldName}${ext}`
      if (await invoke<boolean>('path_exists', { path: oldFile })) {
        const newFile = `${base}/${newName}${ext}`
        // macOS 的 rename 会静默覆盖同名声音文件（Windows 会失败），必须先挡住
        if (await invoke<boolean>('path_exists', { path: newFile })) {
          console.warn('[MainLayout] 目标声音文件已存在，放弃改名:', newFile)
          return { ok: false, path: null }
        }
        await invoke('rename_path', { oldPath: oldFile, newPath: newFile })
        return { ok: true, path: newFile }
      }
    }
    // 磁盘上本来就没有（只有内存记录）：改名本身是安全的
    return { ok: true, path: null }
  } catch (e) {
    console.error('[MainLayout] 迁移声音文件失败:', e)
    return { ok: false, path: null }
  }
}

function confirmSoundRename() {
  if (!soundRenameId.value) return
  const val = soundRenameValue.value.trim()
  if (!val) { soundRenameId.value = null; return }

  const renameId = soundRenameId.value
  const item = resourceStore.sounds.find(i => i.id === renameId)
  const oldName = item?.name
  if (!item || !oldName || oldName === val) { soundRenameId.value = null; return }

  // 先执行磁盘迁移，再改名字（立即收掉输入框，避免回车 + blur 触发两次迁移）
  soundRenameId.value = null
  migrateSoundFile(oldName, val).then((res) => {
    if (!res.ok) return
    resourceStore.renameItem(renameId, val)
    projectStore.markResourceDirty()
    if (res.path) item.path = res.path
  })
}

function cancelSoundRename() {
  soundRenameId.value = null
}

function deleteSoundFromContext(id: string) {
  const item = resourceStore.sounds.find(i => i.id === id)
  resourceStore.removeItem(id, 'sound')
  projectStore.markResourceDirty()
  if (selectedResource.value === id) {
    selectedResource.value = resourceStore.sounds.length > 0 ? resourceStore.sounds[0].id : null
  }
  soundContextMenu.value.show = false
  // 同步删除项目目录中的文件
  if (item?.path) invoke('delete_path', { path: item.path }).catch(() => {})
}

// 同步游戏模式标签和代码资源管理器
watch(() => [...editorStore.gameTabs], (tabs, oldTabs) => {
  const tabIds = new Set(tabs.map(t => t.id))

  // 删除已不存在的 tab 对应的资源项
  if (oldTabs) {
    for (const oldTab of oldTabs) {
      if (!tabIds.has(oldTab.id)) {
        const idx = resourceStore.codes.findIndex(c => c.id === oldTab.id)
        if (idx >= 0) resourceStore.codes.splice(idx, 1)
      }
    }
  }

  // 新增或更新
  for (const tab of tabs) {
    const existing = resourceStore.codes.find(c => c.id === tab.id || (tab.path && c.path && samePath(c.path, tab.path)))
    if (!existing) {
      resourceStore.codes.push({ id: tab.id, name: tab.name, type: 'code', path: tab.path, content: tab.content })
    } else {
      existing.name = tab.name
      if (tab.path) existing.path = tab.path
      existing.content = tab.content
    }
  }
}, { immediate: true, deep: true })

// 代码右键菜单
function onCodeContextMenu(e: MouseEvent, item: { id: string; name: string }) {
  e.preventDefault()
  e.stopPropagation()
  codeContextMenu.value = { show: true, x: e.clientX, y: e.clientY, item }
}

function closeCodeContextMenu() {
  codeContextMenu.value.show = false
}

function deleteCodeFromContext(id: string) {
  const item = resourceStore.codes.find(c => c.id === id)
  const tabs = editorStore.gameTabs
  const idx = tabs.findIndex(t => t.id === id)
  if (idx >= 0) editorStore.closeTab(idx)
  resourceStore.removeItem(id, 'code')
  projectStore.markResourceDirty()
  codeContextMenu.value.show = false
  // 同步删除项目目录中的文件
  if (item?.path) invoke('delete_path', { path: item.path }).catch(() => {})
}

function startCodeRename(id: string) {
  const item = resourceStore.codes.find(c => c.id === id)
  if (!item) return
  codeRenameId.value = id
  // 输入时隐藏 .py 后缀
  codeRenameValue.value = codeDisplayName(item.name)
  codeContextMenu.value.show = false
  nextTick(() => {
    nextTick(() => {
      const input = document.querySelector('.code-rename-input') as HTMLInputElement | null
      if (input) {
        input.focus()
        input.select()
      }
    })
  })
}

async function migrateCodeFile(oldPath: string, newPath: string) {
  if (!oldPath || !newPath || samePath(oldPath, newPath)) return
  try {
    const exists = await invoke<boolean>('path_exists', { path: oldPath })
    if (!exists) return
    await invoke('rename_path', { oldPath, newPath })
  } catch (e) {
    console.error('[MainLayout] 迁移代码文件失败:', e)
  }
}

async function confirmCodeRename() {
  if (!codeRenameId.value) return
  const val = codeRenameValue.value.trim()
  if (!val) { codeRenameId.value = null; codeRenameValue.value = ''; return }

  const nameWithPy = val.endsWith('.py') ? val : val + '.py'
  const item = resourceStore.codes.find(c => c.id === codeRenameId.value)
  const tab = editorStore.gameTabs.find(t => t.id === codeRenameId.value)
  if (!item || !tab) { codeRenameId.value = null; codeRenameValue.value = ''; return }

  const oldPath = tab.path || item.path || ''
  const projectRoot = projectStore.root || ''
  // 用统一的路径比较：Windows 上反斜杠、大小写差异不能让项目内文件被当成外部文件
  const isInsideProject = isProjectCodePath(oldPath, projectRoot)
  const newPath = projectRoot ? `${projectRoot}/code/${nameWithPy}` : nameWithPy

  // 如果新旧路径相同，只更新显示名
  if (samePath(oldPath, newPath)) {
    tab.name = nameWithPy
    item.name = nameWithPy
    codeRenameId.value = null
    codeRenameValue.value = ''
    return
  }

  try {
    if (isInsideProject) {
      // 文件在项目目录内：执行文件重命名
      await migrateCodeFile(oldPath, newPath)
    } else if (projectRoot) {
      // 文件在项目外或无路径：写入项目目录（不动原文件）
      await invoke('create_dir', { path: `${projectRoot}/code` })
      await invoke('write_file', { path: newPath, content: tab.content || '' })
    }

    tab.name = nameWithPy
    tab.path = projectRoot ? newPath : ''
    tab.modified = false
    item.name = nameWithPy
    item.path = projectRoot ? newPath : ''
  } catch (e) {
    console.error('[MainLayout] 代码重命名失败:', e)
  } finally {
    codeRenameId.value = null
    codeRenameValue.value = ''
  }
}

function cancelCodeRename() {
  codeRenameId.value = null
  codeRenameValue.value = ''
}

// ═══ IDE 模式文件操作 ═══

function toggleIdeProjectMenu() {
  ideProjectMenuVisible.value = !ideProjectMenuVisible.value
  if (!ideProjectMenuVisible.value) ideRecentSubmenuVisible.value = false
}

function closeIdeProjectMenu() {
  ideProjectMenuVisible.value = false
  ideRecentSubmenuVisible.value = false
}

/** 最近打开列表里的文件夹名 / 上级路径（Windows 反斜杠统一处理） */
function ideFolderName(path: string) {
  return path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || path
}
function ideFolderParent(path: string) {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

/** 最近项目显示名：去掉 .bc 后缀 */
function projectFileName(path: string) {
  return ideFolderName(path).replace(/\.bc$/i, '')
}

/** 切换到指定文件夹工作区：先处理代码模式的未保存代码，再清空旧标签载入新工作区 */
async function ideSwitchToFolder(path: string) {
  closeIdeProjectMenu()
  const exists = await invoke<boolean>('path_exists', { path })
  if (!exists) {
    fileExplorerStore.removeRecentFolder(path)
    await message('文件夹已不存在，已从「最近打开」中移除。', { title: '打开文件夹' })
    return
  }
  if (editorStore.hasUnsavedCodeTabs) {
    const shouldSave = await ask('有未保存的代码，是否保存？', { title: '未保存的代码', kind: 'warning' })
    if (shouldSave) {
      await editorStore.saveCurrentModeModifiedTabs()
    }
  }
  // 清空代码模式的旧标签页（严格隔离：不影响游戏模式的项目代码标签）
  editorStore.codeTabs.splice(0, editorStore.codeTabs.length)
  editorStore.codeActiveTabIndex = 0
  await fileExplorerStore.openFolder(path)
}

// 打开文件夹（IDE 模式）
async function ideOpenFolder() {
  const path = await open({
    title: '打开文件夹',
    directory: true,
  })
  if (path && typeof path === 'string') {
    await ideSwitchToFolder(path)
  }
}

/** 从「项目」菜单的最近打开项切换文件夹 */
async function ideOpenRecentFolder(path: string) {
  await ideSwitchToFolder(path)
}

/** 关闭文件夹：提示保存后清空工作区与代码标签，回到未打开状态 */
async function ideCloseFolder() {
  closeIdeProjectMenu()
  if (!fileExplorerStore.workspaceFolder) return
  if (editorStore.hasUnsavedCodeTabs) {
    const shouldSave = await ask('有未保存的代码，是否保存？', { title: '未保存的代码', kind: 'warning' })
    if (shouldSave) {
      await editorStore.saveCurrentModeModifiedTabs()
    }
  }
  editorStore.codeTabs.splice(0, editorStore.codeTabs.length)
  editorStore.codeActiveTabIndex = 0
  fileExplorerStore.closeFolder()
}

/** 代码模式的项目菜单：新建窗口（不碰当前工作区） */
async function ideNewWindow() {
  closeIdeProjectMenu()
  try {
    await invoke('create_window')
  } catch (e) {
    console.error('[MainLayout] 新建窗口失败:', e)
  }
}

/** 代码模式的项目菜单：退出应用 */
function ideExit() {
  closeIdeProjectMenu()
  window.close()
}

// 在文件树中新建文件（IDE 标签栏 + 按钮调用）
async function ideNewFileInTree() {
  if (!fileExplorerStore.workspaceFolder) {
    await ideOpenFolder()
    return
  }
  let finalName = editorStore.nextCodeFileName()
  const basePath = fileExplorerStore.workspaceFolder
  const matched = finalName.match(/^(.*_)(\d+)\.py$/)
  const prefix = matched ? matched[1] : '游戏脚本_'
  let counter = matched ? parseInt(matched[2], 10) : 1
  while (await invoke<boolean>('path_exists', { path: `${basePath}/${finalName}` })) {
    counter++
    finalName = `${prefix}${counter}.py`
  }
  try {
    await fileExplorerStore.createFile(basePath, finalName)
    const newPath = `${basePath}/${finalName}`
    const content = await invoke<string>('read_file', { path: newPath })
    editorStore.createTab(finalName, newPath, content)
  } catch (e) {
    console.error('[IDE] 新建文件失败:', e)
  }
}

// 保存 .py 文件（IDE 模式）
async function ideSaveFile() {
  const tab = editorStore.currentTab
  if (!tab) return

  if (tab.path) {
    // 有文件路径，直接保存
    try {
      await invoke('write_file', { path: tab.path, content: tab.content })
      editorStore.saveCurrentTab()
    } catch (e) {
      console.error('[IDE] 保存文件失败:', e)
    }
  } else {
    // 无文件路径，弹窗选择保存位置
    await ideSaveFileAs()
  }
}

// 另存为（IDE 模式）
async function ideSaveFileAs() {
  const tab = editorStore.currentTab
  if (!tab) return
  
  const path = await save({
    title: '保存 Python 文件',
    filters: [{ name: 'Python 文件', extensions: ['py'] }],
    defaultPath: tab.name,
  })
  
  if (!path) return
  
  try {
    await invoke('write_file', { path, content: tab.content })
    // 更新标签的路径和名称（Windows 路径是反斜杠，必须用 baseName 取文件名）
    const fileName = baseName(path) || tab.name
    tab.path = path
    tab.name = fileName
    tab.modified = false
    // 代码模式是独立 IDE：只改自己的标签，不同步游戏模式的资源列表
  } catch (e) {
    console.error('[IDE] 另存为失败:', e)
  }
}

// ═══ IDE 模式文件操作结束 ═══

// ═══ 代码格式化 ═══

// 格式化代码 - 使用 Monaco DocumentFormattingEditProvider（VSCode 风格）
function ideFormatCode() {
  // 通过 Monaco 内置命令触发格式化，由 CodeEditor 中注册的 provider 处理
  window.dispatchEvent(new CustomEvent('editor-run-format'))
}

// ═══ 代码格式化结束 ═══

// 代码文件显示名：隐藏 .py 后缀
// 代码标签重命名
const tabRenameId = ref<string | null>(null)
const tabRenameValue = ref('')

function startTabRename(id: string) {
  const tab = editorStore.currentTabs.find(t => t.id === id)
  if (!tab) return
  tabRenameId.value = id
  tabRenameValue.value = codeDisplayName(tab.name)
  nextTick(() => nextTick(() => {
    const input = document.querySelector('.tab-rename-input') as HTMLInputElement | null
    if (input) { input.focus(); input.select() }
  }))
}

async function confirmTabRename() {
  if (!tabRenameId.value) return
  const val = tabRenameValue.value.trim()
  if (!val) { tabRenameId.value = null; tabRenameValue.value = ''; return }

  const nameWithPy = val.endsWith('.py') ? val : val + '.py'
  const tabId = tabRenameId.value
  const tab = editorStore.currentTabs.find(t => t.id === tabId)
  if (!tab) { tabRenameId.value = null; tabRenameValue.value = ''; return }

  const oldPath = tab.path || ''

  // ── 代码模式 (IDE)：文件在用户本地磁盘，重命名只改文件名，不动位置 ──
  if (!editorStore.isGameMode) {
    if (oldPath) {
      // 有文件路径：在同一目录下重命名文件
      const lastSlash = oldPath.lastIndexOf('/')
      const dir = lastSlash >= 0 ? oldPath.substring(0, lastSlash) : ''
      const newPath = dir ? `${dir}/${nameWithPy}` : nameWithPy
      if (!samePath(oldPath, newPath)) {
        await migrateCodeFile(oldPath, newPath)
      }
      editorStore.renameTab(tabId, nameWithPy, newPath)
      const item = resourceStore.codes.find(c => c.id === tabId)
      if (item) { item.name = nameWithPy; item.path = newPath }
    } else {
      // 无路径（新文件）：只更新显示名
      editorStore.renameTab(tabId, nameWithPy)
      const item = resourceStore.codes.find(c => c.id === tabId)
      if (item) item.name = nameWithPy
    }
    tabRenameId.value = null
    tabRenameValue.value = ''
    return
  }

  // ── 游戏模式：文件在项目目录内 ──
  const projectRoot = projectStore.root || ''
  const newPath = projectRoot ? `${projectRoot}/code/${nameWithPy}` : nameWithPy

  if (samePath(oldPath, newPath)) {
    editorStore.renameTab(tabId, nameWithPy)
    const item = resourceStore.codes.find(c => c.id === tabId)
    if (item) item.name = nameWithPy
    tabRenameId.value = null
    tabRenameValue.value = ''
    return
  }

  try {
    if (oldPath) {
      await migrateCodeFile(oldPath, newPath)
    } else if (projectRoot) {
      await invoke('create_dir', { path: `${projectRoot}/code` })
      await invoke('write_file', { path: newPath, content: tab.content || '' })
    }

    editorStore.renameTab(tabId, nameWithPy, newPath)
    const item = resourceStore.codes.find(c => c.id === tabId)
    if (item) {
      item.name = nameWithPy
      item.path = newPath
    }
    const updatedTab = editorStore.currentTabs.find(t => t.id === tabId)
    if (updatedTab) updatedTab.modified = false
  } catch (e) {
    console.error('[MainLayout] 标签重命名失败:', e)
  } finally {
    tabRenameId.value = null
    tabRenameValue.value = ''
  }
}

function cancelTabRename() {
  tabRenameId.value = null
  tabRenameValue.value = ''
}

// 代码文件显示名：隐藏 .py 后缀
function codeDisplayName(name: string) {
  return name.endsWith('.py') ? name.slice(0, -3) : name
}

function spriteDisplayName(name: string) {
  return name.replace(/\.(png|jpg|jpeg|gif|webp|bmp)$/i, '')
}
</script>

<template>
  <div class="app-root">
    <!-- ═══════════ 顶部菜单栏 ═══════════ -->
    <div v-show="currentPage !== 1" class="menu-bar">
      <!-- Logo (固定宽度) -->
      <button class="menu-logo">
        <img :src="iconLogo" class="menu-logo-img" />
      </button>

      <!-- ═══ 游戏模式菜单 ═══ -->
      <template v-if="editorStore.isGameMode">
        <div class="menu-file-wrapper" @mouseleave="closeFileMenu">
          <button class="menu-btn menu-btn-file" @click="toggleFileMenu">
            <img :src="iconFile" class="menu-icon" />
            <span>项目</span>
          </button>
          <div v-show="fileMenuVisible" class="file-menu-dropdown">
            <button class="file-menu-item" @click="fileMenuAction('new')">新建项目</button>
            <button class="file-menu-item" @click="fileMenuAction('open')">打开项目</button>
            <div
              class="settings-item-group"
              @mouseenter="fileRecentSubmenuVisible = projectStore.recentProjects.length > 0"
              @mouseleave="fileRecentSubmenuVisible = false"
            >
              <div class="file-menu-item settings-menu-item" :class="{ 'settings-item-disabled': !projectStore.recentProjects.length }">
                <span>打开最近项目</span>
                <span class="settings-arrow">›</span>
              </div>
              <div v-show="fileRecentSubmenuVisible" class="settings-submenu ide-recent-submenu">
                <button
                  v-for="p in projectStore.recentProjects"
                  :key="p"
                  class="file-menu-item ide-recent-item"
                  :title="p"
                  @click="fileMenuAction('openRecent', { path: p })"
                >
                  <span class="ide-recent-name">{{ projectFileName(p) }}</span>
                  <span class="ide-recent-path">{{ ideFolderParent(p) }}</span>
                </button>
              </div>
            </div>
            <button class="file-menu-item" @click="fileMenuAction('newWindow')">新建窗口</button>
            <div class="file-menu-divider"></div>
            <button class="file-menu-item" @click="fileMenuAction('save')">保存项目</button>
            <button class="file-menu-item" @click="fileMenuAction('saveAs')">另存为...</button>
            <div class="file-menu-divider"></div>
            <button class="file-menu-item" @click="fileMenuAction('exit')">退出</button>
          </div>
        </div>

        <!-- 代码 (图标+文字) -->
        <button class="menu-btn" :class="{ 'menu-btn-active': editorStore.activeEditorMode === 'code' }" @click="switchEditorMode('code')">
          <img :src="iconCodeEdit" class="menu-icon" />
          <span>代码</span>
        </button>

        <!-- 角色 (图标+文字) -->
        <button class="menu-btn" :class="{ 'menu-btn-active': editorStore.activeEditorMode === 'sprite' }" @click="switchEditorMode('sprite')">
          <img :src="iconSprite" class="menu-icon" />
          <span>角色</span>
        </button>

        <!-- 地图 (图标+文字) -->
        <button class="menu-btn" :class="{ 'menu-btn-active': editorStore.activeEditorMode === 'map' }" @click="switchEditorMode('map')">
          <img :src="iconMap" class="menu-icon" />
          <span>地图</span>
        </button>
      </template>

      <!-- ═══ 代码模式菜单 ═══ -->
      <template v-else>
        <!-- 项目（最左边）：下拉面板，与游戏模式的项目菜单结构对齐 -->
        <div class="menu-file-wrapper" @mouseleave="closeIdeProjectMenu">
          <button class="menu-btn menu-btn-file" @click="toggleIdeProjectMenu">
            <img :src="iconCodeOpen" class="menu-icon" />
            <span>项目</span>
          </button>
          <div v-show="ideProjectMenuVisible" class="file-menu-dropdown ide-project-menu">
            <button class="file-menu-item" @click="ideOpenFolder">打开文件夹...</button>
            <div
              class="settings-item-group"
              @mouseenter="ideRecentSubmenuVisible = fileExplorerStore.recentFolders.length > 0"
              @mouseleave="ideRecentSubmenuVisible = false"
            >
              <div class="file-menu-item settings-menu-item" :class="{ 'settings-item-disabled': !fileExplorerStore.recentFolders.length }">
                <span>最近打开</span>
                <span class="settings-arrow">›</span>
              </div>
              <div v-show="ideRecentSubmenuVisible" class="settings-submenu ide-recent-submenu">
                <button
                  v-for="folder in fileExplorerStore.recentFolders"
                  :key="folder"
                  class="file-menu-item ide-recent-item"
                  :title="folder"
                  @click="ideOpenRecentFolder(folder)"
                >
                  <span class="ide-recent-name">{{ ideFolderName(folder) }}</span>
                  <span class="ide-recent-path">{{ ideFolderParent(folder) }}</span>
                </button>
              </div>
            </div>
            <button class="file-menu-item" @click="ideNewWindow">新建窗口</button>
            <div class="file-menu-divider"></div>
            <button
              class="file-menu-item"
              :class="{ 'settings-item-disabled': !fileExplorerStore.workspaceFolder }"
              @click="ideCloseFolder"
            >
              关闭文件夹
            </button>
            <div class="file-menu-divider"></div>
            <button class="file-menu-item" @click="ideExit">退出</button>
          </div>
        </div>

        <!-- 保存 -->
        <button class="menu-btn" @click="ideSaveFile" v-tooltip="'保存'">
          <img :src="iconCodeSave" class="menu-icon" />
          <span>保存</span>
        </button>

        <!-- 运行/停止：运行按钮始终表示「开始/重新开始」，停止单独一个按钮 -->
        <button class="menu-btn" @click="toggleRun" v-tooltip="'运行'">
          <img :src="iconCodeRun" class="menu-icon" />
          <span>运行</span>
        </button>
        <button class="menu-btn" @click="engine.stop()" v-tooltip="'停止'">
          <img :src="iconCodeStop" class="menu-icon" />
          <span>停止</span>
        </button>

        <!-- 格式化 -->
        <button class="menu-btn" @click="ideFormatCode" v-tooltip="'格式化代码'">
          <img :src="iconCodeFormat" class="menu-icon" />
          <span>格式化</span>
        </button>
      </template>

      <!-- 设置 (两种模式都有) -->
      <div class="menu-file-wrapper" @mouseleave="closeSettingsMenu">
        <button class="menu-btn" @click="toggleSettingsMenu">
          <img :src="iconSettings" class="menu-icon" />
          <span>设置</span>
        </button>
        <div v-show="settingsMenuVisible" class="file-menu-dropdown settings-menu">
          <!-- 账户管理：不同学生分别记录 API 学习进度 -->
          <button class="file-menu-item" @click="accountManagerVisible = true; closeSettingsMenu()">
            账户管理
          </button>
          <div class="settings-divider"></div>
          <!-- 渲染模式 -->
          <div class="settings-item-group" @mouseenter="openSettingsSubmenu('renderMode')" @mouseleave="settingsSubmenu = null">
            <div class="file-menu-item settings-menu-item">
              <span>渲染模式</span>
              <span class="settings-arrow">›</span>
            </div>
            <div v-show="settingsSubmenu === 'renderMode'" class="settings-submenu">
              <button class="file-menu-item" :class="{ 'settings-item-active': editorStore.renderMode === 'auto' }" @click="editorStore.setRenderMode('auto'); closeSettingsMenu()">
                Auto
              </button>
              <button class="file-menu-item" :class="{ 'settings-item-active': editorStore.renderMode === 'smooth' }" @click="editorStore.setRenderMode('smooth'); closeSettingsMenu()">
                Smooth
              </button>
              <button class="file-menu-item" :class="{ 'settings-item-active': editorStore.renderMode === 'pixelated' }" @click="editorStore.setRenderMode('pixelated'); closeSettingsMenu()">
                Pixelated
              </button>
            </div>
          </div>
          <!-- 主题 -->
          <div class="settings-item-group" @mouseenter="openSettingsSubmenu('theme')" @mouseleave="settingsSubmenu = null">
            <div class="file-menu-item settings-menu-item">
              <span>主题</span>
              <span class="settings-arrow">›</span>
            </div>
            <div v-show="settingsSubmenu === 'theme'" class="settings-submenu">
              <button
                v-for="themeName in themeStore.getThemeNames()"
                :key="themeName"
                class="file-menu-item"
                :class="{ 'settings-item-active': themeStore.currentTheme === themeName }"
                @click="themeStore.setTheme(themeName); closeSettingsMenu()"
              >
                {{ themeStore.getThemeDisplayName(themeName) }}
              </button>
            </div>
          </div>
          <!-- 插件库 -->
          <button class="file-menu-item" @click="pluginManagerVisible = true; closeSettingsMenu()">
            插件库
          </button>
          <!-- 快捷键 -->
          <div class="settings-item-group" @mouseenter="openSettingsSubmenu('shortcuts')" @mouseleave="settingsSubmenu = null">
            <div class="file-menu-item settings-menu-item">
              <span>快捷键</span>
              <span class="settings-arrow">›</span>
            </div>
            <div v-show="settingsSubmenu === 'shortcuts'" class="settings-submenu">
              <button class="file-menu-item settings-item-disabled">编辑快捷键</button>
            </div>
          </div>
          <!-- 引擎设置 -->
          <div class="settings-item-group" @mouseenter="openSettingsSubmenu('engine')" @mouseleave="settingsSubmenu = null">
            <div class="file-menu-item settings-menu-item">
              <span>引擎设置</span>
              <span class="settings-arrow">›</span>
            </div>
            <div v-show="settingsSubmenu === 'engine'" class="settings-submenu">
              <button class="file-menu-item settings-item-disabled">Python 路径</button>
              <button class="file-menu-item settings-item-disabled">引擎参数</button>
              <!-- 默认图块尺寸：二级菜单，当前选中项显示为绿色 -->
              <div
                class="settings-item-group"
                @mouseenter="engineSubmenu = 'tileSize'"
                @mouseleave="engineSubmenu = null"
              >
                <div class="file-menu-item settings-menu-item">
                  <span>默认图块尺寸</span>
                  <span class="settings-arrow">›</span>
                </div>
                <div v-show="engineSubmenu === 'tileSize'" class="settings-submenu">
                  <button
                    v-for="size in defaultTileSizeChoices"
                    :key="size"
                    class="file-menu-item"
                    :class="{ 'settings-item-active': settingsStore.defaultTileSize === size }"
                    @click="settingsStore.setDefaultTileSize(size); closeSettingsMenu()"
                  >{{ size }}x{{ size }}</button>
                </div>
              </div>
              <div class="file-menu-item settings-menu-item" @click="onTogglePerfMode">
                <span>性能模式</span>
                <span class="settings-toggle" :class="{ 'settings-toggle-on': settingsStore.perfMode }">
                  <span class="settings-toggle-knob"></span>
                </span>
              </div>
              <div class="file-menu-item settings-menu-item" @click="editorStore.setFocusMode(!editorStore.focusMode)">
                <span>专注模式</span>
                <span class="settings-toggle" :class="{ 'settings-toggle-on': editorStore.focusMode }">
                  <span class="settings-toggle-knob"></span>
                </span>
              </div>
            </div>
          </div>
          <!-- 分隔线 -->
          <div class="settings-divider"></div>
          <!-- 帮助文档 -->
          <button class="file-menu-item" @click="onOpenHelpDocs">
            帮助文档
          </button>
          <!-- 检查更新 -->
          <button class="file-menu-item settings-update-btn" @click="checkUpdate">
            检查更新
            <span v-if="hasUpdate" class="update-dot"></span>
          </button>
        </div>
      </div>

      <!-- DEV工具 (仅 dev 构建可见)：独立组件 DevMenu.vue 动态引入，正式包不含此 chunk -->
      <component :is="DevMenu" v-if="DevMenu" @open-asset-studio="openAssetStudio" />

      <!-- 弹性空间 (占6份) -->
      <div class="menu-spacer"></div>

      <!-- 模式切换 -->
      <div class="mode-switch">
        <span class="mode-label">{{ editorStore.isGameMode ? '游戏模式' : '代码模式' }}</span>
        <button class="toggle-switch" :class="{ 'toggle-on': editorStore.isGameMode }" @click="onToggleGameMode">
          <div class="toggle-knob"></div>
        </button>
      </div>

      <!-- 帮助 (仅图标) -->
      <button class="menu-btn menu-btn-help" v-tooltip="'帮助 (⌘+点击打开AI助手)'" @click="onHelpClick">
        <img :src="iconHelp" width="20" height="20" />
      </button>
    </div>

    <!-- ═══════════ change_page (外层切页) ═══════════ -->
    <div class="main-content">

      <!-- ─── page 0: edit_stage_frame ─── -->
      <div v-show="currentPage === 0" class="edit-stage-frame">

        <!-- ═══ Page 0: 游戏模式 — 角色编辑器 ═══ -->
        <div v-if="editorStore.isGameMode && editorStore.activeEditorMode === 'sprite'" class="editor-page-full">
          <SpriteEditorView ref="spriteEditorRef" @open-paint-append="onOpenPaintAppend" @open-paint-edit="onOpenPaintEdit" @open-frame-picker="onOpenFramePicker" @open-sprite-library="currentPage = 3" @open-paint-new="onOpenPaint" />
        </div>

        <!-- ═══ Page 0: 游戏模式 — 地图编辑器 (v-show 保持 PixiJS 实例存活) ═══ -->
        <div v-show="editorStore.isGameMode && editorStore.activeEditorMode === 'map'" class="editor-page-full">
          <MapEditorView
            ref="mapEditorRef"
            @open-resource-lib="(scope) => { mapResLibScope = scope; currentPage = 4 }"
            @open-map-library="currentPage = 2"
            @create-map="onCreateMap"
            @open-paint="onOpenPaint('map')"
            @map-thumbnail-updated="onMapThumbnailUpdated"
            @tile-test-exit="switchPage(8)"
            @open-paint-image="onOpenMapImagePaint"
          />
        </div>

        <!-- ═══ Page 0: 游戏模式 — 代码编辑 (侧边栏 + 标签 + 代码编辑 + 控制台) ═══ -->
        <div v-if="editorStore.isGameMode && editorStore.activeEditorMode !== 'sprite' && editorStore.activeEditorMode !== 'map'" class="editor-page-game">
          <div class="sidebar">
            <div class="sidebar-toolbar">
              <button class="tool-btn" :class="{ 'tool-btn-active': editorStore.isRunning }" @click="toggleRun" v-tooltip="'运行'">
                <img :src="iconPlay" width="16" height="16" />
              </button>
              <button class="tool-btn" @click="engine.stop()" v-tooltip="'停止'">
                <img :src="iconStop" width="16" height="16" />
              </button>
              <div class="tool-spacer"></div>
              <button class="tool-btn" @click="switchPage(1)" v-tooltip="'全屏'">
                <img :src="iconFullscreen" width="20" height="20" />
              </button>
            </div>
            <div class="game-preview-wrapper">
              <div class="game-preview-container">
                <GameCanvas class="game-preview-canvas" :active="currentPage === 0" />
                <!-- 启动遮罩：先纯色盖住画布，超过 200ms 才显示加载页 -->
                <Transition name="loading-fade">
                  <div v-if="renderStore.isLoadingTextures" class="loading-overlay">
                    <div v-if="renderStore.startupPageVisible" class="loading-content">
                      <div class="loading-balls">
                        <div class="ball ball-1"></div>
                        <div class="ball ball-2"></div>
                        <div class="ball ball-3"></div>
                      </div>
                      <div class="loading-text">正在加载中</div>
                      <div class="loading-progress">{{ loadingProgress }}%</div>
                      <div class="loading-bar">
                        <div class="loading-bar-fill" :class="{ 'is-complete': loadingProgress >= 100 }" :style="{ width: loadingProgress + '%' }"></div>
                      </div>
                    </div>
                  </div>
                </Transition>
              </div>
            </div>
            <div class="outline-tabs">
              <button v-for="t in ['sprite','map','sound','code']" :key="t" class="outline-tab" :class="{ 'outline-tab-active': editorStore.resourceTab === t }" @click="editorStore.setResourceTab(t); closeSpriteContextMenus()">
                {{ t === 'sprite' ? '角色' : t === 'map' ? '场景' : t === 'sound' ? '声音' : '代码' }}
              </button>
            </div>
            <div class="outline-list-wrapper">
              <div class="outline-list">
                <div v-if="editorStore.resourceTab === 'sprite'" class="resource-grid" @click="closeSpriteContextMenus">
                  <div
                    v-for="item in resourceStore.sprites"
                    :key="item.id"
                    class="resource-grid-item"
                    :class="{ 'resource-grid-item-active': resourceStore.selectedSpriteId === item.id }"
                    @click="resourceStore.selectedSpriteId = item.id"
                    @dblclick="openSpriteEditor(item)"
                    @contextmenu="onSpriteContextMenu($event, item)"
                  >
                    <div class="resource-thumb">
                      <img v-if="spriteThumbnails[item.id]" :src="spriteThumbnails[item.id]" class="resource-thumb-img" />
                      <span v-else>{{ item.name.charAt(0) }}</span>
                    </div>
                    <template v-if="spriteRenameId === item.id">
                      <input
                        class="sprite-rename-input"
                        v-model="spriteRenameValue"
                        @blur="confirmSpriteRename"
                        @keydown.enter.prevent="confirmSpriteRename"
                        @keydown.escape="cancelSpriteRename"
                        @click.stop
                      />
                    </template>
                    <template v-else>
                      <span class="resource-grid-name">{{ spriteDisplayName(item.name) }}</span>
                    </template>
                  </div>
                  <div v-if="resourceStore.sprites.length === 0" class="resource-empty"></div>
                </div>
                <div v-else-if="editorStore.resourceTab === 'map'" class="resource-grid" @click="closeSpriteContextMenus">
                  <div
                    v-for="item in resourceStore.maps"
                    :key="item.id"
                    class="resource-grid-item"
                    :class="{ 'resource-grid-item-active': selectedResource === item.id }"
                    @click="selectedResource = item.id"
                    @dblclick="openResource(item)"
                    @contextmenu="onMapContextMenu($event, item)"
                  >
                    <div class="resource-thumb resource-thumb-checker">
                      <img v-if="mapThumbnails[item.id]" :src="mapThumbnails[item.id]" class="resource-thumb-img" :style="{ imageRendering: editorStore.renderMode === 'pixelated' ? 'pixelated' : 'auto' }" />
                    </div>
                    <template v-if="mapRenameId === item.id">
                      <input
                        class="map-rename-input"
                        v-model="mapRenameValue"
                        @blur="confirmMapRename"
                        @keydown.enter.prevent="confirmMapRename"
                        @keydown.escape="cancelMapRename"
                        @click.stop
                      />
                    </template>
                    <template v-else>
                      <span class="resource-grid-name">{{ item.name }}</span>
                    </template>
                  </div>
                  <div v-if="resourceStore.maps.length === 0" class="resource-empty"></div>
                </div>
                <div v-else-if="editorStore.resourceTab === 'sound'" class="resource-grid" @click="closeSpriteContextMenus">
                  <div
                    v-for="item in resourceStore.sounds"
                    :key="item.id"
                    class="resource-grid-item"
                    :class="{ 'resource-grid-item-active': selectedResource === item.id }"
                    @click="selectedResource = item.id"
                    @contextmenu="onSoundContextMenu($event, item)"
                  >
                    <div class="resource-thumb resource-thumb-sound"><img :src="iconSoundIcon" class="resource-thumb-img" /></div>
                    <template v-if="soundRenameId === item.id">
                      <input
                        class="sound-rename-input"
                        v-model="soundRenameValue"
                        @blur="confirmSoundRename"
                        @keydown.enter.prevent="confirmSoundRename"
                        @keydown.escape="cancelSoundRename"
                        @click.stop
                      />
                    </template>
                    <template v-else>
                      <span class="resource-grid-name">{{ item.name }}</span>
                    </template>
                  </div>
                  <div v-if="resourceStore.sounds.length === 0" class="resource-empty"></div>
                </div>
                <div v-else class="resource-code-list" @click="closeCodeContextMenu">
                  <div
                    v-for="item in resourceStore.codes"
                    :key="item.id"
                    class="resource-code-item"
                    :class="{ 'resource-code-item-active': editorStore.currentTab?.id === item.id }"
                    @click="selectedResource = item.id; openResource(item)"
                    @dblclick="openResource(item)"
                    @contextmenu="onCodeContextMenu($event, item)"
                  >
                    <img :src="iconPython" class="resource-code-icon" />
                    <template v-if="codeRenameId === item.id">
                      <input
                        class="code-rename-input"
                        v-model="codeRenameValue"
                        @blur="confirmCodeRename"
                        @keydown.enter.prevent="confirmCodeRename"
                        @keydown.escape="cancelCodeRename"
                        @click.stop
                      />
                    </template>
                    <template v-else>
                      <span class="resource-code-name">{{ codeDisplayName(item.name) }}</span>
                    </template>
                  </div>
                </div>
              </div>
              <UploadDrawer v-if="editorStore.resourceTab !== 'code'" :type="editorStore.resourceTab" @uploaded="onResourceUploaded" @open-library="onOpenLibrary" @open-paint="onOpenPaint" @create-map="onCreateMap" @import-map-image="onImportMapImage" />
            </div>
          </div>

          <!-- 游戏模式编辑区 -->
          <div class="game-editor-area">
            <div class="tab-bar">
              <div class="tab-bar-tabs">
                <div v-for="(tab, index) in editorStore.currentTabs" :key="tab.id" class="tab-item" :class="{ 'tab-item-active': editorStore.activeTabIndex === index }" @click="editorStore.setActiveTab(index)" @contextmenu="onTabContextMenu($event, index)">
                  <template v-if="tabRenameId === tab.id">
                    <input class="tab-rename-input" v-model="tabRenameValue" @blur="confirmTabRename" @keydown.enter.prevent="confirmTabRename" @keydown.escape="cancelTabRename" @click.stop />
                  </template>
                  <template v-else>
                    <span v-if="tab.modified" class="tab-modified-dot"></span>
                    <span @dblclick.stop="startTabRename(tab.id)">{{ codeDisplayName(tab.name) }}</span>
                  </template>
                  <button class="tab-close" @click.stop="editorStore.closeTab(index)">×</button>
                </div>
                <button class="tab-add" @click="editorStore.createTab(editorStore.nextCodeFileName(), '')" v-tooltip="'新建文件'">+</button>
              </div>
            </div>
            <div class="code-area">
              <div class="code-splitter">
                <div class="code-editor-pane">
                  <CodeEditor />
                  <!-- 浮动工具栏 -->
                  <div class="ide-float-bar">
                    <button class="ide-float-btn" v-tooltip="'缩小'" @click="editorStore.zoomOut()"><img :src="iconReduceOne" width="16" height="16" /></button>
                    <button class="ide-float-btn ide-float-zoom" v-tooltip="'重置缩放'" @click="editorStore.resetZoom()">{{ editorStore.editorFontZoom }}%</button>
                    <button class="ide-float-btn" v-tooltip="'放大'" @click="editorStore.zoomIn()"><img :src="iconAddOne" width="16" height="16" /></button>
                    <div class="ide-float-divider"></div>
                    <button class="ide-float-btn" v-tooltip="'撤销'" @click="editorUndo"><img :src="iconUndo" width="14" height="14" /></button>
                    <button class="ide-float-btn" v-tooltip="'重做'" @click="editorRedo"><img :src="iconRedo" width="14" height="14" /></button>
                  </div>
                </div>
              </div>
              <TerminalPanel v-model:visible="consoleVisible" />
            </div>
          </div>
        </div>

        <!-- ═══ Page 3: 代码模式 IDE (Activity Bar + Side Panel + 编辑器) ═══ -->
        <div v-if="!editorStore.isGameMode" class="ide-layout-wrapper">
          <!-- Activity Bar (图标列) -->
          <div class="ide-activity-bar">
            <button
              class="activity-btn"
              :class="{ 'activity-btn-active': ideExplorerVisible && ideActivePanel === 'files' }"
              @click="ideActivePanel === 'files' ? (ideExplorerVisible = !ideExplorerVisible) : (ideActivePanel = 'files', ideExplorerVisible = true)"
              v-tooltip="'文件浏览器'"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>
            </button>
            <button
              class="activity-btn"
              :class="{ 'activity-btn-active': ideExplorerVisible && ideActivePanel === 'search' }"
              @click="ideActivePanel === 'search' ? (ideExplorerVisible = !ideExplorerVisible) : (ideActivePanel = 'search', ideExplorerVisible = true)"
              v-tooltip="'搜索'"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><circle cx="10" cy="10" r="6" stroke="currentColor" stroke-width="1.5"/><path d="M15 15l4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            </button>
            <button
              class="activity-btn"
              :class="{ 'activity-btn-active': ideExplorerVisible && ideActivePanel === 'outline' }"
              @click="ideActivePanel === 'outline' ? (ideExplorerVisible = !ideExplorerVisible) : (ideActivePanel = 'outline', ideExplorerVisible = true)"
              v-tooltip="'代码大纲'"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M4 6h16M4 12h10M4 18h14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            </button>
            <button
              class="activity-btn"
              :class="{ 'activity-btn-active': ideExplorerVisible && ideActivePanel === 'snippets' }"
              @click="ideActivePanel === 'snippets' ? (ideExplorerVisible = !ideExplorerVisible) : (ideActivePanel = 'snippets', ideExplorerVisible = true)"
              v-tooltip="'代码片段'"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M9.4 16.6L4.8 12l4.6-4.6M14.6 7.4l4.6 4.6-4.6 4.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
            <button
              class="activity-btn"
              :class="{ 'activity-btn-active': ideExplorerVisible && ideActivePanel === 'learn' }"
              @click="ideActivePanel === 'learn' ? (ideExplorerVisible = !ideExplorerVisible) : (ideActivePanel = 'learn', ideExplorerVisible = true)"
              v-tooltip="'Python 速查'"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5"/><path d="M12 8v5M12 16h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
            </button>
          </div>

          <!-- Side Panel (根据 activePanel 切换内容) -->
          <aside class="ide-side-panel" v-show="ideExplorerVisible" :style="{ width: sidePanelWidth + 'px' }">
            <FileExplorer v-if="ideActivePanel === 'files'" />
            <SearchPanel v-else-if="ideActivePanel === 'search'" />
            <OutlinePanel v-else-if="ideActivePanel === 'outline'" />
            <SnippetPanel v-else-if="ideActivePanel === 'snippets'" />
            <LearnPanel v-else-if="ideActivePanel === 'learn'" />
            <!-- 拖拽手柄 -->
            <div
              class="ide-side-resize-handle"
              :class="{ 'ide-side-resize-active': isResizingSidePanel }"
              @mousedown="startResizeSidePanel"
            ></div>
          </aside>

          <!-- 右侧编辑器区域 -->
          <div class="editor-page-full">
            <div class="ide-tab-bar">
              <div class="tab-bar-tabs">
                <div v-for="(tab, index) in editorStore.currentTabs" :key="tab.id" class="tab-item" :class="{ 'tab-item-active': editorStore.activeTabIndex === index }" @click="editorStore.setActiveTab(index)" @contextmenu="onTabContextMenu($event, index)">
                  <template v-if="tabRenameId === tab.id">
                    <input class="tab-rename-input" v-model="tabRenameValue" @blur="confirmTabRename" @keydown.enter.prevent="confirmTabRename" @keydown.escape="cancelTabRename" @click.stop />
                  </template>
                  <template v-else>
                    <span v-if="tab.modified" class="tab-modified-dot"></span>
                    <span @dblclick.stop="startTabRename(tab.id)">{{ codeDisplayName(tab.name) }}</span>
                  </template>
                  <button class="tab-close" @click.stop="editorStore.closeTab(index)">×</button>
                </div>
                <button class="tab-add" @click="ideNewFileInTree" v-tooltip="'新建文件'">+</button>
              </div>
            </div>
            <div class="ide-editor-area">
              <CodeEditor />
              <!-- 浮动工具栏 -->
              <div class="ide-float-bar">
                <button class="ide-float-btn" v-tooltip="'缩小'" @click="editorStore.zoomOut()"><img :src="iconReduceOne" width="16" height="16" /></button>
                <button class="ide-float-btn ide-float-zoom" v-tooltip="'重置缩放'" @click="editorStore.resetZoom()">{{ editorStore.editorFontZoom }}%</button>
                <button class="ide-float-btn" v-tooltip="'放大'" @click="editorStore.zoomIn()"><img :src="iconAddOne" width="16" height="16" /></button>
                <div class="ide-float-divider"></div>
                <button class="ide-float-btn" v-tooltip="'撤销'" @click="editorUndo"><img :src="iconUndo" width="14" height="14" /></button>
                <button class="ide-float-btn" v-tooltip="'重做'" @click="editorRedo"><img :src="iconRedo" width="14" height="14" /></button>
              </div>
            </div>
            <TerminalPanel v-model:visible="consoleVisible" />
          </div>
        </div>

      </div>

      <!-- ─── page 1: fullscreen (Scratch 风格) ─── -->
      <div v-show="currentPage === 1" class="fullscreen-page">
        <div class="fullscreen-toolbar">
          <div class="toolbar-left" :style="{ paddingLeft: canvasOffsetX + 'px' }">
            <button class="tool-btn" :class="{ 'tool-btn-active': editorStore.isRunning }" @click="toggleRun">
              <img :src="iconPlay" width="16" height="16" />
            </button>
            <button class="tool-btn" @click="engine.stop()">
              <img :src="iconStop" width="16" height="16" />
            </button>
          </div>
          <div class="toolbar-divider"></div>
          <button class="tool-btn" :class="{ 'tool-btn-active': renderStore.showFps }"
                  @click="toggleShowFps" v-tooltip="'显示帧数'">
            <img :src="iconFps" width="18" height="18" />
          </button>
          <button class="tool-btn" :class="{ 'tool-btn-active': renderStore.showCollision }"
                  @click="toggleShowCollision" v-tooltip="'显示碰撞'">
            <img :src="iconCollision" width="18" height="18" />
          </button>
          <button class="tool-btn" :class="{ 'tool-btn-active': renderStore.showStats }"
                  @click="toggleShowStats" v-tooltip="'性能面板'">
            <img :src="iconStats" width="18" height="18" />
          </button>
          <div class="tool-spacer"></div>
          <div class="toolbar-right" :style="{ paddingRight: canvasOffsetX + 'px' }">
            <button class="tool-btn" @click="switchPage(0)">
              <img :src="iconUnfullscreen" width="20" height="20" />
            </button>
          </div>
        </div>
        <div class="fullscreen-stage-area">
          <GameCanvas v-show="currentPage === 1" :active="currentPage === 1" @offset-update="onCanvasRectUpdate" />
          <!-- 启动遮罩：先纯色盖住画布，超过 200ms 才显示加载页；只覆盖实际游戏画面区域 -->
          <Transition name="loading-fade">
            <div v-if="renderStore.isLoadingTextures" class="loading-overlay" :style="fullscreenLoadingStyle">
              <div v-if="renderStore.startupPageVisible" class="loading-content">
                <div class="loading-balls">
                  <div class="ball ball-1"></div>
                  <div class="ball ball-2"></div>
                  <div class="ball ball-3"></div>
                </div>
                <div class="loading-text">正在加载中</div>
                <div class="loading-progress">{{ loadingProgress }}%</div>
                <div class="loading-bar">
                  <div class="loading-bar-fill" :class="{ 'is-complete': loadingProgress >= 100 }" :style="{ width: loadingProgress + '%' }"></div>
                </div>
              </div>
            </div>
          </Transition>
        </div>
      </div>

      <!-- ─── page 2: 地图库 ─── -->
      <div v-show="currentPage === 2" class="lib-page">
        <MapLibraryPage :key="mapLibPageKey" @close="switchPage(0)" @imported="onMapLibImported" @imported-image="onMapLibImportedImage" />
      </div>

      <!-- ─── page 3: 角色库 (独立全屏页面) ─── -->
      <div v-show="currentPage === 3" class="lib-page">
        <SpriteLibPage :key="spriteLibPageKey" @close="switchPage(0)" @imported="onSpriteLibImported" />
      </div>

      <!-- ─── page 4: 素材库 ─── -->
      <div v-show="currentPage === 4" class="lib-page">
        <MapResourceLibPage :key="mapResLibPageKey" :scope="mapResLibScope" @close="switchPage(0)" @imported="onResLibImported" />
      </div>

      <!-- ─── page 5: 声音库 ─── -->
      <div v-show="currentPage === 5" class="lib-page">
        <SoundLibPage @close="switchPage(0)" @imported="onSoundLibImported" />
      </div>

      <!-- ─── page 6: 角色绘制器 ─── -->
      <div v-show="currentPage === 6" class="lib-page">
        <PaintEditorPage
          :key="paintPageKey"
          ref="paintPageRef"
          :mode="paintMode"
          :target-sprite="paintTarget"
          :map-image-size="paintBoardSize"
          :map-image-abs-path="mapPaintExistingAbs"
          :open-mode="paintOpenMode"
          :initial-frame-index="paintInitialFrameIndex"
          @close="onClosePaintPage"
          @saved="onPaintSaved"
          @saved-map-image="onMapImageSaved"
        />
      </div>

      <!-- ─── page 7: 造型选帧库（内置素材帧追加到当前角色） ─── -->
      <div v-show="currentPage === 7" class="lib-page">
        <FramePickerPage :key="framePickerKey" @close="switchPage(0)" @picked="onFramePicked" />
      </div>

      <!-- ─── page 8: 素材整理（开发模式专用，正式包不含该组件） ─── -->
      <div v-show="currentPage === 8" class="lib-page">
        <component :is="AssetStudioPage" v-if="AssetStudioPage" :key="assetStudioKey" @close="switchPage(0)" @tile-test="onTileTest" />
      </div>

    </div>

    <!-- 控制台按钮已移至游戏模式编辑区内 -->

    <!-- 角色右键菜单 -->
    <Teleport to="body">
      <div
        v-if="spriteContextMenu.show"
        class="sprite-ctx-menu"
        :style="{ left: spriteContextMenu.x + 'px', top: spriteContextMenu.y + 'px' }"
        @click.stop
      >
        <div class="sprite-ctx-item" @click="exportSpriteFromContext(spriteContextMenu.item!.id)">导出</div>
        <div class="sprite-ctx-item" @click="startSpriteRename(spriteContextMenu.item!.id)">重命名</div>
        <div class="sprite-ctx-item sprite-ctx-del" @click="deleteSpriteFromContext(spriteContextMenu.item!.id)">删除</div>
      </div>
    </Teleport>

    <!-- 代码右键菜单 -->
    <Teleport to="body">
      <div
        v-if="codeContextMenu.show"
        class="sprite-ctx-menu"
        :style="{ left: codeContextMenu.x + 'px', top: codeContextMenu.y + 'px' }"
        @click.stop
      >
        <div class="sprite-ctx-item" @click="startCodeRename(codeContextMenu.item!.id)">重命名</div>
        <div class="sprite-ctx-item sprite-ctx-del" @click="deleteCodeFromContext(codeContextMenu.item!.id)">删除</div>
      </div>
    </Teleport>

    <!-- 地图右键菜单 -->
    <Teleport to="body">
      <div
        v-if="mapContextMenu.show"
        class="sprite-ctx-menu"
        :style="{ left: mapContextMenu.x + 'px', top: mapContextMenu.y + 'px' }"
        @click.stop
      >
        <div class="sprite-ctx-item" @click="exportMapFromContext(mapContextMenu.item!.id)">导出</div>
        <div class="sprite-ctx-item" @click="startMapRename(mapContextMenu.item!.id)">重命名</div>
        <div class="sprite-ctx-item sprite-ctx-del" @click="deleteMapFromContext(mapContextMenu.item!.id)">删除</div>
      </div>
    </Teleport>

    <!-- 声音右键菜单 -->
    <Teleport to="body">
      <div
        v-if="soundContextMenu.show"
        class="sprite-ctx-menu"
        :style="{ left: soundContextMenu.x + 'px', top: soundContextMenu.y + 'px' }"
        @click.stop
      >
        <div class="sprite-ctx-item" @click="startSoundRename(soundContextMenu.item!.id)">重命名</div>
        <div class="sprite-ctx-item sprite-ctx-del" @click="deleteSoundFromContext(soundContextMenu.item!.id)">删除</div>
      </div>
    </Teleport>

    <!-- 帮助面板（游戏模式） -->
    <HelpPanel :visible="helpVisible && editorStore.isGameMode" @close="helpVisible = false" />

    <!-- 帮助面板（代码模式） -->
    <PythonHelpPanel :visible="helpVisible && !editorStore.isGameMode" @close="helpVisible = false" />

    <!-- AI 助手面板 -->
    <AiChatPanel :visible="aiChatVisible" @close="aiChatVisible = false" />

    <!-- 插件库弹窗 -->
    <PluginManager v-if="pluginManagerVisible" @close="pluginManagerVisible = false" />
    <AccountManagerDialog v-if="accountManagerVisible" @close="accountManagerVisible = false" />

    <!-- 更新提示 -->
    <UpdateDialog />

    <!-- 标签页右键菜单 -->
    <Teleport to="body">
      <div v-if="tabContextMenu.show" class="tab-ctx-menu" :style="{ left: tabContextMenu.x + 'px', top: tabContextMenu.y + 'px' }">
        <div class="tab-ctx-item" @click.stop="tabCtxClose">关闭</div>
        <div class="tab-ctx-item" @click.stop="tabCtxCloseOthers">关闭其他</div>
        <div class="tab-ctx-item" @click.stop="tabCtxCloseToRight">关闭右侧</div>
        <div class="tab-ctx-divider" />
        <div class="tab-ctx-item" @click.stop="tabCtxCloseAll">关闭所有</div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped src="./MainLayout.css"></style>
