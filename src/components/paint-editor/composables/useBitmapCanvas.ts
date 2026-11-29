import { watch, nextTick, onBeforeUnmount, type Ref } from 'vue'
import { usePaintStore } from '../../../stores/paint'
import { snapAxisValue, snapRectOffset, type SnapInfo } from '../../../utils/smartSnap'
import { floodFill } from '../tools/floodFill'
import { rgbaCss, hexToRgba } from '../utils/artboardExport'
import { createBitmapPen } from '../utils/bitmapPen'
import {
  ensurePaintFont,
  PAINT_FONT_FAMILY,
  PAINT_TEXT_SIZE,
  PAINT_TEXT_LEADING_RATIO,
} from '../utils/paintFont'

/** 撤销栈上限：位图后备为 1:1 逻辑像素（640×480 ≈ 1.2MB/张），每帧独立计 */
const HISTORY_LIMIT = 25

const SHAPE_TOOLS = new Set(['line', 'rect', 'ellipse'])
const FREE_TOOLS = new Set(['brush', 'eraser'])

/**
 * 位图绘制引擎：管理画布 2D 上下文、笔画状态机、撤销/重做快照、工具光标、多帧像素。
 * paper 对象不在此文件（矢量引擎 Stage 2 接入 usePaperScope）。
 * paper/ctx/离屏画布等重对象全部闭包持有，不进入 Vue 响应式。
 *
 * 坐标约定：位图模式 canvas 后备缓冲 = 逻辑尺寸（1:1 像素网格，对齐 Scratch），
 * setTransform 为单位矩阵。若未来引入 HiDPI/超采样后备（属性=逻辑×缩放），
 * setTransform/pixelScale 机制已就绪：路径绘制走逻辑坐标，getImageData/
 * putImageData/洪水填充工作在后备像素坐标（种子点乘缩放系数）。
 *
 * 多帧约定：DOM canvas 是【活动帧】的唯一真源；非活动帧存在离屏画布数组 pixels[]，
 * 与 store.frames 下标对齐。切换帧时 flush（DOM→离屏）/ load（离屏→DOM）；
 * 撤销栈按帧 id 存放在 histMap，切换时随帧交换。
 */
export function useBitmapCanvas(
  canvasRef: Ref<HTMLCanvasElement | undefined>,
  options?: {
    /** 智能吸附（画板逻辑坐标）：返回候选线/阈值；返回 null 表示当前不吸附 */
    smartSnap?: () => SnapInfo | null
  },
) {
  const store = usePaintStore()

  // ─── 多帧像素与历史（非响应式闭包）───
  /** pixels[i] = 第 i 帧离屏画布；null = 未初始化（空白帧） */
  let pixels: (HTMLCanvasElement | null)[] = [null]
  /**
   * 帧名（与 pixels 对齐）：载入既有角色帧时保留原名（.bsf clips 引用），
   * 新建帧为 null（保存回写时生成唯一新名）。
   */
  let frameNames: (string | null)[] = [null]
  let currentIdx = 0
  const histMap = new Map<string, { undo: ImageData[]; redo: ImageData[] }>()

  // ─── 位图选区（select 工具：框选 → 自动浮动 + 变换框移动/旋转/缩放）───
  /** 浮动选区原始像素（未变换）；显示 = 以 floatXf 变换绘制 */
  let floatCanvas: HTMLCanvasElement | null = null
  /** 浮动选区变换：中心（画布逻辑坐标）+ 缩放 + 旋转角 */
  let floatXf = { cx: 0, cy: 0, sx: 1, sy: 1, angle: 0 }
  /** 剪贴板单槽（画板会话内有效，可跨帧粘贴） */
  let clipboardCanvas: HTMLCanvasElement | null = null
  let clipboardOrigin = { x: 0, y: 0 }
  let selOp: 'none' | 'create' | 'move' | 'scale' | 'rotate' = 'none'
  let selAnchor = { x: 0, y: 0 }
  /** move：按下点相对浮动中心的偏移 */
  let floatGrab = { x: 0, y: 0 }
  /** scale：down 时锚点世界坐标 / 初始指针局部坐标 / 手柄方向 / 启用轴 / 原始半尺寸 */
  let scaleAnchorW = { x: 0, y: 0 }
  let scaleP0Local = { x: 0, y: 0 }
  let scaleDir = { x: 1, y: 1 }
  let scaleAxes = { x: true, y: true }
  let scaleOrigHalf = { x: 0, y: 0 }
  /** op 开始时的浮动变换快照（up 时比较判断是否产生实际变化） */
  let opStartXf: { cx: number; cy: number; sx: number; sy: number; angle: number } | null = null

  /**
   * 整帧仿射变换烘入（矢量模式下位图代理 Raster 手势/翻转结束时调用）：
   * 按画板逻辑坐标的 paper 仿射矩阵重采样当前帧像素并替换；
   * 变换前压一步撤销（快照 = 变换前像素），随后重绘 DOM 与缩略图。
   */
  function transformWholeFrame(m: {
    a: number
    b: number
    c: number
    d: number
    tx: number
    ty: number
  }) {
    flushActiveToPixels() // 确保 pixels 与 DOM 一致（flush 顺带收口浮动选区）
    const base = pixels[currentIdx]
    if (!base) return
    pushHistory()
    const { sx, sy } = pixelScale()
    const out = makeOffscreen(base.width, base.height)
    const octx = out.getContext('2d')!
    // 物理坐标变换 = 缩放 S ∘ 逻辑仿射 M：setTransform 参数 (sx·a, sy·b, sx·c, sy·d, sx·tx, sy·ty)
    octx.setTransform(sx * m.a, sy * m.b, sx * m.c, sy * m.d, sx * m.tx, sy * m.ty)
    octx.drawImage(base, 0, 0)
    pixels[currentIdx] = out
    const c = ctx2d()
    const canvas = canvasRef.value
    if (c && canvas) {
      c.setTransform(1, 0, 0, 1, 0, 0)
      c.clearRect(0, 0, canvas.width, canvas.height)
      c.drawImage(out, 0, 0)
      applyBackingTransform()
    }
    updateThumb(currentIdx, out)
    markDirty()
  }

  // ─── 撤销/重做（当前帧的栈；切帧时换入换出）───
  let undoStack: ImageData[] = []
  let redoStack: ImageData[] = []

  // ─── 进行中的笔画状态 ───
  let activeOp: 'none' | 'free' | 'shape' = 'none'
  let strokeStart: { x: number; y: number } | null = null
  let lastPoint: { x: number; y: number } | null = null
  /** 当前自由笔画是否为擦除（橡皮工具，或画笔右键临时擦除） */
  let strokeErase = false
  /** 形状工具的基准快照（橡皮筋预览：每次 move 先回滚再重画） */
  let baseSnapshot: ImageData | null = null

  function ctx2d(): CanvasRenderingContext2D | null {
    // willReadFrequently：绘制引擎频繁 getImageData（笔画快照/填充），走软件渲染路径避免 GPU 回读卡顿
    return canvasRef.value?.getContext('2d', { willReadFrequently: true }) ?? null
  }

  /** 物理像素 / 逻辑像素 缩放系数（受 canvas 尺寸取整影响，按轴独立计算保证精确） */
  function pixelScale() {
    const canvas = canvasRef.value
    if (!canvas) return { sx: 1, sy: 1 }
    return {
      sx: canvas.width / store.artboardWidth,
      sy: canvas.height / store.artboardHeight,
    }
  }

  /** 把 ctx 变换设为逻辑坐标系（canvas 属性变化会重置 context 状态，尺寸变更后必须重调） */
  function applyBackingTransform() {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas) return
    const { sx, sy } = pixelScale()
    c.setTransform(sx, 0, 0, sy, 0, 0)
  }

  /** 屏幕坐标 → 画板逻辑坐标（getBoundingClientRect 已含 CSS transform 缩放/平移） */
  function clientToArtboard(e: { clientX: number; clientY: number }) {
    const canvas = canvasRef.value!
    const rect = canvas.getBoundingClientRect()
    return {
      x: ((e.clientX - rect.left) / rect.width) * store.artboardWidth,
      y: ((e.clientY - rect.top) / rect.height) * store.artboardHeight,
    }
  }

  function snapshot(): ImageData | null {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas) return null
    return c.getImageData(0, 0, canvas.width, canvas.height)
  }

  function syncHistoryFlags() {
    store.canUndo = undoStack.length > 0
    store.canRedo = redoStack.length > 0
  }

  /** 变更前压栈；redo 分支统一清空 */
  function pushHistory() {
    const snap = snapshot()
    if (!snap) return
    undoStack.push(snap)
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift()
    redoStack.length = 0
    syncHistoryFlags()
  }

  function markDirty() {
    store.dirty = true
  }

  function undo() {
    // 钢笔进行中：撤销只丢弃半成品，不动历史
    if (bitmapPen.isActive()) {
      bitmapPen.cancel()
      return
    }
    const c = ctx2d()
    if (!c || undoStack.length === 0) return
    const current = snapshot()
    if (!current) return
    redoStack.push(current)
    if (redoStack.length > HISTORY_LIMIT) redoStack.shift()
    const prev = undoStack.pop()!
    c.putImageData(prev, 0, 0)
    // 快照即显示真源：丢弃浮动/选区保持一致（浮动像素已含在快照里）
    floatCanvas = null
    setFloatActive(false)
    setSelection(null)
    syncHistoryFlags()
  }

  function redo() {
    if (bitmapPen.isActive()) {
      bitmapPen.cancel()
      return
    }
    const c = ctx2d()
    if (!c || redoStack.length === 0) return
    const current = snapshot()
    if (!current) return
    undoStack.push(current)
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift()
    const next = redoStack.pop()!
    c.putImageData(next, 0, 0)
    floatCanvas = null
    setFloatActive(false)
    setSelection(null)
    syncHistoryFlags()
  }

  function clear() {
    bitmapPen.cancel()
    const c = ctx2d()
    if (!c) return
    bakeFloatIfAny()
    pushHistory()
    // 逻辑坐标系下清整板（transform 已缩放到物理像素）
    c.clearRect(0, 0, store.artboardWidth, store.artboardHeight)
    markDirty()
  }

  // ─── 自由笔画（画笔/橡皮）───

  /** 位图画笔模式：橡皮始终走普通笔迹；画笔按右侧面板选择直接/像素/图块 */
  function brushDrawMode() {
    return store.mode === 'bitmap' && store.activeTool === 'brush' ? store.brushMode : 'normal'
  }

  // ─── 像素/图块笔：单笔合成（对齐 Photoshop 铅笔 / Aseprite）───
  /**
   * 行业做法：一笔只做一次 alpha 合成。本笔覆盖的像素先以整不透明度画进独立缓冲层，
   * 每次 move 先还原本笔底稿、再把缓冲层按当前不透明度整层压回画布。
   * 因此笔画内部反复经过同一处也不会重复叠色（旧实现逐个方块直接叠加会留下
   * 深浅不一的接缝/黑线）；落点走 Bresenham 整数像素网格，像素笔不做插值抗锯齿。
   */
  let strokeLayer: HTMLCanvasElement | null = null
  let strokeLayerCtx: CanvasRenderingContext2D | null = null
  /** 本笔开始前的画面快照（每次 move 先还原，避免缓冲层被反复叠加） */
  let strokeBase: ImageData | null = null
  /** 图块笔本笔已填过的格子（跨 move 去重，同一格一笔只填一次） */
  let strokeTiles: Set<string> | null = null

  /** 取/建本笔缓冲层（尺寸与画布后备一致，按逻辑坐标绘制） */
  function ensureStrokeLayer(): CanvasRenderingContext2D | null {
    const canvas = canvasRef.value
    if (!canvas) return null
    if (!strokeLayer || strokeLayer.width !== canvas.width || strokeLayer.height !== canvas.height) {
      strokeLayer = makeOffscreen(canvas.width, canvas.height)
      strokeLayerCtx = strokeLayer.getContext('2d', { willReadFrequently: true })
    }
    if (!strokeLayerCtx) return null
    const { sx, sy } = pixelScale()
    strokeLayerCtx.setTransform(sx, 0, 0, sy, 0, 0)
    strokeLayerCtx.imageSmoothingEnabled = false
    return strokeLayerCtx
  }

  /** 像素笔落点：Bresenham 整数网格 + 方块笔，笔迹连续且相邻点不重复淡化 */
  function stampPixelLine(
    c: CanvasRenderingContext2D,
    from: { x: number; y: number },
    to: { x: number; y: number },
    size: number,
    color: string,
  ) {
    const half = Math.floor(size / 2)
    c.fillStyle = color
    let x = Math.round(from.x)
    let y = Math.round(from.y)
    const x1 = Math.round(to.x)
    const y1 = Math.round(to.y)
    const dx = Math.abs(x1 - x)
    const dy = Math.abs(y1 - y)
    const stepX = x < x1 ? 1 : -1
    const stepY = y < y1 ? 1 : -1
    let err = dx - dy
    for (;;) {
      c.fillRect(x - half, y - half, size, size)
      if (x === x1 && y === y1) break
      const e2 = err * 2
      if (e2 > -dy) {
        err -= dy
        x += stepX
      }
      if (e2 < dx) {
        err += dx
        y += stepY
      }
    }
  }

  /** 图块笔落点：把线段经过的每个固定格子整块填满（格子从画板左上角对齐） */
  function stampTileLine(
    c: CanvasRenderingContext2D,
    from: { x: number; y: number },
    to: { x: number; y: number },
    size: number,
    color: string,
  ) {
    const tiles = strokeTiles ?? (strokeTiles = new Set<string>())
    c.fillStyle = color
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y)))
    for (let i = 0; i <= steps; i++) {
      const t = i / steps
      const gx = Math.floor((from.x + (to.x - from.x) * t) / size) * size
      const gy = Math.floor((from.y + (to.y - from.y) * t) / size) * size
      const key = `${gx},${gy}`
      if (tiles.has(key)) continue
      tiles.add(key)
      c.fillRect(gx, gy, size, size)
    }
  }

  /** 把本笔缓冲层压回画布：先还原本笔底稿，再按「一次不透明度」整层合成 */
  function compositeStrokeLayer() {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas || !strokeLayer || !strokeBase) return
    c.save()
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.putImageData(strokeBase, 0, 0)
    if (strokeErase) {
      // 图块擦除：用缓冲层当遮罩整块扣掉（destination-out 不受颜色影响，力度恒为全清除）
      c.globalCompositeOperation = 'destination-out'
      c.globalAlpha = 1
    } else {
      c.globalAlpha = Math.max(0, Math.min(100, store.opacity)) / 100
    }
    c.imageSmoothingEnabled = false
    c.drawImage(strokeLayer, 0, 0)
    c.restore()
    applyBackingTransform()
  }

  /** 笔画预览合成对齐浏览器帧：pointermove 只往缓冲层落点，每帧只整块合成一次 */
  let strokePreviewRaf: number | null = null
  function scheduleStrokePreview() {
    if (strokePreviewRaf !== null) return
    strokePreviewRaf = requestAnimationFrame(() => {
      strokePreviewRaf = null
      compositeStrokeLayer()
    })
  }
  /** 立即合成挂起的一帧（起笔落点 / 收笔兜底，避免最后一段没画上） */
  function flushStrokePreview() {
    if (strokePreviewRaf !== null) {
      cancelAnimationFrame(strokePreviewRaf)
      strokePreviewRaf = null
    }
    compositeStrokeLayer()
  }

  /** 像素/图块笔的一段：写入缓冲层后按帧合成（不透明度只在合成时应用一次） */
  function stampStrokeSegment(from: { x: number; y: number }, to: { x: number; y: number }) {
    const lc = ensureStrokeLayer()
    if (!lc) return
    // 擦除时 color 只作为「要清除的遮罩」用，取任意不透明色即可
    const color = strokeErase ? '#000' : rgbaCss(store.fillColor, 100)
    if (store.brushMode === 'tile') {
      stampTileLine(lc, from, to, Math.max(1, Math.round(store.brushSize)), color)
    } else {
      stampPixelLine(lc, from, to, Math.max(1, Math.round(store.brushSize)), color)
    }
    scheduleStrokePreview()
  }

  function beginFreeStroke(point: { x: number; y: number }, erase = false) {
    const c = ctx2d()
    if (!c) return
    bakeFloatIfAny()
    pushHistory()
    activeOp = 'free'
    lastPoint = point
    // 画笔右键 = 临时擦除（与橡皮同一条 destination-out 路径）
    strokeErase = erase || store.activeTool === 'eraser'

    c.save()
    const mode = brushDrawMode()
    // 图块模式下擦除也按整格清除（与图块绘制的落笔格子完全一致）
    const tileErase = strokeErase && store.brushMode === 'tile'
    if (tileErase) {
      strokeBase = snapshot()
      strokeTiles = null
      const lc = ensureStrokeLayer()
      lc?.clearRect(0, 0, store.artboardWidth, store.artboardHeight)
      stampStrokeSegment(point, point)
      flushStrokePreview()
    } else if (strokeErase) {
      c.globalCompositeOperation = 'destination-out'
      c.strokeStyle = 'rgba(0, 0, 0, 1)'
      c.lineWidth = store.brushSize
      c.lineCap = 'round'
      c.lineJoin = 'round'
      // 单击无移动也要留下一个圆点
      c.beginPath()
      c.moveTo(point.x, point.y)
      c.lineTo(point.x + 0.01, point.y + 0.01)
      c.stroke()
    } else if (mode === 'normal') {
      c.strokeStyle = rgbaCss(store.fillColor, store.opacity)
      c.lineWidth = store.brushSize
      c.lineCap = 'round'
      c.lineJoin = 'round'
      // 单击无移动也要留下一个圆点
      c.beginPath()
      c.moveTo(point.x, point.y)
      c.lineTo(point.x + 0.01, point.y + 0.01)
      c.stroke()
    } else {
      // 像素 / 图块：本笔独立缓冲层，起笔即落第一个点
      strokeBase = snapshot()
      strokeTiles = null
      const lc = ensureStrokeLayer()
      lc?.clearRect(0, 0, store.artboardWidth, store.artboardHeight)
      stampStrokeSegment(point, point)
      flushStrokePreview()
    }
  }

  function continueFreeStroke(point: { x: number; y: number }) {
    const c = ctx2d()
    if (!c || !lastPoint) return
    // strokeBase 存在 = 本笔走缓冲层（像素/图块绘制、图块擦除），否则是普通圆头笔迹
    if (strokeBase) {
      stampStrokeSegment(lastPoint, point)
    } else {
      c.beginPath()
      c.moveTo(lastPoint.x, lastPoint.y)
      c.lineTo(point.x, point.y)
      c.stroke()
    }
    lastPoint = point
  }

  function endFreeStroke() {
    ctx2d()?.restore()
    // 收笔兜底：把还挂起的一帧立刻合成，避免最后一段没画上
    if (strokeBase) flushStrokePreview()
    strokeBase = null
    strokeTiles = null
    strokeErase = false
    activeOp = 'none'
    lastPoint = null
    markDirty()
  }

  // ─── 形状笔画（直线/矩形/椭圆，橡皮筋预览）───

  /** Shift 约束：矩形/椭圆→正形，直线→45° 步进 */
  function constrainPoint(p: { x: number; y: number }, shift: boolean) {
    if (!shift || !strokeStart) return p
    const dx = p.x - strokeStart.x
    const dy = p.y - strokeStart.y
    if (store.activeTool === 'line') {
      const angle = Math.atan2(dy, dx)
      const step = Math.PI / 4
      const snapped = Math.round(angle / step) * step
      const len = Math.hypot(dx, dy)
      return {
        x: strokeStart.x + Math.cos(snapped) * len,
        y: strokeStart.y + Math.sin(snapped) * len,
      }
    }
    // rect / ellipse：等宽高
    const s = Math.max(Math.abs(dx), Math.abs(dy))
    return {
      x: strokeStart.x + (dx < 0 ? -s : s),
      y: strokeStart.y + (dy < 0 ? -s : s),
    }
  }

  function drawShapePreview(c: CanvasRenderingContext2D, start: { x: number; y: number }, end: { x: number; y: number }) {
    // 统一使用绘制色（fillColor）：直线/形状描边与填充同色，切换工具颜色不变
    // 矩形/椭圆：实心 / 轮廓 二选一（Scratch 位图模式，默认实心）；直线只有描边
    const isShape = store.activeTool === 'rect' || store.activeTool === 'ellipse'
    const fillOn = store.activeTool !== 'line' && (!isShape || store.shapeStyle === 'fill')
    const strokeOn = store.activeTool === 'line' || (isShape && store.shapeStyle === 'outline')

    // 直线本体粗细走独立 lineWidth（默认 8）；形状描边走 strokeWidth（0=未设→默认 4）
    c.lineWidth =
      store.activeTool === 'line'
        ? Math.max(1, store.lineWidth)
        : store.strokeWidth > 0
          ? store.strokeWidth
          : 4
    c.lineJoin = 'round'
    c.lineCap = 'round'
    c.beginPath()

    switch (store.activeTool) {
      case 'line':
        c.moveTo(start.x, start.y)
        c.lineTo(end.x, end.y)
        break
      case 'rect': {
        const x = Math.min(start.x, end.x)
        const y = Math.min(start.y, end.y)
        c.rect(x, y, Math.abs(end.x - start.x), Math.abs(end.y - start.y))
        break
      }
      case 'ellipse': {
        const cx = (start.x + end.x) / 2
        const cy = (start.y + end.y) / 2
        const rx = Math.abs(end.x - start.x) / 2
        const ry = Math.abs(end.y - start.y) / 2
        c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
        break
      }
    }

    if (fillOn) {
      c.fillStyle = rgbaCss(store.fillColor, store.opacity)
      c.fill()
    }
    if (strokeOn) {
      c.strokeStyle = rgbaCss(store.fillColor, store.opacity)
      c.stroke()
    }
  }

  /** 形状内容包围盒（逻辑像素，含描边外扩）：用于创建后自动建立编辑选框 */
  function shapePixelBounds(
    start: { x: number; y: number },
    end: { x: number; y: number }
  ): { x: number; y: number; w: number; h: number } {
    const lw = store.activeTool === 'line'
      ? Math.max(1, store.lineWidth)
      : store.strokeWidth > 0 ? store.strokeWidth : 4
    const pad = Math.ceil(lw / 2) + 1
    return normRect(
      Math.min(start.x, end.x) - pad,
      Math.min(start.y, end.y) - pad,
      Math.max(start.x, end.x) + pad,
      Math.max(start.y, end.y) + pad
    )
  }

  function beginShape(point: { x: number; y: number }) {
    bakeFloatIfAny()
    const base = snapshot()
    if (!base) return
    pushHistory()
    activeOp = 'shape'
    strokeStart = point
    baseSnapshot = base
    // 拖拽创建实时尺寸徽标（原点起步，随 move 更新）
    store.liveShapeSize = { x: point.x, y: point.y, w: 0, h: 0 }
  }

  function continueShape(point: { x: number; y: number }, shift: boolean) {
    const c = ctx2d()
    if (!c || !strokeStart || !baseSnapshot) return
    const end = constrainPoint(point, shift)
    c.putImageData(baseSnapshot, 0, 0)
    drawShapePreview(c, strokeStart, end)
    // 实时尺寸（未加描边外扩，拖动时看到的是几何宽高）
    store.liveShapeSize = {
      x: Math.min(strokeStart.x, end.x),
      y: Math.min(strokeStart.y, end.y),
      w: Math.abs(end.x - strokeStart.x),
      h: Math.abs(end.y - strokeStart.y),
    }
  }

  function endShape(point: { x: number; y: number }, shift: boolean) {
    const c = ctx2d()
    if (!c || !strokeStart || !baseSnapshot) {
      resetShapeState()
      return
    }
    const start = strokeStart
    const origin = baseSnapshot
    const end = constrainPoint(point, shift)
    const isClick = Math.abs(end.x - start.x) < 0.5 && Math.abs(end.y - start.y) < 0.5
    c.putImageData(origin, 0, 0)
    if (isClick) {
      // 零尺寸空点击：丢弃本次压栈，不产生可见变更
      undoStack.pop()
      syncHistoryFlags()
    } else {
      drawShapePreview(c, start, end)
      markDirty()
      // 创建完图形 → 立即激活编辑选框（图形作为独立浮动对象，点空白落定）
      activateShapeFloat(
        shapePixelBounds(start, end),
        origin,
        (target) => drawShapePreview(target, start, end)
      )
    }
    resetShapeState()
  }

  function resetShapeState() {
    activeOp = 'none'
    strokeStart = null
    baseSnapshot = null
    store.liveShapeSize = null
  }

  // ─── 位图钢笔（自定义形状）：逐点落锚，闭合后按填充/描边设置烤成像素 ───
  // 交互外观与矢量钢笔一致（锚点方块 / 闭合提示环 / 固定预览色），不切换绘制模式。
  const bitmapPen = createBitmapPen({
    ctx: ctx2d,
    snapshot: () => {
      const canvas = canvasRef.value
      const c = ctx2d()
      if (!c || !canvas) return null
      return c.getImageData(0, 0, canvas.width, canvas.height)
    },
    restore: (img) => {
      ctx2d()?.putImageData(img, 0, 0)
    },
    pushHistory,
    popHistory: () => {
      undoStack.pop()
      syncHistoryFlags()
    },
    zoom: () => store.zoom,
    style: () => ({
      color: rgbaCss(store.fillColor, store.opacity),
      mode: store.shapeStyle === 'outline' ? 'outline' : 'fill',
      lineWidth: store.strokeWidth > 0 ? store.strokeWidth : 4,
    }),
    onFinish: (bounds, origin, paint) => {
      // 闭合完成后自动进入编辑选框（与直线/矩形/椭圆一致）
      activateShapeFloat(
        normRect(bounds.x, bounds.y, bounds.x + bounds.w, bounds.y + bounds.h),
        origin,
        paint
      )
    },
    onDirty: () => markDirty(),
  })

  // ─── 多帧像素管理 ───

  function makeOffscreen(w: number, h: number): HTMLCanvasElement {
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    return c
  }

  /** 生成帧缩略图（高 44px 等比）写入 store 元数据，供帧列表展示 */
  function updateThumb(index: number, source: HTMLCanvasElement) {
    const meta = store.frames[index]
    if (!meta || source.height === 0) return
    const th = 44
    const tw = Math.max(1, Math.round((source.width / source.height) * th))
    const tc = makeOffscreen(tw, th)
    const tctx = tc.getContext('2d')!
    tctx.imageSmoothingEnabled = true
    tctx.drawImage(source, 0, 0, tw, th)
    meta.thumb = tc.toDataURL('image/png')
  }

  /** 活动帧（DOM canvas）→ 离屏存储 + 刷新缩略图 */
  function flushActiveToPixels() {
    bitmapPen.cancel() // 未闭合的钢笔半成品不进帧存储/存档
    const canvas = canvasRef.value
    if (!canvas || currentIdx < 0 || currentIdx >= pixels.length) return
    let off = pixels[currentIdx]
    if (!off) {
      off = makeOffscreen(canvas.width, canvas.height)
      pixels[currentIdx] = off
    }
    const octx = off.getContext('2d')!
    octx.setTransform(1, 0, 0, 1, 0, 0)
    octx.clearRect(0, 0, off.width, off.height)
    octx.drawImage(canvas, 0, 0) // DOM 含浮动合成 → flush 即烘焙
    updateThumb(currentIdx, off)
    // flush 会把浮动选区烘焙进离屏：随后清掉浮动与选区（换帧/保存/裁切统一语义）
    floatCanvas = null
    setFloatActive(false)
    setSelection(null)
  }

  /** 离屏存储 → 活动帧（DOM canvas）；像素复制走单位变换避免路径变换干扰 */
  function loadPixelsToActive(index: number) {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas) return
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, canvas.width, canvas.height)
    const src = index >= 0 && index < pixels.length ? pixels[index] : null
    if (src) c.drawImage(src, 0, 0)
    applyBackingTransform()
  }

  /**
   * 帧同步：把 DOM canvas 切换到 store.activeFrameIndex 指向的帧。
   * flush 旧帧 → 交换撤销栈 → load 新帧。
   */
  function syncActiveFrame() {
    const target = store.activeFrameIndex
    if (target === currentIdx && currentIdx >= 0) return

    commitBitmapText() // 切帧前收口编辑中的文字（栅格化进旧帧）
    if (currentIdx >= 0 && currentIdx < pixels.length) flushActiveToPixels()

    // 旧帧历史入柜
    const oldMeta = currentIdx >= 0 ? store.frames[currentIdx] : undefined
    if (oldMeta) {
      histMap.set(oldMeta.id, { undo: undoStack, redo: redoStack })
    }

    currentIdx = target

    // 新帧历史出柜（未访问过的帧用全新栈）
    const newMeta = target >= 0 ? store.frames[target] : undefined
    if (newMeta) {
      const h = histMap.get(newMeta.id)
      undoStack = h?.undo ?? []
      redoStack = h?.redo ?? []
    } else {
      undoStack = []
      redoStack = []
    }
    loadPixelsToActive(target)
    syncHistoryFlags()
  }

  watch(() => store.activeFrameIndex, () => syncActiveFrame())

  /**
   * 新建/复制帧：复制=拷贝当前帧内容，新建=空白；自动切换到新帧。
   */
  function addFrame(duplicate: boolean) {
    const canvas = canvasRef.value
    if (!canvas) return
    flushActiveToPixels()

    const off = makeOffscreen(canvas.width, canvas.height)
    if (duplicate && currentIdx >= 0 && currentIdx < pixels.length && pixels[currentIdx]) {
      off.getContext('2d')!.drawImage(pixels[currentIdx]!, 0, 0)
    }
    pixels.push(off)
    frameNames.push(null)
    store.frames.push({ id: store.makeFrameId() })
    updateThumb(pixels.length - 1, off)

    // 切到新帧（watcher 负责 flush 旧帧并 load；重复 flush 幂等无害）
    store.activeFrameIndex = store.frames.length - 1
    markDirty()
  }

  /** 删除指定帧（至少保留 1 帧） */
  function removeFrame(index: number): boolean {
    if (store.frames.length <= 1 || index < 0 || index >= store.frames.length) return false
    flushActiveToPixels()

    histMap.delete(store.frames[index].id)
    pixels.splice(index, 1)
    frameNames.splice(index, 1)
    store.frames.splice(index, 1)

    let newIdx = store.activeFrameIndex
    if (index < newIdx) newIdx--
    else if (index === newIdx) newIdx = Math.min(newIdx, store.frames.length - 1)

    currentIdx = -1 // 失效，强制 sync 重载（删的是当前帧时新帧顶上同下标，watcher 不会触发）
    store.activeFrameIndex = newIdx
    syncActiveFrame()
    markDirty()
    return true
  }

  /**
   * 移动帧：像素、帧名、帧元数据同步换位。
   * 活动帧内容没有变化，只把 currentIdx 同步到帧的新下标，
   * 避免 activeFrameIndex watcher 误把 DOM 内容 flush 到错位的像素槽。
   */
  function moveFrame(from: number, to: number) {
    const count = store.frames.length
    if (from === to || from < 0 || to < 0 || from >= count || to >= count) return
    flushActiveToPixels()

    const moveItem = <T,>(arr: T[]) => {
      const [item] = arr.splice(from, 1)
      arr.splice(to, 0, item)
    }
    moveItem(pixels)
    moveItem(frameNames)
    moveItem(store.frames)

    // 活动帧跟随帧身份（同一 id）走，当前 DOM 画面无需重载
    const follow = (i: number) => {
      if (i === from) return to
      if (from < to && i > from && i <= to) return i - 1
      if (from > to && i >= to && i < from) return i + 1
      return i
    }
    currentIdx = currentIdx >= 0 ? follow(currentIdx) : currentIdx
    store.activeFrameIndex = follow(store.activeFrameIndex)
    markDirty()
  }

  /**
   * 整体载入一组帧（编辑既有角色）：替换全部离屏像素与帧名，切到指定帧。
   * 载入帧为全画布尺寸；names[i] 为原帧名（新建帧传 null，保存时生成）。
   */
  function loadFrames(canvases: HTMLCanvasElement[], names: (string | null)[], activeIndex: number) {
    pixels = canvases.map(c => {
      const off = makeOffscreen(c.width, c.height)
      off.getContext('2d')!.drawImage(c, 0, 0)
      return off
    })
    frameNames = names.slice(0, canvases.length)
    while (frameNames.length < canvases.length) frameNames.push(null)

    // 整体替换：丢弃旧浮动/选区（剪贴板保留，可跨帧粘贴）
    floatCanvas = null
    setFloatActive(false)
    setSelection(null)

    histMap.clear()
    undoStack = []
    redoStack = []

    store.frames = canvases.map(() => ({ id: store.makeFrameId() }))
    const idx = Math.min(Math.max(0, activeIndex), Math.max(0, canvases.length - 1))
    currentIdx = -1
    store.activeFrameIndex = idx
    syncActiveFrame()

    pixels.forEach((pc, i) => {
      if (pc) updateThumb(i, pc)
    })
    syncHistoryFlags()
  }

  /** 帧名列表（与 getFrameCanvases 对齐；null = 新帧，回写时生成） */
  function getFrameNames(): (string | null)[] {
    return [...frameNames]
  }

  /**
   * 模式转换烘焙回写（vector→bitmap 单向烘焙，PaintArtboard 编排调用）：
   * 用「位图⊕矢量合成后」的画布整体替换全部帧像素——与 loadFrames 不同，
   * 保留帧 meta/帧名（不重建 store.frames，矢量 histMap 与帧 id 的关联不失效）；
   * 清空全部撤销栈（烘焙不可逆，对齐 Scratch 转换语义），重绘 DOM 与逐帧缩略图。
   */
  function replacePixelsForBake(canvases: HTMLCanvasElement[]) {
    pixels = canvases.map((c) => {
      const off = makeOffscreen(c.width, c.height)
      off.getContext('2d')!.drawImage(c, 0, 0)
      return off
    })
    // 浮动选区/框选跨模式无意义（切模式瞬间必为空，防御性清理）
    floatCanvas = null
    setFloatActive(false)
    setSelection(null)
    histMap.clear()
    undoStack = []
    redoStack = []
    syncHistoryFlags()
    if (currentIdx >= 0 && currentIdx < pixels.length) rerenderComposite()
    pixels.forEach((pc, i) => {
      if (pc) updateThumb(i, pc)
    })
  }

  /** 供保存管线取全部帧像素（先 flush 活动帧；调用方只读不改） */
  function getFrameCanvases(): HTMLCanvasElement[] {
    flushActiveToPixels()
    const w = canvasRef.value?.width ?? store.artboardWidth
    const h = canvasRef.value?.height ?? store.artboardHeight
    return pixels.map(pc => pc ?? makeOffscreen(w, h))
  }

  /**
   * 画布尺寸变更（手动裁切 / 顶栏改尺寸共用）：全部帧重建为新尺寸，
   * 内容整体平移 (-offsetX, -offsetY) —— offset 即新画布左上角在原画布内的坐标，
   * 因此裁掉的部分被裁掉、扩出的部分留透明。尺寸变更经模板重新绑定清空 canvas，
   * 新画布在 nextTick（属性生效后）重新载入当前帧。
   * @returns false = 尺寸与偏移均未变化（无操作）
   */
  function resizeCanvas(w: number, h: number, offsetX: number, offsetY: number): boolean {
    if (
      w === store.artboardWidth &&
      h === store.artboardHeight &&
      offsetX === 0 &&
      offsetY === 0
    ) {
      return false
    }
    flushActiveToPixels()

    // 每帧重建为新尺寸并整体平移
    pixels = pixels.map(pc => {
      if (!pc) return null
      const nc = makeOffscreen(w, h)
      nc.getContext('2d')!.drawImage(pc, -offsetX, -offsetY)
      return nc
    })

    histMap.clear()
    undoStack = []
    redoStack = []

    // 触发模板重新绑定尺寸（canvas 被清空），尺寸 watch 清历史并重设变换
    store.artboardWidth = w
    store.artboardHeight = h
    store.dirty = true
    currentIdx = -1
    nextTick(() => {
      syncActiveFrame()
      for (let i = 0; i < pixels.length; i++) {
        if (pixels[i]) updateThumb(i, pixels[i]!)
      }
    })
    return true
  }

  // ─── 填充（洪水填充）───

  function doFill(point: { x: number; y: number }) {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas) return
    bakeFloatIfAny()
    const img = c.getImageData(0, 0, canvas.width, canvas.height)
    const css = hexToRgba(store.fillColor, store.opacity)
    // floodFill 的 alpha 是 ImageData 通道值（0-255），而 hexToRgba 返回 CSS 约定（0-1）。
    // 不转换会把 alpha≈1 写进画布 → 填充区域近乎全透明，看起来像“被删除”
    const color = { r: css.r, g: css.g, b: css.b, a: Math.round(css.a * 255) }
    const { sx, sy } = pixelScale()
    const filled = floodFill(img, Math.floor(point.x * sx), Math.floor(point.y * sy), color)
    if (filled > 0) {
      pushHistory()
      c.putImageData(img, 0, 0)
      markDirty()
    }
  }

  // ─── 位图选区操作（浮动选区 = 中心/缩放/旋转变换模型）───

  function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
    const c = makeOffscreen(src.width, src.height)
    c.getContext('2d')!.drawImage(src, 0, 0)
    return c
  }

  function setSelection(r: { x: number; y: number; w: number; h: number } | null) {
    store.selection = r
  }

  function setFloatActive(b: boolean) {
    store.floatActive = b
    if (!b) {
      store.transformBox = null
      store.shapeSize = null
    }
  }

  /**
   * 同步变换框几何到 store（SVG overlay 渲染用）。
   * 关键约束：变换框 UI 只存在于 SVG 层，绝不画进真源画布——
   * 否则烘焙/保存会把框线像素烙进图像（历史 bug）。
   */
  function syncTransformBox() {
    if (!floatCanvas || !store.floatActive) {
      store.transformBox = null
      store.shapeSize = null
      return
    }
    const cs = floatCorners()
    if (cs.length !== 4) {
      store.transformBox = null
      store.shapeSize = null
      return
    }
    const topMid = { x: (cs[0].x + cs[1].x) / 2, y: (cs[0].y + cs[1].y) / 2 }
    let nx = topMid.x - floatXf.cx
    let ny = topMid.y - floatXf.cy
    const nl = Math.hypot(nx, ny) || 1
    nx /= nl
    ny /= nl
    // 旋转柄：顶边中点沿外法线，外偏移按 1/zoom 屏幕恒定约 24px（与矢量一致）
    const rotOff = 24 / Math.max(0.1, store.zoom)
    store.transformBox = {
      corners: cs,
      handles: [
        cs[0], cs[1], cs[2], cs[3],
        { x: (cs[0].x + cs[1].x) / 2, y: (cs[0].y + cs[1].y) / 2 },
        { x: (cs[1].x + cs[2].x) / 2, y: (cs[1].y + cs[2].y) / 2 },
        { x: (cs[2].x + cs[3].x) / 2, y: (cs[2].y + cs[3].y) / 2 },
        { x: (cs[3].x + cs[0].x) / 2, y: (cs[3].y + cs[0].y) / 2 },
      ],
      rotateTop: topMid,
      rotateAt: { x: topMid.x + nx * rotOff, y: topMid.y + ny * rotOff },
    }
    // 顶栏尺寸输入框复用：显示选中的浮动图形实际尺寸（未旋转的本体宽高）
    store.shapeSize = {
      w: Math.abs(floatCanvas.width * floatXf.sx),
      h: Math.abs(floatCanvas.height * floatXf.sy),
    }
  }

  /** 两点 → 归一化并夹取到画板内的整数矩形 */
  function normRect(ax: number, ay: number, bx: number, by: number) {
    const x0 = Math.min(ax, bx)
    const y0 = Math.min(ay, by)
    const x1 = Math.max(ax, bx)
    const y1 = Math.max(ay, by)
    const W = store.artboardWidth
    const H = store.artboardHeight
    const x = Math.max(0, Math.min(W, Math.floor(x0)))
    const y = Math.max(0, Math.min(H, Math.floor(y0)))
    const w = Math.max(0, Math.min(W, Math.ceil(x1)) - x)
    const h = Math.max(0, Math.min(H, Math.ceil(y1)) - y)
    return { x, y, w, h }
  }

  /** 两点 → 归一化整数矩形（不夹取画板，允许负值/越界）：仅用于框选拖动预览，
   *  让画板外的选框也能显示出来；最终选区由 endSelectionOp 与画板求交集 */
  function normRectRaw(ax: number, ay: number, bx: number, by: number) {
    const x = Math.floor(Math.min(ax, bx))
    const y = Math.floor(Math.min(ay, by))
    return {
      x,
      y,
      w: Math.ceil(Math.max(ax, bx)) - x,
      h: Math.ceil(Math.max(ay, by)) - y,
    }
  }

  /** 选区矩形内是否存在非透明像素（框到空白区域时不创建空选区） */
  function regionHasContent(r: { x: number; y: number; w: number; h: number }): boolean {
    const c = ctx2d()
    if (!c) return false
    const { sx, sy } = pixelScale()
    const { data } = c.getImageData(
      Math.floor(r.x * sx),
      Math.floor(r.y * sy),
      Math.max(1, Math.ceil(r.w * sx)),
      Math.max(1, Math.ceil(r.h * sy))
    )
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) return true
    }
    return false
  }

  /** 浮动选区四个世界角点（局部 ±半尺寸 经 旋转+平移）：TL TR BR BL */
  function floatCorners(): { x: number; y: number }[] {
    if (!floatCanvas) return []
    const hw = (floatCanvas.width * floatXf.sx) / 2
    const hh = (floatCanvas.height * floatXf.sy) / 2
    const cos = Math.cos(floatXf.angle)
    const sin = Math.sin(floatXf.angle)
    const locals = [
      { x: -hw, y: -hh },
      { x: hw, y: -hh },
      { x: hw, y: hh },
      { x: -hw, y: hh },
    ]
    return locals.map(l => ({
      x: floatXf.cx + l.x * cos - l.y * sin,
      y: floatXf.cy + l.x * sin + l.y * cos,
    }))
  }

  /** 浮动选区 AABB（复制/删除/蚂蚁线按钮用） */
  function floatAabb(): { x: number; y: number; w: number; h: number } | null {
    const cs = floatCorners()
    if (cs.length === 0) return null
    const xs = cs.map(c => c.x)
    const ys = cs.map(c => c.y)
    const x = Math.round(Math.min(...xs))
    const y = Math.round(Math.min(...ys))
    return {
      x,
      y,
      w: Math.round(Math.max(...xs)) - x,
      h: Math.round(Math.max(...ys)) - y,
    }
  }

  /** 点在四边形内（射线法） */
  function inPolygon(p: { x: number; y: number }, poly: { x: number; y: number }[]): boolean {
    let inside = false
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]
      const b = poly[j]
      if ((a.y > p.y) !== (b.y > p.y) &&
          p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
        inside = !inside
      }
    }
    return inside
  }

  /**
   * DOM canvas 是显示真源（committed + 浮动合成）。
   * commit：把 DOM 整体烘焙为新的 committed 离屏并清掉浮动（视觉不变），
   * 并立即重绘——否则变换框/手柄会残留在画布上（点空白、粘贴替换等场景）。
   */
  function commitFloatNow() {
    const canvas = canvasRef.value
    if (!canvas) return
    pixels[currentIdx] = cloneCanvas(canvas)
    floatCanvas = null
    setFloatActive(false)
    rerenderComposite()
  }

  /** 仅在存在浮动时烘焙（绘制类工具下笔前调用，避免浮动像素漏进笔画层） */
  function bakeFloatIfAny() {
    if (floatCanvas) commitFloatNow()
  }

  /** 以当前变换绘制浮动选区到指定 ctx（逻辑坐标系） */
  function renderFloat(c: CanvasRenderingContext2D) {
    if (!floatCanvas) return
    c.save()
    c.translate(floatXf.cx, floatXf.cy)
    c.rotate(floatXf.angle)
    c.scale(floatXf.sx, floatXf.sy)
    c.drawImage(floatCanvas, -floatCanvas.width / 2, -floatCanvas.height / 2)
    c.restore()
  }

  /** 手柄命中检测：缩放角/边 > 旋转柄 > 框内(move) > outside
      （缩放优先，避免旋转柄圆点命中区吞掉顶边中点手柄） */
  function hitTestFloat(p: { x: number; y: number }): 'rotate' | 'scale' | 'move' | 'outside' {
    if (!floatCanvas) return 'outside'
    const z = Math.max(0.1, store.zoom)
    const cs = floatCorners()
    if (cs.length !== 4) return 'outside'

    // 缩放手柄（角+边中点），命中区按屏幕恒定（不设 world 下限，否则高倍缩放会盖住旋转柄）
    const hs = 10 / z
    const handlePts = [
      cs[0], cs[1], cs[2], cs[3],
      { x: (cs[0].x + cs[1].x) / 2, y: (cs[0].y + cs[1].y) / 2 },
      { x: (cs[1].x + cs[2].x) / 2, y: (cs[1].y + cs[2].y) / 2 },
      { x: (cs[2].x + cs[3].x) / 2, y: (cs[2].y + cs[3].y) / 2 },
      { x: (cs[3].x + cs[0].x) / 2, y: (cs[3].y + cs[0].y) / 2 },
    ]
    for (const hp of handlePts) {
      if (Math.abs(p.x - hp.x) <= hs / 2 && Math.abs(p.y - hp.y) <= hs / 2) return 'scale'
    }

    // 旋转柄（命中半径按屏幕恒定约 10px）
    const topMid = { x: (cs[0].x + cs[1].x) / 2, y: (cs[0].y + cs[1].y) / 2 }
    let nx = topMid.x - floatXf.cx
    let ny = topMid.y - floatXf.cy
    const nl = Math.hypot(nx, ny) || 1
    nx /= nl
    ny /= nl
    const rot = { x: topMid.x + nx * (24 / z), y: topMid.y + ny * (24 / z) }
    if (Math.hypot(p.x - rot.x, p.y - rot.y) <= 10 / z) return 'rotate'

    if (inPolygon(p, cs)) return 'move'
    return 'outside'
  }

  /** scale down 配置表：局部手柄方向（TL TR BR BL T B L R 顺序） */
  function scaleHandleInfo(p: { x: number; y: number }) {
    if (!floatCanvas) return null
    const z = Math.max(0.1, store.zoom)
    const hs = 10 / z
    const cs = floatCorners()
    // 半尺寸取绝对值：翻转（负缩放）状态下手柄/锚点定义仍按视觉尺寸
    const hw = Math.abs((floatCanvas.width * floatXf.sx) / 2)
    const hh = Math.abs((floatCanvas.height * floatXf.sy) / 2)
    // [局部手柄位置, 方向, 启用轴, 局部锚点]
    const defs: Array<{
      world: { x: number; y: number }
      dir: { x: number; y: number }
      axes: { x: boolean; y: boolean }
      aLocal: { x: number; y: number }
    }> = [
      { world: cs[0], dir: { x: -1, y: -1 }, axes: { x: true, y: true }, aLocal: { x: hw, y: hh } },
      { world: cs[1], dir: { x: 1, y: -1 }, axes: { x: true, y: true }, aLocal: { x: -hw, y: hh } },
      { world: cs[2], dir: { x: 1, y: 1 }, axes: { x: true, y: true }, aLocal: { x: -hw, y: -hh } },
      { world: cs[3], dir: { x: -1, y: 1 }, axes: { x: true, y: true }, aLocal: { x: hw, y: -hh } },
      { world: { x: (cs[0].x + cs[1].x) / 2, y: (cs[0].y + cs[1].y) / 2 }, dir: { x: 0, y: -1 }, axes: { x: false, y: true }, aLocal: { x: 0, y: hh } },
      { world: { x: (cs[2].x + cs[3].x) / 2, y: (cs[2].y + cs[3].y) / 2 }, dir: { x: 0, y: 1 }, axes: { x: false, y: true }, aLocal: { x: 0, y: -hh } },
      { world: { x: (cs[0].x + cs[3].x) / 2, y: (cs[0].y + cs[3].y) / 2 }, dir: { x: -1, y: 0 }, axes: { x: true, y: false }, aLocal: { x: hw, y: 0 } },
      { world: { x: (cs[1].x + cs[2].x) / 2, y: (cs[1].y + cs[2].y) / 2 }, dir: { x: 1, y: 0 }, axes: { x: true, y: false }, aLocal: { x: -hw, y: 0 } },
    ]
    // 边手柄 L/R 与角共用世界点，命中时优先按更小手柄判定——按 defs 顺序首个命中即可（角优先）
    for (const d of defs) {
      if (Math.abs(p.x - d.world.x) <= hs / 2 && Math.abs(p.y - d.world.y) <= hs / 2) return d
    }
    return null
  }

  /** 重绘显示：committed 离屏 + 浮动合成；变换框几何同步给 SVG overlay（不碰画布像素） */
  function rerenderComposite() {
    const c = ctx2d()
    const canvas = canvasRef.value
    if (!c || !canvas) return
    c.setTransform(1, 0, 0, 1, 0, 0)
    c.clearRect(0, 0, canvas.width, canvas.height)
    const base = currentIdx >= 0 && currentIdx < pixels.length ? pixels[currentIdx] : null
    if (base) c.drawImage(base, 0, 0)
    renderFloat(c)
    applyBackingTransform()
    syncTransformBox()
  }

  /** 选区像素切除为浮动选区并立即进入变换框状态（PS cut 语义 + Scratch 即时变换框） */
  function cutSelectionToFloat() {
    const canvas = canvasRef.value
    const r = store.selection
    if (!canvas || !r || r.w <= 0 || r.h <= 0) return
    const snap = cloneCanvas(canvas)
    const fc = makeOffscreen(r.w, r.h)
    fc.getContext('2d')!.drawImage(snap, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h)
    snap.getContext('2d')!.clearRect(r.x, r.y, r.w, r.h)
    pixels[currentIdx] = snap
    floatCanvas = fc
    floatXf = { cx: r.x + r.w / 2, cy: r.y + r.h / 2, sx: 1, sy: 1, angle: 0 }
    setFloatActive(true)
    const aabb = floatAabb()
    if (aabb) setSelection(aabb)
    rerenderComposite()
  }

  /**
   * 新画的图形 → 独立浮动对象（Scratch 行为）：
   * 图层画布恢复成「落笔前底稿」，新图形按相同样式单独渲染到浮动画布。
   * 这样拖动/缩放/旋转时只移动图形本身，不会把选框里原有的像素一起带走；
   * 点空白或切工具时再把浮动图形合成回图层。
   */
  function floatShapeFromPaint(
    r: { x: number; y: number; w: number; h: number },
    origin: ImageData,
    paint: (target: CanvasRenderingContext2D) => void
  ) {
    if (r.w < 2 || r.h < 2) return
    const fc = makeOffscreen(r.w, r.h)
    const fctx = fc.getContext('2d')!
    fctx.save()
    fctx.translate(-r.x, -r.y) // 绘制函数用画布像素坐标，平移进浮动画布
    paint(fctx)
    fctx.restore()
    // 图层恢复成落笔前底稿（图形不再占图层像素，移动后能露出下方原有内容）
    const base = makeOffscreen(origin.width, origin.height)
    base.getContext('2d')!.putImageData(origin, 0, 0)
    pixels[currentIdx] = base
    floatCanvas = fc
    floatXf = { cx: r.x + r.w / 2, cy: r.y + r.h / 2, sx: 1, sy: 1, angle: 0 }
    setFloatActive(true)
    const aabb = floatAabb()
    if (aabb) setSelection(aabb)
    rerenderComposite()
  }

  /** 创建完图形立即激活编辑选框（Scratch 行为）：移动/缩放/旋转，点空白或切工具落定 */
  function activateShapeFloat(
    r: { x: number; y: number; w: number; h: number } | null,
    origin: ImageData | null = null,
    paint: ((target: CanvasRenderingContext2D) => void) | null = null
  ) {
    if (!r || r.w < 2 || r.h < 2) return
    if (origin && paint) {
      floatShapeFromPaint(r, origin, paint)
      return
    }
    // 兜底（拿不到落笔前底稿）：按矩形切图
    setSelection(r)
    cutSelectionToFloat()
  }

  function startSelectionOp(point: { x: number; y: number }) {
    // 有浮动选区：手柄命中优先
    if (floatCanvas && store.floatActive) {
      const hit = hitTestFloat(point)
      opStartXf = { ...floatXf }
      if (hit === 'rotate') {
        selOp = 'rotate'
        return
      }
      if (hit === 'scale') {
        const info = scaleHandleInfo(point)
        if (info && floatCanvas) {
          selOp = 'scale'
          scaleDir = info.dir
          scaleAxes = info.axes
          // 半尺寸取绝对值（翻转态下再次缩放时比例计算稳定）
          scaleOrigHalf = {
            x: Math.abs((floatCanvas.width * floatXf.sx) / 2),
            y: Math.abs((floatCanvas.height * floatXf.sy) / 2),
          }
          // 锚点世界坐标 + 初始指针局部坐标（相对锚点、去旋转）
          const cos = Math.cos(floatXf.angle)
          const sin = Math.sin(floatXf.angle)
          scaleAnchorW = {
            x: floatXf.cx + info.aLocal.x * cos - info.aLocal.y * sin,
            y: floatXf.cy + info.aLocal.x * sin + info.aLocal.y * cos,
          }
          const dx = point.x - scaleAnchorW.x
          const dy = point.y - scaleAnchorW.y
          scaleP0Local = { x: dx * cos + dy * sin, y: -dx * sin + dy * cos }
        }
        return
      }
      if (hit === 'move') {
        selOp = 'move'
        floatGrab = { x: point.x - floatXf.cx, y: point.y - floatXf.cy }
        return
      }
      // 框外：烘焙浮动 → 开始新框选
      pushHistory()
      commitFloatNow()
      setSelection(null)
      selOp = 'create'
      selAnchor = point
      return
    }

    // 无浮动：开始新框选
    setSelection(null)
    selOp = 'create'
    selAnchor = point
  }

  function continueSelectionOp(point: { x: number; y: number }, shift: boolean) {
    if (selOp === 'create') {
      // 拖动预览用未夹取的原始矩形：画板外的选框也能看到；收口时再与画板求交集
      setSelection(normRectRaw(selAnchor.x, selAnchor.y, point.x, point.y))
      return
    }
    if (!floatCanvas || !opStartXf) return

    if (selOp === 'move') {
      floatXf.cx = point.x - floatGrab.x
      floatXf.cy = point.y - floatGrab.y
      // 智能吸附：浮动选区包围盒的边/中心就近对齐候选线（附近无线时兜底整数像素）
      const snap = options?.smartSnap?.() ?? null
      const cs = snap ? floatCorners() : []
      if (snap && cs.length === 4) {
        const xs = cs.map(c => c.x)
        const ys = cs.map(c => c.y)
        const off = snapRectOffset(
          {
            left: Math.min(...xs),
            top: Math.min(...ys),
            right: Math.max(...xs),
            bottom: Math.max(...ys),
          },
          snap.lines,
          snap.grid,
          snap.threshold,
        )
        floatXf.cx += off.dx
        floatXf.cy += off.dy
      }
      rerenderComposite()
      return
    }

    if (selOp === 'rotate') {
      let angle = Math.atan2(point.y - floatXf.cy, point.x - floatXf.cx) + Math.PI / 2
      // Shift 吸附 15°
      if (shift) {
        const step = Math.PI / 12
        angle = Math.round(angle / step) * step
      }
      floatXf.angle = angle
      rerenderComposite()
      return
    }

    if (selOp === 'scale') {
      // 智能吸附：拖拽手柄时落点就近对齐候选线（与移动同一套候选）
      const snap = options?.smartSnap?.() ?? null
      const sp = snap
        ? {
            x: snapAxisValue(point.x, snap.lines.xs, snap.grid, snap.threshold),
            y: snapAxisValue(point.y, snap.lines.ys, snap.grid, snap.threshold),
          }
        : point
      const cos = Math.cos(opStartXf.angle)
      const sin = Math.sin(opStartXf.angle)
      const dx = sp.x - scaleAnchorW.x
      const dy = sp.y - scaleAnchorW.y
      const p1Local = { x: dx * cos + dy * sin, y: -dx * sin + dy * cos }
      const dL = { x: p1Local.x - scaleP0Local.x, y: p1Local.y - scaleP0Local.y }

      // 锚定缩放（PS/Scratch 行为）：对侧边固定不动——
      // 中心移动 Δ/2，半尺寸增加 Δ·dir/2（此前半尺寸误用整段 Δ，导致对边与手柄错位漂移）
      const ratioX = (scaleOrigHalf.x + (dL.x * scaleDir.x) / 2) / scaleOrigHalf.x
      const ratioY = (scaleOrigHalf.y + (dL.y * scaleDir.y) / 2) / scaleOrigHalf.y
      const signedScale = (absBase: number, ratio: number) => {
        const raw = absBase * ratio
        return (raw < 0 ? -1 : 1) * Math.max(0.02, Math.abs(raw))
      }

      if (shift) {
        // Shift 等比缩放：角手柄取变化大的轴为主，边手柄以该轴为主，两轴同比例；
        // 中心 = 锚点 + down 时中心相对向量 × 比例（锚点固定，任意旋转角下都成立）
        const r = scaleAxes.x && scaleAxes.y
          ? (Math.abs(ratioX) > Math.abs(ratioY) ? ratioX : ratioY)
          : (scaleAxes.x ? ratioX : ratioY)
        floatXf.sx = signedScale(Math.abs(opStartXf.sx), r)
        floatXf.sy = signedScale(Math.abs(opStartXf.sy), r)
        const relX = opStartXf.cx - scaleAnchorW.x
        const relY = opStartXf.cy - scaleAnchorW.y
        floatXf.cx = scaleAnchorW.x + relX * r
        floatXf.cy = scaleAnchorW.y + relY * r
      } else {
        if (scaleAxes.x) {
          floatXf.sx = signedScale(Math.abs(opStartXf.sx), ratioX)
        }
        if (scaleAxes.y) {
          floatXf.sy = signedScale(Math.abs(opStartXf.sy), ratioY)
        }
        // 中心随锚点对称移动：Δ/2（局部）→ 世界
        const cdx = scaleAxes.x ? dL.x / 2 : 0
        const cdy = scaleAxes.y ? dL.y / 2 : 0
        floatXf.cx = opStartXf.cx + cdx * cos - cdy * sin
        floatXf.cy = opStartXf.cy + cdx * sin + cdy * cos
      }
      rerenderComposite()
    }
  }

  function endSelectionOp(point: { x: number; y: number }) {
    if (selOp === 'create') {
      // 框选收口：与画板求交集，支持从画板外起框（完全在画板外 = 什么都没选中）
      const raw = normRect(selAnchor.x, selAnchor.y, point.x, point.y)
      const x0 = Math.max(0, raw.x)
      const y0 = Math.max(0, raw.y)
      const x1 = Math.min(store.artboardWidth, raw.x + raw.w)
      const y1 = Math.min(store.artboardHeight, raw.y + raw.h)
      const r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      if (r.w < 2 || r.h < 2) {
        // 点击空白 / 完全在画板外：取消选区
        setSelection(null)
      } else if (!regionHasContent(r)) {
        // 框选范围内没有任何图像内容：不创建空选区（空浮动图只会带来无意义的变换框）
        setSelection(null)
      } else {
        // 框选完成 → 立即切成浮动选区并进入变换框状态（对齐 Scratch：建选即可动/转/缩）
        setSelection(r)
        cutSelectionToFloat()
      }
    } else if (selOp === 'move' || selOp === 'scale' || selOp === 'rotate') {
      // 变换结束：同步 AABB 给按钮/蚂蚁线；有实际变化则标记脏
      const aabb = floatAabb()
      if (aabb) setSelection(aabb)
      if (opStartXf && (
        Math.abs(opStartXf.cx - floatXf.cx) > 0.01 ||
        Math.abs(opStartXf.cy - floatXf.cy) > 0.01 ||
        Math.abs(opStartXf.sx - floatXf.sx) > 0.0001 ||
        Math.abs(opStartXf.sy - floatXf.sy) > 0.0001 ||
        Math.abs(opStartXf.angle - floatXf.angle) > 0.0001
      )) {
        markDirty()
      }
      opStartXf = null
    }
    selOp = 'none'
  }

  /** 复制选区到剪贴板（含浮动合成） */
  function copySelection() {
    const r = store.selection
    const canvas = canvasRef.value
    if (!canvas || !r || r.w <= 0 || r.h <= 0) return
    const cb = makeOffscreen(r.w, r.h)
    cb.getContext('2d')!.drawImage(canvas, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h)
    clipboardCanvas = cb
    clipboardOrigin = { x: r.x, y: r.y }
    store.hasClipboard = true
  }

  /** 粘贴剪贴板为新浮动选区（带 16px 位移便于辨识；越界时反向/回退） */
  function pasteClipboard() {
    if (!clipboardCanvas || !canvasRef.value) return
    pushHistory()
    commitFloatNow()
    floatCanvas = cloneCanvas(clipboardCanvas)

    // 位移策略：优先 (+16,+16)，越界换 (−16,−16)，再越界回原位
    const off = 16
    const W = store.artboardWidth
    const H = store.artboardHeight
    let ox = clipboardOrigin.x + off
    let oy = clipboardOrigin.y + off
    if (ox + floatCanvas.width > W) ox = clipboardOrigin.x - off
    if (oy + floatCanvas.height > H) oy = clipboardOrigin.y - off
    ox = Math.max(-floatCanvas.width + 1, Math.min(W - 1, ox))
    oy = Math.max(-floatCanvas.height + 1, Math.min(H - 1, oy))

    floatXf = {
      cx: ox + floatCanvas.width / 2,
      cy: oy + floatCanvas.height / 2,
      sx: 1,
      sy: 1,
      angle: 0,
    }
    setFloatActive(true)
    const aabb = floatAabb()
    if (aabb) setSelection(aabb)
    rerenderComposite()
    markDirty()
  }

  /** 删除选区内容（有浮动先烘焙再清）；保留蚂蚁线 */
  function deleteSelection() {
    const r = store.selection
    if (!r || r.w <= 0 || r.h <= 0) return
    pushHistory()
    commitFloatNow()
    pixels[currentIdx]?.getContext('2d')!.clearRect(r.x, r.y, r.w, r.h)
    rerenderComposite()
    markDirty()
  }

  /** 镜像翻转：有选区翻转选区内容，无选区翻转整帧 */
  function flipSelection(dir: 'h' | 'v') {
    const canvas = canvasRef.value
    if (!canvas) return
    pushHistory()
    commitFloatNow()
    const base = pixels[currentIdx]
    if (!base) return
    const r = store.selection ?? { x: 0, y: 0, w: base.width, h: base.height }
    if (r.w <= 0 || r.h <= 0) return
    const region = makeOffscreen(r.w, r.h)
    region.getContext('2d')!.drawImage(base, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h)
    const bctx = base.getContext('2d')!
    bctx.clearRect(r.x, r.y, r.w, r.h)
    bctx.save()
    if (dir === 'h') {
      bctx.translate(r.x + r.w, r.y)
      bctx.scale(-1, 1)
    } else {
      bctx.translate(r.x, r.y + r.h)
      bctx.scale(1, -1)
    }
    bctx.drawImage(region, 0, 0)
    bctx.restore()
    rerenderComposite()
    markDirty()
  }

  /**
   * 顶栏数值改尺寸：把浮动图形缩放到精确宽高。
   * 保持中心不动、旋转角不变（居中锚定，与画布改尺寸的居中锚点一致），
   * 翻转态（负缩放）只改倍数符号外的绝对值。
   * @returns false = 无浮动选区或尺寸未变化
   */
  function resizeFloatTo(w: number, h: number): boolean {
    if (!floatCanvas || !store.floatActive) return false
    const baseW = floatCanvas.width
    const baseH = floatCanvas.height
    if (baseW <= 0 || baseH <= 0) return false
    const sx = (floatXf.sx < 0 ? -1 : 1) * Math.max(1, w) / baseW
    const sy = (floatXf.sy < 0 ? -1 : 1) * Math.max(1, h) / baseH
    if (Math.abs(sx - floatXf.sx) < 1e-6 && Math.abs(sy - floatXf.sy) < 1e-6) return false
    floatXf.sx = sx
    floatXf.sy = sy
    rerenderComposite()
    const aabb = floatAabb()
    if (aabb) setSelection(aabb)
    markDirty()
    return true
  }

  /** Esc / 离开选择工具：烘焙浮动并收起选区 */
  function commitAndDeselect() {
    if (floatCanvas) {
      pushHistory()
      commitFloatNow()
    }
    setSelection(null)
  }

  // ─── 文字工具（位图：textarea 输入 → 结束时栅格化进像素，对齐 Scratch bitmap commitText）───
  /** 编辑会话锚点（画板逻辑坐标，文字框左上）；null=未在编辑 */
  let textAnchor: { x: number; y: number } | null = null

  /** 用离屏 ctx 测量多行文字内容尺寸（画板逻辑坐标） */
  function measureBitmapText(
    value: string,
    fontSize: number,
    lineHeight: number
  ): { w: number; h: number } {
    const c = ctx2d()
    const fs = fontSize
    const lh = fs * lineHeight
    const lines = value.split('\n')
    if (!c || !value) {
      return { w: fs * 0.5, h: lh } // 空：一个光标位
    }
    const prevFont = c.font
    c.font = `500 ${fs}px "${PAINT_FONT_FAMILY}", "PingFang SC", "Microsoft YaHei", sans-serif`
    let maxW = 0
    for (const line of lines) {
      maxW = Math.max(maxW, c.measureText(line || ' ').width)
    }
    c.font = prevFont
    return { w: Math.max(maxW, 1), h: Math.max(lines.length, 1) * lh }
  }

  /** 刷新位图编辑 overlay 的动态尺寸（每次 input 调用） */
  function syncBitmapTextEditSize() {
    if (!store.textEdit) return
    const size = measureBitmapText(
      store.textEdit.value,
      store.textEdit.fontSize,
      store.textEdit.lineHeight
    )
    store.textEdit.width = size.w
    store.textEdit.height = size.h
  }

  function beginBitmapTextEdit(p: { x: number; y: number }) {
    if (textAnchor) commitBitmapText() // 已有编辑会话：先收口上一个
    ensurePaintFont()
    textAnchor = p
    const size = measureBitmapText('', PAINT_TEXT_SIZE, PAINT_TEXT_LEADING_RATIO)
    store.textEdit = {
      matrix: null,
      transformOrigin: '0 0',
      x: p.x,
      y: p.y,
      fontSize: PAINT_TEXT_SIZE,
      lineHeight: PAINT_TEXT_LEADING_RATIO,
      color: store.fillColor,
      value: '',
      width: size.w,
      height: size.h,
    }
    // 字体加载完成后重测（空态尺寸几乎不变，但保证 measureText 用对字体）
    ensurePaintFont().then(() => syncBitmapTextEditSize())
  }

  /** 把编辑中的文字栅格化进当前帧（空文字跳过）；返回是否有实际绘制 */
  function commitBitmapText(): boolean {
    if (!textAnchor || !store.textEdit) {
      textAnchor = null
      store.textEdit = null
      return false
    }
    const value = store.textEdit.value
    const anchor = textAnchor
    const fontSize = store.textEdit.fontSize
    const lineHeight = store.textEdit.lineHeight
    const color = store.textEdit.color
    store.textEdit = null
    textAnchor = null
    if (!value.trim()) return false

    const c = ctx2d()
    if (!c) return false
    pushHistory()
    const { sx, sy } = pixelScale()
    c.setTransform(sx, 0, 0, sy, 0, 0)
    c.font = `500 ${fontSize}px "${PAINT_FONT_FAMILY}", "PingFang SC", "Microsoft YaHei", sans-serif`
    c.fillStyle = color
    c.textBaseline = 'top'
    c.textAlign = 'left'
    const lh = fontSize * lineHeight
    const lines = value.split('\n')
    for (let i = 0; i < lines.length; i++) {
      c.fillText(lines[i], anchor.x, anchor.y + i * lh)
    }
    applyBackingTransform()
    markDirty()
    return true
  }

  // ─── 指针事件路由 ───

  function onPointerDown(e: PointerEvent) {
    // 画笔工具下右键 = 直接擦除（专业绘图软件的常规约定；Mac 的 Ctrl+点击等同右键）
    const rightErase =
      store.activeTool === 'brush' && (e.button === 2 || (e.button === 0 && e.ctrlKey))
    if ((e.button !== 0 && !rightErase) || store.mode !== 'bitmap') return
    if (store.eyedropperActive) return // 拾色模式：点击由 PaintArtboard 冒泡消费取色
    const canvas = canvasRef.value
    if (!canvas) return
    e.preventDefault()

    const point = clientToArtboard(e)
    store.cursorPos = point
    // 图形创建后自动出现的编辑选框：优先响应手柄/内部拖动（直线/矩形/椭圆/钢笔工具下）
    if (store.activeTool !== 'select' && floatCanvas && store.floatActive) {
      if (hitTestFloat(point) !== 'outside') {
        startSelectionOp(point)
        canvas.setPointerCapture(e.pointerId)
        return
      }
      // 点击选框外 = 完成确定（落定像素），随后继续当前工具的正常行为
      commitFloatNow()
      setSelection(null)
      updateCursor()
    }
    if (store.activeTool === 'pen') {
      // 钢笔：逐点落锚（无需拖拽），不捕获指针
      bitmapPen.press(point, e.detail)
      return
    }
    if (store.activeTool === 'select') {
      startSelectionOp(point)
    } else if (FREE_TOOLS.has(store.activeTool)) {
      beginFreeStroke(point, rightErase)
    } else if (SHAPE_TOOLS.has(store.activeTool)) {
      beginShape(point)
    } else if (store.activeTool === 'fill') {
      doFill(point)
    } else if (store.activeTool === 'text') {
      beginBitmapTextEdit(point)
      return // textarea 接管焦点，不 setPointerCapture
    } else {
      // reshape / eyedropper：后续阶段实现
      return
    }
    canvas.setPointerCapture(e.pointerId)
  }

  function onPointerMove(e: PointerEvent) {
    if (store.mode === 'bitmap') store.cursorPos = clientToArtboard(e)
    if (selOp !== 'none') {
      continueSelectionOp(clientToArtboard(e), e.shiftKey)
      return
    }
    // 自动编辑选框：非选择工具下也按命中区域显示对应光标
    if (store.activeTool !== 'select' && floatCanvas && store.floatActive) {
      const canvas = canvasRef.value
      if (canvas && e.buttons === 0) {
        const hit = hitTestFloat(clientToArtboard(e))
        canvas.style.cursor =
          hit === 'move' ? 'move'
            : hit === 'rotate' ? 'grab'
              : hit === 'scale' ? 'nwse-resize'
                : 'crosshair'
      }
    }
    if (store.activeTool === 'pen') {
      // 橡皮筋预览跟随鼠标（不需要按住）
      bitmapPen.move(clientToArtboard(e))
      return
    }
    if (activeOp === 'none') return
    const point = clientToArtboard(e)
    if (activeOp === 'free') {
      continueFreeStroke(point)
    } else {
      continueShape(point, e.shiftKey)
    }
  }

  function onPointerUp(e: PointerEvent) {
    if (store.mode === 'bitmap') store.cursorPos = clientToArtboard(e)
    if (selOp !== 'none') {
      endSelectionOp(clientToArtboard(e))
      return
    }
    if (activeOp === 'none') return
    const point = clientToArtboard(e)
    if (activeOp === 'free') {
      endFreeStroke()
    } else {
      endShape(point, e.shiftKey)
    }
  }

  // ─── 工具光标：圆圈由 SVG overlay 绘制（位图/矢量共用，避免 dataURL 锯齿）───

  function updateCursor() {
    const canvas = canvasRef.value
    if (!canvas) return
    const tool = store.activeTool
    if (tool === 'brush' || tool === 'eraser') {
      // 图块笔不画自绘光标（格子太大，任何边框都不跟手）→ 保留系统光标，
      // 让用户始终知道自己鼠标在哪；落笔仍按图块格子吸附
      const tileBrush = store.mode === 'bitmap' && tool === 'brush' && store.brushMode === 'tile'
      canvas.style.cursor = tileBrush ? 'default' : 'none'
    } else {
      store.cursorPos = null
      if (tool === 'line' || tool === 'rect' || tool === 'ellipse' || tool === 'pen' || tool === 'fill' || tool === 'text') {
        canvas.style.cursor = 'crosshair'
      } else {
        canvas.style.cursor = 'default'
      }
    }
  }

  function onPointerLeave() {
    if (store.mode === 'bitmap') store.cursorPos = null
  }

  /** 画笔右键用于擦除：屏蔽系统右键菜单（Mac 上 Ctrl+点击同左键按下，也按右键处理） */
  function onContextMenu(e: MouseEvent) {
    if (store.mode === 'bitmap' && store.activeTool === 'brush') e.preventDefault()
  }

  // ─── 生命周期 ───

  function attach() {
    const canvas = canvasRef.value
    if (!canvas) return
    applyBackingTransform()
    updateCursor()
    canvas.addEventListener('pointerdown', onPointerDown)
    canvas.addEventListener('pointermove', onPointerMove)
    canvas.addEventListener('pointerup', onPointerUp)
    canvas.addEventListener('pointercancel', onPointerUp)
    canvas.addEventListener('pointerleave', onPointerLeave)
    canvas.addEventListener('contextmenu', onContextMenu)
  }

  function detach() {
    const canvas = canvasRef.value
    if (!canvas) return
    canvas.removeEventListener('pointerdown', onPointerDown)
    canvas.removeEventListener('pointermove', onPointerMove)
    canvas.removeEventListener('pointerup', onPointerUp)
    canvas.removeEventListener('pointercancel', onPointerUp)
    canvas.removeEventListener('pointerleave', onPointerLeave)
    canvas.removeEventListener('contextmenu', onContextMenu)
  }

  // canvas 元素在模板中必然存在（棋盘格内），挂载后绑定
  watch(canvasRef, (el, old) => {
    if (old) detach()
    if (el) attach()
  }, { immediate: true })

  watch(() => [store.activeTool, store.brushSize, store.zoom, store.brushMode], () => {
    updateCursor()
    // 缩放变化 → 变换框手柄按 1/zoom 反比重绘（保持屏幕恒定大小）
    if (store.floatActive && floatCanvas) rerenderComposite()
  }, { immediate: true })

  // 离开选择工具：烘焙浮动并收起选区（位图绘制不按选区约束，蚂蚁线留着无意义）
  watch(() => store.activeTool, (tool, oldTool) => {
    // 离开钢笔：丢弃未闭合的半成品（还原像素 + 回滚撤销步）
    if (oldTool === 'pen' && tool !== 'pen') bitmapPen.cancel()
    if (oldTool === 'select' && tool !== 'select') {
      commitAndDeselect()
    }
    // 图形创建后的自动编辑选框：切换其它绘制工具 = 最终确定（烘焙为像素并收起选框）；
    // 切到选择工具则保留浮动，方便继续用选框操作
    if (oldTool !== 'select' && tool !== oldTool && tool !== 'select' && floatCanvas) {
      commitFloatNow()
      setSelection(null)
      updateCursor()
    }
    // 切走文字工具：栅格化编辑中的文字
    if (oldTool === 'text' && tool !== 'text') {
      commitBitmapText()
    }
  })

  // 画板尺寸变化：canvas 属性变更会清空内容并把 ctx 变换重置为单位矩阵。
  // flush: 'post' 保证此时模板上的新 width/height 属性已生效，再重设变换；
  // 同步清掉全部帧的历史快照（尺寸变化后快照与画布不匹配，跨帧同样失效）
  watch(() => [store.artboardWidth, store.artboardHeight], () => {
    applyBackingTransform()
    histMap.clear()
    undoStack = []
    redoStack = []
    syncHistoryFlags()
  }, { flush: 'post' })

  onBeforeUnmount(() => {
    detach()
    bitmapPen.cancel() // 半成品钢笔不进存档
    commitBitmapText() // 未收口的文字不丢失（组件卸载前栅格化）
    undoStack = []
    redoStack = []
    histMap.clear()
    pixels = []
  })

  return {
    undo,
    redo,
    clear,
    resizeCanvas,
    addFrame,
    removeFrame,
    moveFrame,
    loadFrames,
    replacePixelsForBake,
    transformWholeFrame,
    getFrameCanvases,
    getFrameNames,
    copySelection,
    pasteClipboard,
    deleteSelection,
    flipSelection,
    commitAndDeselect,
    resizeFloatTo,
    getCanvas: () => canvasRef.value ?? null,
    /** 文字编辑：textarea input（PaintArtboard 转发） */
    textEditInput: (value: string) => {
      if (store.textEdit) {
        store.textEdit.value = value
        syncBitmapTextEditSize() // 内容变化 → 动态贴合边框
      }
    },
    /** 文字编辑：结束（Esc/blur；栅格化进像素） */
    textEditCommit: () => {
      commitBitmapText()
    },
    isTextEditing: () => textAnchor !== null,
    /**
     * 画板外起笔 / 续笔 / 收笔（PaintArtboard 舞台层转发）：
     * 画板外按下的 pointerdown 落不到 canvas 上，由舞台接管后把坐标转发至此。
     * 起点坐标允许为负/越界，画板外的笔画部分由 canvas 自身裁剪，天然不可见。
     */
    freehandBegin: (point: { x: number; y: number }) => {
      if (activeOp !== 'none') return
      // 与画布内 pointerdown 同序：先收口浮动选框（否则浮动像素会漏进笔画层）
      if (floatCanvas && store.floatActive) {
        commitFloatNow()
        setSelection(null)
        updateCursor()
      }
      beginFreeStroke(point)
    },
    freehandContinue: (point: { x: number; y: number }) => {
      if (activeOp === 'free') continueFreeStroke(point)
    },
    freehandEnd: () => {
      if (activeOp === 'free') endFreeStroke()
    },
    /**
     * 选框工具在画板外起框（PaintArtboard 舞台层转发）：
     * 起点允许为负/越界，拖动预览照常显示，收口时与画板求交集
     */
    selectBegin: (point: { x: number; y: number }) => {
      if (store.activeTool !== 'select') return
      startSelectionOp(point)
    },
    selectContinue: (point: { x: number; y: number }, shift: boolean) => {
      if (selOp !== 'none') continueSelectionOp(point, shift)
    },
    selectEnd: (point: { x: number; y: number }) => {
      if (selOp !== 'none') endSelectionOp(point)
    },
    /** 位图钢笔：Enter 闭合 / Esc 丢弃（PaintArtboard 键盘转发） */
    penFinish: () => bitmapPen.finish(),
    penCancel: () => bitmapPen.cancel(),
    penActive: () => bitmapPen.isActive(),
  }
}
