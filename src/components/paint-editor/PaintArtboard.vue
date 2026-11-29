<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue'
import { usePaintStore, ARTBOARD_MAX } from '../../stores/paint'
import { useBitmapCanvas } from './composables/useBitmapCanvas'
import { usePaperScope } from './composables/usePaperScope'
import { ensurePaintFont } from './utils/paintFont'
import { snapThreshold, type SnapInfo } from '../../utils/smartSnap'
import {
  SELECTION_COLOR as SEL,
  SELECTION_COLOR_DEEP as SEL_DEEP,
  SELECTION_COLOR_RGB,
  SELECTION_FILL_ALPHA,
  SELECTION_STROKE_PX,
} from '../../utils/selectionStyle'
import iconUndo from '../../assets/icons/undo.svg'
import iconRedo from '../../assets/icons/redo.svg'
import iconZoomOut from '../../assets/icons/reduce-one.svg'
import iconZoomIn from '../../assets/icons/add-one.svg'

const store = usePaintStore()

const stageRef = ref<HTMLDivElement>()
const artboardBoxRef = ref<HTMLDivElement>()
const bitmapCanvas = ref<HTMLCanvasElement>()
const vectorCanvas = ref<HTMLCanvasElement>()

// 位图绘制引擎（工具状态机/撤销重做/光标/多帧像素/选区），canvas 就绪后自动绑定指针事件
// 帧操作函数取别名：下方包装器编排双引擎（矢量槽位与位图像素数组保持下标对齐）
const {
  undo: bitmapUndo, redo: bitmapRedo, clear: bitmapClear, resizeCanvas: bitmapResizeCanvas,
  addFrame: bitmapAddFrame, removeFrame: bitmapRemoveFrame, moveFrame: bitmapMoveFrame,
  loadFrames: bitmapLoadFrames, getFrameCanvases: bitmapGetFrameCanvases, getFrameNames,
  copySelection, pasteClipboard, deleteSelection, flipSelection, commitAndDeselect,
  resizeFloatTo,
  replacePixelsForBake: bitmapBakeReplacePixels,
  transformWholeFrame: bitmapTransformFrame,
  getCanvas,
  textEditInput: bitmapTextInput, textEditCommit: bitmapTextCommit,
  penFinish: bitmapPenFinish, penCancel: bitmapPenCancel,
  freehandBegin: bitmapFreehandBegin,
  freehandContinue: bitmapFreehandContinue,
  freehandEnd: bitmapFreehandEnd,
  selectBegin: bitmapSelectBegin,
  selectContinue: bitmapSelectContinue,
  selectEnd: bitmapSelectEnd,
} = useBitmapCanvas(bitmapCanvas, { smartSnap: paintSnapInfo })

// 矢量绘制引擎（paper 场景图/对象操作/多帧 JSON 快照），坐标与位图同源（clientToArtboard）
const vectorEngine = usePaperScope(vectorCanvas, bitmapCanvas, {
  // 帧切换：新旧两帧缩略图都重新合成（旧帧由位图引擎先写了纯位图缩略图，此处补矢量层）
  onFrameSwitched: (oldIndex, newIndex) => {
    regenThumb(oldIndex)
    regenThumb(newIndex)
  },
  // 矢量内容变更：刷新活动帧缩略图
  onContentChanged: () => regenThumb(),
  // 位图代理（Scratch 同款 image 对象）：矢量场景 → 位图层真源的桥
  bitmapLayer: {
    getFrame: () => bitmapCanvas.value ?? null,
    transformFrame: (m) => bitmapTransformFrame(m),
    clearFrame: () => bitmapClear(),
  },
}, { smartSnap: paintSnapInfo })

/**
 * 绘制页智能吸附候选：画板边界与中心 + 其它对象的边/中心（与地图编辑器同一套阈值），
 * 显示网格时同时吸附网格线；附近没有候选线时由吸附工具兜底为整数像素。
 */
function paintSnapInfo(): SnapInfo | null {
  if (!store.smartSnap) return null
  const w = store.artboardWidth
  const h = store.artboardHeight
  const xs = [0, w / 2, w]
  const ys = [0, h / 2, h]
  for (const r of vectorEngine.snapCandidateBounds()) {
    xs.push(r.left, (r.left + r.right) / 2, r.right)
    ys.push(r.top, (r.top + r.bottom) / 2, r.bottom)
  }
  return {
    lines: { xs, ys },
    // 网格吸附仅在网格可见时生效（避免吸到看不见的网格线）
    grid: store.showGrid ? Math.max(1, Math.round(store.gridSize) || 16) : 0,
    threshold: snapThreshold(store.zoom),
  }
}

/**
 * 合成第 index 帧缩略图（位图层 + 矢量层叠加，高 44px 等比，与位图引擎 updateThumb 同规格）。
 * 活动帧位图取 DOM canvas（真源）；非活动帧取位图引擎离屏数组（需 flush 活动帧，模式切换后安全）。
 */
function regenThumb(index = store.activeFrameIndex) {
  const meta = store.frames[index]
  if (!meta) return
  const vec = vectorEngine.getFrameRaster(index)
  const isActive = index === store.activeFrameIndex
  // 非活动帧且无矢量内容：位图引擎已写过缩略图，无需覆盖
  if (!vec && !isActive) return
  const bmp = isActive ? bitmapCanvas.value : bitmapGetFrameCanvases()[index]
  if (!bmp || bmp.height === 0) return
  const th = 44
  const tw = Math.max(1, Math.round((bmp.width / bmp.height) * th))
  const tc = document.createElement('canvas')
  tc.width = tw
  tc.height = th
  const tctx = tc.getContext('2d')!
  tctx.imageSmoothingEnabled = true
  tctx.drawImage(bmp, 0, 0, tw, th)
  if (vec) tctx.drawImage(vec, 0, 0, tw, th)
  meta.thumb = tc.toDataURL('image/png')
}

// ─── 拾色放大镜（Scratch 同款）：激活后圆形镜片跟随光标，最近邻放大光标下像素，中心准心 ───
const LENS_SIZE = 92 // 镜片直径（屏幕 px，恒定不随画板缩放）
const LENS_ZOOM = 10 // 放大倍率（镜内 1 个画板逻辑像素 = 10 镜内 px）
const pickLensRef = ref<HTMLCanvasElement>()
/** 镜中心相对 stage 的屏幕坐标；null=隐藏（未激活/光标离开舞台） */
const pickLensPos = ref<{ x: number; y: number } | null>(null)
/** 合成缓存（激活时构建一次：拾色期间内容不变，避免 pointermove 高频重渲染矢量层） */
let pickComposite: HTMLCanvasElement | null = null

/** 位图层⊕矢量层合成一张离屏图（与显示/保存同序） */
function buildPickComposite(): HTMLCanvasElement | null {
  const bc = bitmapCanvas.value
  if (!bc) return null
  const w = store.artboardWidth
  const h = store.artboardHeight
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(bc, 0, 0, w, h)
  const vec = vectorEngine.getFrameRaster(store.activeFrameIndex)
  if (vec) ctx.drawImage(vec, 0, 0, w, h)
  return c
}

/** 鼠标 client 坐标 → 画板逻辑坐标 */
function clientToArtboard(clientX: number, clientY: number): { x: number; y: number } | null {
  const bc = bitmapCanvas.value
  if (!bc) return null
  const rect = bc.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const w = store.artboardWidth
  const h = store.artboardHeight
  return {
    x: ((clientX - rect.left) / rect.width) * w,
    y: ((clientY - rect.top) / rect.height) * h,
  }
}

/** 把镜片画到 canvas（位置已就绪；lens 由模板 v-if 挂载） */
function paintPickLens(lens: HTMLCanvasElement, p: { x: number; y: number }) {
  if (!pickComposite) return
  // dpr 适配：物理像素绘制，CSS 尺寸恒定
  const dpr = window.devicePixelRatio || 1
  const px = Math.round(LENS_SIZE * dpr)
  if (lens.width !== px) {
    lens.width = px
    lens.height = px
  }
  const ctx = lens.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.imageSmoothingEnabled = false
  ctx.clearRect(0, 0, LENS_SIZE, LENS_SIZE)
  const src = LENS_SIZE / LENS_ZOOM
  ctx.drawImage(pickComposite, p.x - src / 2, p.y - src / 2, src, src, 0, 0, LENS_SIZE, LENS_SIZE)
}

/** 重绘镜片：先写位置（v-if 挂载 canvas），首次 move 时 canvas 未挂载则 nextTick 补画 */
function drawPickLens(clientX: number, clientY: number) {
  const stage = stageRef.value
  if (!stage || !pickComposite) return
  const p = clientToArtboard(clientX, clientY)
  if (!p) return
  const sr = stage.getBoundingClientRect()
  // 镜中心 = 光标位置：准心指哪取哪（中心采样点即光标像素）
  pickLensPos.value = {
    x: clientX - sr.left,
    y: clientY - sr.top,
  }
  const lens = pickLensRef.value
  if (!lens) {
    // 首次 move：canvas 因 v-if 尚未挂载，DOM 更新后补画一帧
    nextTick(() => {
      const l = pickLensRef.value
      if (l && store.eyedropperActive && pickLensPos.value) paintPickLens(l, p)
    })
    return
  }
  paintPickLens(lens, p)
}

function onStagePointerLeavePick() {
  if (store.eyedropperActive) pickLensPos.value = null
  // 鼠标离开整个舞台：笔刷圈一并隐藏（回到舞台后由 pointermove 重建）
  store.cursorPos = null
}

// 激活/退出拾色：构建/释放合成缓存（首次 move 前镜不显示）
watch(
  () => store.eyedropperActive,
  (v) => {
    pickComposite = v ? buildPickComposite() : null
    pickLensPos.value = null
  }
)

// ─── 缩放/平移（与 SpriteEditorView 同款交互：滚轮以光标为锚缩放、中键拖拽平移、双击复位）───
const isPanning = ref(false)
let panStartX = 0
let panStartY = 0
let panBaseX = 0
let panBaseY = 0
/** 鼠标最后一次所在的屏幕坐标（client 空间）：笔刷光标按它定位，
 *  缩放/平移画布时光标留在鼠标原地，不跟着画板漂移 */
let lastPointerClient: { x: number; y: number } | null = null

function onStageWheel(e: WheelEvent) {
  const rect = stageRef.value?.getBoundingClientRect()
  if (!rect) return
  // 记录鼠标位置：缩放后光标要留在鼠标原地，而不是跟着画板坐标漂移
  lastPointerClient = { x: e.clientX, y: e.clientY }
  // 鼠标相对舞台中心的偏移
  const mouseX = e.clientX - rect.left - rect.width / 2
  const mouseY = e.clientY - rect.top - rect.height / 2

  const oldZoom = store.zoom
  const delta = e.deltaY > 0 ? 0.9 : 1.1
  const newZoom = Math.min(32, Math.max(0.1, oldZoom * delta))

  // 以鼠标位置为中心缩放：保持鼠标下的点不动
  store.panX = mouseX - (mouseX - store.panX) * (newZoom / oldZoom)
  store.panY = mouseY - (mouseY - store.panY) * (newZoom / oldZoom)
  store.setZoom(newZoom)
}

function onStageMouseDown(e: MouseEvent) {
  if (e.button === 1) {
    e.preventDefault()
    e.stopPropagation()
    isPanning.value = true
    panStartX = e.clientX
    panStartY = e.clientY
    panBaseX = store.panX
    panBaseY = store.panY
  }
}

function onStageMouseMove(e: MouseEvent) {
  if (store.eyedropperActive) {
    drawPickLens(e.clientX, e.clientY)
    return
  }
  if (!isPanning.value) return
  store.panX = panBaseX + (e.clientX - panStartX)
  store.panY = panBaseY + (e.clientY - panStartY)
}

function onGlobalMouseUp(e: MouseEvent) {
  if (e.button === 1) {
    isPanning.value = false
  }
}

function onStageDblClick() {
  store.resetView()
}

onMounted(() => {
  window.addEventListener('mouseup', onGlobalMouseUp)
  ensurePaintFont() // 预加载绘制字体（文字工具首次使用前就绪）
})

onUnmounted(() => {
  window.removeEventListener('mouseup', onGlobalMouseUp)
  cancelCrop()
})

// ─── 画板几何 ───
// 100% 缩放且未平移时不写 transform：恒等 transform 也会把元素提升为合成图层，
// WebKit 下可能导致 image-rendering: pixelated 被平滑缩放路径覆盖（显示发糊）
const artboardStyle = computed(() => {
  const style: Record<string, string> = {
    width: `${store.artboardWidth}px`,
    height: `${store.artboardHeight}px`,
  }
  if (store.zoom !== 1 || store.panX !== 0 || store.panY !== 0) {
    style.transform = `translate(${store.panX}px, ${store.panY}px) scale(${store.zoom})`
  }
  return style
})

// ─── 显示网格（格子尺寸在 store 中，默认取地图编辑器的图块尺寸）───
/** 网格线位置（画板逻辑坐标）：只画内部线，避免与画板边框重叠；
    屏幕间距过密（<5px）时不画，避免几千条 SVG 线拖慢缩放与拖动 */
const gridLines = computed(() => {
  const vertical: number[] = []
  const horizontal: number[] = []
  if (!store.showGrid) return { vertical, horizontal }
  const t = Math.max(1, Math.round(store.gridSize) || 16)
  if (t * store.zoom < 5) return { vertical, horizontal }
  for (let x = t; x < store.artboardWidth; x += t) vertical.push(x)
  for (let y = t; y < store.artboardHeight; y += t) horizontal.push(y)
  return { vertical, horizontal }
})
/** 线宽按屏幕像素恒定：画板整体被 zoom 缩放，这里反向除以 zoom */
const gridStroke = computed(() => 1 / Math.max(0.1, store.zoom))

/**
 * 画板外起笔（对齐专业绘图软件）：画笔/橡皮在画板外的灰色舞台区按下后，
 * 拖入画板即可正常绘制。画板外按下的 pointerdown 落不到位图 canvas 上，
 * 矢量 canvas 又被 clip-path 裁到画板视觉盒、画板外同样命中不到，故统一在此接管：
 * 按下先记起点并捕获指针，指针进入画板才真正落笔（按下点→入板点的线段由 canvas
 * 裁剪，只显示画板内部分）；未进入画板就松开 = 什么都没发生（不压撤销步、不弄脏画板）。
 */
let outsideStroke: {
  pointerId: number
  /** 按下时的画板坐标（可为负/越界） */
  start: { x: number; y: number }
  /** 是否已真正开始绘制 */
  started: boolean
} | null = null

/**
 * 选框工具在画板外起框（位图/矢量通用）：画板外的 pointerdown 落不到绘制画布上，
 * 在此接管并立即开框（起点可为画板外坐标）：位图收口时由引擎与画板求交集，
 * 矢量同款行为——画板外照样显示选框，松手按真实矩形圈选。
 */
let outsideSelect: { pointerId: number } | null = null

function isFreehandTool() {
  return store.activeTool === 'brush' || store.activeTool === 'eraser'
}

function isInsideArtboard(p: { x: number; y: number }) {
  return p.x >= 0 && p.y >= 0 && p.x <= store.artboardWidth && p.y <= store.artboardHeight
}

/** 自由笔画按模式分派到对应引擎（矢量/位图同参） */
function freehandBeginAt(p: { x: number; y: number }) {
  if (store.mode === 'vector') vectorEngine.freehandBegin(p)
  else bitmapFreehandBegin(p)
}
function freehandContinueAt(p: { x: number; y: number }) {
  if (store.mode === 'vector') vectorEngine.freehandContinue(p)
  else bitmapFreehandContinue(p)
}
function freehandEndAt() {
  if (store.mode === 'vector') vectorEngine.freehandEnd()
  else bitmapFreehandEnd()
}

/** 舞台 pointerdown：拾色优先，其后处理画板外起笔 */
function onStagePointerDown(e: PointerEvent) {
  onStagePointerDownForPick(e)
  if (store.eyedropperActive) return
  if (e.button !== 0) return
  if (store.cropMode || store.textEdit) return
  const el = e.target as Element | null
  // 画板内（canvas 铺满画板）、两块绘制画布、舞台浮动工具条上的按下不归这里管
  if (!el || typeof el.closest !== 'function') return
  if (el === vectorCanvas.value || el === bitmapCanvas.value) return
  if (el.closest('.artboard') || el.closest('.view-float-bar')) return

  // 选框工具：支持从画板外拉框（位图 = 收口与画板求交集；矢量 = 同样能拉框预览）
  if (store.activeTool === 'select') {
    const sp = clientToArtboard(e.clientX, e.clientY)
    if (!sp) return
    outsideSelect = { pointerId: e.pointerId }
    if (store.mode === 'vector') vectorEngine.outsideMarqueeBegin(sp, e.shiftKey)
    else bitmapSelectBegin(sp)
    stageRef.value?.setPointerCapture(e.pointerId)
    e.preventDefault()
    return
  }

  if (!isFreehandTool()) return
  const p = clientToArtboard(e.clientX, e.clientY)
  if (!p) return
  outsideStroke = { pointerId: e.pointerId, start: p, started: false }
  stageRef.value?.setPointerCapture(e.pointerId)
  e.preventDefault()
}

function onStagePointerMoveDraw(e: PointerEvent) {
  lastPointerClient = { x: e.clientX, y: e.clientY }
  // 画笔/橡皮：笔刷圈跟随鼠标，画板外（灰色舞台区）同样显示（专业软件同款）
  if (showBrushCursor.value) {
    const el = e.target as Element | null
    const overUi = !!(el && typeof el.closest === 'function' && el.closest('.view-float-bar'))
    store.cursorPos = overUi ? null : clientToArtboard(e.clientX, e.clientY)
  }
  // 选框工具画板外起框：持续转发（坐标允许越界，收口由引擎按真实矩形圈选）
  if (outsideSelect && e.pointerId === outsideSelect.pointerId) {
    const sp = clientToArtboard(e.clientX, e.clientY)
    if (sp) {
      if (store.mode === 'vector') vectorEngine.outsideMarqueeContinue(sp)
      else bitmapSelectContinue(sp, e.shiftKey)
      if (e.buttons !== 1) {
        // 左键已松开（pointerup 意外丢失）：就地收口
        outsideSelect = null
        if (store.mode === 'vector') vectorEngine.outsideMarqueeEnd()
        else bitmapSelectEnd(sp)
        const stage = stageRef.value
        if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId)
      }
    }
    return
  }
  if (!outsideStroke || e.pointerId !== outsideStroke.pointerId) return
  if (e.buttons !== 1) {
    // 左键已松开（pointerup 意外丢失）：收口已开始的笔画并放弃这次起笔，
    // 避免"悬停即在画板上落笔"
    const id = e.pointerId
    if (outsideStroke.started) freehandEndAt()
    outsideStroke = null
    const stage = stageRef.value
    if (stage?.hasPointerCapture(id)) stage.releasePointerCapture(id)
    return
  }
  const p = clientToArtboard(e.clientX, e.clientY)
  if (!p) return
  if (!outsideStroke.started) {
    if (!isInsideArtboard(p)) return
    freehandBeginAt(outsideStroke.start)
    outsideStroke.started = true
  }
  freehandContinueAt(p)
}

function onStagePointerUpDraw(e: PointerEvent) {
  // 选框工具画板外起框收口
  if (outsideSelect && e.pointerId === outsideSelect.pointerId) {
    outsideSelect = null
    const sp = clientToArtboard(e.clientX, e.clientY)
    if (sp) {
      if (store.mode === 'vector') vectorEngine.outsideMarqueeEnd()
      else bitmapSelectEnd(sp)
    }
    const stage = stageRef.value
    if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId)
    store.cursorPos = sp && isInsideArtboard(sp) ? sp : null
    return
  }
  if (!outsideStroke || e.pointerId !== outsideStroke.pointerId) return
  const s = outsideStroke
  outsideStroke = null
  const p = clientToArtboard(e.clientX, e.clientY)
  // 按下在外、松开在内且中途没有 move 采样：补一笔，保证「点进画板」也能落点
  if (!s.started && p && isInsideArtboard(p)) {
    freehandBeginAt(s.start)
    s.started = true
    freehandContinueAt(p)
  }
  if (s.started) freehandEndAt()
  const stage = stageRef.value
  if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId)
  store.cursorPos = p && isInsideArtboard(p) ? p : null
}

// ─── 手动裁切（拖拽锚点调整画布尺寸，回车确认）───
/** 裁切框边命中方向（true = 该边跟随指针移动） */
type CropEdges = { l: boolean; t: boolean; r: boolean; b: boolean }
/** 拖动进行态（down 捕获；move 从起始框绝对计算，防增量漂移） */
let cropDrag: {
  mode: 'move' | 'resize'
  edges: CropEdges
  start: { x: number; y: number }
  rect0: { x: number; y: number; w: number; h: number }
} | null = null
/** 裁切层光标（手柄方向/框内移动/默认） */
const cropCursor = ref('default')

/** 裁切框 8 个手柄（4 角 + 4 边中点）及各自负责的边 */
function cropHandles(r: { x: number; y: number; w: number; h: number }) {
  const x1 = r.x
  const y1 = r.y
  const x2 = r.x + r.w
  const y2 = r.y + r.h
  const xm = r.x + r.w / 2
  const ym = r.y + r.h / 2
  return [
    { x: x1, y: y1, edges: { l: true, t: true, r: false, b: false } },
    { x: x2, y: y1, edges: { l: false, t: true, r: true, b: false } },
    { x: x2, y: y2, edges: { l: false, t: false, r: true, b: true } },
    { x: x1, y: y2, edges: { l: true, t: false, r: false, b: true } },
    { x: xm, y: y1, edges: { l: false, t: true, r: false, b: false } },
    { x: x2, y: ym, edges: { l: false, t: false, r: true, b: false } },
    { x: xm, y: y2, edges: { l: false, t: false, r: false, b: true } },
    { x: x1, y: ym, edges: { l: true, t: false, r: false, b: false } },
  ]
}

/** 裁切框命中：手柄 > 边线 > 框内移动；框外 null（无操作） */
function cropHit(p: { x: number; y: number }): { mode: 'move' | 'resize'; edges: CropEdges } | null {
  const r = store.cropRect
  if (!r) return null
  const z = Math.max(0.1, store.zoom)
  const tol = 10 / z
  for (const h of cropHandles(r)) {
    if (Math.hypot(p.x - h.x, p.y - h.y) <= tol) return { mode: 'resize', edges: h.edges }
  }
  const edgeTol = 5 / z
  const x2 = r.x + r.w
  const y2 = r.y + r.h
  const nearL = Math.abs(p.x - r.x) <= edgeTol
  const nearR = Math.abs(p.x - x2) <= edgeTol
  const nearT = Math.abs(p.y - r.y) <= edgeTol
  const nearB = Math.abs(p.y - y2) <= edgeTol
  const inY = p.y >= r.y - edgeTol && p.y <= y2 + edgeTol
  const inX = p.x >= r.x - edgeTol && p.x <= x2 + edgeTol
  const onV = (nearL || nearR) && inY
  const onH = (nearT || nearB) && inX
  if (onV || onH) {
    return {
      mode: 'resize',
      edges: {
        l: onV && nearL,
        r: onV && nearR,
        t: onH && nearT,
        b: onH && nearB,
      },
    }
  }
  if (p.x > r.x && p.x < x2 && p.y > r.y && p.y < y2) return { mode: 'move', edges: { l: false, t: false, r: false, b: false } }
  return null
}

/** 拖动时更新裁切框（边跟随指针；最小 1px、最大 2048px） */
function applyCropDrag(p: { x: number; y: number }) {
  const d = cropDrag
  if (!d) return
  if (d.mode === 'move') {
    const nx = Math.round(d.rect0.x + (p.x - d.start.x))
    const ny = Math.round(d.rect0.y + (p.y - d.start.y))
    store.cropRect = { x: nx, y: ny, w: d.rect0.w, h: d.rect0.h }
    return
  }
  let x1 = d.rect0.x
  let y1 = d.rect0.y
  let x2 = d.rect0.x + d.rect0.w
  let y2 = d.rect0.y + d.rect0.h
  const px = Math.round(p.x)
  const py = Math.round(p.y)
  const e = d.edges
  if (e.l) x1 = Math.min(px, x2 - 1)
  if (e.r) x2 = Math.max(px, x1 + 1)
  if (e.t) y1 = Math.min(py, y2 - 1)
  if (e.b) y2 = Math.max(py, y1 + 1)
  // 画布尺寸上限（2048）从被拖动的边单侧约束
  if (e.l) x1 = Math.max(x1, x2 - ARTBOARD_MAX)
  if (e.r) x2 = Math.min(x2, x1 + ARTBOARD_MAX)
  if (e.t) y1 = Math.max(y1, y2 - ARTBOARD_MAX)
  if (e.b) y2 = Math.min(y2, y1 + ARTBOARD_MAX)
  store.cropRect = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

/** 进入手动裁切模式：裁切框从整块画板开始，可向内收窄或向外扩边；再次点击按钮 = 取消 */
function beginCrop() {
  if (store.sizeForced) return
  if (store.cropMode) {
    cancelCrop()
    return
  }
  commitTextEdit()
  commitAndDeselect()
  bitmapPenCancel()
  vectorEngine.penCancel()
  vectorEngine.deselect()
  store.cursorPos = null
  cropDrag = null
  cropCursor.value = 'default'
  store.cropRect = { x: 0, y: 0, w: store.artboardWidth, h: store.artboardHeight }
  store.cropMode = true
  nextTick(() => focusStage())
}

function cancelCrop() {
  store.cropMode = false
  store.cropRect = null
  cropDrag = null
  cropCursor.value = 'default'
}

/** 回车确认：按裁切框重建画布（内容随框整体平移） */
function confirmCrop() {
  const r = store.cropRect
  cancelCrop()
  if (!r) return
  resizeArtboard(
    Math.min(ARTBOARD_MAX, Math.max(1, Math.round(r.w))),
    Math.min(ARTBOARD_MAX, Math.max(1, Math.round(r.h))),
    Math.round(r.x),
    Math.round(r.y)
  )
}

function onCropPointerDown(e: PointerEvent) {
  if (!store.cropMode || !store.cropRect) return
  if (e.button !== 0) return // 中键留给舞台平移
  focusStage()
  const p = clientToArtboard(e.clientX, e.clientY)
  if (!p) return
  const hit = cropHit(p)
  if (!hit) return
  cropDrag = {
    mode: hit.mode,
    edges: hit.edges,
    start: p,
    rect0: { ...store.cropRect },
  }
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  cropCursor.value = cropCursorFor(hit)
  e.preventDefault()
  e.stopPropagation()
}

function onCropPointerMove(e: PointerEvent) {
  if (!store.cropMode) return
  const p = clientToArtboard(e.clientX, e.clientY)
  if (!p) return
  if (cropDrag) {
    applyCropDrag(p)
    return
  }
  const hit = cropHit(p)
  cropCursor.value = cropCursorFor(hit)
}

function onCropPointerUp(e: PointerEvent) {
  if (!cropDrag) return
  cropDrag = null
  const el = e.currentTarget as HTMLElement
  if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId)
  const p = clientToArtboard(e.clientX, e.clientY)
  cropCursor.value = p ? cropCursorFor(cropHit(p)) : 'default'
}

function cropCursorFor(hit: { mode: 'move' | 'resize'; edges: CropEdges } | null): string {
  if (!hit) return 'default'
  if (hit.mode === 'move') return 'move'
  const { l, t, r, b } = hit.edges
  if ((l && t) || (r && b)) return 'nwse-resize'
  if ((r && t) || (l && b)) return 'nesw-resize'
  if (l || r) return 'ew-resize'
  return 'ns-resize'
}

// 裁切框渲染几何（屏幕恒定：手柄/线宽按 1/zoom 反比）
const cropInv = computed(() => 1 / Math.max(0.1, store.zoom))
const cropHandleSize = computed(() => 9 / Math.max(0.1, store.zoom))
const cropHandleList = computed(() => (store.cropRect ? cropHandles(store.cropRect) : []))
/**
 * 裁切框外遮罩（对齐 Photoshop「显示裁剪区域」）：画板矩形挖掉裁切框，
 * evenodd 填充即得中间镂空、四周变暗的路径；框超出画板时镂空区域自然被外框裁掉。
 */
const cropShadePath = computed(() => {
  const r = store.cropRect
  if (!r) return ''
  const w = store.artboardWidth
  const h = store.artboardHeight
  return `M 0 0 H ${w} V ${h} H 0 Z M ${r.x} ${r.y} H ${r.x + r.w} V ${r.y + r.h} H ${r.x} Z`
})

/**
 * 画布尺寸变更（手动裁切确认 / 顶栏数值输入共用）：
 * 位图像素与矢量内容统一按 offset 平移（offset = 新画布左上角原坐标），
 * 两引擎各自重建缓存；nextTick 里等新尺寸 DOM 就绪后刷新代理与全部帧缩略图。
 */
function resizeArtboard(w: number, h: number, offsetX = 0, offsetY = 0) {
  if (store.sizeForced) return
  const targetW = Math.min(ARTBOARD_MAX, Math.max(1, Math.round(w)))
  const targetH = Math.min(ARTBOARD_MAX, Math.max(1, Math.round(h)))
  const ox = Math.round(offsetX)
  const oy = Math.round(offsetY)
  if (
    targetW === store.artboardWidth &&
    targetH === store.artboardHeight &&
    ox === 0 &&
    oy === 0
  ) {
    return
  }
  cancelCrop()
  commitTextEdit()
  commitAndDeselect() // 浮动选区先烘进像素，避免随尺寸变更错位
  bitmapPenCancel()
  vectorEngine.penCancel()
  vectorEngine.deselect() // 矢量选中框随尺寸变更失效，直接收起
  const changed = bitmapResizeCanvas(targetW, targetH, ox, oy)
  if (!changed) return
  vectorEngine.resizeArtboard(ox, oy)
  nextTick(() => {
    vectorEngine.refreshBitmapProxy()
    for (let i = 0; i < store.frames.length; i++) regenThumb(i)
    // 新画板居中复位，保证内容完整可见
    store.resetView()
  })
}

/**
 * 顶栏数值改选中图形尺寸（矢量/位图分派）：
 * 位图 = 缩放浮动图形；矢量 = 绕选框中心共轭缩放选中项。两者均保持中心与旋转角。
 */
function resizeShape(w: number, h: number) {
  if (store.mode === 'vector') {
    vectorEngine.resizeSelectionTo(w, h)
  } else {
    resizeFloatTo(w, h)
  }
}

/**
 * 图形工具拖拽创建中的实时宽高徽标（屏幕坐标）：把逻辑外框右下角换算到舞台内，
 * 贴在外框右下角外侧；靠近舞台右/下边缘时翻到内侧，避免被 overflow 裁掉。
 */
const LIVE_BADGE_W = 64 // 徽标估算宽度（用于边缘翻面判断）
const LIVE_BADGE_H = 22
const liveSizeBadge = computed(() => {
  const r = store.liveShapeSize
  if (!r) return null
  const bc = bitmapCanvas.value
  const stage = stageRef.value
  if (!bc || !stage) return null
  const br = bc.getBoundingClientRect()
  const sr = stage.getBoundingClientRect()
  if (br.width <= 0 || br.height <= 0) return null
  const kx = br.width / store.artboardWidth
  const ky = br.height / store.artboardHeight
  const x = br.left - sr.left + (r.x + r.w) * kx
  const y = br.top - sr.top + (r.y + r.h) * ky
  const flipX = x + 10 + LIVE_BADGE_W > sr.width
  const flipY = y + 10 + LIVE_BADGE_H > sr.height
  return {
    text: `${Math.round(r.w)} × ${Math.round(r.h)}`,
    style: {
      left: `${flipX ? x - 8 : x + 10}px`,
      top: `${flipY ? y - 8 : y + 10}px`,
      transform: `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})`,
    },
  }
})

// ─── 选区框（框选拖动预览；有浮动选区时改由 SVG 变换框渲染）───
const selectionStyle = computed(() => {
  const r = store.selection
  if (!r || r.w <= 0 || r.h <= 0) return null
  return {
    left: `${r.x}px`,
    top: `${r.y}px`,
    width: `${r.w}px`,
    height: `${r.h}px`,
    background: `rgba(${SELECTION_COLOR_RGB}, ${SELECTION_FILL_ALPHA})`,
    '--selection-color': SEL,
    // 线宽按屏幕像素恒定：画板整体被 zoom 缩放，这里反向除以 zoom
    '--selection-stroke': `${SELECTION_STROKE_PX / Math.max(0.1, store.zoom)}px`,
  }
})

// ─── 变换框 SVG 矢量 UI（独立图层：不碰图像像素、任意缩放平滑无锯齿）───
// 选区主题色统一来自 utils/selectionStyle（与地图编辑器 / 形状图层共用）
const boxStrokeInv = computed(() => 1 / Math.max(0.1, store.zoom))
const boxHandleSize = computed(() => 7 / Math.max(0.1, store.zoom))
const boxPoints = computed(() => {
  const box = store.transformBox
  if (!box) return ''
  return box.corners.map(c => `${c.x},${c.y}`).join(' ')
})
/** 矢量选中变换框（定向矩形，可随旋转手势带角度） */
const vectorBoxPoints = computed(() => {
  const box = store.vectorSelBox
  if (!box) return ''
  return box.corners.map(c => `${c.x},${c.y}`).join(' ')
})

// ─── 塑形锚点 overlay（SVG，屏幕尺寸恒定：8px 锚点圆点 / 6.5px 手柄圆点）───
const boxPtSize = computed(() => 8 / Math.max(0.1, store.zoom))
const boxHandleDot = computed(() => 6.5 / Math.max(0.1, store.zoom))

// ─── 钢笔（自定义形状）进行中预览 overlay ───
// 固定配色：预览虚线/锚点不跟随颜色面板（与变换框同色系，白底锚点在任意底色上可见）
const PEN = '#818cf8' // 预览线 / 收尾热点环
const PEN_DEEP = '#6366f1' // 锚点方块描边
const penStrokeW = computed(() => 1.4 / Math.max(0.1, store.zoom))
const penDashArray = computed(() => {
  const z = Math.max(0.1, store.zoom)
  return `${5 / z} ${3 / z}`
})
const penAnchorSize = computed(() => 6.5 / Math.max(0.1, store.zoom))
/** 首锚收尾热点半径（与引擎 10px 命中半径视觉对齐，屏幕恒定） */
const penCloseRingR = computed(() => 9 / Math.max(0.1, store.zoom))
/** 预览折线：已落锚点 + 橡皮筋末端（光标） */
const penPolyline = computed(() => {
  const ps = store.penState
  if (!ps) return ''
  const pts = ps.cursor ? [...ps.anchors, ps.cursor] : ps.anchors
  return pts.map((p) => `${p.x},${p.y}`).join(' ')
})

/**
 * 画笔/橡皮自绘光标圈（Scratch 同款画布内圈）：铺满画板的单个 SVG，viewBox = 画板逻辑坐标，
 * 拖动时只更新圆心属性、绝不移动/位移 SVG 元素。
 * 旧实现用「2×2 小视口 + overflow:visible + left/top 逐帧定位」，WebKit 会把环的黑色描边
 * 渲染成残影碎片（拖动时出现细黑线，必须移动画布触发整层重绘才消失）。
 * 直径 = brushSize 逻辑尺寸，随画板 transform 缩放（dataURL 光标超浏览器上限会失效）。
 */
const brushCursorRing = computed(() => {
  const t = store.activeTool
  if (t !== 'eraser' && t !== 'brush') return null
  if (store.eyedropperActive || store.cropMode) return null
  // 图块笔：格子太大，任何吸附框都会显得不跟手 → 不画自绘光标，直接用系统光标
  // （落笔仍按图块格子吸附，见 drawTileSegment）
  if (t === 'brush' && store.mode === 'bitmap' && store.brushMode === 'tile') return null
  const c = store.cursorPos
  if (!c) return null
  const zoom = Math.max(0.1, store.zoom)
  // 响应依赖：缩放/平移/画板尺寸变化时重新量画板位置并重算
  const deps = [store.panX, store.panY, store.zoom, store.artboardWidth, store.artboardHeight]
  void deps
  const box = artboardBoxRef.value
  const stage = stageRef.value
  if (!box || !stage) return null
  const b = box.getBoundingClientRect()
  const s = stage.getBoundingClientRect()
  // 光标几何一律按「鼠标最后所在的屏幕位置 + 当前 transform」实时反推，
  // 而不是用缓存下来的画板逻辑坐标：滚轮缩放后画板变了但鼠标没动，光标必须留在原地
  const lp = lastPointerClient
  const originX = b.left - s.left
  const originY = b.top - s.top
  const logicalX = lp ? (lp.x - b.left) / zoom : c.x
  const logicalY = lp ? (lp.y - b.top) / zoom : c.y
  // 光标线宽固定为「1 个物理像素」（高分屏上即 0.5 CSS px 的发丝线）：
  // 与画布缩放无关，任何缩放、任何屏幕上都是同一根细线
  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
  const hairline = 1 / dpr
  // 像素笔：方框光标，框住的正是接下来会被涂色的方格，并对齐到物理像素栅格
  if (t === 'brush' && store.mode === 'bitmap' && store.brushMode === 'pixel') {
    const size = Math.max(1, Math.round(store.brushSize))
    const half = Math.floor(size / 2)
    const cellX = Math.round(logicalX) - half
    const cellY = Math.round(logicalY) - half
    const devX = Math.round((originX + cellX * zoom) * dpr)
    const devY = Math.round((originY + cellY * zoom) * dpr)
    const devSize = Math.max(1, Math.round(size * zoom * dpr))
    return {
      shape: 'square' as const,
      /** 边线落在一个物理像素中心（+.5）：1 物理像素描边，清晰无半像素 */
      x: (devX + 0.5) / dpr,
      y: (devY + 0.5) / dpr,
      r: 0,
      size: Math.max(hairline, (devSize - 1) / dpr),
      /** 单根细线：恒为 1 物理像素 */
      darkWidth: hairline,
      lightWidth: 0,
      lightX: 0,
      lightY: 0,
      lightSize: 0,
    }
  }
  return {
    shape: 'circle' as const,
    /** 圆心直接取鼠标屏幕位置：缩放画布时光标不跟画板漂移 */
    x: lp ? lp.x - s.left : originX + c.x * zoom,
    y: lp ? lp.y - s.top : originY + c.y * zoom,
    r: (store.brushSize / 2) * zoom,
    size: 0,
    /** 深浅双环：物理像素恒定线宽 */
    darkWidth: 3 * hairline,
    lightWidth: 1.5 * hairline,
    lightX: 0,
    lightY: 0,
    lightSize: 0,
  }
})

/** 画笔/橡皮选中：舞台范围内隐藏系统光标，只显示自绘笔刷圈（对齐专业绘图软件）；
 *  图块笔例外——不画自绘光标，保留系统光标 */
const showBrushCursor = computed(
  () =>
    !store.eyedropperActive &&
    !store.cropMode &&
    (store.activeTool === 'brush' || store.activeTool === 'eraser') &&
    !(store.mode === 'bitmap' && store.brushMode === 'tile')
)

function focusStage() {
  stageRef.value?.focus()
}

// ─── 浮动视图工具条（画布右下，对齐代码编辑器 ide-float-bar 风格）：撤销/重做/缩放 ───
const floatCanUndo = () => (store.mode === 'vector' ? store.vectorCanUndo : store.canUndo)
const floatCanRedo = () => (store.mode === 'vector' ? store.vectorCanRedo : store.canRedo)
// 固定 ±10 个百分点步进（整数百分比防浮点漂移：100→110→120，来回点可精确回到原值）
function onZoomIn() {
  store.setZoom(Math.round((store.zoom + 0.1) * 100) / 100)
}
function onZoomOut() {
  store.setZoom(Math.round((store.zoom - 0.1) * 100) / 100)
}
/** 画布回到视口中心（保持当前缩放，对齐常见绘图软件「居中」行为） */
function centerView() {
  store.panX = 0
  store.panY = 0
}

// ─── 拾色（吸管）：从合成缓存读点击点像素色，写入目标通道后退出 ───
function onStagePointerDownForPick(e: PointerEvent) {
  // 文字编辑中不抢焦点（stage.focus 会 blur 掉 textarea → 光标消失）
  if (!store.textEdit) focusStage()
  if (!store.eyedropperActive) return
  e.preventDefault()
  e.stopPropagation()
  const bc = bitmapCanvas.value
  const comp = pickComposite ?? buildPickComposite()
  if (!bc || !comp) {
    store.endEyedropper()
    return
  }
  const rect = bc.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) {
    store.endEyedropper()
    return
  }
  const w = store.artboardWidth
  const h = store.artboardHeight
  const x = Math.floor(((e.clientX - rect.left) / rect.width) * w)
  const y = Math.floor(((e.clientY - rect.top) / rect.height) * h)
  const ctx = comp.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    store.endEyedropper()
    return
  }
  const d = ctx.getImageData(Math.min(Math.max(x, 0), w - 1), Math.min(Math.max(y, 0), h - 1), 1, 1).data
  // 一次性取色：结束会话并回退到取色前的工具（面板吸管则不动工具）
  store.endEyedropper()
  if (d[3] >= 16) {
    const hex =
      '#' +
      [d[0], d[1], d[2]]
        .map((v) => v.toString(16).padStart(2, '0'))
        .join('')
    if (store.eyedropperTarget === 'stroke') store.strokeColor = hex
    else store.fillColor = hex
  }
}

/** 快捷键：按模式分发——矢量=对象操作；位图=选区操作 */
function onStageKeydown(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey

  // 文字编辑中：Esc 结束编辑；其余键交给 textarea（本 handler 不应收到——
  // 但 textarea blur/合成事件可能冒泡到 stage，防御性放行）
  if (store.textEdit) {
    if (e.key === 'Escape') {
      commitTextEdit()
      e.preventDefault()
    }
    return
  }

  // 拾色模式：Esc 取消（优先于一切快捷键）；回退到取色前的工具
  if (store.eyedropperActive) {
    store.endEyedropper()
    e.preventDefault()
    return
  }

  // 手动裁切：回车确认、Esc 取消；其余快捷键屏蔽（避免边调边改内容）
  if (store.cropMode) {
    if (e.key === 'Enter') {
      confirmCrop()
      e.preventDefault()
    } else if (e.key === 'Escape') {
      cancelCrop()
      e.preventDefault()
    }
    return
  }

  // 撤销/重做（通用习惯）：
  // macOS = Cmd+Z / Cmd+Shift+Z；Windows = Ctrl+Z / Ctrl+Y（同时兼容 Ctrl+Shift+Z）
  if (mod) {
    const key = e.key.toLowerCase()
    if (key === 'z') {
      if (e.shiftKey) redoActive()
      else undoActive()
      e.preventDefault()
      return
    }
    if (key === 'y' && !e.shiftKey) {
      redoActive()
      e.preventDefault()
      return
    }
  }

  // F：画布回到视口中心（不改变缩放）
  if (!mod && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    centerView()
    e.preventDefault()
    return
  }

  if (store.mode === 'vector') {
    // 钢笔：Esc 取消半成品、Enter 直接闭合收尾
    if (store.activeTool === 'pen') {
      if (e.key === 'Escape' && vectorEngine.penCancel()) {
        e.preventDefault()
        return
      }
      if (e.key === 'Enter' && vectorEngine.penFinish()) {
        e.preventDefault()
        return
      }
    }
    if (e.key === 'Escape') {
      // 塑形：先清锚点选择再清对象选择；其余收起矢量选中
      if (!vectorEngine.reshapeEscape()) vectorEngine.deselect()
      e.preventDefault()
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      // 塑形有锚点选中时删锚点，否则删整个对象
      if (vectorEngine.reshapeDeletePoints()) {
        e.preventDefault()
      } else if (store.vectorSelectedCount > 0) {
        vectorEngine.deleteSelection()
        e.preventDefault()
      }
    } else if (e.key.startsWith('Arrow')) {
      // 塑形方向键微移（优先锚点；按住 repeat 合并为一步撤销）
      if (vectorEngine.reshapeNudge(e.key, e.repeat)) e.preventDefault()
    } else if (mod && (e.key === 'c' || e.key === 'C')) {
      vectorEngine.copySelection()
      e.preventDefault()
    } else if (mod && (e.key === 'x' || e.key === 'X')) {
      vectorEngine.cutSelection()
      e.preventDefault()
    } else if (mod && (e.key === 'v' || e.key === 'V')) {
      if (store.hasVectorClipboard) {
        vectorEngine.pasteClipboard()
        e.preventDefault()
      }
    }
    return
  }

  // 位图模式钢笔：Enter 闭合收尾、Esc 丢弃半成品（与矢量模式一致）
  if (store.activeTool === 'pen') {
    if (e.key === 'Escape' && bitmapPenCancel()) {
      e.preventDefault()
      return
    }
    if (e.key === 'Enter' && bitmapPenFinish()) {
      e.preventDefault()
      return
    }
  }

  if (e.key === 'Escape') {
    commitAndDeselect()
    e.preventDefault()
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (store.selection) {
      deleteSelection()
      e.preventDefault()
    }
  } else if (mod && (e.key === 'c' || e.key === 'C')) {
    if (store.selection) {
      copySelection()
      e.preventDefault()
    }
  } else if (mod && (e.key === 'v' || e.key === 'V')) {
    if (store.hasClipboard) {
      pasteClipboard()
      e.preventDefault()
    }
  } else if (mod && (e.key === 'x' || e.key === 'X')) {
    if (store.selection) {
      copySelection()
      deleteSelection()
      e.preventDefault()
    }
  }
}

// ─── 双引擎编排：帧操作/保存/顶栏动作按模式路由 ───

/**
 * 新建/复制帧：先对齐矢量槽位，再走位图引擎。
 * 不在此显式 sync：两引擎的 activeFrameIndex watcher 按注册序（位图先、矢量后）在同一 flush 中
 * 依次执行——位图先 flush/load 完成 DOM 切换，矢量再导出/导入并经 onFrameSwitched 合成新旧帧
 * 缩略图（若此处提前同步，位图 DOM 尚未切换，缩略图会拿旧帧位图 + 新帧矢量错配合成）。
 */
function addFrame(duplicate: boolean) {
  commitTextEdit()
  const newIndex = store.frames.length
  vectorEngine.onFrameAdded(duplicate, newIndex)
  bitmapAddFrame(duplicate)
}

/**
 * 删除帧：矢量槽位先行（histMap 删除须在位图 splice store.frames 之前取到帧 id），
 * 位图引擎内部同步完成 DOM 切换后，矢量显式 sync（删活动帧时 activeFrameIndex 可能不变、
 * watcher 不触发，必须显式；hooks 内完成新旧帧缩略图合成）。
 */
function removeFrame(index: number): boolean {
  if (store.frames.length <= 1 || index < 0 || index >= store.frames.length) return false
  commitTextEdit()
  vectorEngine.onFrameRemoved(index)
  const ok = bitmapRemoveFrame(index)
  if (ok) vectorEngine.syncActiveFrame()
  return ok
}

/**
 * 拖拽排序：双引擎帧槽同步换位，落点帧成为当前编辑帧。
 * 先收口文字编辑与位图浮动选区，避免像素/变换框滞留在旧下标。
 */
function moveFrame(from: number, to: number) {
  if (store.frames.length <= 1 || from === to) return
  if (from < 0 || to < 0 || from >= store.frames.length || to >= store.frames.length) return
  commitTextEdit()
  commitAndDeselect()
  vectorEngine.moveFrame(from, to)
  bitmapMoveFrame(from, to)
  store.selectFrame(to)
}

/**
 * 整体载入（编辑既有角色）：位图帧来自角色文件；
 * vectors 非空时同时恢复侧车里的矢量快照（对象保持独立可编辑）。
 */
function loadFrames(
  canvases: HTMLCanvasElement[],
  names: (string | null)[],
  activeIndex: number,
  vectors?: (string | null)[]
) {
  commitTextEdit() // 载入前收口编辑中的文字
  bitmapLoadFrames(canvases, names, activeIndex)
  vectorEngine.onLoadFrames(canvases.length)
  if (vectors && vectors.some((v) => v)) {
    vectorEngine.loadVectorFrames(vectors)
    // 位图载入时缩略图只含位图层，矢量恢复后补画当前帧
    regenThumb(store.activeFrameIndex)
  }
}

/**
 * 保存取帧：位图帧 + 矢量层叠加。
 * 先让矢量引擎固化活动帧快照（beforeExport 内部 flush 渲染并重导入保持编辑态），
 * 再对每帧把矢量层 drawImage 到位图帧副本上（不污染位图引擎的源像素）。
 */
function getFrameCanvasesComposed(): HTMLCanvasElement[] {
  commitTextEdit() // 导出前收口编辑中的文字（避免 textarea 内容未落进场景/像素）
  vectorEngine.beforeExport()
  const bases = bitmapGetFrameCanvases()
  if (!vectorEngine.hasVectorContent()) return bases
  const w = store.artboardWidth
  const h = store.artboardHeight
  return bases.map((base, i) => {
    const vec = vectorEngine.getFrameRaster(i)
    if (!vec) return base
    const out = document.createElement('canvas')
    out.width = base.width
    out.height = base.height
    const ctx = out.getContext('2d')!
    ctx.drawImage(base, 0, 0)
    ctx.drawImage(vec, 0, 0, w, h)
    return out
  })
}

/** 顶栏撤销/重做：按模式路由到对应引擎栈 */
function undoActive() {
  commitTextEdit()
  if (store.mode === 'vector') vectorEngine.undo()
  else bitmapUndo()
}

function redoActive() {
  commitTextEdit()
  if (store.mode === 'vector') vectorEngine.redo()
  else bitmapRedo()
}

/** 清空：按模式清当前工作层 */
function clearActive() {
  commitTextEdit()
  if (store.mode === 'vector') vectorEngine.clearLayer()
  else bitmapClear()
}

/** 顶栏复制/粘贴/删除/翻转：按模式路由 */
function copyActive() {
  if (store.mode === 'vector') vectorEngine.copySelection()
  else copySelection()
}

function pasteActive() {
  if (store.mode === 'vector') vectorEngine.pasteClipboard()
  else pasteClipboard()
}

function deleteActive() {
  if (store.mode === 'vector') vectorEngine.deleteSelection()
  else deleteSelection()
}

function flipActive(axis: 'h' | 'v') {
  if (store.mode === 'vector') vectorEngine.flipSelection(axis)
  else flipSelection(axis)
}

/** 位图浮动选区收口（模式切换时调用，避免浮动选区跨模式残留） */
function commitBitmapSelection() {
  commitAndDeselect()
}

// 模式切换：离开位图先烘焙浮动选区（矢量侧清选由引擎内部 mode watch 处理）
watch(() => store.mode, () => {
  bitmapPenCancel() // 未闭合的钢笔半成品不跨模式残留
  commitTextEdit() // 编辑态不得跨模式残留（引擎内也有兜底，此处保证顺序在 commitAndDeselect 前）
  commitAndDeselect()
})

// ─── 文字编辑 textarea 覆盖层 ───
const textAreaRef = ref<HTMLTextAreaElement>()
/**
 * IME 组词进行中（拼音输入法 composition）：
 * 组词期间 input 事件会带中间态（如 "ni" / "nih"），若此时同步进 PointText，
 * 会把每个音节都当成最终文本提交 → 出现 "nnini'hni..." 乱码。
 * 组词结束（compositionend）才把最终值写入引擎。
 */
const textComposing = ref(false)

/** 离屏测宽 ctx（组词中引擎不收中间态，UI 层自量 textarea 内容撑开边框） */
let measureCtx: CanvasRenderingContext2D | null = null

/**
 * 按当前字符串测内容框（画板逻辑坐标）。
 * 组词期间引擎不更新 internalBounds，必须在 UI 层自己量——否则边框停在初始光标宽，字全挤在一起。
 */
function measureTextContentSize(
  value: string,
  fontSize: number,
  lineHeightRatio: number
): { w: number; h: number } {
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d')
  }
  const lh = fontSize * lineHeightRatio
  const lines = value.split('\n')
  if (!measureCtx || !value) {
    return { w: fontSize * 0.5, h: lh } // 空：一个光标位
  }
  measureCtx.font = `500 ${fontSize}px "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif`
  let maxW = 0
  for (const line of lines) {
    // 空行按一个空格宽计（保持多行高度正确）
    maxW = Math.max(maxW, measureCtx.measureText(line || ' ').width)
  }
  return { w: Math.max(maxW, 1), h: Math.max(lines.length, 1) * lh }
}

/** 用 DOM 当前值刷新边框尺寸（input/composition 全程调用，不依赖引擎） */
function refreshTextEditSizeFromDom() {
  const te = store.textEdit
  const el = textAreaRef.value
  if (!te || !el) return
  const size = measureTextContentSize(el.value, te.fontSize, te.lineHeight)
  // 幅度阈值防高频无谓响应式写入
  if (Math.abs(te.width - size.w) > 0.5 || Math.abs(te.height - size.h) > 0.5) {
    te.width = size.w
    te.height = size.h
  }
}

/** textarea 样式：画板逻辑坐标系内定位（随 artboardStyle 父 transform 缩放），尺寸动态贴合内容 */
const textEditStyle = computed(() => {
  const te = store.textEdit
  if (!te) return null
  const base: Record<string, string> = {
    fontSize: `${te.fontSize}px`,
    lineHeight: String(te.lineHeight),
    color: te.color,
    left: `${te.x}px`,
    top: `${te.y}px`,
    // 动态贴合内容（引擎按 internalBounds/measureText 写入；+1 防末字裁切，对齐 Scratch）
    width: `${Math.max(te.width, 1) + 1}px`,
    height: `${Math.max(te.height, 1)}px`,
  }
  // 矢量：附加线性 matrix（旋转/缩放）；位图无 matrix
  if (te.matrix) {
    base.transform = te.matrix
    base.transformOrigin = te.transformOrigin
  }
  return base
})

function commitTextEdit() {
  if (!store.textEdit) return
  if (store.mode === 'vector') vectorEngine.textEditCommit()
  else bitmapTextCommit()
}

/** 把 textarea 当前值同步进引擎（组词中跳过） */
function syncTextAreaToEngine(value: string) {
  if (store.mode === 'vector') vectorEngine.textEditInput(value)
  else bitmapTextInput(value)
}

function onTextAreaInput(e: Event) {
  const el = e.target as HTMLTextAreaElement
  // 边框始终跟随 DOM 实际内容（含 IME 中间态拼音）
  refreshTextEditSizeFromDom()
  // 组词中内容不同步：中间态只活在 textarea，不进 PointText
  if (textComposing.value) return
  syncTextAreaToEngine(el.value)
}

function onTextAreaCompositionStart() {
  textComposing.value = true
}

function onTextAreaCompositionEnd(e: CompositionEvent) {
  textComposing.value = false
  const el = e.target as HTMLTextAreaElement
  refreshTextEditSizeFromDom()
  // 组词结束：最终值（可能含多字）一次性写入引擎
  syncTextAreaToEngine(el.value)
}

function onTextAreaKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    commitTextEdit()
  }
  // 阻止键事件冒泡到 stage 快捷键（Delete/方向键等）
  e.stopPropagation()
}

// 出现编辑会话 → textarea 聚焦（Scratch element.focus preventScroll 同款）。
// 不用 :value 受控绑定：组词期间受控回写会打断 IME，改为挂载时一次性写入初值。
// 双保险：nextTick + rAF——单靠 nextTick 时，pointerdown 默认焦点转移可能后到又抢走。
watch(() => store.textEdit, (te) => {
  if (te) {
    textComposing.value = false
    const focusTa = () => {
      const el = textAreaRef.value
      if (!el) return
      if (!el.value) el.value = te.value // 空时写初值；已有内容不动（不打断 IME）
      el.focus({ preventScroll: true })
      const len = el.value.length
      el.setSelectionRange(len, len)
    }
    nextTick(() => {
      focusTa()
      requestAnimationFrame(focusTa)
    })
  } else {
    textComposing.value = false
  }
})

/**
 * vector → bitmap 单向烘焙（对齐 Scratch 模式转换语义）：
 * 切到位图时把全部帧矢量层烘进位图层并清空矢量层与两套撤销栈——转换不可逆，
 * 之后切回矢量仅切换编辑环境，旧素材保持位图不自动变回矢量（可在矢量模式追加新内容）。
 * 无矢量内容时为纯模式切换（不清位图历史）。
 */
function bakeVectorToBitmap() {
  if (!vectorEngine.hasVectorContent()) return
  const composed = getFrameCanvasesComposed() // 位图⊕矢量全帧合成（内部先固化矢量活动帧槽）
  bitmapBakeReplacePixels(composed)
  vectorEngine.clearAllForBake()
  store.dirty = true
}

watch(
  () => store.mode,
  (m, oldM) => {
    if (oldM === 'vector' && m === 'bitmap') bakeVectorToBitmap()
  }
)

// 暴露给父页面：动作按模式路由到对应引擎（父页面无需感知双引擎）
defineExpose({
  undo: undoActive,
  redo: redoActive,
  clear: clearActive,
  /** 画布尺寸变更（顶栏数值输入；offset 恒 0 = 内容左上对齐） */
  resizeArtboard,
  /** 顶栏数值改选中图形尺寸（矢量/位图分派，中心与旋转角不变） */
  resizeShape,
  /** 手动裁切：进入裁切模式（拖拽锚点，回车确认） */
  beginCrop,
  addFrame,
  removeFrame,
  moveFrame,
  loadFrames,
  getFrameCanvases: getFrameCanvasesComposed,
  /** 纯位图层帧（保存绘制侧车底图用：不含矢量，移动对象不会残留旧像素） */
  getFrameCanvasesBitmap: bitmapGetFrameCanvases,
  /** 每帧矢量快照（保存绘制侧车用，与 getFrameCanvasesBitmap 下标对齐） */
  getFrameVectors: () => vectorEngine.exportAllFrameVectors(),
  getFrameNames,
  copySelection: copyActive,
  pasteClipboard: pasteActive,
  deleteSelection: deleteActive,
  flipSelection: flipActive,
  commitAndDeselect: commitBitmapSelection,
  groupSelection: () => vectorEngine.groupSelection(),
  ungroupSelection: () => vectorEngine.ungroupSelection(),
  layerMove: (dir: 'up' | 'down') => vectorEngine.layerMove(dir),
  /** 塑形：选中锚点曲线化/折线化（顶栏按钮路由） */
  curveSelectedPoints: () => vectorEngine.curveSelectedPoints(),
  pointSelectedPoints: () => vectorEngine.pointSelectedPoints(),
  getCanvas,
})
</script>

<template>
  <div
    ref="stageRef"
    class="paint-stage"
    :class="{ picking: store.eyedropperActive, 'show-brush-cursor': showBrushCursor }"
    tabindex="0"
    @wheel.prevent="onStageWheel"
    @mousedown="onStageMouseDown"
    @mousemove="onStageMouseMove"
    @mouseup="isPanning = false"
    @dblclick="onStageDblClick"
    @pointerdown="onStagePointerDown"
    @pointermove="onStagePointerMoveDraw"
    @pointerup="onStagePointerUpDraw"
    @pointercancel="onStagePointerUpDraw"
    @pointerleave="onStagePointerLeavePick"
    @keydown="onStageKeydown"
  >
    <div class="artboard" :style="artboardStyle">
      <!-- 棋盘格透明底（与 SpriteEditorView 一致的 CSS conic 棋盘） -->
      <div class="artboard-checker">
        <!-- 位图画布：绝对定位叠在棋盘格上，透明背景；绘制引擎接管 pointer 事件。
             canvas-pixelated 常驻：位图像素数据任何模式下都按像素块渲染（对齐 Scratch——
             位图=像素块、矢量=平滑，两种内容渲染观感明显不同，与当前编辑模式无关）。
             矢量模式下隐藏显示：由场景内位图代理（Raster image）接管显示，
             否则代理被移动/变换时下层原图重影 -->
        <canvas
          ref="bitmapCanvas"
          class="artboard-canvas canvas-pixelated"
          :width="store.artboardWidth"
          :height="store.artboardHeight"
          :style="{ visibility: store.mode === 'vector' ? 'hidden' : 'visible' }"
        ></canvas>
      </div>
    </div>
    <!-- 矢量画布：Scratch 同款架构——铺满舞台、不进 artboard 的 CSS transform 管道，
         缩放/平移由引擎写入 paper view.matrix（按屏幕像素重新栅格化，画布本身不被拉伸→无合成器重采样发糊）。
         叠于位图层之上（双层共存，导出叠加）；仅矢量模式接收 pointer 事件（门控），位图模式事件穿透到下层。
         clip-path 由引擎裁剪到 artboard 视觉盒（防矢量笔画画出画板） -->
    <canvas
      ref="vectorCanvas"
      class="vector-canvas"
      :style="{ pointerEvents: store.mode === 'vector' ? 'auto' : 'none' }"
    ></canvas>
    <!-- 选区 overlay 层：与 artboard 逐像素同位同变换（复用同一 artboardStyle 计算），
         浮于矢量画布之上——选区框必须盖住两层内容 -->
    <div class="paint-overlay">
      <div ref="artboardBoxRef" class="paint-overlay-box" :style="artboardStyle">
        <!-- 网格 overlay：格子尺寸与「网格尺寸」输入值一致，作为绘制/吸附参考，
             不写进画板像素；盖在内容之上、选区框之下 -->
        <svg
          v-if="store.showGrid && (gridLines.vertical.length || gridLines.horizontal.length)"
          class="grid-overlay"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <line
            v-for="x in gridLines.vertical"
            :key="`v${x}`"
            :x1="x"
            y1="0"
            :x2="x"
            :y2="store.artboardHeight"
            stroke="rgba(51, 51, 51, 0.55)"
            :stroke-width="gridStroke"
          />
          <line
            v-for="y in gridLines.horizontal"
            :key="`h${y}`"
            x1="0"
            :y1="y"
            :x2="store.artboardWidth"
            :y2="y"
            stroke="rgba(51, 51, 51, 0.55)"
            :stroke-width="gridStroke"
          />
        </svg>
        <!-- 选区框（仅框选拖动中的进行态预览，样式与地图/形状图层统一） -->
        <div v-if="selectionStyle && !store.floatActive" class="selection-marquee" :style="selectionStyle"></div>
        <!-- 矢量选中变换框：定向矩形（可带旋转角）+ 8 缩放手柄 + 旋转柄，
             与位图浮动选区同一 SVG overlay 方案（不走 paper.item.selected，防烙印进画布） -->
        <svg
          v-if="store.vectorSelBox && store.mode === 'vector'"
          class="transform-box"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <!-- 框线：暗色打底（任何底色可见）+ 低饱和蓝紫实线芯 -->
          <polygon
            :points="vectorBoxPoints"
            fill="none"
            stroke="rgba(18, 20, 38, 0.85)"
            :stroke-width="2.5 * boxStrokeInv"
            stroke-linejoin="round"
          />
          <polygon
            :points="vectorBoxPoints"
            fill="none"
            :stroke="SEL"
            :stroke-width="1.4 * boxStrokeInv"
            stroke-linejoin="round"
          />
          <!-- 8 个缩放手柄：白底 + 蓝紫描边（专业软件风格） -->
          <rect
            v-for="(h, i) in store.vectorSelBox.handles"
            :key="i"
            :x="h.x - boxHandleSize / 2"
            :y="h.y - boxHandleSize / 2"
            :width="boxHandleSize"
            :height="boxHandleSize"
            fill="#ffffff"
            :stroke="SEL_DEEP"
            :stroke-width="1.2 * boxStrokeInv"
          />
          <!-- 旋转柄：连接线 + 蓝紫圆点 -->
          <line
            :x1="store.vectorSelBox.rotateTop.x"
            :y1="store.vectorSelBox.rotateTop.y"
            :x2="store.vectorSelBox.rotateAt.x"
            :y2="store.vectorSelBox.rotateAt.y"
            stroke="rgba(18, 20, 38, 0.6)"
            :stroke-width="2.5 * boxStrokeInv"
          />
          <line
            :x1="store.vectorSelBox.rotateTop.x"
            :y1="store.vectorSelBox.rotateTop.y"
            :x2="store.vectorSelBox.rotateAt.x"
            :y2="store.vectorSelBox.rotateAt.y"
            :stroke="SEL"
            :stroke-width="1.4 * boxStrokeInv"
          />
          <circle
            :cx="store.vectorSelBox.rotateAt.x"
            :cy="store.vectorSelBox.rotateAt.y"
            :r="4 * boxStrokeInv"
            :fill="SEL"
            :stroke="SEL_DEEP"
            :stroke-width="1.2 * boxStrokeInv"
          />
        </svg>
        <!-- 塑形选中对象高亮（reshape 工具）：轮廓线 + 锚点圆点 + 选中点的贝塞尔手柄
             （手柄仅选中锚点下发；所属项被全选时引擎隐藏，对齐 Scratch） -->
        <svg
          v-if="store.reshapePts && store.mode === 'vector'"
          class="transform-box"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <!-- 对象轮廓（描边高亮盖在内容上、锚点之下；1.5/zoom → 屏幕恒定 1.5px） -->
          <path
            v-for="(d, i) in store.reshapeOutline || []"
            :key="'o' + i"
            :d="d"
            fill="none"
            :stroke="SEL"
            :stroke-width="1.5 * boxStrokeInv"
            stroke-linejoin="round"
            stroke-linecap="round"
          />
          <g v-for="(pt, i) in store.reshapePts" :key="i">
            <template v-if="pt.handleIn">
              <line
                :x1="pt.x"
                :y1="pt.y"
                :x2="pt.handleIn.x"
                :y2="pt.handleIn.y"
                stroke="rgba(18, 20, 38, 0.7)"
                :stroke-width="1.8 * boxStrokeInv"
              />
              <circle
                :cx="pt.handleIn.x"
                :cy="pt.handleIn.y"
                :r="boxHandleDot / 2"
                fill="#ffffff"
                :stroke="SEL_DEEP"
                :stroke-width="1.2 * boxStrokeInv"
              />
            </template>
            <template v-if="pt.handleOut">
              <line
                :x1="pt.x"
                :y1="pt.y"
                :x2="pt.handleOut.x"
                :y2="pt.handleOut.y"
                stroke="rgba(18, 20, 38, 0.7)"
                :stroke-width="1.8 * boxStrokeInv"
              />
              <circle
                :cx="pt.handleOut.x"
                :cy="pt.handleOut.y"
                :r="boxHandleDot / 2"
                fill="#ffffff"
                :stroke="SEL_DEEP"
                :stroke-width="1.2 * boxStrokeInv"
              />
            </template>
            <!-- 锚点圆点：未选中白底、选中填充主色 -->
            <circle
              :cx="pt.x"
              :cy="pt.y"
              :r="boxPtSize / 2"
              :fill="pt.selected ? SEL : '#ffffff'"
              :stroke="SEL_DEEP"
              :stroke-width="1.4 * boxStrokeInv"
            />
          </g>
        </svg>
        <!-- 钢笔（自定义形状）进行中预览：固定配色（不跟随颜色面板）——
             虚线橡皮筋 + 已落锚点方块 + 首锚收尾热点（进入命中区脉冲高亮，指示可闭合） -->
        <svg
          v-if="store.penState && store.mode === 'vector'"
          class="transform-box"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <polyline
            :points="penPolyline"
            fill="none"
            :stroke="PEN"
            :stroke-width="penStrokeW"
            :stroke-dasharray="penDashArray"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          <!-- 下一锚点落点提示（收尾命中时隐藏，避免与首锚热点重叠） -->
          <circle
            v-if="store.penState.cursor && !store.penState.closing"
            :cx="store.penState.cursor.x"
            :cy="store.penState.cursor.y"
            :r="penAnchorSize * 0.42"
            :fill="PEN"
          />
          <!-- 已落锚点：白底小方块（角点样式，屏幕尺寸恒定） -->
          <rect
            v-for="(pt, i) in store.penState.anchors"
            :key="'pen' + i"
            :x="pt.x - penAnchorSize / 2"
            :y="pt.y - penAnchorSize / 2"
            :width="penAnchorSize"
            :height="penAnchorSize"
            fill="#ffffff"
            :stroke="PEN_DEEP"
            :stroke-width="penStrokeW"
          />
          <!-- 首锚收尾热点：≥3 点常驻提示环；光标进入命中半径 → 填充 + 脉冲 -->
          <circle
            v-if="store.penState.anchors.length >= 3"
            class="pen-close-hotspot"
            :class="{ 'pen-close-hotspot-active': store.penState.closing }"
            :cx="store.penState.anchors[0].x"
            :cy="store.penState.anchors[0].y"
            :r="penCloseRingR"
            :fill="store.penState.closing ? 'rgba(129, 140, 248, 0.28)' : 'none'"
            :stroke="PEN"
            :stroke-width="penStrokeW"
          />
        </svg>
        <!-- 变换框（浮动选区）：独立 SVG 矢量图层——专业绘图软件做法，
             绝不画进图像画布（防烙印），矢量渲染任意缩放平滑 -->
        <svg
          v-if="store.transformBox"
          class="transform-box"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <!-- 框线：暗色打底（任何底色可见）+ 低饱和蓝紫实线芯 -->
          <polygon
            :points="boxPoints"
            fill="none"
            stroke="rgba(18, 20, 38, 0.85)"
            :stroke-width="2.5 * boxStrokeInv"
            stroke-linejoin="round"
          />
          <polygon
            :points="boxPoints"
            fill="none"
            :stroke="SEL"
            :stroke-width="1.4 * boxStrokeInv"
            stroke-linejoin="round"
          />
          <!-- 8 个缩放手柄：白底 + 蓝紫描边（专业软件风格） -->
          <rect
            v-for="(h, i) in store.transformBox.handles"
            :key="i"
            :x="h.x - boxHandleSize / 2"
            :y="h.y - boxHandleSize / 2"
            :width="boxHandleSize"
            :height="boxHandleSize"
            fill="#ffffff"
            :stroke="SEL_DEEP"
            :stroke-width="1.2 * boxStrokeInv"
          />
          <!-- 旋转柄：连接线 + 蓝紫圆点 -->
          <line
            :x1="store.transformBox.rotateTop.x"
            :y1="store.transformBox.rotateTop.y"
            :x2="store.transformBox.rotateAt.x"
            :y2="store.transformBox.rotateAt.y"
            stroke="rgba(18, 20, 38, 0.6)"
            :stroke-width="2.5 * boxStrokeInv"
          />
          <line
            :x1="store.transformBox.rotateTop.x"
            :y1="store.transformBox.rotateTop.y"
            :x2="store.transformBox.rotateAt.x"
            :y2="store.transformBox.rotateAt.y"
            :stroke="SEL"
            :stroke-width="1.4 * boxStrokeInv"
          />
          <circle
            :cx="store.transformBox.rotateAt.x"
            :cy="store.transformBox.rotateAt.y"
            :r="4 * boxStrokeInv"
            :fill="SEL"
            :stroke="SEL_DEEP"
            :stroke-width="1.2 * boxStrokeInv"
          />
        </svg>
        <!-- 手动裁切框：实线外框 + 8 个锚点 + 实时尺寸；拖拽锚点调整，回车确认 -->
        <svg
          v-if="store.cropMode && store.cropRect"
          class="transform-box crop-box"
          :viewBox="`0 0 ${store.artboardWidth} ${store.artboardHeight}`"
          preserveAspectRatio="none"
        >
          <!-- 框外遮罩：框内保持原样，框外变暗（提示确认后会被裁掉） -->
          <path :d="cropShadePath" fill="rgba(10, 12, 16, 0.55)" fill-rule="evenodd" />
          <rect
            :x="store.cropRect.x"
            :y="store.cropRect.y"
            :width="store.cropRect.w"
            :height="store.cropRect.h"
            fill="none"
            stroke="rgba(18, 20, 38, 0.85)"
            :stroke-width="3 * cropInv"
          />
          <rect
            :x="store.cropRect.x"
            :y="store.cropRect.y"
            :width="store.cropRect.w"
            :height="store.cropRect.h"
            fill="none"
            stroke="#5BFB84"
            :stroke-width="1.4 * cropInv"
          />
          <rect
            v-for="(h, i) in cropHandleList"
            :key="'crop' + i"
            :x="h.x - cropHandleSize / 2"
            :y="h.y - cropHandleSize / 2"
            :width="cropHandleSize"
            :height="cropHandleSize"
            fill="#ffffff"
            stroke="#3fa864"
            :stroke-width="1.2 * cropInv"
          />
          <text
            :x="store.cropRect.x + 6 * cropInv"
            :y="store.cropRect.y + store.cropRect.h - 7 * cropInv"
            :font-size="11 * cropInv"
            fill="#ffffff"
            stroke="rgba(12, 16, 14, 0.85)"
            :stroke-width="3 * cropInv"
            paint-order="stroke"
          >
            {{ store.cropRect.w }} × {{ store.cropRect.h }}
          </text>
        </svg>
        <!-- 文字编辑 textarea（Scratch 同款透明覆盖层）：与 PointText/栅格化文字逐字对齐，
             虚线外框示意编辑范围；pointer-events: auto 接收键鼠（父层 none 不穿透） -->
        <textarea
          v-if="store.textEdit"
          ref="textAreaRef"
          class="text-edit-area"
          :style="textEditStyle"
          spellcheck="false"
          autocomplete="off"
          @input="onTextAreaInput"
          @compositionstart="onTextAreaCompositionStart"
          @compositionend="onTextAreaCompositionEnd"
          @keydown="onTextAreaKeydown"
        ></textarea>
      </div>
    </div>
    <!-- 画笔/橡皮自绘光标：位于缩放层之外，直接按舞台屏幕像素绘制。
         线宽永远是 1px（不受画布缩放/平移影响），也不经过画布缩放的合成器重采样，清晰不发糊 -->
    <svg v-if="brushCursorRing && !isPanning" class="brush-cursor-ring" overflow="visible">
      <template v-if="brushCursorRing.shape === 'square'">
        <rect
          :x="brushCursorRing?.x"
          :y="brushCursorRing?.y"
          :width="brushCursorRing?.size"
          :height="brushCursorRing?.size"
          fill="none"
          stroke="rgba(0, 0, 0, 0.85)"
          :stroke-width="brushCursorRing?.darkWidth"
        />
      </template>
      <template v-else>
        <circle
          :cx="brushCursorRing?.x"
          :cy="brushCursorRing?.y"
          :r="brushCursorRing?.r"
          fill="none"
          stroke="rgba(0, 0, 0, 0.55)"
          :stroke-width="brushCursorRing?.darkWidth"
        />
        <circle
          :cx="brushCursorRing?.x"
          :cy="brushCursorRing?.y"
          :r="brushCursorRing?.r"
          fill="none"
          stroke="rgba(255, 255, 255, 0.95)"
          :stroke-width="brushCursorRing?.lightWidth"
        />
      </template>
    </svg>
    <!-- 拾色放大镜（Scratch 同款）：屏幕坐标跟随光标，中心准心对准取样像素；
         canvas 最近邻放大合成图，中心十字线指示精确取色点 -->
    <div
      v-if="store.eyedropperActive && pickLensPos"
      class="pick-lens"
      :style="{ left: `${pickLensPos.x}px`, top: `${pickLensPos.y}px` }"
    >
      <canvas ref="pickLensRef" class="pick-lens-canvas" :width="LENS_SIZE" :height="LENS_SIZE"></canvas>
      <!-- 中心准心：横竖线 + 中心点（指示镜中心=取样像素） -->
      <div class="pick-lens-cross-h"></div>
      <div class="pick-lens-cross-v"></div>
    </div>
    <!-- 手动裁切输入层：整舞台接管指针（覆盖矢量画布），拖拽锚点调框 -->
    <div
      v-if="store.cropMode"
      class="crop-capture"
      :style="{ cursor: cropCursor }"
      @pointerdown="onCropPointerDown"
      @pointermove="onCropPointerMove"
      @pointerup="onCropPointerUp"
      @pointercancel="onCropPointerUp"
      @dblclick.stop
    ></div>
    <!-- 裁切操作提示（回车确认 / Esc 取消） -->
    <div v-if="store.cropMode" class="crop-hint">拖动锚点调整画布大小 · 回车确认 · Esc 取消</div>
    <!-- 图形工具创建中的实时宽高徽标（跟随拖拽外框右下角，不拦截指针） -->
    <div v-if="liveSizeBadge" class="live-size-badge" :style="liveSizeBadge.style">
      {{ liveSizeBadge.text }}
    </div>
    <!-- 浮动视图工具条：撤销/重做/缩放（顶栏窄窗口避让，拾色时隐藏防遮挡）。
         @dblclick.stop：快速连点按钮会被浏览器判成 dblclick 冒泡到舞台触发双击复位——必须拦截 -->
    <div v-show="!store.eyedropperActive" class="view-float-bar" @dblclick.stop>
      <button class="view-float-btn" v-tooltip="'缩小'" @click="onZoomOut">
        <img :src="iconZoomOut" width="16" height="16" draggable="false" />
      </button>
      <button class="view-float-zoom" v-tooltip="'重置缩放'" @click="store.resetView()">
        {{ Math.round(store.zoom * 100) }}%
      </button>
      <button class="view-float-btn" v-tooltip="'放大'" @click="onZoomIn">
        <img :src="iconZoomIn" width="16" height="16" draggable="false" />
      </button>
      <div class="view-float-divider"></div>
      <button
        class="view-float-btn"
        :disabled="!floatCanUndo()"
        v-tooltip="store.mode === 'vector' ? '撤销（矢量）' : '撤销'"
        @click="undoActive()"
      >
        <img :src="iconUndo" width="14" height="14" draggable="false" />
      </button>
      <button
        class="view-float-btn"
        :disabled="!floatCanRedo()"
        v-tooltip="store.mode === 'vector' ? '重做（矢量）' : '重做'"
        @click="redoActive()"
      >
        <img :src="iconRedo" width="14" height="14" draggable="false" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.paint-stage {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-root);
  overflow: hidden;
  position: relative;
}

/* 去掉浏览器默认焦点环（tabindex=0 聚焦时会在舞台外圈画深蓝框，与绘制内容无关） */
.paint-stage:focus,
.paint-stage:focus-visible {
  outline: none;
}

/* 拾色模式：放大镜准心接管取样指示，隐藏系统光标（对齐 Scratch） */
.paint-stage.picking,
.paint-stage.picking canvas {
  cursor: none !important;
}

/* 画笔/橡皮选中：舞台内（含画板外的灰色区域）隐藏系统光标，
   只显示自绘笔刷圈（对齐专业绘图软件；带自身 cursor 的按钮不受影响） */
.paint-stage.show-brush-cursor {
  cursor: none;
}
.paint-stage.show-brush-cursor .view-float-bar {
  cursor: default;
}

/* ─── 拾色放大镜 ─── */
.pick-lens {
  position: absolute;
  z-index: 20;
  width: 92px;
  height: 92px;
  /* 以镜中心定位（left/top = 中心点） */
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.pick-lens-canvas {
  position: absolute;
  inset: 0;
  display: block;
  width: 92px;
  height: 92px;
  border-radius: 50%;
  /* 双环：深色打底 + 白色内环（任何底色上可见） */
  box-shadow:
    0 0 0 2px rgba(18, 20, 30, 0.85),
    0 0 0 3.5px rgba(255, 255, 255, 0.95),
    0 4px 16px rgba(0, 0, 0, 0.35);
  background: repeating-conic-gradient(#ccc 0% 25%, #fff 0% 50%) 50% / 12px 12px;
}
/* 中心准心十字线（贯穿镜片） */
.pick-lens-cross-h,
.pick-lens-cross-v {
  position: absolute;
  left: 50%;
  top: 50%;
  background: rgba(255, 255, 255, 0.9);
  box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.55);
}
.pick-lens-cross-h {
  width: 18px;
  height: 1px;
  transform: translate(-50%, -50%);
}
.pick-lens-cross-v {
  width: 1px;
  height: 18px;
  transform: translate(-50%, -50%);
}

.artboard {
  position: relative;
  flex-shrink: 0;
  transform-origin: center center;
}

.artboard-checker {
  position: relative;
  width: 100%;
  height: 100%;
  background: repeating-conic-gradient(#ccc 0% 25%, #fff 0% 50%) 50% / 16px 16px;
  /* 用 outline 而非 border：border 会挤压 1px 布局让 canvas CSS 尺寸 ≠ 逻辑尺寸产生拉伸模糊 */
  outline: 1px solid var(--border-light);
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.4);
}

.artboard-canvas {
  position: absolute;
  inset: 0;
  display: block;
  /* 触摸操作交给 pointer 事件，禁用浏览器手势避免干扰绘制 */
  touch-action: none;
}

/* 矢量画布：铺满舞台（Scratch 同款——不随画板 transform 拉伸，缩放走 paper view.matrix）。
   宽高 100% 必须显式声明：canvas 是替换元素，仅 inset:0 时按内在尺寸 300×150 而非撑满 */
.vector-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
}

/* 选区 overlay 层：全舞台 flex 居中复刻 artboard 布局 + 同一 artboardStyle 变换 → 逐像素同位 */
.paint-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  z-index: 5;
}

.paint-overlay-box {
  position: relative;
  transform-origin: center center;
  pointer-events: none;
}

/* 网格 overlay：铺满画板、屏幕恒定 1px 线宽（线宽在组件内按 zoom 反算），
   z-index 低于选区/变换框，任何模式下都不拦截指针 */
.grid-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 4;
  overflow: hidden;
}

/* 选区框（框选拖动态）：与地图编辑器 / 形状图层统一的靛蓝实线 + 10% 填充 */
.selection-marquee {
  position: absolute;
  pointer-events: none;
  outline: var(--selection-stroke, 1.4px) solid var(--selection-color, #818cf8);
  z-index: 5;
}

/* 变换框：独立矢量图层，随画板 transform 缩放但自身矢量渲染平滑 */
.transform-box {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 6;
  overflow: visible;
}

/* 钢笔首锚收尾热点：光标进入命中半径时描边脉冲，明确「点这里闭合」 */
.pen-close-hotspot-active {
  animation: pen-close-pulse 0.9s ease-in-out infinite;
}
@keyframes pen-close-pulse {
  0%, 100% { stroke-opacity: 1; }
  50% { stroke-opacity: 0.35; }
}

/* 画笔/橡皮自绘光标圈：铺满画板的 SVG（viewBox = 画板逻辑坐标），随画板 transform 缩放；
   SVG 双圆避免阴影环亚像素断裂。整块尺寸恒定，拖动时不移动元素 → 不留残影 */
.brush-cursor-ring {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
  z-index: 7;
}

/* ─── 手动裁切 ─── */
/* 输入层：整舞台接管指针（盖住矢量画布/overlay），光标随命中手柄方向变化 */
.crop-capture {
  position: absolute;
  inset: 0;
  z-index: 25;
  touch-action: none;
}
/* 操作提示：居中浮动小胶囊，不拦截指针 */
.crop-hint {
  position: absolute;
  bottom: 12px;
  left: 50%;
  transform: translateX(-50%);
  padding: 5px 12px;
  border-radius: 7px;
  background: rgba(30, 32, 40, 0.92);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  pointer-events: none;
  z-index: 31;
}

/* 图形创建中的实时宽高徽标：深色小胶囊（不用 backdrop-filter，拖拽时每帧重排零开销） */
.live-size-badge {
  position: absolute;
  padding: 2px 7px;
  border-radius: 5px;
  background: rgba(18, 20, 28, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.1);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: #fff;
  white-space: nowrap;
  pointer-events: none;
  z-index: 32;
}

/* ─── 浮动视图工具条（画布右下；对齐代码编辑器 ide-float-bar 胶囊风格）─── */
.view-float-bar {
  position: absolute;
  bottom: 12px;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 0;
  background: rgba(30, 32, 40, 0.92);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  padding: 4px;
  z-index: 30;
}
.view-float-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 30px;
  height: 26px;
  padding: 0 6px;
  background: transparent;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s ease;
}
.view-float-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.08);
}
.view-float-btn:active:not(:disabled) {
  background: rgba(255, 255, 255, 0.12);
}
.view-float-btn:disabled {
  opacity: 0.35;
  cursor: default;
}
.view-float-zoom {
  min-width: 44px;
  height: 26px;
  padding: 0 4px;
  background: transparent;
  border: none;
  border-radius: 6px;
  font-size: 11px;
  font-family: 'JetBrains Mono', monospace;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.15s, background 0.15s;
}
.view-float-zoom:hover {
  color: var(--text);
  background: rgba(255, 255, 255, 0.08);
}
.view-float-divider {
  width: 1px;
  height: 14px;
  background: rgba(255, 255, 255, 0.1);
  margin: 0 4px;
}

/* ─── 文字编辑覆盖层（Scratch text-tool 同款）─── */
.text-edit-area {
  position: absolute;
  pointer-events: auto;
  z-index: 9;
  /* 与 PointText 渲染对齐：无边框无衬距（padding/border 会偏移字形），透明底，不换行。
     尺寸由引擎按内容 internalBounds 动态写入 width/height（对齐 Scratch resizeGuide） */
  margin: 0;
  padding: 0;
  border: none;
  outline: 1px dashed rgba(24, 27, 50, 0.7);
  outline-offset: 2px;
  background: transparent;
  resize: none;
  overflow: hidden;
  white-space: pre;
  font-family: 'HarmonyOS Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-weight: 500;
  /* 光标跟随当前文字色（te.color = 绘制色） */
  caret-color: currentColor;
  box-sizing: content-box;
  /* 合成器不拉伸：textarea 随 artboard transform 缩放，文字用逻辑字号渲染 */
  transform-origin: 0 0;
}

/* 位图模式像素渲染：多重声明渐进回退（旧引擎认 crisp-edges，新引擎 pixelated 覆盖生效） */
.canvas-pixelated {
  image-rendering: -moz-crisp-edges;
  image-rendering: crisp-edges;
  image-rendering: pixelated;
}
</style>
