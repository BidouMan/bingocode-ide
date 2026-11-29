<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useEditorStore } from '../../stores/editor'
import { useThemeStore } from '../../stores/theme'
import { allEngineCompletions, dotCompletions, spriteDotDefault, pythonCompletions, pythonDotCompletions } from './engine-completions'

const editorStore = useEditorStore()
const themeStore = useThemeStore()

const isMac = navigator.platform.toUpperCase().includes('MAC')
const modKey = isMac ? '⌘' : 'Ctrl'

// ─── 右键菜单 ───
const ctxMenu = ref({ show: false, x: 0, y: 0 })

function onContextMenu(e: MouseEvent) {
  e.preventDefault()
  if (!editor) return
  editor.focus()
  // 边界检测：防止菜单超出屏幕
  const menuW = 200
  const menuH = 280
  let x = e.clientX
  let y = e.clientY
  if (x + menuW > window.innerWidth) x = window.innerWidth - menuW
  if (y + menuH > window.innerHeight) y = window.innerHeight - menuH
  ctxMenu.value = { show: true, x, y }
}

function closeCtxMenu() {
  ctxMenu.value.show = false
}

// ─── 菜单动作 ───
function doUndo() { closeCtxMenu(); editor?.trigger('contextMenu', 'undo') }
function doRedo() { closeCtxMenu(); editor?.trigger('contextMenu', 'redo') }
function doCut() {
  closeCtxMenu()
  if (editorStore.focusMode) return
  if (!editor || !monaco) return
  const selection = editor.getSelection()
  if (!selection || selection.isEmpty()) return
  const model = editor.getModel()
  if (!model) return
  const text = model.getValueInRange(selection)
  navigator.clipboard.writeText(text).then(() => {
    editor.executeEdits('contextMenu', [{
      range: selection,
      text: '',
      forceMoveMarkers: true,
    }])
  })
}
function doCopy() {
  closeCtxMenu()
  if (editorStore.focusMode) return
  if (!editor) return
  const selection = editor.getSelection()
  if (!selection || selection.isEmpty()) return
  const model = editor.getModel()
  if (!model) return
  const text = model.getValueInRange(selection)
  navigator.clipboard.writeText(text)
}
function doPaste() {
  closeCtxMenu()
  if (editorStore.focusMode) return
  navigator.clipboard.readText().then(text => {
    if (text && editor) {
      const selection = editor.getSelection()
      if (selection) {
        editor.executeEdits('contextMenu', [{
          range: selection,
          text,
          forceMoveMarkers: true,
        }])
      }
    }
  }).catch(() => {})
}

function doComment() {
  closeCtxMenu()
  if (!editor || !monaco) return
  const model = editor.getModel()
  if (!model) return
  const selections = editor.getSelections()
  if (!selections) return
  const edits: any[] = []
  let shouldComment = false
  for (const sel of selections) {
    const startLine = sel.startLineNumber
    const endLine = sel.endLineNumber
    for (let i = startLine; i <= endLine; i++) {
      const lineContent = model.getLineContent(i)
      if (lineContent.trimStart().startsWith('#')) {
        shouldComment = false
        break
      } else if (lineContent.trim().length > 0) {
        shouldComment = true
      }
    }
    if (shouldComment) break
  }
  for (const sel of selections) {
    for (let i = sel.startLineNumber; i <= sel.endLineNumber; i++) {
      const lineContent = model.getLineContent(i)
      if (shouldComment) {
        edits.push({
          range: new monaco.Range(i, 1, i, 1),
          text: '# ',
          forceMoveMarkers: true,
        })
      } else if (lineContent.trimStart().startsWith('#')) {
        const hashIdx = lineContent.indexOf('#')
        // 移除 # 和后面的空格（如果有）
        const endCol = (lineContent.charAt(hashIdx + 1) === ' ') ? hashIdx + 3 : hashIdx + 2
        edits.push({
          range: new monaco.Range(i, hashIdx + 1, i, endCol),
          text: '',
          forceMoveMarkers: true,
        })
      }
    }
  }
  if (edits.length > 0) {
    editor.executeEdits('contextMenu', edits)
  }
}

function doRun() {
  closeCtxMenu()
  window.dispatchEvent(new CustomEvent('editor-run'))
}

function doFormat() {
  closeCtxMenu()
  window.dispatchEvent(new CustomEvent('editor-format'))
}

const containerRef = ref<HTMLDivElement>()
let editor: any = null
let monaco: any = null
let ignoreChange = false
let wheelHandler: ((e: WheelEvent) => void) | null = null
let ctxMenuHandler: ((e: Event) => void) | null = null
const tabStates = new Map<string, { viewState: any; content: string }>()

function updateLineNumberWidth() {
  if (!editor) return
  const lineCount = editor.getModel()?.getLineCount() ?? 0
  let chars = 3
  if (lineCount >= 10000) chars = 5
  else if (lineCount >= 1000) chars = 4
  editor.updateOptions({ lineNumbersMinChars: chars })
}

import { waitForMonaco } from '../../utils/monaco-init'

async function initMonaco() {
  // 等待 Monaco 就绪（已预加载时几乎瞬时）
  const t0 = performance.now()
  const m = await waitForMonaco()
  monaco = m

  if (!containerRef.value) return

  // 创建编辑器（主题/语法/补全已在 monaco-init 中注册，此处直接创建）
  editor = m.editor.create(containerRef.value, {
    value: editorStore.currentTab?.content || '',
    language: 'python',
    theme: themeStore.colors.monacoTheme,
    fontSize: editorStore.editorFontSize,
    // 不强制 lineHeight，让 Monaco 根据字体自动计算，避免中英文行高不一致导致光标错位
    // fontFamily 简化为只保留项目内置的 JetBrains Mono + monospace fallback，
    // 去掉 Fira Code/Consolas 等中间 fallback（用户机器不一定有，fallback 时字宽不一会导致光标错位）
    fontFamily: "'JetBrains Mono', monospace",
    fontLigatures: false,
    mouseWheelZoom: false,
    minimap: { enabled: false },
    automaticLayout: true,
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    bracketPairColorization: { enabled: false },
    matchBrackets: 'never',
    guides: { bracketPairs: false },
    highlightActiveBracketPair: false,
    selectionHighlight: false,
    cursorBlinking: 'solid',
    cursorSmoothCaretAnimation: 'off',
    smoothScrolling: false,
    padding: { top: 0, bottom: 0 },
    tabSize: 4,
    insertSpaces: true,
    wordWrap: 'off',
    lineNumbers: 'on',
    glyphMargin: false,
    folding: true,
    lineDecorationsWidth: 16,
    lineNumbersMinChars: 3,
    renderLineHighlight: 'all',
    scrollbar: {
      vertical: 'auto',
      horizontal: 'auto',
      verticalScrollbarSize: 10,
      horizontalScrollbarSize: 10,
    },
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    overviewRulerBorder: false,
    roundedSelection: true,
    selectOnLineNumbers: true,
    suggest: {
      showMethods: true,
      showFunctions: true,
      showConstructors: true,
      showFields: true,
      showVariables: true,
      showClasses: true,
      showModules: true,
      showKeywords: true,
      showWords: true,
      showSnippets: false,
      showConstants: true,
    },
    parameterHints: { enabled: false },
    suggestFontSize: Math.min(editorStore.editorFontSize, 24),
    wordBasedSuggestions: 'off',
    contextmenu: false,
  })
  console.log(`[Perf] Editor init: ${(performance.now() - t0).toFixed(0)}ms`)

  // 注册代码格式化（纯 JS，零延迟）
  function formatPythonCode(code: string): string {
    const lines = code.replace(/\r\n/g, '\n').split('\n')
    const result: string[] = []
    let prevBlank = false

    for (const line of lines) {
      // 1. 保留缩进，去除行尾空格
      const indentMatch = line.match(/^(\s*)/)
      const indent = indentMatch ? indentMatch[1] : ''
      const content = line.slice(indent.length).trimEnd()

      // 2. 合并连续空行为单个
      if (content === '') {
        if (prevBlank) continue
        prevBlank = true
        result.push('')
        continue
      }
      prevBlank = false

      // 3. 运算符格式化（仅处理代码部分，跳过 # 注释和字符串）
      const commentIdx = content.indexOf('#')
      const codePart = commentIdx >= 0 ? content.slice(0, commentIdx) : content
      const commentPart = commentIdx >= 0 ? content.slice(commentIdx) : ''

      let formatted = codePart
        // 赋值 = （不匹配 == += 等）
        .replace(/(\w)(\s*)=(?!=)(\s*)(\w)/g, '$1 = $4')
        // 比较运算符
        .replace(/(\w)(\s*)==(\s*)(\w)/g, '$1 == $4')
        .replace(/(\w)(\s*)!=(\s*)(\w)/g, '$1 != $4')
        .replace(/(\w)(\s*)<=(\s*)(\w)/g, '$1 <= $4')
        .replace(/(\w)(\s*)>=(\s*)(\w)/g, '$1 >= $4')
        // 复合赋值
        .replace(/(\w)(\s*)\+=(\s*)(\w)/g, '$1 += $4')
        .replace(/(\w)(\s*)-=(\s*)(\w)/g, '$1 -= $4')
        .replace(/(\w)(\s*)\*=(\s*)(\w)/g, '$1 *= $4')
        .replace(/(\w)(\s*)\/=(\s*)(\w)/g, '$1 /= $4')
        .replace(/(\w)(\s*)%=(\s*)(\w)/g, '$1 %= $4')
        // 算术运算符
        .replace(/(\w)(\s*)\+(?!=)(\s*)(\w)/g, '$1 + $4')
        .replace(/(\w)(\s*)-(?!=)(\s*)(\w)/g, '$1 - $4')
        .replace(/(\w)(\s*)\*(?!=)(\s*)(\w)/g, '$1 * $4')
        .replace(/(\w)(\s*)\/(?!=)(\s*)(\w)/g, '$1 / $4')
        .replace(/(\w)(\s*)%(?!=)(\s*)(\w)/g, '$1 % $4')

      result.push(indent + formatted + commentPart)
    }

    // 保持原始文件末尾换行
    const trailing = code.endsWith('\n') ? '\n' : ''
    // 去掉尾部多余空行
    while (result.length > 1 && result[result.length - 1] === '' && result[result.length - 2] === '') {
      result.pop()
    }
    return result.join('\n') + trailing
  }

  m.languages.registerDocumentFormattingEditProvider('python', {
    provideDocumentFormattingEdits(model) {
      const code = model.getValue()
      const formatted = formatPythonCode(code)
      if (formatted === code) return []
      const fullRange = model.getFullModelRange()
      return [{ range: fullRange, text: formatted }]
    },
  })

  // 注册智能补全（游戏模式 = 引擎 API + Python 标准库，代码模式 = Python 标准库）
  m.languages.registerCompletionItemProvider('python', {
    triggerCharacters: ['.'],
    provideCompletionItems(model, position) {
      const textUntilPosition = model.getValueInRange({
        startLineNumber: position.lineNumber,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      })

      const wordInfo = model.getWordUntilPosition(position)
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: wordInfo.startColumn,
        endColumn: wordInfo.endColumn,
      }

      // 点号后触发：根据模式过滤对应类的方法/属性
      // 支持 "clock." 和继续输入中的 "clock.is" 两种情况
      const dotMatch = textUntilPosition.match(/([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)\.(\w*)$/)
      if (dotMatch) {
        const varName = dotMatch[1].toLowerCase()
        if (editorStore.isGameMode) {
          // 游戏模式：优先匹配已知对象名；否则按代码里的 `变量 = Timer/Text(...)` 推断
          let methods = dotCompletions[varName]
          if (!methods) {
            const instanceTypes = new Map<string, string>()
            const instanceAssignRe = /^\s*([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)\s*=\s*(Timer|Text)\s*\(/gm
            let match: RegExpExecArray | null
            const fullText = model.getValue()
            while ((match = instanceAssignRe.exec(fullText)) !== null) {
              instanceTypes.set(match[1].toLowerCase(), match[2].toLowerCase())
            }
            const instanceType = instanceTypes.get(varName)
            methods = (instanceType && dotCompletions[instanceType]) || spriteDotDefault
          }
          return { suggestions: methods.map(item => ({ ...item, range })), incomplete: true }
        } else {
          // 代码模式：匹配 Python 类型方法
          const methods = pythonDotCompletions[varName]
          if (methods) {
            return { suggestions: methods.map(item => ({ ...item, range })), incomplete: true }
          }
        }
      }

      // 普通触发：返回对应模式的补全项
      if (editorStore.isGameMode) {
        // 游戏模式：引擎 API + Python 标准库（去重）
        const seen = new Set<string>()
        const merged = [...pythonCompletions, ...allEngineCompletions].filter(item => {
          if (seen.has(item.label)) return false
          seen.add(item.label)
          return true
        })
        return { suggestions: merged.map(item => ({ ...item, range })), incomplete: true }
      } else {
        return { suggestions: pythonCompletions.map(item => ({ ...item, range })), incomplete: true }
      }
    },
  })

  // 延迟布局：等待 Monaco 内部渲染完成，确保光标位置正确
  // Monaco 创建后需要时间完成 tokenize + 布局计算，用 setTimeout 确保就绪
  setTimeout(() => {
    if (editor) {
      editor.layout()
      editor.focus()
    }
  }, 100)

  // 在 window 捕获阶段监听右键，确保不被 Monaco 拦截
  ctxMenuHandler = (e: Event) => {
    const me = e as MouseEvent
    const editorDom = editor?.getDomNode()
    if (editorDom && editorDom.contains(me.target as Node)) {
      me.preventDefault()
      me.stopPropagation()
      onContextMenu(me)
    }
  }
  window.addEventListener('contextmenu', ctxMenuHandler, true)

  // ─── 专注模式：拦截剪贴板快捷键（Cmd/Ctrl + C/X/V）───
  // Monaco onKeyDown 里 preventDefault + stop 可阻止内置 keybinding 分发
  editor.onKeyDown((e: any) => {
    if (!editorStore.focusMode) return
    if (!(e.ctrlKey || e.metaKey)) return
    const key = (e.code || '').replace(/^Key/, '').toUpperCase()
    if (key === 'C' || key === 'X' || key === 'V') {
      e.preventDefault()
      e.stop()
    }
  })

  // DOM 层兜底：即使快捷键漏过（如原生菜单触发），copy/cut/paste 事件也直接拦截
  // drop 拦截防止从外部窗口拖拽文本进编辑器变相粘贴
  const editorDomNode = editor.getDomNode()
  const blockClipboard = (ev: Event) => {
    if (editorStore.focusMode) ev.preventDefault()
  }
  editorDomNode.addEventListener('copy', blockClipboard)
  editorDomNode.addEventListener('cut', blockClipboard)
  editorDomNode.addEventListener('paste', blockClipboard)
  editorDomNode.addEventListener('drop', blockClipboard)

  // IME 相关样式：只做两件事，不锁宽度。
  // 1) 宽度必须交给 Monaco 自己算：系统输入法靠 textarea 的插入点定位候选框，
  //    强行锁死宽度会让候选框偏离光标（压成 1px 会退回行首）；锁成超大值又会把编辑器横向撑开、
  //    触发浏览器滚动，导致整行代码向左移出可视区。
  // 2) 组合输入期间 Monaco 会开启换行，文本一换行高度就会跳变，这里强制单行防止抖动。
  if (!document.getElementById('ime-stable-style')) {
    const style = document.createElement('style')
    style.id = 'ime-stable-style'
    style.textContent = `
      .monaco-editor textarea.inputarea {
        white-space: pre !important;
        overflow: hidden !important;
        opacity: 0 !important;
      }
    `
    document.head.appendChild(style)
  }

  // IME 组合期间拦截分词器，防止拼音中间状态（如 ni'hao）触发字符串模式污染整篇代码
  // 精确方案：只拦截触发重新分词的 handleChanges()，让内部状态更新正常进行。
  // 组合结束后恢复并强制重新分词所有可见行。
  let _origHandleChanges: (() => void) | null = null
  let _bgTokenizer: any = null
  editor.onDidCompositionStart(() => {
    const model = editor.getModel()
    if (!model) return
    const tokPart = (model as any)._tokenizationTextModelPart
    if (!tokPart?.tokens) return
    const tokBackend = tokPart.tokens.get()
    if (!tokBackend?._defaultBackgroundTokenizer) return
    _bgTokenizer = tokBackend._defaultBackgroundTokenizer
    if (!_bgTokenizer || _origHandleChanges) return
    _origHandleChanges = _bgTokenizer.handleChanges.bind(_bgTokenizer)
    // 拦截：阻止后台分词器在组合期间触发重新分词
    _bgTokenizer.handleChanges = function () { /* 暂停，组合结束后统一处理 */ }
  })
  editor.onDidCompositionEnd(() => {
    if (_bgTokenizer && _origHandleChanges) {
      // 恢复后台分词器
      _bgTokenizer.handleChanges = _origHandleChanges
      _origHandleChanges = null
      _bgTokenizer = null
    }
    // 强制重新分词所有可见行，恢复正确语法高亮
    const model = editor.getModel()
    if (model) {
      const ranges = editor.getVisibleRanges()
      if (ranges.length > 0) {
        for (const range of ranges) {
          for (let i = range.startLineNumber; i <= range.endLineNumber; i++) {
            model.tokenization.forceTokenization(i)
          }
        }
      }
    }
  })

  // 自定义滚轮缩放：Cmd/Ctrl + 滚轮，每次加减 10%
  wheelHandler = (e: WheelEvent) => {
    if ((e.ctrlKey || e.metaKey) && containerRef.value?.contains(e.target as Node)) {
      e.preventDefault()
      e.stopPropagation()
      if (e.deltaY > 0) {
        editorStore.zoomOut()
      } else {
        editorStore.zoomIn()
      }
    }
  }
  window.addEventListener('wheel', wheelHandler, { capture: true, passive: false })

  // 内容变更 → 同步到 store + 动态调整行号宽度
  editor.onDidChangeModelContent(() => {
    if (ignoreChange) return
    const tab = editorStore.currentTab
    if (tab) {
      tab.content = editor.getValue()
      tab.modified = true
    }
    updateLineNumberWidth()
  })

  // Ctrl+S：游戏模式保存整个项目，代码模式保存当前文件
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    window.dispatchEvent(new CustomEvent(editorStore.isGameMode ? 'game-save' : 'editor-save'))
  })

  // 恢复初始标签的状态
  const tab = editorStore.currentTab
  if (tab) {
    tabStates.set(tab.id, {
      viewState: null,
      content: tab.content,
    })
  }
}

function switchTab() {
  if (!editor || !monaco) return

  const newTab = editorStore.currentTab

  if (!newTab) {
    // 所有标签关闭时清空编辑器
    ignoreChange = true
    const model = editor.getModel()
    if (model) model.setValue('')
    ignoreChange = false
    return
  }

  let saved = tabStates.get(newTab.id)
  if (!saved) {
    saved = { viewState: null, content: newTab.content }
    tabStates.set(newTab.id, saved)
  }

  ignoreChange = true
  const model = editor.getModel()
  if (model) {
    model.setValue(newTab.content || '')
    monaco.editor.setModelLanguage(model, 'python')
  }
  ignoreChange = false

  if (saved.viewState) {
    editor.restoreViewState(saved.viewState)
  }
  updateLineNumberWidth()
}

watch(
  () => editorStore.currentTab,
  () => {
    nextTick(switchTab)
  }
)

// 监听当前 tab 的 content 变化（切换标签或异步填充内容后触发刷新）
watch(
  () => editorStore.currentTab?.content,
  (newContent, oldContent) => {
    // 仅在内容真正变化且不是用户编辑触发的场景下刷新
    if (editor && monaco && newContent !== undefined && newContent !== oldContent) {
      const model = editor.getModel()
      if (model && model.getValue() !== newContent) {
        ignoreChange = true
        model.setValue(newContent || '')
        ignoreChange = false
      }
    }
  }
)

watch(
  () => themeStore.currentTheme,
  () => {
    if (monaco && themeStore.colors.monacoTheme) {
      monaco.editor.setTheme(themeStore.colors.monacoTheme)
    }
  }
)

watch(
  () => editorStore.editorFontSize,
  (newSize) => {
    if (editor) {
      // 只更新 fontSize，让 Monaco 自动计算 lineHeight
      editor.updateOptions({ fontSize: newSize })
      // 补全弹窗字体跟随缩放，但上限为基础字号 16px 的 1.5 倍（24px），防止高缩放下文字溢出
      const SUGGEST_FONT_CAP = 24
      editor.updateOptions({ suggestFontSize: Math.min(newSize, SUGGEST_FONT_CAP) })
      editor.layout()
    }
  }
)

onMounted(() => {
  initMonaco()

  window.addEventListener('editor-undo', handleUndo)
  window.addEventListener('editor-redo', handleRedo)
  window.addEventListener('editor-refresh-content', handleRefreshContent)
  window.addEventListener('editor-run-format', handleFormat)
  window.addEventListener('click', closeCtxMenu)
  window.addEventListener('contextmenu', closeCtxMenu)
})

function handleUndo() {
  if (editor) editor.trigger('keyboard', 'undo')
}

function handleRedo() {
  if (editor) editor.trigger('keyboard', 'redo')
}

function handleFormat() {
  if (editor) {
    editor.getAction('editor.action.formatDocument')?.run()
  }
}

function handleRefreshContent() {
  if (!editor || !monaco) return
  const tab = editorStore.currentTab
  if (tab) {
    ignoreChange = true
    const model = editor.getModel()
    if (model) {
      model.setValue(tab.content || '')
    }
    ignoreChange = false
  }
}

// 跳转到指定行（搜索/大纲面板调用）
function handleGotoLine(e: Event) {
  const { line } = (e as CustomEvent).detail
  if (editor && line) {
    editor.revealLineInCenter(line)
    editor.setPosition({ lineNumber: line, column: 1 })
    editor.focus()
  }
}
window.addEventListener('editor:goto-line', handleGotoLine)

// 在光标位置插入文本（代码片段面板调用）
function handleInsertText(e: Event) {
  const { text } = (e as CustomEvent).detail
  if (editor && text) {
    const position = editor.getPosition()
    if (position) {
      editor.executeEdits('snippet', [{
        range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
        text: text + '\n',
      }])
    }
    editor.focus()
  }
}
window.addEventListener('editor:insert-text', handleInsertText)

// 重命名符号（大纲面板调用）：全文件替换同名标识符
function handleRenameSymbol(e: Event) {
  const { oldName, newName, type } = (e as CustomEvent).detail
  if (!editor || !oldName || !newName || oldName === newName) return

  const model = editor.getModel()
  if (!model) return

  // 构造匹配正则：确保替换的是完整标识符（不是子串）
  // \b 在 monaco 中对 _ 开头的标识符可能不准，用 (^|[^a-zA-Z_]) 前瞻
  const escapedOld = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 根据类型，只在匹配关键字后面的位置替换
  const patterns: Record<string, RegExp> = {
    function: new RegExp(`(\\bdef\\s+)${escapedOld}\\b`, 'g'),
    class: new RegExp(`(\\bclass\\s+)${escapedOld}\\b`, 'g'),
    variable: new RegExp(`(?<=^|[^a-zA-Z_])${escapedOld}\\b`, 'gm'),
    import: new RegExp(`(?<=^import\\s+|^from\\s+\\S+\\s+import\\s+)${escapedOld}\\b`, 'gm'),
  }

  // 简单方案：全文件 \b 替换完整标识符
  const fullPattern = new RegExp(`\\b${escapedOld}\\b`, 'g')
  const content = model.getValue()
  const newContent = content.replace(fullPattern, newName)

  if (newContent !== content) {
    editor.pushUndoStop()
    editor.executeEdits('rename-symbol', [{
      range: model.getFullModelRange(),
      text: newContent,
    }])
    editor.pushUndoStop()
  }
}
window.addEventListener('editor:rename-symbol', handleRenameSymbol)

onBeforeUnmount(() => {
  window.removeEventListener('editor-undo', handleUndo)
  window.removeEventListener('editor-redo', handleRedo)
  window.removeEventListener('editor-refresh-content', handleRefreshContent)
  window.removeEventListener('editor:goto-line', handleGotoLine)
  window.removeEventListener('editor:insert-text', handleInsertText)
  window.removeEventListener('editor:rename-symbol', handleRenameSymbol)
  window.removeEventListener('click', closeCtxMenu)
  window.removeEventListener('contextmenu', closeCtxMenu)
  if (ctxMenuHandler) {
    window.removeEventListener('contextmenu', ctxMenuHandler, true)
    ctxMenuHandler = null
  }
  if (wheelHandler) {
    window.removeEventListener('wheel', wheelHandler, { capture: true } as any)
    wheelHandler = null
  }
  document.getElementById('ime-stable-style')?.remove()
  if (editor) {
    const editorDom = editor.getDomNode()
    if (editorDom) {
      editorDom.removeEventListener('contextmenu', onContextMenu)
    }
    editor.dispose()
    editor = null
  }
})
</script>

<template>
  <div class="code-editor-container">
    <div ref="containerRef" class="code-editor-inner" />
    <div v-if="!editorStore.currentTab" class="editor-empty-state">
      <span class="editor-empty-text">打开文件开始编辑</span>
    </div>
  </div>
  <Teleport to="body">
    <div
      v-if="ctxMenu.show"
      class="editor-ctx-menu"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @click.stop
    >
      <div class="editor-ctx-item" @click="doUndo">
        <span>撤销</span><span class="editor-ctx-shortcut">{{ modKey }}+Z</span>
      </div>
      <div class="editor-ctx-item" @click="doRedo">
        <span>重做</span><span class="editor-ctx-shortcut">{{ modKey }}+Shift+Z</span>
      </div>
      <div class="editor-ctx-divider" />
      <div class="editor-ctx-item editor-ctx-clip" :class="{ 'editor-ctx-disabled': editorStore.focusMode }" @click="doCut">
        <span>剪切</span><span class="editor-ctx-shortcut">{{ modKey }}+X</span>
      </div>
      <div class="editor-ctx-item editor-ctx-clip" :class="{ 'editor-ctx-disabled': editorStore.focusMode }" @click="doCopy">
        <span>复制</span><span class="editor-ctx-shortcut">{{ modKey }}+C</span>
      </div>
      <div class="editor-ctx-item editor-ctx-clip" :class="{ 'editor-ctx-disabled': editorStore.focusMode }" @click="doPaste">
        <span>粘贴</span><span class="editor-ctx-shortcut">{{ modKey }}+V</span>
      </div>
      <div class="editor-ctx-divider" />
      <div class="editor-ctx-item" @click="doComment">
        <span>注释/取消注释</span><span class="editor-ctx-shortcut">{{ modKey }}+/</span>
      </div>
      <div class="editor-ctx-divider" />
      <div class="editor-ctx-item" @click="doRun">
        <span>运行</span><span class="editor-ctx-shortcut">F5</span>
      </div>
      <div class="editor-ctx-item" @click="doFormat">
        <span>格式化代码</span><span class="editor-ctx-shortcut">Shift+Alt+F</span>
      </div>

    </div>
  </Teleport>
</template>

<style scoped>
.code-editor-container {
  position: relative;
  flex: 1;
  min-height: 0;
  background: #1a1b26;
}
.code-editor-inner {
  width: 100%;
  height: 100%;
}
.code-editor-container :deep(.margin) {
  border-right: none;
  background: #1a1b26;
}
.code-editor-container :deep(.monaco-editor .margin) {
  padding-right: 4px;
}
.editor-empty-state {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #1a1b26;
  z-index: 10;
  pointer-events: none;
}
.editor-empty-text {
  color: #3b4261;
  font-size: 16px;
  user-select: none;
}

.editor-ctx-menu {
  position: fixed;
  background: #1a1b26;
  border: 1px solid #3b4261;
  border-radius: 6px;
  padding: 4px 0;
  z-index: 10000;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
  min-width: 180px;
}
.editor-ctx-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 14px;
  font-size: 13px;
  color: #a9b1d6;
  cursor: pointer;
  user-select: none;
}
.editor-ctx-item:hover {
  background: #24283b;
  color: #c0caf5;
}
.editor-ctx-disabled {
  opacity: 0.35;
}
.editor-ctx-disabled:hover {
  background: transparent;
  color: #a9b1d6;
}
.editor-ctx-shortcut {
  font-size: 11px;
  color: #565f89;
  margin-left: 24px;
}
.editor-ctx-divider {
  height: 1px;
  background: #3b4261;
  margin: 4px 8px;
}
</style>

<style>
/* Monaco 补全弹窗自适应字体大小和缩放 */
.monaco-editor .suggest-widget {
  min-width: 20em;
  max-width: 50em;
}
.monaco-editor .suggest-widget .monaco-list .monaco-list-row .column-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: ltr;
}
.monaco-editor .suggest-widget .monaco-list .monaco-list-row .details {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
