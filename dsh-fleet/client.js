/**
 * Fleet page for the DSH Web UI: pick a connected DSH instance, browse its
 * workspaces (one group per cwd), manage sessions, and send a message into one
 * without leaving this browser tab.
 *
 * Data comes from the host plugin's same-origin /fleet/ui/* bridge; the bridge
 * key is injected into index.html, so the browser never sees the relay token.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-fleet',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PANEL_ID = 'fleet'
    let clientCtx = null

    async function api(path, init, timeoutMs) {
      const headers = { 'x-fleet-ui-key': String(window.__DSH_FLEET_UI_KEY__ || '') }
      if (init && init.body) headers['content-type'] = 'application/json'
      const response = await fetch(path, {
        ...init,
        headers: { ...headers, ...(init && init.headers) },
        signal: AbortSignal.timeout(timeoutMs || 30000),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body?.ok === false) throw new Error(body?.error || `HTTP ${response.status}`)
      return body
    }

    const grey = 'color-mix(in srgb, currentColor 45%, transparent)'
    const line = '1px solid color-mix(in srgb, currentColor 16%, transparent)'
    const soft = 'color-mix(in srgb, currentColor 6%, transparent)'
    const pick = 'color-mix(in srgb, #3b82f6 18%, transparent)'

    const styles = {
      page: { height: '100%', overflow: 'hidden', display: 'flex', flexDirection: 'column', color: 'inherit', padding: '18px 22px', gap: 10, boxSizing: 'border-box' },
      head: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      title: { fontSize: 18, fontWeight: 600, margin: 0 },
      dot: (ok) => ({ width: 8, height: 8, borderRadius: 4, background: ok ? '#22c55e' : '#ef4444', display: 'inline-block', flexShrink: 0 }),
      meta: { color: grey, fontSize: 12, wordBreak: 'break-all' },
      body: { flex: 1, display: 'flex', gap: 12, minHeight: 0 },
      column: { border: line, borderRadius: 12, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden' },
      columnHead: { padding: '10px 12px', fontSize: 12, fontWeight: 600, color: grey, borderBottom: line, display: 'flex', alignItems: 'center', gap: 8 },
      list: { overflowY: 'auto', padding: 6, display: 'flex', flexDirection: 'column', gap: 2 },
      row: { padding: '7px 9px', borderRadius: 8, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 },
      rowSub: { fontSize: 11, color: grey, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      badge: { fontSize: 10, padding: '1px 6px', borderRadius: 999, background: soft, color: grey, flexShrink: 0 },
      groupHead: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 6px 4px', cursor: 'pointer', userSelect: 'none' },
      groupTitle: { fontSize: 12, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      tinyButton: { border: 'none', background: 'transparent', color: grey, cursor: 'pointer', fontSize: 14, lineHeight: '16px', padding: '0 4px', borderRadius: 4 },
      detail: { flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 },
      messages: { flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 },
      msg: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '8px 10px', borderRadius: 10, background: soft, fontSize: 13, lineHeight: 1.5 },
      role: { fontSize: 10, fontWeight: 700, color: grey, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.04em' },
      composer: { borderTop: line, padding: 10, display: 'flex', gap: 8, alignItems: 'flex-end' },
      textarea: { flex: 1, resize: 'none', minHeight: 54, maxHeight: 160, padding: '8px 10px', borderRadius: 8, border: line, background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 13, outline: 'none' },
      button: { padding: '6px 12px', borderRadius: 8, border: line, background: soft, color: 'inherit', cursor: 'pointer', fontSize: 12 },
      buttonPrimary: { padding: '8px 14px', borderRadius: 8, border: 'none', background: '#3b82f6', color: '#fff', cursor: 'pointer', fontSize: 13, fontWeight: 600 },
      error: { color: '#ef4444', fontSize: 12, whiteSpace: 'pre-wrap' },
      empty: { color: grey, fontSize: 12, padding: 16 },
      search: { margin: '6px 8px 0', padding: '6px 8px', borderRadius: 8, border: line, background: 'transparent', color: 'inherit', fontSize: 12, outline: 'none' },
    }

    styles.rail = { ...styles.column, width: 34, flexShrink: 0, alignItems: 'center', paddingTop: 8, gap: 8, cursor: 'pointer' }
    styles.railChevron = { fontSize: 14, color: grey, lineHeight: '16px' }
    styles.railLabel = { writingMode: 'vertical-rl', fontSize: 11, color: grey, letterSpacing: '0.1em', userSelect: 'none' }
    styles.form = { border: line, borderRadius: 12, padding: 12, display: 'flex', flexDirection: 'column', gap: 8, background: soft }
    styles.formRow = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }
    styles.input = { padding: '6px 8px', borderRadius: 8, border: line, background: 'transparent', color: 'inherit', fontSize: 12, outline: 'none', minWidth: 110 }
    styles.keyArea = { ...styles.input, width: '100%', minHeight: 60, boxSizing: 'border-box', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', resize: 'vertical' }
    styles.msgU = { alignSelf: 'flex-end', maxWidth: '85%', background: pick, borderRadius: 12, padding: '8px 10px', fontSize: 13, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }
    styles.msgA = { alignSelf: 'stretch', padding: '2px', fontSize: 13, lineHeight: 1.55 }
    styles.roleA = { fontSize: 10, fontWeight: 700, color: grey, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.04em' }
    styles.para = { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '0 0 6px' }
    styles.pre = { background: soft, border: line, borderRadius: 8, padding: 8, overflowX: 'auto', fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', margin: '6px 0' }
    styles.codeInline = { background: soft, borderRadius: 4, padding: '1px 4px', fontSize: '0.92em', fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace' }
    styles.link = { color: '#3b82f6' }

    function base(p) {
      if (!p) return '(未知工作区)'
      const parts = String(p).split(/[\\/]+/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : String(p)
    }

    function timeAgo(ts) {
      if (!ts) return ''
      const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000))
      if (seconds < 60) return '刚刚'
      if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
      if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
      return `${Math.floor(seconds / 86400)} 天前`
    }

    /** Minimal inline markdown: code, bold, links. */
    function inline(text) {
      const out = []
      const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
      let last = 0
      let match
      while ((match = re.exec(text))) {
        if (match.index > last) out.push(text.slice(last, match.index))
        const token = match[0]
        if (token.startsWith('`')) out.push(h('code', { key: `c${match.index}`, style: styles.codeInline }, token.slice(1, -1)))
        else if (token.startsWith('**')) out.push(h('strong', { key: `b${match.index}` }, token.slice(2, -2)))
        else {
          const link = /\[([^\]]+)\]\(([^)]+)\)/.exec(token)
          out.push(h('a', { key: `a${match.index}`, href: link[2], target: '_blank', rel: 'noreferrer', style: styles.link }, link[1]))
        }
        last = match.index + token.length
      }
      if (last < text.length) out.push(text.slice(last))
      return out
    }

    /** Code fences plus paragraph blocks, close enough to the native chat. */
    function renderMarkdown(text) {
      const nodes = []
      const chunks = String(text).split('```')
      chunks.forEach((chunk, index) => {
        if (index % 2 === 1) {
          const newline = chunk.indexOf('\n')
          const code = newline >= 0 ? chunk.slice(newline + 1) : chunk
          nodes.push(h('pre', { key: `pre${index}`, style: styles.pre }, h('code', null, code.replace(/\n$/, ''))))
          return
        }
        if (!chunk.trim()) return
        chunk.split(/\n{2,}/).forEach((para, j) => {
          if (!para.trim()) return
          nodes.push(h('div', { key: `p${index}-${j}`, style: styles.para }, inline(para)))
        })
      })
      return nodes.length ? nodes : [h('div', { key: 'empty', style: styles.para }, String(text))]
    }

    function FleetIcon({ size = 20, active }) {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 5, r: 2.4, stroke: 'currentColor', strokeWidth: 1.6, opacity: active ? 1 : 0.85 }),
        h('circle', { cx: 5, cy: 18, r: 2.4, stroke: 'currentColor', strokeWidth: 1.6, opacity: active ? 1 : 0.85 }),
        h('circle', { cx: 19, cy: 18, r: 2.4, stroke: 'currentColor', strokeWidth: 1.6, opacity: active ? 1 : 0.85 }),
        h('path', { d: 'M12 7.4 L6 15.6 M12 7.4 L18 15.6 M7.4 18 H16.6', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
      )
    }

    function FleetPage() {
      const [state, setState] = useState(null)
      const [hostId, setHostId] = useState(null)
      const [sessions, setSessions] = useState([])
      const [sessionId, setSessionId] = useState(null)
      const [messages, setMessages] = useState([])
      const [text, setText] = useState('')
      const [search, setSearch] = useState('')
      const [collapsed, setCollapsed] = useState({})
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [leftCollapsed, setLeftCollapsed] = useState(() => {
        try { return localStorage.getItem('dsh-fleet.left') === '1' } catch { return false }
      })
      const [midCollapsed, setMidCollapsed] = useState(() => {
        try { return localStorage.getItem('dsh-fleet.mid') === '1' } catch { return false }
      })
      useEffect(() => {
        try { localStorage.setItem('dsh-fleet.left', leftCollapsed ? '1' : '0') } catch { /* ignore */ }
      }, [leftCollapsed])
      useEffect(() => {
        try { localStorage.setItem('dsh-fleet.mid', midCollapsed ? '1' : '0') } catch { /* ignore */ }
      }, [midCollapsed])
      const scrollRef = useRef(null)
      const sessionRef = useRef(null)
      sessionRef.current = sessionId
      const [adding, setAdding] = useState(false)
      const [nativeView, setNativeView] = useState(false)
      const [openUrl, setOpenUrl] = useState('')
      const [form, setForm] = useState({ host: '', port: '22', user: '', password: '', name: '', restart: true })
      const [provisioning, setProvisioning] = useState(false)
      const [provSteps, setProvSteps] = useState([])
      const [keyPanel, setKeyPanel] = useState(false)
      const [syncing, setSyncing] = useState(false)
      const [syncNote, setSyncNote] = useState('')
      const [keyBusy, setKeyBusy] = useState(false)
      const [keySteps, setKeySteps] = useState([])
      const [keyForm, setKeyForm] = useState({
        host: '',
        port: '22',
        user: 'root',
        mode: 'password',
        password: '',
        keyPath: '',
        publicKey: '',
        name: 'fleet_ed25519',
      })
      const [pending, setPending] = useState(null)
      const [waiting, setWaiting] = useState(false)

      const loadState = useCallback(async () => {
        try {
          setState(await api('/fleet/ui/state'))
        } catch (e) {
          setError(e.message)
        }
      }, [])

      useEffect(() => {
        void loadState()
        const timer = setInterval(() => void loadState(), 5000)
        return () => clearInterval(timer)
      }, [loadState])

      useEffect(() => {
        if (!state || hostId) return
        const hosts = state.hosts || []
        if (hosts.length) setHostId((hosts.find((x) => x.self) || hosts[0]).id)
      }, [state, hostId])

      const loadSessions = useCallback(async (host) => {
        try {
          const r = await api(`/fleet/ui/sessions?host=${encodeURIComponent(host)}`)
          const next = r.sessions || []
          setSessions(next)
          const current = sessionRef.current
          if (current && !next.some((s) => s.sessionId === current)) setSessionId(null)
        } catch (e) {
          setError(e.message)
        }
      }, [])

      useEffect(() => {
        if (!hostId) return
        setSessions([])
        setSessionId(null)
        setMessages([])
        setNativeView(false)
        setOpenUrl('')
        void loadSessions(hostId)
        const timer = setInterval(() => void loadSessions(hostId), 8000)
        return () => clearInterval(timer)
      }, [hostId, loadSessions])

      const loadMessages = useCallback(async (host, session) => {
        try {
          const r = await api(`/fleet/ui/read?host=${encodeURIComponent(host)}&session=${encodeURIComponent(session)}&limit=12`)
          setMessages(r.messages || [])
        } catch (e) {
          setError(e.message)
        }
      }, [])

      useEffect(() => {
        if (!hostId || !sessionId) return
        setMessages([])
        setPending(null)
        setWaiting(false)
        void loadMessages(hostId, sessionId)
        const timer = setInterval(() => void loadMessages(hostId, sessionId), 8000)
        return () => clearInterval(timer)
      }, [hostId, sessionId, loadMessages])

      useEffect(() => {
        const node = scrollRef.current
        if (node) node.scrollTop = node.scrollHeight
      }, [messages])

      const host = useMemo(() => (state?.hosts || []).find((x) => x.id === hostId), [state, hostId])
      const session = useMemo(() => sessions.find((x) => x.sessionId === sessionId), [sessions, sessionId])

      const groups = useMemo(() => {
        const query = search.trim().toLowerCase()
        const map = new Map()
        for (const item of sessions) {
          if (query) {
            const hay = `${item.title || ''} ${item.cwd || ''} ${item.sessionId}`.toLowerCase()
            if (!hay.includes(query)) continue
          }
          const cwd = item.cwd || '(未知工作区)'
          if (!map.has(cwd)) map.set(cwd, [])
          map.get(cwd).push(item)
        }
        return [...map.entries()]
          .map(([cwd, items]) => ({ cwd, items: items.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) }))
          .sort((a, b) => (b.items[0]?.updatedAt || 0) - (a.items[0]?.updatedAt || 0))
      }, [sessions, search])

      const act = async (action, extra) => {
        if (!hostId) return null
        setError('')
        try {
          const result = await api('/fleet/ui/action', {
            method: 'POST',
            body: JSON.stringify({ host: hostId, action, ...(extra || {}) }),
          })
          await loadSessions(hostId)
          return result
        } catch (e) {
          setError(e.message)
          return null
        }
      }

      const rename = async () => {
        if (!session) return
        const title = window.prompt('会话标题', session.title || '')
        if (title && title.trim()) await act('rename', { sessionId: session.sessionId, title: title.trim() })
      }

      const archive = async () => {
        if (!session) return
        if (!window.confirm(`归档会话「${session.title || session.sessionId}」？`)) return
        await act('archive', { sessionId: session.sessionId })
        setSessionId(null)
      }

      const stop = async () => {
        if (!session) return
        if (!window.confirm('停止这个会话当前正在跑的回合？')) return
        await act('stop', { sessionId: session.sessionId })
      }

      const pin = async () => {
        if (!session) return
        if (window.confirm('把这个会话置顶？')) await act('pin', { sessionId: session.sessionId })
      }

      const createSession = async (cwd) => {
        const chosen = window.prompt('新会话的工作目录', cwd || session?.cwd || '')
        if (!chosen || !chosen.trim()) return
        const result = await act('new', { cwd: chosen.trim() })
        if (result?.sessionId) {
          setSessionId(result.sessionId)
          await loadMessages(hostId, result.sessionId)
        }
      }

      const send = async () => {
        if (!hostId || !sessionId || !text.trim() || busy) return
        const outgoing = text.trim()
        const baseline = messages.filter((m) => m.role === 'assistant').pop()?.seq || 0
        setBusy(true)
        setError('')
        setPending(outgoing)
        setWaiting(true)
        setText('')
        try {
          await api('/fleet/ui/send', {
            method: 'POST',
            body: JSON.stringify({ host: hostId, sessionId, text: outgoing }),
          })
          // Poll while the remote turn runs, so the reply shows up like a live chat.
          let done = false
          for (let i = 0; i < 40 && !done; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 1500))
            const r = await api(`/fleet/ui/read?host=${encodeURIComponent(hostId)}&session=${encodeURIComponent(sessionId)}&limit=20`)
            const next = r.messages || []
            setMessages(next)
            const last = next.filter((m) => m.role === 'assistant').pop()
            if (last && last.seq > baseline) done = true
          }
        } catch (e) {
          setError(e.message)
          setText(outgoing)
        } finally {
          setBusy(false)
          setWaiting(false)
          setPending(null)
        }
      }

      const openDsh = async () => {
        if (!host) return
        if (!host.origin) {
          setError('该实例没有上报可访问地址（默认只监听 127.0.0.1，只有它自己那台机器能打开）')
          return
        }
        const loopback = /^(?:https?:\/\/)?(?:127\.|localhost|\[::1\])/i.test(host.origin)
        if (loopback && !host.self) {
          if (!window.confirm('该实例上报的是本机地址，从这台浏览器很可能打不开。仍要尝试？')) return
        }
        const win = window.open('', '_blank')
        try {
          const result = await api('/fleet/ui/open', {
            method: 'POST',
            body: JSON.stringify({ host: host.id }),
          })
          if (win) win.location.href = result.url
          else window.open(result.url, '_blank', 'noopener')
        } catch (e) {
          if (win) win.close()
          setError(e.message)
        }
      }

      const syncToWorkspace = async () => {
        setSyncing(true)
        setSyncNote('')
        setError('')
        try {
          const result = await api('/fleet/ui/sync', { method: 'POST', body: '{}' }, 300000)
          const count = Array.isArray(result.created) ? result.created.length : 0
          setSyncNote(count > 0 ? `已同步 ${count} 个会话到「Fleet 会话」工作区` : '没有需要同步的会话')
          await refresh()
        } catch (e) {
          setError(e.message)
        } finally {
          setSyncing(false)
        }
      }

      const openAsNative = async () => {
        if (!host || !session) return
        setError('')
        try {
          const result = await api('/fleet/ui/proxy', {
            method: 'POST',
            body: JSON.stringify({
              host: host.id,
              sessionId: session.sessionId,
              title: session.title || '',
              cwd: session.cwd || '',
            }),
          }, 60000)
          const workspace = clientCtx?.get('uiWorkspace')
          if (workspace?.openSession) workspace.openSession(result.sessionId)
          else setError('无法打开本地会话：缺少工作区服务')
        } catch (e) {
          setError(e.message)
        }
      }

      const toggleNative = async () => {
        if (!host) return
        if (nativeView) {
          setNativeView(false)
          return
        }
        if (!host.origin) {
          setError('该实例没有上报可访问地址（默认只监听 127.0.0.1），无法内嵌原生界面')
          return
        }
        try {
          const result = await api('/fleet/ui/open', {
            method: 'POST',
            body: JSON.stringify({ host: host.id }),
          })
          setOpenUrl(result.url)
          setNativeView(true)
        } catch (e) {
          setError(e.message)
        }
      }

      const provision = async () => {
        if (!form.host.trim() || !form.user.trim() || !form.password || provisioning) {
          setError('SSH 主机、用户名、密码都是必填')
          return
        }
        setProvisioning(true)
        setProvSteps([])
        setError('')
        try {
          const result = await api(
            '/fleet/ui/provision',
            {
              method: 'POST',
              body: JSON.stringify({
                host: form.host.trim(),
                port: Number(form.port) || 22,
                user: form.user.trim(),
                password: form.password,
                name: form.name.trim(),
                restart: Boolean(form.restart),
              }),
            },
            300000,
          )
          setProvSteps(result.steps || [])
          setForm((current) => ({ ...current, password: '' }))
          await loadState()
        } catch (e) {
          setError(e.message)
        } finally {
          setProvisioning(false)
        }
      }

      const genKey = async () => {
        setKeyBusy(true)
        setKeySteps([])
        setError('')
        try {
          const result = await api('/fleet/ui/keygen', { method: 'POST', body: JSON.stringify({ name: keyForm.name }) }, 60000)
          setKeyForm((current) => ({ ...current, publicKey: result.publicKey, keyPath: result.privatePath }))
          setKeySteps([`已生成私钥：${result.privatePath}`, '公钥已填入下方，可直接安装到服务器'])
        } catch (e) {
          setError(e.message)
        } finally {
          setKeyBusy(false)
        }
      }

      const installKey = async () => {
        if (!keyForm.host.trim() || !keyForm.user.trim() || !keyForm.publicKey.trim()) {
          setError('服务器地址、用户名、公钥都是必填')
          return
        }
        setKeyBusy(true)
        setKeySteps([])
        setError('')
        try {
          const result = await api('/fleet/ui/install-key', {
            method: 'POST',
            body: JSON.stringify({
              host: keyForm.host.trim(),
              port: Number(keyForm.port) || 22,
              user: keyForm.user.trim(),
              mode: keyForm.mode,
              password: keyForm.mode === 'password' ? keyForm.password : '',
              keyPath: keyForm.mode === 'key' ? keyForm.keyPath.trim() : '',
              publicKey: keyForm.publicKey.trim(),
            }),
          }, 90000)
          setKeySteps([
            result.state === 'added' ? `已追加到 ${result.user}@${result.host} 的 authorized_keys` : `公钥已存在，未重复追加`,
            `指纹：${result.fingerprint}`,
          ])
          setKeyForm((current) => ({ ...current, password: '' }))
        } catch (e) {
          setError(e.message)
        } finally {
          setKeyBusy(false)
        }
      }

      return h(
        'div',
        { style: styles.page },
        h(
          'div',
          { style: styles.head },
          h('h2', { style: styles.title }, 'DSH 集群'),
          h('span', { style: styles.dot(Boolean(state?.connected)) }),
          h('span', { style: styles.meta }, state ? (state.connected ? '已连接' : '未连接') : '读取中…'),
          state?.relay ? h('span', { style: styles.meta }, state.relay) : null,
          host ? h('button', { style: styles.button, onClick: () => void openDsh(), title: host.origin || '该实例未上报可访问地址' }, `打开 ${host.name} 的 DSH`) : null,
          host ? h('button', { style: { ...styles.button, ...(nativeView ? { background: pick } : {}) }, onClick: () => void toggleNative(), title: host.origin ? '在同一页内嵌该实例的原生界面' : '该实例未上报可访问地址' }, nativeView ? '内置对话' : '原生界面') : null,
          h('button', { style: { ...styles.button, marginLeft: 'auto' }, onClick: () => { void loadState(); if (hostId) void loadSessions(hostId) } }, '刷新'),
        ),
        state?.lastError ? h('div', { style: styles.error }, state.lastError) : null,
        error ? h('div', { style: styles.error }, error) : null,
        adding
          ? h(
              'div',
              { style: styles.form },
              h(
                'div',
                { style: styles.formRow },
                h('input', { style: { ...styles.input, flex: '1 1 180px' }, placeholder: 'SSH 主机 / IP', value: form.host, onChange: (e) => setForm({ ...form, host: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 70 }, placeholder: '端口', value: form.port, onChange: (e) => setForm({ ...form, port: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 120 }, placeholder: '用户名', value: form.user, onChange: (e) => setForm({ ...form, user: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 140 }, type: 'password', placeholder: '密码（只用一次，不保存）', value: form.password, onChange: (e) => setForm({ ...form, password: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 130 }, placeholder: '备注名（可选）', value: form.name, onChange: (e) => setForm({ ...form, name: e.target.value }) }),
              ),
              h(
                'div',
                { style: styles.formRow },
                h('label', { style: { ...styles.meta, display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
                  h('input', { type: 'checkbox', checked: form.restart, onChange: (e) => setForm({ ...form, restart: e.target.checked }) }),
                  '安装后重启目标 DSH（会中断它当前的会话）'),
                h('button', { style: provisioning ? styles.button : styles.buttonPrimary, disabled: provisioning, onClick: () => void provision() }, provisioning ? '配置中…（可能要几分钟）' : '添加'),
                h('button', { style: styles.button, onClick: () => { setAdding(false); setProvSteps([]) } }, '关闭'),
              ),
              provSteps.length ? h('div', { style: { ...styles.meta, whiteSpace: 'pre-wrap', lineHeight: 1.7 } }, provSteps.join('\n')) : null,
              provisioning ? h('div', { style: styles.meta }, '正在通过 SSH 上传并安装，请保持页面打开…') : null,
            )
          : null,
        keyPanel
          ? h(
              'div',
              { style: styles.form },
              h(
                'div',
                { style: styles.formRow },
                h('input', { style: { ...styles.input, flex: '1 1 160px' }, placeholder: '服务器 IP / 主机', value: keyForm.host, onChange: (e) => setKeyForm({ ...keyForm, host: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 70 }, placeholder: '端口', value: keyForm.port, onChange: (e) => setKeyForm({ ...keyForm, port: e.target.value }) }),
                h('input', { style: { ...styles.input, width: 110 }, placeholder: '用户名', value: keyForm.user, onChange: (e) => setKeyForm({ ...keyForm, user: e.target.value }) }),
                h('select', { style: { ...styles.input, width: 120 }, value: keyForm.mode, onChange: (e) => setKeyForm({ ...keyForm, mode: e.target.value }) },
                  h('option', { value: 'password' }, '密码登录'),
                  h('option', { value: 'key' }, '现有私钥')),
                keyForm.mode === 'password'
                  ? h('input', { style: { ...styles.input, width: 160 }, type: 'password', placeholder: '服务器密码（只用一次）', value: keyForm.password, onChange: (e) => setKeyForm({ ...keyForm, password: e.target.value }) })
                  : h('input', { style: { ...styles.input, flex: '1 1 200px' }, placeholder: '私钥路径', value: keyForm.keyPath, onChange: (e) => setKeyForm({ ...keyForm, keyPath: e.target.value }) }),
              ),
              h(
                'div',
                { style: styles.formRow },
                h('input', { style: { ...styles.input, width: 160 }, placeholder: '新密钥名', value: keyForm.name, onChange: (e) => setKeyForm({ ...keyForm, name: e.target.value }) }),
                h('button', { style: styles.button, disabled: keyBusy, onClick: () => void genKey() }, '生成新密钥'),
                h('button', { style: keyBusy ? styles.button : styles.buttonPrimary, disabled: keyBusy, onClick: () => void installKey() }, keyBusy ? '处理中…' : '安装公钥到服务器'),
                h('button', { style: styles.button, onClick: () => { setKeyPanel(false); setKeySteps([]) } }, '关闭'),
              ),
              h('textarea', { style: styles.keyArea, placeholder: '公钥（ssh-ed25519 …）', value: keyForm.publicKey, onChange: (e) => setKeyForm({ ...keyForm, publicKey: e.target.value }) }),
              keySteps.length ? h('div', { style: { ...styles.meta, whiteSpace: 'pre-wrap', lineHeight: 1.7 } }, keySteps.join('\n')) : null,
              h('div', { style: styles.meta }, '只支持 Linux 服务器；密码/私钥仅用于这一次登录，不保存。'),
            )
          : null,
        h(
          'div',
          { style: styles.body },
          leftCollapsed
            ? h('div', { style: styles.rail, title: '展开实例列', onClick: () => setLeftCollapsed(false) },
                h('span', { style: styles.railChevron }, '›'),
                h('span', { style: styles.railLabel }, '实例'))
            : h(
            'div',
            { style: { ...styles.column, width: 210, flexShrink: 0 } },
            h('div', { style: styles.columnHead },
              `实例（${(state?.hosts || []).length}）`,
              h('button', { style: { ...styles.tinyButton, marginLeft: 'auto' }, title: '通过 SSH 添加实例', onClick: () => setAdding((v) => !v) }, '＋'),
              h('button', { style: styles.tinyButton, title: '给服务器安装 SSH 公钥', onClick: () => setKeyPanel((v) => !v) }, '🔑'),
              h('button', { style: styles.tinyButton, title: '同步远端会话到「Fleet 会话」工作区', disabled: syncing, onClick: () => void syncToWorkspace() }, syncing ? '…' : '⇄'),
              h('button', { style: styles.tinyButton, title: '收起实例列', onClick: () => setLeftCollapsed(true) }, '‹')),
            syncNote ? h('div', { style: { ...styles.meta, padding: '0 10px 6px' } }, syncNote) : null,
            h(
              'div',
              { style: styles.list },
              (state?.hosts || []).length === 0
                ? h('div', { style: styles.empty }, state?.connected ? '暂无其他实例' : '中转未连接')
                : (state?.hosts || []).map((item) =>
                    h(
                      'div',
                      { key: item.id, style: { ...styles.row, ...(item.id === hostId ? { background: pick } : {}) }, onClick: () => setHostId(item.id), title: item.id },
                      h('div', { style: { minWidth: 0 } },
                        h('div', { style: { fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.name),
                        h('div', { style: styles.rowSub }, item.platform || '')),
                      item.self ? h('span', { style: styles.badge }, '本机') : null,
                    ),
                  ),
            ),
          ),
          midCollapsed
            ? h('div', { style: styles.rail, title: '展开工作区列', onClick: () => setMidCollapsed(false) },
                h('span', { style: styles.railChevron }, '›'),
                h('span', { style: styles.railLabel }, '工作区'))
            : h(
            'div',
            { style: { ...styles.column, width: 320, flexShrink: 0 } },
            h('div', { style: styles.columnHead },
              host ? `工作区 · ${host.name}` : '工作区',
              h('button', { style: { ...styles.tinyButton, marginLeft: 'auto' }, title: '收起工作区列', onClick: () => setMidCollapsed(true) }, '‹'),
              h('button', { style: { ...styles.tinyButton }, title: '新建会话', onClick: () => void createSession(host?.cwd) }, '＋')),
            h('input', { style: styles.search, placeholder: '搜索会话 / 路径', value: search, onChange: (e) => setSearch(e.target.value) }),
            h(
              'div',
              { style: styles.list },
              !host
                ? h('div', { style: styles.empty }, '先选一台实例')
                : groups.length === 0
                  ? h('div', { style: styles.empty }, '没有会话')
                  : groups.map((group) =>
                      h(
                        'div',
                        { key: group.cwd },
                        h(
                          'div',
                          { style: styles.groupHead, onClick: () => setCollapsed((prev) => ({ ...prev, [group.cwd]: !prev[group.cwd] })), title: group.cwd },
                          h('span', { style: styles.meta }, collapsed[group.cwd] ? '▸' : '▾'),
                          h('span', { style: styles.groupTitle }, base(group.cwd)),
                          h('span', { style: styles.meta }, `(${group.items.length})`),
                          h('button', { style: { ...styles.tinyButton, marginLeft: 'auto' }, title: `在 ${group.cwd} 新建会话`, onClick: (e) => { e.stopPropagation(); void createSession(group.cwd) } }, '＋'),
                        ),
                        collapsed[group.cwd]
                          ? null
                          : group.items.map((item) =>
                              h(
                                'div',
                                { key: item.sessionId, style: { ...styles.row, ...(item.sessionId === sessionId ? { background: pick } : {}) }, onClick: () => setSessionId(item.sessionId), title: item.sessionId },
                                h('div', { style: { minWidth: 0, flex: 1 } },
                                  h('div', { style: { fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.title || '(未命名会话)'),
                                  h('div', { style: styles.rowSub }, `${item.running ? '● 运行中 · ' : ''}${timeAgo(item.updatedAt)}`)),
                                item.running ? h('span', { style: styles.badge }, '运行') : null,
                              ),
                            ),
                      ),
                    ),
            ),
          ),
          h(
            'div',
            { style: { ...styles.detail, ...styles.column } },
            h('div', { style: styles.columnHead },
              session ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title || session.sessionId) : '选择会话后可直接发消息',
              session
                ? h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 4, flexShrink: 0 } },
                    h('button', { style: styles.button, onClick: () => void openAsNative(), title: '在工作区打开本地代理会话，消息转发到远端' }, '原生打开'),
                    h('button', { style: styles.button, onClick: () => void rename() }, '重命名'),
                    h('button', { style: styles.button, onClick: () => void pin() }, '置顶'),
                    h('button', { style: styles.button, onClick: () => void stop() }, '停止'),
                    h('button', { style: styles.button, onClick: () => void archive() }, '归档'))
                : null),
            session && !nativeView ? h('div', { style: { ...styles.meta, padding: '4px 12px' } }, session.cwd || '') : null,
            nativeView && openUrl
              ? h('iframe', {
                  src: openUrl,
                  title: 'native dsh',
                  style: { flex: 1, width: '100%', border: 0, background: '#fff', minHeight: 0 },
                  allow: 'clipboard-read; clipboard-write',
                })
              : null,
            h(
              'div',
              { style: nativeView ? { display: 'none' } : styles.messages, ref: scrollRef },
              !session
                ? h('div', { style: styles.empty }, '在中间选一个会话')
                : messages.length === 0 && !pending
                  ? h('div', { style: styles.empty }, '暂无消息')
                  : messages.map((m, i) =>
                      m.role === 'assistant'
                        ? h('div', { key: `${m.seq || i}-assistant`, style: styles.msgA },
                            h('div', { style: styles.roleA }, 'assistant'),
                            ...renderMarkdown(m.text))
                        : h('div', { key: `${m.seq || i}-user`, style: styles.msgU }, m.text)),
              pending ? h('div', { style: styles.msgU }, pending) : null,
              waiting ? h('div', { style: { ...styles.meta, marginTop: 2 } }, '等待对方回复…') : null,
            ),
            session && !nativeView
              ? h('div', { style: styles.composer },
                  h('textarea', {
                    style: styles.textarea,
                    value: text,
                    placeholder: '给这个会话发一条消息…（Enter 发送，Shift+Enter 换行）',
                    onChange: (e) => setText(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        void send()
                      }
                    },
                  }),
                  h('button', { style: busy ? styles.button : styles.buttonPrimary, disabled: busy, onClick: () => void send() }, busy ? '发送中…' : '发送'))
              : null,
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        clientCtx = ctx
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => 'Fleet' }, FleetIcon))
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, FleetPage))
      },
    }
  },
})
