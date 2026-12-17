// dsh-vscode-path-insert client half.
//
// 扩展在 VS Code 资源管理器里右键文件/文件夹 →「加入对话框引用」后，把纯路径
// 经 webview 转发到 DSH 页面（type: 'insert-paths'）。本插件用 DSH composer 的
// 引用协议把每个路径作为一个引用插入当前输入框，不带行号；文件夹只插入目录本身。
//
// 与 dsh-drop-caret 的拖拽路径引用共用同一套 `slash/input-insert-reference`
// 事件与 `conversation.input` 服务，因此显示的引用样式、序列化行为一致。
window.__ModuleLoader__.load({ id: 'dsh-vscode-path-insert', factory: function () {
  var module = { exports: {} }
  var exports = module.exports

  var SOURCE_NAME = 'dsh-vscode-path-insert'
  var AUTO_SOURCE_NAME = 'dsh-vscode-path-insert-auto'
  var currentSessionId = null
  var currentActx = null
  var pending = []

  /** basename，兼容 Windows \ 与 POSIX / 分隔符。 */
  function basenameOf(path) {
    var i = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'))
    return i === -1 ? path : path.slice(i + 1)
  }

  /** 当前 composer textarea 光标位置；未聚焦返回 -1（追加到末尾）。 */
  function getCaret() {
    var ta = document.querySelector('textarea')
    if (ta && typeof ta.selectionStart === 'number') return ta.selectionStart
    return -1
  }

  /** 在指定字符偏移处插入一个路径引用（label 显示文件名/文件夹名）。 */
  function insertReferenceAt(actx, ref, label, offset, sourceName) {
    var conversation = actx.get('conversation')
    if (conversation === undefined) throw new Error('conversation service unavailable')
    var input = conversation.input.for(actx)
    var state = input.state.getSnapshot()
    var draftLen = state.draft.length
    var pos = offset < 0 || offset > draftLen ? draftLen : offset
    actx.emit('slash/input-insert-reference', {
      reference: {
        source: sourceName || SOURCE_NAME,
        ref: ref,
        label: label,
        clipboardText: ref
      },
      span: { start: pos, end: pos, draftRev: state.draftRev }
    })
  }

  /**
   * 把 clipboard 文本坐标换算为 detect 坐标：DSH composer 的每个引用 chip
   * 在 detect 文本里只占 1 个占位符，而 clipboard 文本里是完整的 clipboardText。
   * 只统计起点早于 clipboardOffset 的 chip。
   */
  function detectOffsetForClipboard(state, clipboardOffset) {
    var occurrences = state.occurrences || []
    var offset = clipboardOffset
    for (var i = 0; i < occurrences.length; i += 1) {
      var occ = occurrences[i]
      if (occ.offset >= clipboardOffset) break
      offset -= Math.max(0, (occ.length || 0) - 1)
    }
    return offset
  }

  /**
   * 自动选区引用（issue #41）：只保留最新一条。
   * 如果输入框里已有上一次自动插入的 chip，就用新选区替换它的 detect 跨度；
   * 否则追加到输入框末尾。手动插入的路径 / 代码引用不受影响。
   */
  function insertAutoSelection(actx, data) {
    var filePath = typeof data.filePath === 'string' ? data.filePath : ''
    if (filePath === '') return
    var conversation = actx.get('conversation')
    if (conversation === undefined) throw new Error('conversation service unavailable')
    var input = conversation.input.for(actx)
    var state = input.state.getSnapshot()
    if (state.phase !== 'plain' && state.phase !== 'claimed') return
    var s = Number(data.startLine) || 1
    var e = Number(data.endLine) || s
    var suffix = s + (e > s ? '-' + e : '')
    var ref = filePath + ':' + suffix
    var label = basenameOf(filePath) + ':' + suffix
    var occurrences = state.occurrences || []
    var prev = null
    for (var i = occurrences.length - 1; i >= 0; i -= 1) {
      if (occurrences[i].source === AUTO_SOURCE_NAME) {
        prev = occurrences[i]
        break
      }
    }
    var span
    if (prev !== null) {
      var start = detectOffsetForClipboard(state, prev.offset)
      span = { start: start, end: start + 1, draftRev: state.draftRev }
    } else {
      var end = detectOffsetForClipboard(state, state.draft.length)
      span = { start: end, end: end, draftRev: state.draftRev }
    }
    actx.emit('slash/input-insert-reference', {
      reference: {
        source: AUTO_SOURCE_NAME,
        ref: ref,
        label: label,
        clipboardText: ref
      },
      span: span
    })
  }

  /**
   * 选区被取消/失焦：删除上一次自动插入的引用 chip（只删除 AUTO_SOURCE_NAME，
   * 手动引用和用户输入的文字不受影响）。如果 chip 后面只剩自动补的一个空格，
   * 一并删掉，避免空输入框残留空格。
   */
  function clearAutoSelection(actx) {
    var conversation = actx.get('conversation')
    if (conversation === undefined) return
    var input = conversation.input.for(actx)
    var state = input.state.getSnapshot()
    var occurrences = state.occurrences || []
    var prev = null
    for (var i = occurrences.length - 1; i >= 0; i -= 1) {
      if (occurrences[i].source === AUTO_SOURCE_NAME) {
        prev = occurrences[i]
        break
      }
    }
    if (prev === null) return
    var start = detectOffsetForClipboard(state, prev.offset)
    var tailIndex = prev.offset + (prev.length || 0)
    var removeTailSpace = state.draft.charAt(tailIndex) === ' ' && tailIndex === state.draft.length - 1
    actx.emit('slash/input-insert-text', {
      text: '',
      span: {
        start: start,
        end: start + 1 + (removeTailSpace ? 1 : 0),
        draftRev: state.draftRev
      }
    })
  }

  async function insertPaths(ctx, paths) {
    if (!currentSessionId) {
      pending = pending.concat(paths)
      return
    }
    var actx = currentActx
    if (!actx || typeof actx.get !== 'function') actx = ctx.sessions.scope(currentSessionId)
    if (!actx) throw new Error('session scope unavailable: ' + currentSessionId)
    var conversation = actx.get('conversation')
    if (conversation === undefined) throw new Error('conversation service unavailable')
    var input = conversation.input.for(actx)
    var refs = []
    for (var i = 0; i < paths.length; i += 1) {
      var item = paths[i]
      if (!item || typeof item.filePath !== 'string' || item.filePath === '') continue
      refs.push({
        source: SOURCE_NAME,
        ref: item.filePath,
        label: basenameOf(item.filePath),
        clipboardText: item.filePath
      })
    }
    if (refs.length === 0) return
    // DSH 的 composer 自带批量引用入口（拖拽多文件走的就是它），但当前 rc 版在
    // 已有 chip 之后用 span 定位会失败。多选时合并成一个引用（发送时展开成多行
    // 路径），既避开多 chip 的定位问题，也让模型一次拿到全部路径。
    var toInsert = refs
    if (refs.length > 1) {
      var joined = refs.map(function (item) { return item.ref }).join('\n')
      toInsert = [{
        source: SOURCE_NAME,
        ref: joined,
        label: refs.length + ' 个路径',
        clipboardText: joined
      }]
    }
    if (typeof input.insertFileReferences === 'function') {
      if (input.insertFileReferences(toInsert)) return
    }
    // 回退：从输入框开头插入（0 偏移在已有 chip 后依然可定位；末尾偏移会失效）。
    insertReferenceAt(actx, toInsert[0].ref, toInsert[0].label, 0)
  }

  function onMessage(event) {
    var data = event.data
    if (!data) return
    if (data.type === 'insert-selection-auto') {
      if (!currentActx && currentSessionId && currentCtx) {
        currentActx = currentCtx.sessions.scope(currentSessionId)
      }
      if (!currentActx) return
      try {
        insertAutoSelection(currentActx, data)
      } catch (error) {
        console.error('[dsh-vscode-path-insert] auto selection insert failed:', error)
      }
      return
    }
    if (data.type === 'clear-auto-selection') {
      if (!currentActx && currentSessionId && currentCtx) {
        currentActx = currentCtx.sessions.scope(currentSessionId)
      }
      if (!currentActx) return
      try {
        clearAutoSelection(currentActx)
      } catch (error) {
        console.error('[dsh-vscode-path-insert] auto selection clear failed:', error)
      }
      return
    }
    if (data.type !== 'insert-paths' || !Array.isArray(data.paths)) return
    console.info('[dsh-path-insert] onMessage', currentSessionId, data.paths.length, !!currentCtx)
    if (data.paths.length === 0) return
    if (!currentSessionId) {
      pending = pending.concat(data.paths)
      return
    }
    try {
      insertPaths(currentCtx, data.paths).catch(function (error) {
        console.error('[dsh-vscode-path-insert] insert failed:', error)
      })
    } catch (error) {
      console.error('[dsh-vscode-path-insert] insert failed:', error)
    }
  }

  var currentCtx = null

  function apply(ctx) {
    currentCtx = ctx
    window.__dshPathInsert = {
      state: function () { return { sessionId: currentSessionId, pending: pending.length } },
      insert: function (paths) { return insertPaths(currentCtx, paths) },
      probe: function () {
        var actx = ctx.sessions.scope(currentSessionId)
        var conversation = actx.get('conversation')
        var input = conversation.input.for(actx)
        var state = input.state.getSnapshot()
        return { phase: state.phase, draft: state.draft, draftRev: state.draftRev }
      }
    }

    // 注册引用源：让 composer 认识 source=dsh-vscode-path-insert 的引用，
    // 并提供序列化 codec（发送时把路径转成文本交给模型）。
    // 另注册自动选区专用 source，便于识别并替换上一次自动插入的 chip。
    var referenceCodec = {
      clipboardText: function (ref) { return ref },
      serialize: async function (ref) { return ref }
    }
    ctx.effect(function () {
      return ctx.inputTriggers.registerSource({
        trigger: '@',
        name: SOURCE_NAME,
        candidates: async function () { return [] },
        onPick: function () { return undefined },
        codec: referenceCodec
      })
    })
    ctx.effect(function () {
      return ctx.inputTriggers.registerSource({
        trigger: '@',
        name: AUTO_SOURCE_NAME,
        candidates: async function () { return [] },
        onPick: function () { return undefined },
        codec: referenceCodec
      })
    })

    // 记录当前会话：消息到达时据此找到 composer 的会话作用域。
    ctx.slots.inject('conversation.input.left', function () {
      return ctx.slots.register(
        {
          name: 'conversation.input.left',
          id: 'dsh-vscode-path-insert',
          order: 1,
          inject: function (sessionId) {
            currentSessionId = sessionId
            currentActx = ctx.sessions.scope(sessionId) ?? currentActx
            if (pending.length > 0) {
              var queued = pending
              pending = []
              insertPaths(ctx, queued).catch(function (error) {
                console.error('[dsh-vscode-path-insert] queued insert failed:', error)
              })
            }
            return {}
          }
        },
        function PathInsertSlot() { return null }
      )
    })

    ctx.effect(function () {
      window.addEventListener('message', onMessage)
      return function () {
        window.removeEventListener('message', onMessage)
        currentSessionId = null
        currentActx = null
        pending = []
      }
    })
  }

  exports.apply = apply
  exports.inject = ['slots', 'inputTriggers', 'sessions']
  return module.exports
} })
