/**
 * dsh-zookeeper · 浏览器端 bundle 模块体。
 *
 * 构建契约同 dsh-hdfs/src/client.ts：本文件经 tsc 编译后，由 scripts/wrap-client.mjs
 * 包上闭包工厂外壳（无 ESM 语法，module.exports 返回 { name, inject, apply }）。
 *
 * 功能（对齐 PrettyZoo GUI）：
 * 1. 浏览面板：服务器下拉 + 节点树（懒加载展开）+ 节点详情（stat 表格 + 数据编辑
 *    + JSON/XML 美化）+ 新建/删除/ACL 操作 + 路径搜索；
 * 2. 终端：一行输入自动分派——4 个小写字母走 4lw（srvr/ruok/...），其余走 zkCli
 *   （ls/get/create/set/delete/rmr/getAcl/setAcl/...）；
 * 3. 配置面板（settings 插槽）：servers JSON 文本域 + defaultServer，读写走官方
 *   configForms，退路是插件宿主 RPC；
 * 4. 挂载策略逐级降级：sidebar.footer.action（0.1.7 根作用域）→ settings 插槽 →
 *    浮动启动器兜底。
 *
 * ⚠ RPC 通道固定 /api：宿主端是 connection.fetch.register() 注册的精确路由
 * （0.1.5 起 rpc.handle 对插件失效），只有 /api 前缀才会被路由表命中。
 * ⚠ npm zookeeper 的原生绑定只能活在宿主进程里，浏览器半永远经由 RPC 桥访问 ZK。
 */

const PLUGIN_ID = 'dsh-zookeeper'
const SETTINGS_NS = 'dsh-zookeeper'
const RPC_CHANNEL = '/api'
const RPC_PREFIX = 'dsh-zookeeper/'

declare const module: { exports: unknown }
declare function require(id: string): unknown

const win = window as unknown as { __dshZooMounted?: boolean }
const doc = document

/* ── 工具函数 ─────────────────────────────────────────────────────────── */

type ElProps = { style?: string; [key: string]: unknown }

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: ElProps,
  children?: (Node | string)[],
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag)
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'style') node.setAttribute('style', value as string)
      else if (value !== undefined && value !== null) (node as unknown as Record<string, unknown>)[key] = value
    }
  }
  if (children) {
    for (const c of children) node.append(typeof c === 'string' ? doc.createTextNode(c) : c)
  }
  return node
}

function fmtTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-'
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ms)
  }
}

function joinPath(parent: string, child: string): string {
  return parent === '/' ? `/${child}` : `${parent}/${child}`
}

function pathName(path: string): string {
  if (path === '/') return '/'
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

/** 安全地取一个服务（cordis 4 严格 inject：属性访问会抛，get 不受限制）。 */
function service(ctx: any, name: string): any {
  try {
    if (typeof ctx?.get === 'function') return ctx.get(name)
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** 简单 JSON/XML 美化（对齐 PrettyZoo Formatters 的预览体验）。 */
function prettyData(text: string): { text: string; kind: 'json' | 'xml' | 'text' } {
  const trimmed = text.trim()
  if (!trimmed) return { text, kind: 'text' }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { text: JSON.stringify(JSON.parse(trimmed), null, 2), kind: 'json' }
    } catch {
      /* 不是合法 JSON，按原样返回 */
    }
  }
  if (trimmed.startsWith('<')) {
    // 极简 XML 缩进：按标签换行
    const indented = trimmed
      .replace(/>\s*</g, '>\n<')
      .split('\n')
      .map((line) => line.trim())
      .reduce<{ out: string; depth: number }>(
        (acc, line) => {
          const closing = line.startsWith('</')
          const selfClosing = line.endsWith('/>') || /^<\?[^>]*\?>$/.test(line) || line.startsWith('<!')
          const depth = closing ? Math.max(0, acc.depth - 1) : acc.depth
          return { out: `${acc.out}${'  '.repeat(depth)}${line}\n`, depth: closing || selfClosing ? depth : depth + 1 }
        },
        { out: '', depth: 0 },
      ).out
    return { text: indented.trimEnd(), kind: 'xml' }
  }
  return { text, kind: 'text' }
}

/* ── RPC 通道 ─────────────────────────────────────────────────────────── */

interface RpcResponse {
  ok?: boolean
  value?: unknown
  error?: { code?: string; message?: string; details?: unknown }
}

async function callRpc(conn: any, endpoint: string, args?: Record<string, unknown>): Promise<any> {
  const res = (await conn.rpc.call(RPC_CHANNEL, `${RPC_PREFIX}${endpoint}`, args ? { args } : {})) as RpcResponse
  if (!res || res.ok !== true) {
    throw new Error(res?.error?.message ?? `dsh-zookeeper ${endpoint} rpc error`)
  }
  return res.value
}

/* ── 宿主数据形状（与 src/rpc.ts 输出对齐） ───────────────────────────── */

interface ZooServerInfo {
  id: string
  host: string
  port: number
  alias?: string
  auth?: string
}

interface ServersResult {
  servers: ZooServerInfo[]
  defaultServer: string
  error?: string | null
}

interface ZkNodeRow {
  name: string
  path: string
  czxid?: number | string
  mzxid?: number | string
  ctime?: number | string
  mtime?: number | string
  version?: number
  cversion?: number
  aversion?: number
  ephemeralOwner?: number | string
  dataLength?: number
  numChildren?: number
  pzxid?: number | string
}

interface ListResult {
  path: string
  stat: Record<string, number | string>
  children: ZkNodeRow[]
}

interface GetResult {
  node: ZkNodeRow
  text: string
  base64: string
  truncated: boolean
}

/* ── 配置读写通道 ──────────────────────────────────────────────────────── */

interface SettingsChannel {
  read(): Promise<{ servers?: string; defaultServer?: string }>
  write(patch: Record<string, unknown>): Promise<void>
}

/** 退路通道：宿主 /api/dsh-zookeeper/servers 只读快照（宿主不落盘，写操作不可用）。 */
function rpcSettingsChannel(conn: any): SettingsChannel | undefined {
  if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') return undefined
  return {
    read: async () => {
      const value = (await callRpc(conn, 'servers', {})) as ServersResult
      return {
        servers: JSON.stringify(value.servers ?? [], null, 2),
        defaultServer: value.defaultServer ?? '',
      }
    },
    write: async () => {
      throw new Error('当前 dsh 未提供 settings 表单服务，配置只能在宿主 profile 的 cordis.patch.yml 里改')
    },
  }
}

/** 首选通道：dsh 官方 configForms（设置页同款，volatile 字段落盘 + 热更新）。 */
function configFormsChannel(ctx: any): SettingsChannel | undefined {
  const forms = service(ctx, 'configForms')
  if (!forms || typeof forms.get !== 'function') return undefined

  /** 探测命名空间是否已进入镜像（不缓存：镜像异步拉取，首次探测失败不代表永久不可用）。 */
  function ensure(): boolean {
    try {
      const mirror = typeof forms.describe === 'function' ? forms.describe() : undefined
      if (!mirror || typeof mirror.getSnapshot !== 'function') return false
      return mirror.getSnapshot()?.view?.namespaces?.some((row: any) => row?.ns === SETTINGS_NS) === true
    } catch {
      return false
    }
  }
  if (!ensure()) return undefined

  const form = (): any => forms.get(SETTINGS_NS)
  async function waitReady(): Promise<any> {
    const snap = form().getSnapshot()
    if (snap?.status === 'ready') return snap
    return new Promise((resolve, reject) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        off?.()
        reject(new Error('读取配置超时（宿主配置镜像未就绪）'))
      }, 15000)
      const off = typeof form().subscribe === 'function' ? form().subscribe(check) : undefined
      function check(): void {
        if (done) return
        const s = form().getSnapshot()
        if (s?.status === 'ready') {
          done = true
          clearTimeout(timer)
          off?.()
          resolve(s)
        } else if (s?.status === 'unavailable') {
          done = true
          clearTimeout(timer)
          off?.()
          reject(new Error('配置服务不可用'))
        }
      }
    })
  }

  return {
    read: async () => {
      const snap = await waitReady()
      const value = snap.value ?? {}
      let servers = value.servers
      if (Array.isArray(servers)) servers = JSON.stringify(servers, null, 2)
      return { servers: String(servers ?? '[]'), defaultServer: String(value.defaultServer ?? '') }
    },
    write: async (patch) => {
      const snap = await waitReady()
      const ops: Array<Record<string, unknown>> = []
      for (const [key, value] of Object.entries(patch)) {
        ops.push({ op: 'set', path: [key], value })
      }
      await form().mutate(ops, snap.revision)
    },
  }
}

function createChannel(ctx: any, conn: any): SettingsChannel | undefined {
  return configFormsChannel(ctx) ?? rpcSettingsChannel(conn)
}

/* ── 面板 ─────────────────────────────────────────────────────────────── */

interface PanelHandle {
  root: HTMLElement
  refresh(): void
  setChrome(mode: 'browse' | 'config'): void
}

const NODE_MODE_OPTIONS = [
  'persistent',
  'persistent_sequential',
  'ephemeral',
  'ephemeral_sequential',
  'persistent_with_ttl',
  'persistent_sequential_with_ttl',
  'container',
]

interface TreeNode {
  path: string
  name: string
  expanded: boolean
  loaded: boolean
  loading: boolean
  children: string[]
}

function buildPanel(channel: SettingsChannel | undefined, conn: any): PanelHandle {
  /* 状态 */
  let serverId = ''
  let serverList: ZooServerInfo[] = []
  const nodes = new Map<string, TreeNode>()
  let selectedPath = ''
  let chrome: 'browse' | 'config' = 'browse'
  let treeSeq = 0
  let detailSeq = 0

  const serversSelect = el('select', {
    style: 'max-width:220px;padding:4px 6px;font-size:12px;border:1px solid rgba(127,127,127,.35);' +
      'border-radius:6px;background:var(--bg,#fff);color:inherit;',
  })

  const searchInput = el('input', {
    placeholder: '搜索路径，如 config 或 ^/app/.*db$',
    style: 'width:200px;padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);' +
      'border-radius:6px;background:var(--bg,#fff);color:inherit;',
  }) as HTMLInputElement

  const matchSelect = el('select', {
    style: 'padding:4px 6px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;background:var(--bg,#fff);color:inherit;',
  }) as HTMLSelectElement
  for (const m of ['contains', 'exact', 'prefix', 'glob', 'regex']) {
    matchSelect.append(el('option', { value: m, textContent: m }))
  }

  const treePane = el('div', {
    style: 'flex:0 0 44%;max-width:44%;overflow:auto;border-right:1px solid rgba(127,127,127,.2);padding:4px 0;font-size:12px;',
  })

  const detailPane = el('div', { style: 'flex:1;overflow:auto;padding:8px 10px;font-size:12px;' })

  const statusLine = el('div', {
    style: 'padding:3px 10px;font-size:11px;color:var(--muted,#6a737d);border-top:1px solid rgba(127,127,127,.15);white-space:pre-wrap;max-height:48px;overflow:auto;',
  })

  const terminalOut = el('pre', {
    style: 'margin:0;padding:6px 10px;font-size:11px;line-height:1.45;white-space:pre-wrap;word-break:break-all;' +
      'max-height:160px;overflow:auto;background:rgba(127,127,127,.06);border-top:1px solid rgba(127,127,127,.15);min-height:40px;',
  })

  const terminalInput = el('input', {
    placeholder: '输入命令回车：ls /app · get /app/config · create -e /tmp/x hi · srvr（4lw 自动识别）',
    style: 'flex:1;padding:5px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;' +
      'background:var(--bg,#fff);color:inherit;font-family:inherit;',
  }) as HTMLInputElement

  function setStatus(text: string, isError = false): void {
    statusLine.textContent = text
    statusLine.style.color = isError ? '#d29922' : 'var(--muted,#6a737d)'
  }

  function rpcArgs(extra: Record<string, unknown>): Record<string, unknown> {
    return serverId ? { server: serverId, ...extra } : { ...extra }
  }

  /* ── 服务器下拉 ── */
  async function loadServers(preferred?: string): Promise<void> {
    try {
      const result = (await callRpc(conn, 'servers', {})) as ServersResult
      serverList = result.servers ?? []
      const wanted = preferred || serverId || result.defaultServer || ''
      serversSelect.replaceChildren()
      if (serverList.length === 0) {
        serversSelect.append(el('option', { value: '', textContent: '（未配置服务器）' }))
        setStatus(result.error ? `服务器配置错误：${result.error}` : '未配置服务器，请到「设置 → dsh-zookeeper」添加', true)
        return
      }
      for (const s of serverList) {
        serversSelect.append(
          el('option', { value: s.id, textContent: `${s.alias || s.id} (${s.host}:${s.port})` }),
        )
      }
      serverId = serverList.some((s) => s.id === wanted) ? wanted : (result.defaultServer || serverList[0].id)
      serversSelect.value = serverId
      setStatus(`已连接配置：${serverId}（操作时才建 ZooKeeper 连接）`)
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), true)
    }
  }

  /* ── 树 ── */
  function ensureRoot(): void {
    if (!nodes.has('/')) {
      nodes.set('/', { path: '/', name: '/', expanded: true, loaded: false, loading: false, children: [] })
    }
  }

  async function loadChildren(path: string, silent = false): Promise<void> {
    ensureRoot()
    const node = nodes.get(path)
    if (!node || node.loading) return
    node.loading = true
    const seq = ++treeSeq
    if (!silent) renderTree()
    try {
      const result = (await callRpc(conn, 'list', rpcArgs({ path }))) as ListResult
      if (seq !== treeSeq) return
      node.children = result.children.map((c) => c.path)
      node.loaded = true
      for (const child of result.children) {
        if (!nodes.has(child.path)) {
          nodes.set(child.path, {
            path: child.path,
            name: child.name,
            expanded: false,
            loaded: false,
            loading: false,
            children: [],
          })
        }
      }
      setStatus(`已加载 ${path}（${result.children.length} 个子节点）`)
    } catch (err) {
      if (seq === treeSeq) setStatus(err instanceof Error ? err.message : String(err), true)
    } finally {
      if (seq === treeSeq) {
        node.loading = false
        renderTree()
      }
    }
  }

  function visibleRows(): Array<{ path: string; depth: number }> {
    const rows: Array<{ path: string; depth: number }> = []
    const walk = (path: string, depth: number): void => {
      const node = nodes.get(path)
      if (!node) return
      rows.push({ path, depth })
      if (node.expanded) for (const child of node.children) walk(child, depth + 1)
    }
    walk('/', 0)
    return rows
  }

  function renderTree(): void {
    const rows = visibleRows()
    treePane.replaceChildren()
    if (rows.length === 0) {
      treePane.append(el('div', { style: 'padding:10px;color:var(--muted,#6a737d);', textContent: '（空）' }))
      return
    }
    for (const row of rows) {
      const node = nodes.get(row.path)
      if (!node) continue
      const isRoot = row.path === '/'
      const twisty = el('span', {
        textContent: node.loading ? '…' : node.expanded ? '▾' : node.children.length > 0 || node.loaded ? '▸' : '▸',
        style: 'display:inline-block;width:14px;cursor:pointer;user-select:none;color:var(--muted,#6a737d);',
      })
      twisty.addEventListener('click', (ev) => {
        ev.stopPropagation()
        if (!node.loaded && !node.expanded) {
          node.expanded = true
          void loadChildren(row.path)
        } else {
          node.expanded = !node.expanded
          renderTree()
        }
      })
      const label = el('span', {
        textContent: isRoot ? '/' : node.name,
        style: 'cursor:pointer;' + (selectedPath === row.path ? 'color:#1f6feb;font-weight:600;' : ''),
      })
      label.addEventListener('click', () => void selectPath(row.path))
      const meta = el('span', {
        textContent: node.children.length > 0 ? ` ${node.children.length}` : '',
        style: 'color:var(--muted,#6a737d);font-size:10px;',
      })
      const rowEl = el('div', {
        style: 'display:flex;align-items:center;gap:4px;padding:1px 8px;white-space:nowrap;' +
          (selectedPath === row.path ? 'background:rgba(31,111,235,.14);' : 'hover:background:rgba(127,127,127,.08);') +
          `padding-left:${8 + row.depth * 14}px;`,
      })
      rowEl.addEventListener('mouseenter', () => {
        if (selectedPath !== row.path) rowEl.style.background = 'rgba(127,127,127,.08)'
      })
      rowEl.addEventListener('mouseleave', () => {
        if (selectedPath !== row.path) rowEl.style.background = ''
      })
      rowEl.append(twisty, label, meta)
      treePane.append(rowEl)
    }
  }

  /* ── 详情 ── */
  async function selectPath(path: string): Promise<void> {
    selectedPath = path
    renderTree()
    await loadDetail()
  }

  const statTable = el('table', { style: 'border-collapse:collapse;margin:6px 0;width:100%;' })
  const dataEditor = el('textarea', {
    style: 'width:100%;min-height:150px;box-sizing:border-box;font-size:12px;font-family:ui-monospace,Consolas,monospace;' +
      'border:1px solid rgba(127,127,127,.35);border-radius:6px;background:var(--bg,#fff);color:inherit;padding:6px;resize:vertical;',
  }) as HTMLTextAreaElement
  const detailTitle = el('div', { style: 'font-size:13px;font-weight:600;word-break:break-all;' })

  function renderStat(node: ZkNodeRow): void {
    statTable.replaceChildren()
    const rows: Array<[string, string]> = [
      ['path', node.path],
      ['version', String(node.version ?? '-')],
      ['dataLength', String(node.dataLength ?? '-')],
      ['numChildren', String(node.numChildren ?? '-')],
      ['ephemeralOwner', String(node.ephemeralOwner ?? '0')],
      ['ctime', fmtTime(Number(node.ctime ?? 0))],
      ['mtime', fmtTime(Number(node.mtime ?? 0))],
      ['czxid', String(node.czxid ?? '-')],
      ['pzxid', String(node.pzxid ?? '-')],
      ['aversion', String(node.aversion ?? '-')],
    ]
    for (const [key, value] of rows) {
      const tr = el('tr')
      tr.append(
        el('td', {
          textContent: key,
          style: 'padding:1px 10px 1px 0;color:var(--muted,#6a737d);white-space:nowrap;vertical-align:top;',
        }),
        el('td', { textContent: value, style: 'padding:1px 0;word-break:break-all;' }),
      )
      statTable.append(tr)
    }
  }

  async function loadDetail(): Promise<void> {
    if (!selectedPath) return
    const seq = ++detailSeq
    detailTitle.textContent = selectedPath + ' …'
    try {
      const result = (await callRpc(conn, 'get', rpcArgs({ path: selectedPath }))) as GetResult
      if (seq !== detailSeq) return
      detailTitle.textContent = result.node.path
      renderStat(result.node)
      const pretty = prettyData(result.text)
      dataEditor.value = pretty.text
      dataEditor.dataset.kind = pretty.kind
      setStatus(
        `已读取 ${result.node.path}` +
          (result.truncated ? `（数据超过 ${512}KB，已截断预览；完整数据请用工具或 shell 取回）` : ''),
      )
    } catch (err) {
      if (seq !== detailSeq) return
      detailTitle.textContent = selectedPath
      statTable.replaceChildren()
      setStatus(err instanceof Error ? err.message : String(err), true)
    }
  }

  /* ── 弹窗（新建 / ACL） ── */
  let modalOverlay: HTMLDivElement | null = null

  function openModal(title: string, body: HTMLElement, actions: Array<[string, () => void, boolean]>): void {
    closeModal()
    const box = el('div', {
      style: 'color:var(--fg,#1f2328);position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);' +
        'width:560px;max-width:92vw;max-height:86vh;overflow:auto;padding:16px;background:var(--bg,#fff);' +
        'border:1px solid rgba(127,127,127,.35);border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.3);' +
        'font-size:13px;line-height:1.5;display:flex;flex-direction:column;gap:10px;z-index:2147483647;',
    })
    const overlay = el('div', {
      style: 'position:fixed;inset:0;z-index:2147483646;display:block;background:rgba(0,0,0,.4);',
    }) as HTMLDivElement
    box.append(el('div', { textContent: title, style: 'font-weight:600;font-size:14px;' }), body)
    const row = el('div', { style: 'display:flex;gap:8px;justify-content:flex-end;' })
    for (const [label, onClick, primary] of actions) {
      const btn = el('button', {
        textContent: label,
        style: 'padding:5px 12px;font-size:12px;cursor:pointer;border-radius:6px;border:1px solid rgba(127,127,127,.35);' +
          (primary ? 'background:#1f6feb;color:#fff;border-color:#1f6feb;' : 'background:var(--bg,#fff);color:inherit;'),
      })
      btn.addEventListener('click', onClick)
      row.append(btn)
    }
    box.append(row)
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) closeModal()
    })
    overlay.append(box)
    doc.body.append(overlay)
    modalOverlay = overlay
  }

  function closeModal(): void {
    if (modalOverlay) {
      modalOverlay.remove()
      modalOverlay = null
    }
  }

  function openCreateDialog(parentPath: string): void {
    const pathInput = el('input', {
      value: parentPath === '/' ? '/' : `${parentPath}/`,
      style: 'flex:1;padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;font-family:inherit;',
    }) as HTMLInputElement
    const modeSelect = el('select', {
      style: 'padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;',
    }) as HTMLSelectElement
    for (const m of NODE_MODE_OPTIONS) modeSelect.append(el('option', { value: m, textContent: m }))
    const ttlInput = el('input', {
      placeholder: 'TTL 毫秒（仅 *_with_ttl 模式）',
      style: 'width:180px;padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;',
    }) as HTMLInputElement
    ttlInput.style.display = 'none'
    modeSelect.addEventListener('change', () => {
      ttlInput.style.display = modeSelect.value.includes('ttl') ? '' : 'none'
    })
    const dataInput = el('textarea', {
      placeholder: '初始数据（可空）',
      style: 'width:100%;min-height:90px;box-sizing:border-box;padding:6px;font-size:12px;' +
        'border:1px solid rgba(127,127,127,.35);border-radius:6px;font-family:inherit;',
    }) as HTMLTextAreaElement
    const aclInput = el('input', {
      placeholder: 'ACL 可选，如 world:anyone:crdwa（逗号分隔）',
      style: 'width:100%;padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;',
    }) as HTMLInputElement

    const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' }, [
      el('div', { style: 'display:flex;gap:8px;align-items:center;' }, [
        el('span', { textContent: '路径', style: 'width:36px;color:var(--muted,#6a737d);' }),
        pathInput,
      ]),
      el('div', { style: 'display:flex;gap:8px;align-items:center;' }, [
        el('span', { textContent: '模式', style: 'width:36px;color:var(--muted,#6a737d);' }),
        modeSelect,
        ttlInput,
      ]),
      dataInput,
      aclInput,
    ])

    openModal(
      '新建节点',
      body,
      [
        ['取消', closeModal, false],
        [
          '创建',
          () => {
            const path = pathInput.value.trim()
            if (!path.startsWith('/')) {
              setStatus('路径必须以 / 开头', true)
              return
            }
            const args: Record<string, unknown> = {
              path,
              mode: modeSelect.value,
              data: dataInput.value,
            }
            if (modeSelect.value.includes('ttl')) args.ttl = Number(ttlInput.value)
            const acl = aclInput.value.split(',').map((s) => s.trim()).filter(Boolean)
            if (acl.length) args.acl = acl
            void (async () => {
              try {
                const result = await callRpc(conn, 'create', rpcArgs(args))
                closeModal()
                setStatus(`已创建 ${result.path}`)
                const parent = path.slice(0, path.lastIndexOf('/')) || '/'
                ensureRoot()
                const parentNode = nodes.get(parent)
                if (parentNode) {
                  parentNode.loaded = false
                  if (!parentNode.expanded) parentNode.expanded = true
                  await loadChildren(parent, true)
                }
                await selectPath(String(result.path))
              } catch (err) {
                setStatus(err instanceof Error ? err.message : String(err), true)
              }
            })()
          },
          true,
        ],
      ],
    )
  }

  function openAclDialog(path: string): void {
    const box = el('div', {
      style: 'font-size:12px;white-space:pre-wrap;min-height:80px;font-family:ui-monospace,Consolas,monospace;',
      textContent: '加载中…',
    })
    const aclEdit = el('textarea', {
      placeholder: '每行一条 ACL，如 world:anyone:crdwa',
      style: 'width:100%;min-height:80px;box-sizing:border-box;padding:6px;font-size:12px;' +
        'border:1px solid rgba(127,127,127,.35);border-radius:6px;font-family:inherit;display:none;',
    }) as HTMLTextAreaElement
    const body = el('div', { style: 'display:flex;flex-direction:column;gap:8px;' }, [box, aclEdit])
    let loadedAcl: string[] = []

    void (async () => {
      try {
        const result = await callRpc(conn, 'acl', rpcArgs({ path, action: 'get' }))
        const entries = (result.acl ?? []) as Array<{ text: string }>
        loadedAcl = entries.map((e) => e.text)
        box.textContent = loadedAcl.length ? loadedAcl.join('\n') : '（空 ACL）'
      } catch (err) {
        box.textContent = err instanceof Error ? err.message : String(err)
      }
    })()

    openModal(
      `ACL · ${path}`,
      body,
      [
        ['取消', closeModal, false],
        [
          '编辑',
          () => {
            if (aclEdit.style.display === 'none') {
              aclEdit.style.display = ''
              aclEdit.value = loadedAcl.join('\n')
              box.textContent = '当前 ACL：'
            } else {
              const entries = aclEdit.value.split('\n').map((s) => s.trim()).filter(Boolean)
              void (async () => {
                try {
                  await callRpc(conn, 'acl', rpcArgs({ path, action: 'set', acl: entries }))
                  closeModal()
                  setStatus(`已更新 ${path} 的 ACL（${entries.length} 条）`)
                } catch (err) {
                  setStatus(err instanceof Error ? err.message : String(err), true)
                }
              })()
            }
          },
          true,
        ],
      ],
    )
  }

  /* ── 详情操作 ── */
  async function saveData(): Promise<void> {
    if (!selectedPath) return
    try {
      await callRpc(conn, 'set', rpcArgs({ path: selectedPath, data: dataEditor.value }))
      setStatus(`已保存 ${selectedPath}`)
      await loadDetail()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), true)
    }
  }

  async function deleteNode(): Promise<void> {
    if (!selectedPath || selectedPath === '/') return
    if (!window.confirm(`确定删除 ${selectedPath}？（非空节点请先递归清理）`)) return
    try {
      await callRpc(conn, 'delete', rpcArgs({ path: selectedPath }))
      setStatus(`已删除 ${selectedPath}`)
      nodes.delete(selectedPath)
      const parent = selectedPath.slice(0, selectedPath.lastIndexOf('/')) || '/'
      const parentNode = nodes.get(parent)
      if (parentNode) {
        parentNode.children = parentNode.children.filter((c) => c !== selectedPath)
        parentNode.loaded = false
        void loadChildren(parent, true)
      }
      selectedPath = parent
      renderTree()
      await loadDetail()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/非空|not empty/i.test(message) && window.confirm(`${message}\n\n改为递归删除整棵子树？`)) {
        try {
          await callRpc(conn, 'delete', rpcArgs({ path: selectedPath, recursive: true }))
          setStatus(`已递归删除 ${selectedPath}`)
          nodes.delete(selectedPath)
          const parent = selectedPath.slice(0, selectedPath.lastIndexOf('/')) || '/'
          const parentNode = nodes.get(parent)
          if (parentNode) {
            parentNode.children = parentNode.children.filter((c) => c !== selectedPath)
            parentNode.loaded = false
            void loadChildren(parent, true)
          }
          selectedPath = parent
          renderTree()
          await loadDetail()
        } catch (err2) {
          setStatus(err2 instanceof Error ? err2.message : String(err2), true)
        }
      } else {
        setStatus(message, true)
      }
    }
  }

  /* ── 搜索 ── */
  async function runSearch(): Promise<void> {
    const pattern = searchInput.value.trim()
    if (!pattern) return
    try {
      const result = await callRpc(
        conn,
        'search',
        rpcArgs({ pattern, match: matchSelect.value, limit: 200 }),
      )
      const matches = (result.matches ?? []) as string[]
      treePane.replaceChildren()
      treePane.append(
        el('div', {
          style: 'padding:6px 10px;color:var(--muted,#6a737d);',
          textContent: `搜索结果 ${matches.length} 条（遍历 ${result.visited} 节点${result.truncated ? '，已截断' : ''}）`,
        }),
      )
      for (const matchPath of matches) {
        const row = el('div', {
          textContent: matchPath,
          style: 'padding:2px 10px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
        })
        row.addEventListener('mouseenter', () => (row.style.background = 'rgba(127,127,127,.08)'))
        row.addEventListener('mouseleave', () => (row.style.background = ''))
        row.addEventListener('click', () => {
          void (async () => {
            ensureRoot()
            const root = nodes.get('/')
            if (root && !root.expanded) root.expanded = true
            if (root && !root.loaded) await loadChildren('/', true)
            renderTree()
            await selectPath(matchPath)
          })()
        })
        treePane.append(row)
      }
      setStatus(`匹配 ${matches.length} 条`)
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), true)
    }
  }

  /* ── 终端 ── */
  async function runTerminalLine(): Promise<void> {
    const line = terminalInput.value.trim()
    if (!line) return
    terminalInput.value = ''
    const is4lw = /^[a-z]{4}$/.test(line)
    const endpoint = is4lw ? 'exec' : 'shell'
    terminalOut.append(`[zk] ${line}\n`)
    try {
      const result = await callRpc(conn, endpoint, rpcArgs({ command: line }))
      const output = String(result.output ?? '')
      if (output) terminalOut.append(output.endsWith('\n') ? output : `${output}\n`)
      terminalOut.scrollTop = terminalOut.scrollHeight
    } catch (err) {
      terminalOut.append(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`)
      terminalOut.scrollTop = terminalOut.scrollHeight
      setStatus(err instanceof Error ? err.message : String(err), true)
    }
  }

  /* ── 配置区 ── */
  const configServers = el('textarea', {
    placeholder: '[{"id":"local","host":"127.0.0.1","port":2181,"alias":"local"}]',
    style: 'width:100%;min-height:180px;box-sizing:border-box;padding:8px;font-size:12px;' +
      'border:1px solid rgba(127,127,127,.35);border-radius:6px;font-family:ui-monospace,Consolas,monospace;' +
      'background:var(--bg,#fff);color:inherit;resize:vertical;',
  }) as HTMLTextAreaElement
  const configDefault = el('input', {
    placeholder: '默认服务器 id，留空取列表第一个',
    style: 'flex:1;padding:4px 8px;font-size:12px;border:1px solid rgba(127,127,127,.35);border-radius:6px;',
  }) as HTMLInputElement
  const configStatus = el('div', { style: 'font-size:11px;min-height:16px;' })

  function validateServersJson(): { ok: boolean; message: string } {
    const text = configServers.value.trim()
    if (!text) return { ok: true, message: '（空列表）' }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      return { ok: false, message: `JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (!Array.isArray(parsed)) return { ok: false, message: '必须是 JSON 数组' }
    const bad = (parsed as unknown[]).findIndex(
      (item) => !item || typeof item !== 'object' || typeof (item as any).host !== 'string' || !(item as any).host,
    )
    if (bad >= 0) return { ok: false, message: `第 ${bad + 1} 项缺少 host` }
    return { ok: true, message: `校验通过：${parsed.length} 个服务器` }
  }

  async function loadConfigForm(): Promise<void> {
    if (!channel) {
      configStatus.textContent = '当前 dsh 未提供配置服务'
      configStatus.style.color = '#d29922'
      return
    }
    try {
      const value = await channel.read()
      configServers.value = value.servers ?? '[]'
      configDefault.value = value.defaultServer ?? ''
      const check = validateServersJson()
      configStatus.textContent = check.message
      configStatus.style.color = check.ok ? 'var(--muted,#6a737d)' : '#d29922'
    } catch (err) {
      configStatus.textContent = err instanceof Error ? err.message : String(err)
      configStatus.style.color = '#d29922'
    }
  }

  async function saveConfigForm(): Promise<void> {
    const check = validateServersJson()
    if (!check.ok) {
      configStatus.textContent = check.message
      configStatus.style.color = '#d29922'
      return
    }
    if (!channel) {
      configStatus.textContent = '当前 dsh 未提供配置服务，无法保存'
      configStatus.style.color = '#d29922'
      return
    }
    try {
      await channel.write({ servers: configServers.value, defaultServer: configDefault.value.trim() })
      configStatus.textContent = '已保存（volatile 热更新，无需重启）'
      configStatus.style.color = '#2da44e'
      await loadServers(configDefault.value.trim())
    } catch (err) {
      configStatus.textContent = err instanceof Error ? err.message : String(err)
      configStatus.style.color = '#d29922'
    }
  }

  /* ── 组装 ── */
  const btn = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
    const b = el('button', {
      textContent: label,
      title,
      style: 'padding:4px 10px;font-size:12px;cursor:pointer;border-radius:6px;' +
        'border:1px solid rgba(127,127,127,.35);background:var(--bg,#fff);color:inherit;',
    })
    b.addEventListener('click', onClick)
    return b
  }

  const header = el('div', {
    style: 'display:flex;gap:6px;align-items:center;padding:6px 8px;' +
      'border-bottom:1px solid rgba(127,127,127,.2);flex-wrap:wrap;',
  }, [
    serversSelect,
    btn('刷新', '重新加载根路径与当前节点', () => void refresh()),
    btn('新建', '在当前路径下新建节点', () => void openCreateDialog(selectedPath || '/')),
    btn('保存', '把数据编辑框内容写回当前节点', () => void saveData()),
    btn('删除', '删除当前节点', () => void deleteNode()),
    btn('ACL', '查看/编辑当前节点 ACL', () => selectedPath && openAclDialog(selectedPath)),
    btn('搜索', '按模式搜索节点路径', () => void runSearch()),
    searchInput,
    matchSelect,
  ])

  const main = el('div', { style: 'display:flex;flex:1;min-height:0;' }, [treePane, detailPane])

  const detailActions = el('div', { style: 'display:flex;gap:6px;margin:6px 0;flex-wrap:wrap;' }, [
    btn('美化 JSON', '格式化数据编辑框为 JSON', () => {
      const pretty = prettyData(dataEditor.value)
      dataEditor.value = pretty.text
    }),
    btn('复制路径', '复制当前节点路径', () => {
      if (!selectedPath) return
      void navigator.clipboard?.writeText(selectedPath).then(() => setStatus(`已复制 ${selectedPath}`))
    }),
  ])

  const detailBody = el('div', {}, [detailTitle, statTable, el('div', { textContent: '数据', style: 'margin-top:6px;color:var(--muted,#6a737d);' }), dataEditor, detailActions])
  detailPane.append(detailBody)

  const terminalRow = el('div', {
    style: 'display:flex;gap:6px;padding:6px 8px;align-items:center;border-top:1px solid rgba(127,127,127,.15);',
  }, [terminalInput, btn('执行', '执行终端命令（回车同）', () => void runTerminalLine()), btn('清屏', '清空终端输出', () => terminalOut.replaceChildren())])
  terminalInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void runTerminalLine()
  })

  const browseSection = el('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0;' }, [
    header,
    main,
    terminalOut,
    terminalRow,
    statusLine,
  ])

  const saveBtn = btn('保存配置', '写回插件设置（volatile 热更新）', () => void saveConfigForm())
  saveBtn.style.background = '#1f6feb'
  saveBtn.style.color = '#fff'
  saveBtn.style.borderColor = '#1f6feb'
  const configSection = el('div', {
    style: 'display:none;flex-direction:column;gap:8px;padding:12px;font-size:12px;flex:1;overflow:auto;',
  }, [
    el('div', {
      textContent: 'ZooKeeper 服务器列表（JSON）——id / host / port 必填；可选 alias、auth("digest:user:pass")、aclList、enableConnectionAdvanceConfiguration、connectionConfiguration',
      style: 'color:var(--muted,#6a737d);',
    }),
    configServers,
    el('div', { style: 'display:flex;gap:8px;align-items:center;' }, [
      el('span', { textContent: '默认服务器 id', style: 'white-space:nowrap;color:var(--muted,#6a737d);' }),
      configDefault,
      btn('校验 JSON', '只校验不保存', () => {
        const check = validateServersJson()
        configStatus.textContent = check.message
        configStatus.style.color = check.ok ? 'var(--muted,#6a737d)' : '#d29922'
      }),
      saveBtn,
    ]),
    configStatus,
    btn('重载表单', '重新读取当前配置', () => void loadConfigForm()),
  ])

  const root = el('div', {
    id: `${PLUGIN_ID}-panel`,
    style: 'position:fixed;right:24px;bottom:24px;z-index:2147483600;display:none;flex-direction:column;' +
      'width:min(1080px,94vw);height:min(720px,88vh);background:var(--bg,#fff);color:var(--fg,#1f2328);' +
      'border:1px solid rgba(127,127,127,.35);border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,.35);' +
      'overflow:hidden;font-size:13px;line-height:1.5;font-family:inherit;',
  })
  root.append(browseSection, configSection)

  /* 拖拽（标题栏空白处按住移动） */
  ;(function makeDraggable() {
    let startX = 0
    let startY = 0
    let origX = 0
    let origY = 0
    let dragging = false
    header.style.cursor = 'default'
    header.addEventListener('mousedown', (ev) => {
      const target = ev.target as HTMLElement
      if (target.closest('button, input, select, textarea')) return
      dragging = true
      startX = ev.clientX
      startY = ev.clientY
      const rect = root.getBoundingClientRect()
      origX = rect.left
      origY = rect.top
      ev.preventDefault()
    })
    doc.addEventListener('mousemove', (ev) => {
      if (!dragging) return
      const x = Math.min(Math.max(origX + ev.clientX - startX, 0), window.innerWidth - 120)
      const y = Math.min(Math.max(origY + ev.clientY - startY, 0), window.innerHeight - 60)
      root.style.left = `${x}px`
      root.style.top = `${y}px`
      root.style.right = 'auto'
      root.style.bottom = 'auto'
    })
    doc.addEventListener('mouseup', () => {
      dragging = false
    })
  })()

  serversSelect.addEventListener('change', () => {
    serverId = serversSelect.value
    nodes.clear()
    selectedPath = ''
    ensureRoot()
    renderTree()
    void loadChildren('/')
  })

  function refresh(): void {
    void loadServers(serverId)
    nodes.clear()
    ensureRoot()
    renderTree()
    void loadChildren('/')
    if (selectedPath) void loadDetail()
    if (chrome === 'config') void loadConfigForm()
  }

  ensureRoot()
  renderTree()
  void loadServers()

  return {
    root,
    refresh,
    setChrome(mode) {
      chrome = mode
      if (mode === 'config') {
        browseSection.style.display = 'none'
        configSection.style.display = 'flex'
        void loadConfigForm()
      } else {
        browseSection.style.display = 'flex'
        configSection.style.display = 'none'
        void loadServers(serverId)
        renderTree()
      }
    },
  }
}

/* ── 挂载策略（按优先级逐级降级） ──────────────────────────────────────────
   1. 侧边栏 footer 按钮（`sidebar.footer.action`）——根作用域 list 插槽，
      点击切浮动面板显示；
   2. 设置页插槽（settings.plugins.tab → plugin.item → section）挂配置区；
   3. 浮动启动器兜底。
   ────────────────────────────────────────────────────────────────────── */

const SIDEBAR_FOOTER_SLOT = 'sidebar.footer.action'

function createNavIcon(React: any): any {
  return function NavIcon(props: Record<string, unknown>): any {
    return React.createElement(
      'svg',
      Object.assign(
        { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, 'aria-hidden': true },
        props,
      ),
      React.createElement('path', { d: 'M4 6c0-1.6 3.6-3 8-3s8 1.4 8 3-3.6 3-8 3-8-1.4-8-3z' }),
      React.createElement('path', { d: 'M4 6v6c0 1.6 3.6 3 8 3s8-1.4 8-3V6' }),
      React.createElement('path', { d: 'M4 12v6c0 1.6 3.6 3 8 3s8-1.4 8-3v-6' }),
    )
  }
}

function createSidebarButton(React: any, handle: PanelHandle): any {
  const Icon = createNavIcon(React)
  return function ZooSidebarButton({ wide }: { wide?: boolean }): any {
    const [open, setOpen] = React.useState(false)
    React.useEffect(function () {
      handle.root.style.display = open ? 'flex' : 'none'
      if (open) handle.refresh()
    }, [open])
    return React.createElement(
      'button',
      {
        type: 'button',
        title: 'ZooKeeper 浏览器',
        'data-dsh-zookeeper-sidebar-toggle': 'true',
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => setOpen((v: boolean) => !v),
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: wide === false ? '0' : '8px',
          justifyContent: wide === false ? 'center' : 'flex-start',
          width: '100%',
          boxSizing: 'border-box',
          margin: '2px 0',
          padding: '8px 10px',
          fontSize: '13px',
          cursor: 'pointer',
          border: '1px solid rgba(127,127,127,.25)',
          background: open ? 'rgba(127,127,127,.15)' : 'transparent',
          color: 'inherit',
          borderRadius: '8px',
        },
      },
      React.createElement(Icon, null),
      wide === false ? null : 'ZooKeeper',
    )
  }
}

function tryRegisterSidebarEntry(ctx: any, handle: PanelHandle): boolean {
  const slots = service(ctx, 'slots')
  if (!slots || typeof slots.inject !== 'function') return false
  let React: any
  try {
    React = require('react')
  } catch {
    return false
  }
  if (!React || typeof React.createElement !== 'function') return false
  console.info('[dsh-zookeeper] registering sidebar.footer.action button (root-scope list slot)')
  try {
    ctx.effect(
      () =>
        slots.inject(SIDEBAR_FOOTER_SLOT, () => {
          const Button = createSidebarButton(React, handle)
          return slots.register({ name: SIDEBAR_FOOTER_SLOT, id: PLUGIN_ID, order: 51, label: 'ZooKeeper' }, Button)
        }),
      'dsh-zookeeper: sidebar footer button',
    )
    return true
  } catch (err) {
    console.warn('[dsh-zookeeper] sidebar footer registration failed:', err)
    return false
  }
}

function settingsSlotOptions(React: any): Array<[string, Record<string, unknown>]> {
  const label = (): string => 'ZooKeeper'
  return [
    ['settings.plugins.tab', { id: SETTINGS_NS, order: 21, label }],
    ['settings.plugin.item', { key: SETTINGS_NS, label }],
    ['settings.section', { id: PLUGIN_ID, label, title: 'ZooKeeper 浏览器', icon: createNavIcon(React) }],
  ]
}

function createSettingsComponent(React: any, handle: PanelHandle): any {
  return function ZooSettings() {
    const ref = React.useRef(null)
    React.useEffect(function () {
      const node = ref.current as HTMLElement | null
      if (!node) return
      // 设置页只放配置区（浏览是浮动面板）
      handle.setChrome('config')
      node.appendChild(handle.root)
      handle.root.style.position = 'static'
      handle.root.style.width = '100%'
      handle.root.style.height = 'auto'
      handle.root.style.border = 'none'
      handle.root.style.boxShadow = 'none'
      handle.root.style.borderRadius = '0'
      handle.refresh()
    }, [])
    return React.createElement('div', { ref, 'data-dsh-zookeeper-settings': 'true' })
  }
}

function tryRegisterSettingsSlot(ctx: any, handle: PanelHandle, onSlotted: () => void): boolean {
  let wired = false
  let mounted = false

  const register = (slots: any): void => {
    if (wired || !slots || typeof slots.inject !== 'function') return
    let React: any
    try {
      React = require('react')
    } catch {
      return
    }
    if (!React || typeof React.createElement !== 'function') return
    wired = true

    const Comp = createSettingsComponent(React, handle)
    const options = settingsSlotOptions(React)
    const priority = new Map(options.map(([name], index) => [name, index]))
    const mountedAt = new Set<string>()
    const declared = (name: string): boolean => {
      if (typeof slots.specDynamic !== 'function') return false
      try {
        return Boolean(slots.specDynamic(name))
      } catch {
        return false
      }
    }

    for (const [name, opts] of options) {
      try {
        slots.inject(name, () => {
          for (const [other] of options) {
            if (priority.get(other)! < priority.get(name)! && declared(other)) return
          }
          if (mountedAt.size > 0 && !mountedAt.has(name)) return
          const dispose = slots.register({ name, ...opts }, Comp)
          mountedAt.add(name)
          mounted = true
          onSlotted()
          return () => {
            mountedAt.delete(name)
            if (typeof dispose === 'function') dispose()
          }
        })
      } catch {
        /* 单个插槽注入失败不影响其余候选 */
      }
    }
  }

  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['slots'], (scope: any) => {
        register(scope?.slots)
      })
    }
    register(service(ctx, 'slots'))
  } catch {
    /* 回退到浮动启动器 */
  }
  return mounted
}

/* ── 客户端插件契约 ────────────────────────────────────────────────────── */

function apply(ctx: any): void {
  if (win.__dshZooMounted === true) return
  const conn = service(ctx, 'connection')
  if (!conn || !conn.rpc || typeof conn.rpc.call !== 'function') return
  win.__dshZooMounted = true

  const channel = createChannel(ctx, conn)

  // 浏览面板：浮动显示，由侧边栏 footer 按钮切换；
  // 配置面板：设置页插槽挂载（独立实例，避免互相搬 DOM）。
  let entryCount = 0

  const browseHandle = buildPanel(channel, conn)
  browseHandle.root.id = `${PLUGIN_ID}-browse-panel`
  browseHandle.setChrome('browse')
  browseHandle.root.style.display = 'none'
  doc.body.append(browseHandle.root)

  const closeBtn = el('button', {
    textContent: '✕',
    title: '关闭',
    style: 'position:absolute;top:6px;right:8px;padding:2px 7px;font-size:13px;cursor:pointer;' +
      'border:none;background:transparent;color:inherit;border-radius:6px;',
  })
  closeBtn.addEventListener('click', () => {
    browseHandle.root.style.display = 'none'
  })
  closeBtn.addEventListener('mouseenter', () => (closeBtn.style.background = 'rgba(127,127,127,.15)'))
  closeBtn.addEventListener('mouseleave', () => (closeBtn.style.background = 'transparent'))
  browseHandle.root.append(closeBtn)

  if (tryRegisterSidebarEntry(ctx, browseHandle)) entryCount += 1

  const configHandle = buildPanel(channel, conn)
  if (tryRegisterSettingsSlot(ctx, configHandle, () => {})) entryCount += 1

  // 兜底：插槽都没挂上时，浮动按钮直接控制已挂好的浏览面板
  if (entryCount === 0) {
    const panel = browseHandle.root
    const launcher = el('button', {
      textContent: '🦴 ZooKeeper',
      id: `${PLUGIN_ID}-launcher`,
      style: 'position:fixed;left:16px;bottom:16px;z-index:2147483647;padding:9px 14px;' +
        'font-size:13px;background:#0d7a4f;color:#fff;border:none;border-radius:8px;' +
        'box-shadow:0 2px 8px rgba(0,0,0,.3);margin:0;cursor:pointer;',
    }) as HTMLButtonElement
    launcher.addEventListener('click', () => {
      if (panel.style.display === 'none') {
        panel.style.display = 'flex'
        browseHandle.refresh()
      } else {
        panel.style.display = 'none'
      }
    })
    doc.body.append(launcher)
  }
}

module.exports = { name: PLUGIN_ID, inject: ['connection', 'slots'], apply }
