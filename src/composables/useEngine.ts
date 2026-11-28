import { nextTick } from 'vue'
import { invoke, convertFileSrc } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { save } from '@tauri-apps/plugin-dialog'
import { useEditorStore } from '../stores/editor'
import { useRenderStore } from '../stores/render'
import { useTerminalStore } from '../stores/terminal'
import { useProjectStore } from '../stores/project'
import { useResourceStore } from '../stores/resource'
import { useSettingsStore } from '../stores/settings'
import { waitForGameCanvasReady } from '../utils/gameCanvasReady'
import { invalidateGameTextures } from '../utils/gameTextures'
import { baseName, dirName, isProjectCodePath } from '../utils/projectPath'
import type { AnyEngineCommand } from '../types/engine'

let unlisteners: (() => void)[] = []
let runGeneration = 0

export function useEngine() {
  const editorStore = useEditorStore()
  const renderStore = useRenderStore()
  const terminalStore = useTerminalStore()
  const projectStore = useProjectStore()
  const resourceStore = useResourceStore()
  const settingsStore = useSettingsStore()

  function parseInstruction(jsonStr: string): AnyEngineCommand | null {
    try {
      const msg = JSON.parse(jsonStr)
      if (msg && msg.type && typeof msg.type === 'string') {
        return msg as AnyEngineCommand
      }
    } catch {}
    return null
  }

  // 活跃音频元素
  const activeAudios = new Map<string, HTMLAudioElement>()

  /**
   * .bgs 目录角色：把 config.frames 全部帧文件生成预载清单。
   * 让前端在角色创建时一次性登记全部贴图请求——加载进度 = 真实总量，
   * 加载层只显隐一次，而不是动画播放时逐帧追加载。
   * （.bsf 有 frame_rect，像素全在 imagePath 一张 sheet 里，无需逐帧预载）
   */
  function buildBgsPreloadPaths(data: Record<string, any>): string[] | undefined {
    if (data.frame_rect) return undefined
    const dir: string | undefined = data.sprite_dir
    const frames: any[] | undefined = data.config?.frames
    if (!dir || !Array.isArray(frames) || frames.length === 0) return undefined
    const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
    // 首帧也包含在内：与创建时的 imagePath 请求通过 in-flight 去重合并，只登记一次
    return frames
      .map(f => (typeof f === 'string' ? f : f?.file))
      .filter((f): f is string => typeof f === 'string' && f.length > 0)
      .map(f => `${dir}${sep}${f}`)
  }

  function dispatchInstruction(cmd: AnyEngineCommand) {
    switch (cmd.type) {
      case 'CREATE':
        renderStore.createSprite(cmd.id!, {
          x: cmd.data.x,
          y: cmd.data.y,
          angle: cmd.data.angle,
          scale: cmd.data.scale,
          scaleX: cmd.data.scale_x,
          scaleY: cmd.data.scale_y,
          visible: cmd.data.visible ?? true,
          layer: cmd.data.layer,
          ySort: cmd.data.y_sort ?? false,
          imagePath: cmd.data.image,
          vox: cmd.data.vox ?? 0,
          voy: cmd.data.voy ?? 0,
          frameRect: cmd.data.frame_rect ?? null,
          frameW: cmd.data.raw_cw,
          frameH: cmd.data.raw_ch,
          preloadPaths: buildBgsPreloadPaths(cmd.data),
        })
        break

      case 'UPDATE': {
        // 局部更新（例如只改 layer/visible）只合并本次真正携带的字段，
        // 不能把 x/y/角度/纹理等未携带的字段覆盖成 undefined
        const d = cmd.data
        const patch: Parameters<typeof renderStore.updateSprite>[1] = {}
        if (d.x !== undefined) patch.x = d.x
        if (d.y !== undefined) patch.y = d.y
        if (d.angle !== undefined) patch.angle = d.angle
        if (d.scale !== undefined) patch.scale = d.scale
        if (d.scale_x !== undefined) patch.scaleX = d.scale_x
        if (d.scale_y !== undefined) patch.scaleY = d.scale_y
        if (d.visible !== undefined) patch.visible = d.visible
        if (d.layer !== undefined) patch.layer = d.layer
        if (d.y_sort !== undefined) patch.ySort = d.y_sort
        if (d.image !== undefined) patch.imagePath = d.image
        if (d.vox !== undefined) patch.vox = d.vox
        if (d.voy !== undefined) patch.voy = d.voy
        // 部分更新不带 frame_rect 时保留原 UV，避免瞬时整张贴图
        if (d.frame_rect !== undefined) patch.frameRect = d.frame_rect
        // 自然尺寸（自动渲染判定用）：帧大小变化时随 UPDATE 一起更新
        if (d.cw) {
          patch.frameW = d.cw
          patch.frameH = d.ch
        }
        renderStore.updateSprite(cmd.id!, patch)
        // 更新碰撞盒
        if (cmd.data.hitbox) {
          renderStore.setHitbox(cmd.id!, cmd.data.hitbox)
        } else {
          renderStore.removeHitbox(cmd.id!)
        }
        // 同步气泡位置（存原始坐标，气泡偏移由 GameCanvas 按字号计算）
        const sayText = renderStore.sayTexts.get(cmd.id!)
        if (sayText) {
          if (d.x !== undefined) sayText.x = d.x
          if (d.y !== undefined) sayText.y = d.y
        }
        break
      }

      case 'DELETE':
        renderStore.deleteSprite(cmd.id!)
        renderStore.removeHitbox(cmd.id!)
        renderStore.sayTexts.delete(cmd.id!)
        break

      case 'SAY':
        renderStore.setSayText(cmd.id!, cmd.data.text)
        break

      case 'CREATE_BATCH':
        renderStore.createBatch({
          tiles: cmd.data.tiles,
          tile_sets: cmd.data.tile_sets,
          tile_size: cmd.data.tile_size,
        })
        break

      case 'UPDATE_BATCH':
        for (const update of cmd.data.updates) {
          const patch: Record<string, any> = {
            x: update.x,
            y: update.y,
            angle: update.angle,
            scale: update.scale,
            scaleX: update.scale_x,
            scaleY: update.scale_y,
            visible: update.visible ?? true,
            layer: update.layer,
            // 动画换帧 / 翻转锚点靠这两项：此前 batch 路径丢失导致 .bgs 动画不刷新
            vox: update.vox ?? 0,
            voy: update.voy ?? 0,
          }
          // 缺省时不覆盖已有纹理路径（undefined 会让精灵变占位图）
          if (update.image !== undefined) patch.imagePath = update.image
          if (update.frame_rect !== undefined) patch.frameRect = update.frame_rect
          // 自然尺寸（自动渲染判定用）：.bsf 换帧时帧大小会变
          if (update.cw) patch.frameW = update.cw
          if (update.ch) patch.frameH = update.ch
          renderStore.updateSprite(update.id, patch)
          if (update.hitbox) {
            renderStore.setHitbox(update.id, update.hitbox)
          } else {
            renderStore.removeHitbox(update.id)
          }
          // 同步气泡位置（存原始坐标，气泡偏移由 GameCanvas 按字号计算）
          const sayText = renderStore.sayTexts.get(update.id)
          if (sayText) {
            sayText.x = update.x
            sayText.y = update.y
          }
        }
        break

      case 'CAMERA_UPDATE':
        renderStore.updateCamera({
          x: cmd.data.x,
          y: cmd.data.y,
          limitLeft: cmd.data.limit_left ?? 0,
          limitRight: cmd.data.limit_right ?? 640,
          limitTop: cmd.data.limit_top ?? 0,
          limitBottom: cmd.data.limit_bottom ?? 480,
        })
        break

      case 'SCENE_UPDATE':
        // 相机边界用地图矩形（width/height 已是像素尺寸）；
        // world_bounds 含绘制图层出血区（40×30 地图会变成 1280×960），不能用于相机
        renderStore.updateCamera({
          limitLeft: 0,
          limitRight: cmd.data.width,
          limitTop: 0,
          limitBottom: cmd.data.height,
        })
        break

      case 'FPS_UPDATE':
        renderStore.setFps(cmd.data.fps)
        break

      case 'PERF_STATS':
        renderStore.setEnginePerf(cmd.data.logic_avg_ms, cmd.data.logic_max_ms)
        break

      case 'SHOW_COLLISION':
        renderStore.showCollision = cmd.data.visible
        break

      case 'PLAY_SOUND':
        try {
          const url = convertFileSrc(cmd.data.sound)
          const audio = new Audio(url)
          audio.loop = cmd.data.loop
          activeAudios.set(cmd.data.sound, audio)
          audio.play().catch(() => {})
        } catch {}
        break

      case 'STOP_SOUND':
        if (cmd.data.sound) {
          const audio = activeAudios.get(cmd.data.sound)
          if (audio) {
            audio.pause()
            audio.currentTime = 0
            activeAudios.delete(cmd.data.sound)
          }
        } else {
          activeAudios.forEach(a => { a.pause(); a.currentTime = 0 })
          activeAudios.clear()
        }
        break

      case 'DRAW_TEXT':
        renderStore.setDrawText(cmd.data)
        break

      case 'DELETE_TEXT':
        renderStore.removeDrawText(cmd.data.id)
        break

      case 'SCREEN_SHAKE':
        renderStore.triggerShake(cmd.data.intensity, cmd.data.duration)
        break

      case 'PAUSE_STATE':
        renderStore.isPaused = cmd.data.paused
        break

      case 'UI_COMMAND':
        if (cmd.data.visible !== undefined) {
          renderStore.showFps = cmd.data.visible
        }
        break

      case 'GAME_READY':
        // 引擎初始化全部完成（角色/地图等都建好了），交给帧循环收尾启动加载页
        renderStore.noteEngineReady()
        break
    }
  }

  async function setupListeners() {
    cleanup()

    const isCodeMode = !editorStore.isGameMode
    const myRunId = runGeneration

    const unlisten1 = await listen<{ run_id: number; data: string }>('engine:stdout', (event) => {
      // ★ 按 run_id 精确过滤：旧进程事件被完全忽略
      if (event.payload.run_id !== myRunId) {
        return
      }
      const data = event.payload.data

      // 代码模式：直接写入终端，有输出时自动弹出控制台
      if (isCodeMode) {
        terminalStore.handleCodeStdout(data)
        if (data.trim()) {
          terminalStore.consoleVisible = true
        }
        return
      }

      // 已停止（刚点停止、旧进程正在退出）：丢弃残留渲染指令，避免停止后画布被旧程序重新填满
      if (!editorStore.isRunning) return

      // 游戏模式：需要解析 JSON 指令
      // Rust read_line 保留结尾 \n，split 后末尾的空串是分隔产物、不是用户输出的空行
      const hadTrailingNewline = data.endsWith('\n')
      const parts = data.split('\n')
      if (parts.length > 1 && parts[parts.length - 1] === '') {
        parts.pop()
      }
      const nonJsonParts: string[] = []

      for (const line of parts) {
        const stripped = line.trim()
        if (stripped.startsWith('{') && stripped.endsWith('}')) {
          const cmd = parseInstruction(stripped)
          if (cmd) {
            dispatchInstruction(cmd)
            continue
          }
        }
        // 空行是用户 print() 的输出，保留
        nonJsonParts.push(line)
      }

      if (nonJsonParts.length > 0) {
        // 必须补回结尾换行，否则多条 print 会挤在同一行
        const out = nonJsonParts.join('\n') + (hadTrailingNewline ? '\n' : '')
        terminalStore.handleStdout(out)
        // 引擎有打印信息时自动弹出控制台（仅游戏模式；JSON 指令不算打印信息）
        terminalStore.consoleVisible = true
      }
    })

    const unlisten2 = await listen<{ run_id: number; data: string }>('engine:stderr', (event) => {
      if (event.payload.run_id !== myRunId) return
      const msg = event.payload.data
      // 出错必须让用户看到：无论代码模式还是游戏模式，收到 stderr 都自动弹出控制台。
      // 代码模式（IDE）出错时如果没有这行，控制台会一直保持收起状态，
      // 学生得自己点开才发现「原来是报错了」
      terminalStore.consoleVisible = true
      // 引擎已经格式化成中文的报错（带文件名和编辑器里的真实行号），
      // 原样红色显示即可；再按关键字改写会把定位信息冲掉
      if (msg.trimStart().startsWith('[错误]')) {
        terminalStore.handleStderr(msg)
        return
      }
      // 学生友好的错误提示
      if (msg.includes('KeyboardInterrupt')) {
        // 用户主动中断，静默处理
      } else if (msg.includes('No such file') && msg.includes('.temp_run.py')) {
        terminalStore.handleStderr('程序文件出错了，请再试一次\n')
      } else if (msg.includes('ModuleNotFoundError')) {
        const match = msg.match(/No module named '(\w+)'/)
        const moduleName = match ? match[1] : '未知模块'
        terminalStore.handleStderr(`找不到模块 "${moduleName}"，请检查 import 语句\n`)
      } else if (msg.includes('SyntaxError')) {
        const lineMatch = msg.match(/line (\d+)/)
        const lineInfo = lineMatch ? `（第 ${lineMatch[1]} 行）` : ''
        terminalStore.handleStderr(`代码语法有误${lineInfo}，请检查拼写和括号\n`)
      } else if (msg.includes('NameError')) {
        const match = msg.match(/name '(\w+)'/)
        const name = match ? match[1] : '未知'
        terminalStore.handleStderr(`变量或函数 "${name}" 未定义，请检查拼写\n`)
      } else if (msg.includes('IndentationError') || msg.includes('TabError')) {
        terminalStore.handleStderr('缩进有误，请检查空格是否对齐\n')
      } else if (msg.includes('TypeError')) {
        const match = msg.match(/unsupported operand type\(s\)/)
        if (match) {
          terminalStore.handleStderr('数据类型不匹配，请检查运算是否正确\n')
        } else {
          terminalStore.handleStderr('数据类型有误，请检查变量类型\n')
        }
      } else if (msg.includes('ZeroDivisionError')) {
        terminalStore.handleStderr('不能除以 0\n')
      } else if (msg.includes('IndexError')) {
        terminalStore.handleStderr('列表下标超出范围\n')
      } else if (msg.includes('KeyError')) {
        const match = msg.match(/KeyError:\s*'?(\w+)'?/)
        const key = match ? match[1] : ''
        terminalStore.handleStderr(key ? `找不到键 "${key}"\n` : '字典中找不到指定的键\n')
      } else if (msg.includes('ValueError')) {
        terminalStore.handleStderr('数值有误，请检查输入是否正确\n')
      } else if (msg.includes('FileNotFoundError')) {
        terminalStore.handleStderr('找不到文件，请检查文件路径\n')
      } else {
        terminalStore.handleStderr(msg)
      }
    })

    let stdoutEnded = false

    const unlisten3 = await listen<{ run_id: number }>('engine:finished', (event) => {
      if (event.payload.run_id !== myRunId) {
        return
      }
      // 如果已经手动停止（isRunning=false），不再重复处理
      if (!editorStore.isRunning) return
      const tryFinish = () => {
        if (!editorStore.isRunning) return
        if (stdoutEnded) {
          terminalStore.flushNow()
          terminalStore.resetInputState()
          editorStore.setRunning(false)
          // 程序自然结束也要收掉声音，否则循环音效会一直响
          stopAllAudios()
          // 保留最后一帧画面：程序结束后画布继续显示结束时的画面
          renderStore.resetTextureLoading()
          if (terminalStore.terminalMode === 'python') {
            terminalStore.terminalMode = 'shell'
          }
        } else {
          setTimeout(tryFinish, 50)
        }
      }
      tryFinish()
    })

    const unlisten4 = await listen<{ run_id: number }>('engine:stdout:end', (event) => {
      if (event.payload.run_id !== myRunId) {
        return
      }
      stdoutEnded = true
    })

    unlisteners.push(
      () => { unlisten1() },
      () => { unlisten2() },
      () => { unlisten3() },
      () => { unlisten4() },
    )
  }

  // 停止所有正在播放的声音：音频播放在前端独立于 Python 进程，
  // 循环音效不会随程序停止 / 项目切换自动结束，必须显式全部暂停
  function stopAllAudios() {
    activeAudios.forEach(a => {
      try {
        a.pause()
        a.currentTime = 0
      } catch {}
    })
    activeAudios.clear()
  }

  function cleanup() {
    unlisteners.forEach((fn) => fn())
    unlisteners = []
    stopAllAudios()
  }

  async function run() {
    // 点击运行的那一刻固定住模式：准备阶段（等画布、挂监听）里就算切了模式，
    // 也只能运行点击时那个模式的标签，绝不能读到另一模式的标签
    const runMode: 'game' | 'code' = editorStore.isGameMode ? 'game' : 'code'
    // 游戏模式：点击运行立刻进入加载页，填满 Python 启动前的空档，
    // 否则预览窗会先露一段默认背景色，再闪一下加载页就进游戏
    if (runMode === 'game') renderStore.beginStartupLoading()

    // 再次点击运行 = 重新开始：先彻底停掉旧进程（杀进程 + 摘监听）。
    // 不先停的话，启动准备阶段旧程序残留的渲染指令会追加进新场景，出现新旧角色同屏。
    // keepLoading：重启期间加载页必须一直盖着，否则 stop() 收掉覆盖层到新进程拉起之间
    // 会露出上一次运行的最后画面（旧 Windows 上这段可达数百毫秒，肉眼就是一闪）
    if (editorStore.isRunning) await stop({ keepLoading: runMode === 'game' })

    // 清场放在启动准备的最前面：此时加载页已经盖住画布，
    // 先把上一轮的显示对象与贴图缓存清掉，后续准备阶段不会再露出旧画面。
    // 保留启动进度（游戏模式），否则重启时进度条会先涨到十几再归零
    renderStore.clearAll({ preserveStartup: runMode === 'game' })
    // 纹理缓存按文件路径做 key，而磁盘文件在两次运行间可能变化（角色改名顶替旧名、
    // 删除后重建同名、重新上传同名文件、绘制保存覆盖原图），跨运行复用会渲染出
    // 已删除旧资源的贴图。缓存只在单次运行内复用，运行开始一律清空重新加载。
    invalidateGameTextures()
    // 游戏模式的加载页已在 run() 开头开启；代码模式没有加载页，这里收掉残留状态
    if (runMode !== 'game') renderStore.resetTextureLoading()

    // 等待项目初始化完成（onMounted 可能尚未完成）
    if (!projectStore.root) {
      await projectStore.initProject()
    }

    let tab = runMode === 'game'
      ? (editorStore.gameTabs[editorStore.gameActiveTabIndex] ?? null)
      : (editorStore.codeTabs[editorStore.codeActiveTabIndex] ?? null)
    if (!tab) {
      // 可能是 newProject 期间的竞态，等待下一次事件循环再重试
      await new Promise(r => setTimeout(r, 50))
      tab = runMode === 'game'
        ? (editorStore.gameTabs[editorStore.gameActiveTabIndex] ?? null)
        : (editorStore.codeTabs[editorStore.codeActiveTabIndex] ?? null)
      if (!tab) {
        terminalStore.appendLine('\x1b[31m没有打开的文件\x1b[0m')
        renderStore.resetTextureLoading()
        return
      }
    }

    // 游戏模式：新文件直接落到项目 code/ 目录，不弹「另存为」。
    // 否则学生把文件存到桌面/别处后，运行既不会开始，外部文件还会被当成项目代码反复带进来
    if (!tab.path && runMode === 'game') {
      const projectRoot = projectStore.root
      if (!projectRoot) {
        terminalStore.appendLine('\x1b[31m项目目录还没准备好，请稍后再试\x1b[0m')
        editorStore.setRunning(false)
        renderStore.resetTextureLoading()
        return
      }
      const codeDir = `${projectRoot}/code`
      await invoke('create_dir', { path: codeDir }).catch(() => {})
      let finalName = tab.name || '游戏脚本.py'
      if (!finalName.endsWith('.py')) finalName += '.py'
      const stem = finalName.slice(0, -3)
      let counter = 1
      // 同名文件已存在时自动加序号，避免覆盖别的标签页的代码
      while (await invoke<boolean>('path_exists', { path: `${codeDir}/${finalName}` })) {
        finalName = `${stem}_${counter}.py`
        counter++
      }
      tab.path = `${codeDir}/${finalName}`
      tab.name = finalName
      // 同步更新资源管理器
      const resource = resourceStore.codes.find(c => c.id === tab.id)
      if (resource) {
        resource.path = tab.path
        resource.name = finalName
      }
    }

    // 代码模式：文件未保存，弹窗让用户保存后即止（不运行）
    if (!tab.path) {
      const filePath = await save({
        title: '保存 Python 文件',
        filters: [{ name: 'Python 文件', extensions: ['py'] }],
        defaultPath: tab.name,
      })
      if (!filePath) {
        return
      }
      // 保存文件
      await invoke('write_file', { path: filePath, content: tab.content })
      tab.path = filePath
      tab.name = baseName(filePath) || tab.name
      // 同步更新资源管理器
      const resource = resourceStore.codes.find(c => c.id === tab.id)
      if (resource) {
        resource.path = filePath
        resource.name = tab.name
      }
      terminalStore.appendLine('\x1b[33m文件已保存，点击运行\x1b[0m')
      editorStore.setRunning(false)
      return
    }

    // 运行前自动保存「当前模式」修改过的文件；绝不写另一模式的文件
    await editorStore.saveCurrentModeModifiedTabs()

    terminalStore.clear()
    // 运行期间切到 python 模式：屏蔽后台 zsh 提示符（%）泄漏到控制台，
    // 同时让终端 Ctrl+C 走引擎停止逻辑
    terminalStore.terminalMode = 'python'
    editorStore.setRunning(true)
    runGeneration++

    // 等待 GameCanvas 挂载并完成 PixiJS 初始化
    // 确保引擎发送渲染指令时 PixiJS 已就绪
    // 仅在 GameCanvas 会挂载时才等待（游戏模式 + 代码编辑器）
    const canvasWillMount = runMode === 'game' && editorStore.activeEditorMode === 'code'
    if (canvasWillMount) {
      await nextTick() // 让 Vue 处理 DOM 更新，触发 GameCanvas 挂载
      await waitForGameCanvasReady()
    }

    await setupListeners()

    try {
      const projectDir = projectStore.root || ''

      // 清理临时脚本
      if (projectDir) {
        await invoke('cleanup_temp_script', { projectDir }).catch(() => {})
      }

      // 先写入临时文件获取路径（resolve_engine_env 需要）
      const tempScriptPath = await invoke<string>('save_temp_script', {
        projectDir,
        content: tab?.content || '',
      })

      // 获取引擎环境（python路径、engine目录、工作目录）
      const env = await invoke<{
        python_path: string
        engine_dir: string
        working_dir: string
      }>('resolve_engine_env', { scriptPath: tempScriptPath, projectRoot: projectDir || undefined })

      // 根据模式决定如何运行
      if (runMode === 'game') {
        // ═══ 游戏模式：只把游戏模式自己的项目代码写进 code/，引擎按清单运行 ═══
        const gameKeywords = ['run()', 'Sprite(', 'load_map(', 'key_down(', 'key_pressed(', 'key_up(', 'Timer(', 'mouse']
        const codeDir = projectDir ? `${projectDir}/code` : ''

        // 确保 code/ 目录存在
        if (codeDir) {
          await invoke('create_dir', { path: codeDir }).catch(() => {})
        }

        let allNeedsEngine = false
        const usedFileNames = new Set<string>()

        // 保存每个 tab 为独立 .py 文件
        for (const t of editorStore.gameTabs) {
          if (!t.content.trim()) continue
          // 硬隔离：只允许项目 code/ 下的文件（或还没落盘的新标签）。
          // 任何指向项目目录之外的文件都绝不写进 code/、绝不参与本次运行
          if (t.path && !isProjectCodePath(t.path, projectDir)) {
            console.warn(`[Run] 跳过非项目代码文件：${t.path}`)
            continue
          }
          // 检查是否需要引擎
          const hasImport = t.content.includes('from bingo_engine import') || t.content.includes('import bingo_engine')
          if (!hasImport && gameKeywords.some(kw => t.content.includes(kw))) {
            allNeedsEngine = true
          }
          // 确定文件名：优先用已保存的 path，否则用 tab name
          let fileName = t.name
          if (t.path) {
            const parts = t.path.replace(/\\/g, '/').split('/')
            fileName = parts[parts.length - 1]
          }
          if (!fileName.endsWith('.py')) fileName += '.py'
          // 文件名去重：同名加后缀避免覆盖
          let finalName = fileName
          let suffix = 1
          while (usedFileNames.has(finalName)) {
            const dotIdx = fileName.lastIndexOf('.')
            finalName = `${fileName.slice(0, dotIdx)}_${suffix}${fileName.slice(dotIdx)}`
            suffix++
          }
          usedFileNames.add(finalName)
          const filePath = codeDir ? `${codeDir}/${finalName}` : finalName

          // 需要引擎时注入 sys.path 和 import
          let content = t.content
          if (allNeedsEngine) {
            const escapedPath = env.engine_dir.replace(/\\/g, '\\\\')
            content = `import sys\nif "${escapedPath}" not in sys.path:\n    sys.path.insert(0, "${escapedPath}")\nfrom bingo_engine import *\n` + content
          }

          await invoke('write_file', { path: filePath, content })
          // 落盘后回填路径：清单只收有真实路径的文件，不回填的话下次打开这个文件就没了
          if (!t.path) {
            t.path = filePath
            t.name = finalName
          }
        }

        // 写入本次运行的代码清单：引擎只执行清单里的文件，
        // code/ 目录里残留的其它 .py（旧项目包带进来的、手动拷进来的）不再被拼接执行
        if (codeDir) {
          await invoke('write_file', {
            path: `${codeDir}/.bingo_run_files`,
            content: Array.from(usedFileNames).join('\n'),
          })
          // 同步项目清单：项目里“哪些文件是游戏代码”由清单声明，
          // 之后打开项目只按清单载入，不会再扫描目录捞进无关的 .py
          await editorStore.writeGameManifest(projectDir).catch(() => {})
        }

        // 前置准备（写代码文件、解析环境）已完成：进入「启动引擎」阶段。
        // 从这一刻到 GAME_READY 之间没有可观测总量（Python 启动 + 导入 + 执行学生代码），
        // 进度条改由时间缓动推进，不再卡在 0% 干等
        renderStore.markEngineLaunched()

        // 不传 scriptPath，让 discover_and_merge 按清单运行 code/ 目录里的项目代码
        await invoke('run_script', {
          workingDir: env.working_dir,
          pythonPath: env.python_path,
          engineDir: env.engine_dir,
          runId: runGeneration,
        })
        // 进程起来后立刻下发性能模式：引擎在 START 之前不会进主循环，这里设置必定赶得上
        if (settingsStore.perfMode) sendPerfMode(true)
      } else {
        // ═══ 代码模式：通过子进程运行 Python，不走 PTY，完全无回显 ═══
        if (!tab) {
          terminalStore.appendLine('\x1b[31m没有打开的文件\x1b[0m')
          editorStore.setRunning(false)
          return
        }

        // 运行前一键保存当前模式修改过的代码（不触碰另一模式的文件）
        const savedCount = await editorStore.saveCurrentModeModifiedTabs()
        if (savedCount > 0) {
          terminalStore.appendLine(`\x1b[32m已自动保存 ${savedCount} 个文件\x1b[0m`)
        }

        // 始终写入临时文件运行，避免 macOS 权限问题（Downloads 等受保护目录无法直接写入）
        // 用文件所在目录作为 working_dir，确保相对路径 import 正确
        const tempScriptPath = await invoke<string>('save_temp_script', {
          projectDir,
          content: tab.content,
        })

        // 如果源文件有路径，用其目录作为 working_dir（让相对 import 正确）
        // 用 dirName 而不是 split('/')：Windows 返回的是反斜杠路径
        let runWorkingDir = env.working_dir
        if (tab.path) {
          const fileDir = dirName(tab.path)
          if (fileDir) {
            // 确保目录可访问
            try {
              const accessible = await invoke<boolean>('path_exists', { path: fileDir })
              if (accessible) runWorkingDir = fileDir
            } catch {}
          }
        }

        terminalStore.clear()
        terminalStore.terminalMode = 'python'
        // 使用子进程运行（和游戏模式同一套管道通信机制）
        await invoke('run_script_file', {
          workingDir: runWorkingDir,
          pythonPath: env.python_path,
          scriptPath: tempScriptPath,
          // 传真实文件路径：报错时按学生编辑器里的文件名和行号定位
          sourcePath: tab.path || '',
          runId: runGeneration,
        })
      }
    } catch (err) {
      terminalStore.appendLine(`\x1b[31m启动失败: ${err}\x1b[0m`)
      // 启动失败同样是用户必须看到的错误，自动弹出控制台
      terminalStore.consoleVisible = true
      terminalStore.terminalMode = 'shell'
      editorStore.setRunning(false)
      renderStore.resetTextureLoading()
    }
  }

  let _stopping = false
  /**
   * 停止程序。
   * keepLoading = true：这是「重启」流程的一环，加载页已经显示、必须一直盖到新进程就绪，
   * 不能让 stop() 顺手把覆盖层收掉（否则会露出上一次运行的最后画面）。
   */
  async function stop(options: { keepLoading?: boolean } = {}) {
    // 幂等保护：防止并发/重复调用
    if (_stopping || !editorStore.isRunning) return
    _stopping = true
    // 立即更新 UI，不等待 Rust 返回（防止 mutex 阻塞导致 UI 卡死）
    editorStore.setRunning(false)
    // 先摘掉事件监听：否则旧进程收到 SIGTERM 前还会吐出几帧 JSON 渲染指令，
    // 停止后的画布又被旧程序填充（表现为「程序早就关了，窗口还是那个程序」）
    cleanup()
    // 手动停止时收回控制台面板（仅游戏模式；程序自然结束不收回，方便查看最后的输出）
    if (editorStore.isGameMode) {
      terminalStore.consoleVisible = false
    }
    terminalStore.flushNow()
    // 停止后保留最后一帧画面（不清空渲染数据）：学生需要看停止时的画面。
    // 新一轮运行由 run() 的 clearAll() + 场景代次清场保证不复用旧对象/旧纹理。
    if (!options.keepLoading) renderStore.resetTextureLoading()
    terminalStore.resetInputState()
    if (terminalStore.terminalMode === 'python') {
      terminalStore.terminalMode = 'shell'
    }
    // 必须等 Rust 真正杀完旧进程再返回：点击运行时是「先停后启」，
    // 若 stop_script 排在 run_script 之后执行，会把刚启动的新进程杀掉
    try { await invoke('stop_script') } catch {}
    _stopping = false
  }

  async function sendInput(data: string) {
    try {
      await invoke('send_stdin', { data })
    } catch {}
  }

  function sendKey(key: string, down: boolean) {
    const event = down ? `K_DOWN:${key}` : `K_UP:${key}`
    sendInput(event)
  }

  function sendMouseMove(x: number, y: number) {
    sendInput(`M_MOVE:${x},${y}`)
  }

  function sendMouseDown() {
    sendInput('M_DOWN:')
  }

  function sendMouseUp() {
    sendInput('M_UP:')
  }

  // ─── 调试工具 ───
  function sendPause() { sendInput('PAUSE:') }
  function sendResume() { sendInput('RESUME:') }
  /** 启动加载页已收起：放开引擎主循环（引擎在 GAME_READY 后会一直等到这个信号） */
  function sendStart() { sendInput('START:') }
  function sendShowFps(on: boolean) { sendInput(`SHOW_FPS:${on ? 1 : 0}`) }
  /** 性能模式：引擎把更新包降到每两帧一发，渲染降到 30fps；逻辑步进不动，游戏速度不变 */
  function sendPerfMode(on: boolean) { sendInput(`PERF_MODE:${on ? 1 : 0}`) }
  function sendShowCollision(on: boolean) { sendInput(`SHOW_COLLISION:${on ? 1 : 0}`) }

  return {
    run,
    stop,
    sendInput,
    sendKey,
    sendMouseMove,
    sendMouseDown,
    sendMouseUp,
    sendPause,
    sendResume,
    sendStart,
    sendShowFps,
    sendPerfMode,
    sendShowCollision,
    cleanup,
  }
}
