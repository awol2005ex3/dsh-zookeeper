/**
 * 冒烟：浏览器 bundle 契约。
 *
 * 校验 lib/client.js 是「惰性 CJS 闭包工厂」——不含 ESM 语法，
 * 且形如 window.__ModuleLoader__.load({ id, factory })；再用假 window/document
 * 执行 factory，断言其导出 { name, inject, apply }。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const path = new URL('../lib/client.js', import.meta.url)
const code = readFileSync(path, 'utf8')

assert.ok(code.includes('window.__ModuleLoader__.load('), 'client bundle must call __ModuleLoader__.load')
assert.ok(code.includes('"dsh-zookeeper"') || code.includes("'dsh-zookeeper'"), 'bundle id must be dsh-zookeeper')
// tsc 的 export {} 尾部与任何 import/export 语句都会破坏 classic-script 解析
assert.ok(!/^\s*export\s/m.test(code), 'bundle must not contain ESM export statements')
assert.ok(!/^\s*import\s/m.test(code), 'bundle must not contain ESM import statements')
// 浏览器半不能碰 node:* / 原生模块
assert.ok(!/require\(\s*['"]node:/.test(code), 'bundle must not require node:* builtins')
assert.ok(!/require\(\s*['"]zookeeper['"]/.test(code), 'bundle must not require the native zookeeper client')

// 最小 DOM 桩：能建树（children / listeners / tagName）——配置表单回归要遍历面板、点保存按钮
const noop = () => {}
const fakeElement = () => ({
  style: {},
  dataset: {},
  children: [],
  listeners: {},
  append(...nodes) {
    for (const n of nodes) this.children.push(n)
  },
  appendChild(child) {
    this.children.push(child)
    return child
  },
  remove: noop,
  addEventListener(type, fn) {
    ;(this.listeners[type] ??= []).push(fn)
  },
  removeEventListener: noop,
  setAttribute: noop,
  replaceChildren(...nodes) {
    this.children.length = 0
    for (const n of nodes) this.children.push(n)
  },
  querySelector: () => null,
  querySelectorAll: () => [],
})

let factory = null
const sandbox = {
  window: {
    __ModuleLoader__: {
      load({ id, factory: f }) {
        assert.equal(id, 'dsh-zookeeper')
        factory = f
      },
    },
  },
  document: {
    createElement: (tag) => Object.assign(fakeElement(), { tagName: String(tag).toUpperCase() }),
    createTextNode: () => ({}),
    documentElement: fakeElement(),
    querySelector: () => null,
    body: fakeElement(),
    addEventListener: noop,
    removeEventListener: noop,
  },
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  console,
  setTimeout,
  clearTimeout,
  URL,
  Request,
  Response,
  fetch: noop,
}

const vm = await import('node:vm')
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'lib/client.js' })

assert.equal(typeof factory, 'function', 'factory must be registered')

// 假 React：useEffect 收集起来手动执行（模拟 mount），useRef 回一个已挂载宿主节点
const mountEffects = []
let appendedRoot = null
const refHost = { appendChild: (child) => { appendedRoot = child } }
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useRef: () => ({ current: refHost }),
  useEffect: (fn) => { mountEffects.push(fn) },
}

const exported = factory((id) => {
  // 模块体加载期不允许任何 require；apply 内部只允许 react（slots 组件用）
  if (id === 'react') return fakeReact
  throw new Error(`bundle must not require(${id}) during load`)
})
assert.equal(exported.name, 'dsh-zookeeper')
// vm 上下文里的数组原型与宿主不同，比较前先摊平成普通字符串数组。
assert.deepEqual(Array.from(exported.inject), ['connection', 'slots'])
assert.equal(typeof exported.apply, 'function')

// 没有 connection 时 apply 必须静默退出（宿主端工具照常工作）
assert.doesNotThrow(() => exported.apply({ get: () => undefined }))

/* ── 设置页挂载模拟（防「设置界面空白」回归） ────────────────────────────
   复现链路：apply → slots 注册 settings 插槽 → React 组件 mount →
   useEffect 把面板 root 挂进设置页容器。root 初始 display:none，
   若 mount 后不显式置为 flex，设置页就是整块空白。
   ──────────────────────────────────────────────────────────────────── */

const fakeRpc = {
  call: async (_channel, method) => {
    if (method === 'dsh-zookeeper/servers') {
      return { ok: true, value: { servers: [{ id: 't1', host: '127.0.0.1', port: 2181 }], defaultServer: 't1' } }
    }
    if (method === 'dsh-zookeeper/list') {
      return { ok: true, value: { path: '/', stat: {}, children: [] } }
    }
    return { ok: true, value: {} }
  },
}

const slotComps = []
const fakeSlots = {
  // 框架持有 inject 返回的 dispose（卸载时才调用），这里只触发注册回调
  inject(_name, fn) {
    fn()
  },
  specDynamic: () => false,
  register(opts, Comp) {
    slotComps.push({ name: opts.name, Comp })
    return () => {}
  },
}

/* ── configForms 假服务（复现真实 dsh 的异步镜像时序）─────────────────────
   apply 时 `view.namespaces` 还没填（镜像异步拉取），随后才就绪。
   旧实现在 apply 时把通道定死 → 永久停在只读 RPC 退路 →
   保存必报「当前 dsh 未提供 settings 表单服务」。
   ──────────────────────────────────────────────────────────────────── */
let mirrorReady = false
const formValue = {
  servers: JSON.stringify([{ id: 'from-forms', host: 'zk.example', port: 2181, alias: '表单服务器' }]),
  defaultServer: 'from-forms',
}
const mutations = []
const fakeForms = {
  get(ns) {
    return {
      getSnapshot: () => ({ status: 'ready', revision: 7, value: { ...formValue } }),
      subscribe: () => () => {},
      mutate: async (ops, revision) => {
        mutations.push({ ns, ops, revision })
      },
    }
  },
  describe: () => ({
    getSnapshot: () => ({ view: { namespaces: mirrorReady ? [{ ns: 'dsh-zookeeper' }] : [] } }),
  }),
}

const realCtx = {
  get: (n) =>
    n === 'connection'
      ? { rpc: fakeRpc }
      : n === 'slots'
        ? fakeSlots
        : n === 'configForms'
          ? fakeForms
          : undefined,
  inject: (_names, cb) => cb({ slots: fakeSlots }),
  effect: (fn) => fn(),
}

exported.apply(realCtx)

const settingsEntry = slotComps.find((c) => c.name === 'settings.plugins.tab')
assert.ok(settingsEntry, 'settings.plugins.tab 插槽应被注册')
assert.ok(slotComps.some((c) => c.name === 'sidebar.footer.action'), 'sidebar footer按钮应被注册')

// 模拟 React 挂载设置页组件
const settingsEl = settingsEntry.Comp()
assert.equal(settingsEl.type, 'div', '设置页组件应渲染容器 div')
assert.equal(mountEffects.length, 1, '设置页组件应注册一个 mount effect')
// apply 已在 mirrorReady=false 下完成；此刻模拟宿主配置镜像异步就绪
mirrorReady = true
mountEffects[0]()

assert.ok(appendedRoot, '面板 root 必须挂进设置页容器')
assert.equal(
  appendedRoot.style.display,
  'flex',
  '设置页里的面板必须可见（root 初始 display:none，mount 时须置为 flex），否则设置界面空白',
)
assert.equal(appendedRoot.style.position, 'static', '设置页里的面板应随文档流（position:static）')

// 配置界面必须是 PrettyZoo 风格表单，不许退回 JSON 文本域
assert.ok(code.includes('zookeeper host'), 'config UI should have PrettyZoo-style host field')
assert.ok(code.includes('Connection Config（高级连接参数）'), 'config UI should have advanced connection toggle')
assert.ok(!code.includes('服务器列表（JSON）'), 'config UI must not expose raw JSON editing')

/* ── configForms 惰性重探测回归（防「保存报未提供 settings 表单服务」）──
   apply 时镜像未就绪 → 旧实现在 apply 定死退路通道 → 永远只读 RPC，
   保存必报「当前 dsh 未提供 settings 表单服务」。新实现每次读写现探测。
   ──────────────────────────────────────────────────────────────────── */
const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
function* walkTree(node, parent = null) {
  if (!node || typeof node !== 'object') return
  yield [node, parent]
  for (const child of node.children ?? []) yield* walkTree(child, node)
}
const tree = () => [...walkTree(appendedRoot)]
const texts = () => tree().map(([node]) => node.textContent).filter((t) => typeof t === 'string')

await tick() // 等 loadConfigForm 完成

assert.ok(
  texts().includes('表单服务器'),
  '配置列表应来自 configForms（惰性重探测成功），而不是 apply 期缓存的只读 RPC 退路',
)
assert.ok(
  !texts().some((t) => t.includes('未提供 settings 表单服务')),
  '读取配置不应报「未提供 settings 表单服务」',
)

// 点「保存」（与「连接测试」同排的那个，浏览区也有一个同名「保存」按钮）
const testBtn = tree().find(([node]) => node.textContent === '连接测试')
assert.ok(testBtn, '配置表单应有连接测试按钮')
const saveBtn = testBtn[1].children.find((node) => node.textContent === '保存')
assert.ok(saveBtn, '配置表单应有保存按钮')
for (const fn of saveBtn.listeners.click ?? []) fn({})

await tick()
assert.equal(mutations.length, 1, '保存必须走 configForms.mutate 落盘（否则报「未提供 settings 表单服务」）')
assert.equal(mutations[0].ns, 'dsh-zookeeper', '写入的命名空间应为插件配置命名空间')
assert.equal(mutations[0].ops?.[0]?.op, 'set')
assert.match(String(mutations[0].ops?.[0]?.value ?? ''), /from-forms/, '保存内容应回写服务器列表')

console.log('check-client: ok')
