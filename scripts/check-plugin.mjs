/**
 * 宿主半冒烟检查：模拟 cordis 环境加载 lib/index.js，
 * 验证四大导出、工具注册与 RPC 路由注册，以及信封语义（400/200）。
 */
const pluginUrl = new URL('../lib/index.js', import.meta.url)

const failures = []
const check = (label, cond) => {
  console.log(`${cond ? '✔' : '✘'} ${label}`)
  if (!cond) failures.push(label)
}

// ── 加载插件主入口 ──
let plugin
try {
  plugin = await import(pluginUrl.href)
} catch (err) {
  console.error('✘ lib/index.js 加载失败:', err)
  process.exit(1)
}

check('name 导出 = dsh-zookeeper', plugin.name === 'dsh-zookeeper')
check('inject 含 connection + tools', Array.isArray(plugin.inject)
  && plugin.inject.includes('connection') && plugin.inject.includes('tools'))
check('Config schema 存在（schemastery schema 为对象/函数形态）', typeof plugin.Config === 'object' || typeof plugin.Config === 'function')
check('apply 是函数', typeof plugin.apply === 'function')

// ── 模拟宿主环境 ──
const registeredRoutes = []
const registeredTools = []
const disposers = []

const fakeConnection = {
  fetch: {
    register(route) {
      registeredRoutes.push(route)
      const remove = async () => {
        const i = registeredRoutes.indexOf(route)
        if (i >= 0) registeredRoutes.splice(i, 1)
      }
      disposers.push(remove)
      return remove
    },
  },
}

const fakeTools = {
  register(tool) {
    registeredTools.push(tool)
    return () => {
      const i = registeredTools.indexOf(tool)
      if (i >= 0) registeredTools.splice(i, 1)
    }
  },
}

const fakeCtx = {
  logger: (name) => ({
    info: () => {},
    warn: (msg, ...args) => console.log(`  [warn:${name}]`, msg, ...args),
    error: (msg, ...args) => console.log(`  [error:${name}]`, msg, ...args),
  }),
  get: (name) => (name === 'connection' ? fakeConnection : name === 'tools' ? fakeTools : undefined),
  effect: (fn, label) => {
    const dispose = fn()
    disposers.push(() => dispose?.())
    return label
  },
}

// 带两个服务器的测试配置（volatile 引用形式，get() 现读）
const servers = [
  { id: 'test1', host: '127.0.0.1', port: 2181 },
  { id: 'test2', host: 'zk2.internal', port: 2181, alias: 'second' },
]
const config = {
  servers: { get: () => JSON.stringify(servers) },
  defaultServer: { get: () => 'test1' },
}

// ── apply ──
try {
  plugin.apply(fakeCtx, config)
} catch (err) {
  console.error('✘ apply 抛错:', err)
  process.exit(1)
}

const EXPECTED_ENDPOINTS = 11
const EXPECTED_TOOLS = 10

check(`注册了 ${EXPECTED_ENDPOINTS} 条 /api/dsh-zookeeper/* 路由`, registeredRoutes.length === EXPECTED_ENDPOINTS)
check('路由全部在 /api 下', registeredRoutes.every((r) => r.path.startsWith('/api/dsh-zookeeper/')))
check('路由全部 POST + buffered', registeredRoutes.every((r) => r.methods.length === 1 && r.methods[0] === 'POST' && r.requestBody === 'buffered'))
check(`注册了 ${EXPECTED_TOOLS} 个 zookeeper_* 工具`, registeredTools.length === EXPECTED_TOOLS
  && registeredTools.every((t) => typeof t.name === 'string' && t.name.startsWith('zookeeper_')))

// ── 通过 Fetch 路由调用 RPC（绕过 HTTP，直接调 fetch handler） ──
const route = (path) => registeredRoutes.find((r) => r.path === path)
const callRoute = async (path, args) => {
  const r = route(path)
  if (!r) throw new Error(`route ${path} not found`)
  const request = new Request(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'test-1', method: 'x', payload: { args } }),
  })
  const response = await r.fetch(request)
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`)
  const body = await response.json()
  if (body.type !== 'server-response' || body.rpcId !== 'test-1') throw new Error(`bad envelope: ${JSON.stringify(body)}`)
  return body.result
}

// version / servers（无需真实 ZooKeeper）
const version = await callRoute('/api/dsh-zookeeper/version', {})
check('version 返回插件名与端点清单', version.ok
  && version.value?.name === 'dsh-zookeeper'
  && Array.isArray(version.value?.endpoints) && version.value.endpoints.length === EXPECTED_ENDPOINTS
  && typeof version.value?.client?.available === 'boolean')

const serverList = await callRoute('/api/dsh-zookeeper/servers', {})
check('servers 返回 2 台服务器', serverList.ok && serverList.value?.servers?.length === 2)
check('servers.defaultServer = test1', serverList.value?.defaultServer === 'test1')

// 错误路径：未知服务器（业务错误保持 HTTP 200 + ok:false）
const badServer = await callRoute('/api/dsh-zookeeper/list', { path: '/', server: 'nope' })
check('未知服务器 → ok:false + code/message/details', !badServer.ok
  && badServer.error?.code && badServer.error?.message && 'details' in badServer.error)
check('未知服务器错误消息可读', /不存在/.test(badServer.error?.message ?? ''))

// 错误路径：参数校验（不联网）
const noPath = await callRoute('/api/dsh-zookeeper/get', {})
check('缺 path → ok:false + 可读提示', !noPath.ok && /缺少参数/.test(noPath.error?.message ?? ''))

const badMode = await callRoute('/api/dsh-zookeeper/create', { path: '/x', mode: 'weird' })
check('未知 mode → ok:false + 可读提示', !badMode.ok && /未知 node mode/.test(badMode.error?.message ?? ''))

const badRegex = await callRoute('/api/dsh-zookeeper/search', { pattern: '[', match: 'regex' })
check('非法 regex → ok:false + 可读提示', !badRegex.ok && /regex 非法/.test(badRegex.error?.message ?? ''))

const bad4lw = await callRoute('/api/dsh-zookeeper/exec', { command: 'xy' })
check('非 4lw 命令 → ok:false + 可读提示', !bad4lw.ok && /4lw/.test(bad4lw.error?.message ?? ''))

// 工具 execute 烟测
const byName = Object.fromEntries(registeredTools.map((t) => [t.name, t]))
const exec = { signal: undefined }

const serversTool = await byName.zookeeper_servers.execute({}, exec)
check('zookeeper_servers 成功且含 test1', serversTool.ok === true && serversTool.result.includes('test1'))

const listTool = await byName.zookeeper_list.execute({ path: '/', server: 'nope' }, exec)
check('zookeeper_list 错误 → ok:false + 可读消息', listTool.ok === false && /不存在/.test(listTool.result))

const execTool = await byName.zookeeper_execute.execute({ command: 'AB' }, exec)
check('zookeeper_execute 校验失败 → ok:false', execTool.ok === false && /4lw/.test(execTool.result))

const shellTool = await byName.zookeeper_shell.execute({ command: '' }, exec)
check('zookeeper_shell 空命令 → ok:false', shellTool.ok === false && /shell/.test(shellTool.result))

// 信封畸形：HTTP 400
const malformed = route('/api/dsh-zookeeper/version')
const badResp = await malformed.fetch(new Request('http://localhost/api/dsh-zookeeper/version', {
  method: 'POST',
  body: 'not-json',
}))
check('畸形信封 → HTTP 400', badResp.status === 400)

const notRequest = await malformed.fetch(new Request('http://localhost/api/dsh-zookeeper/version', {
  method: 'POST',
  body: JSON.stringify({ type: 'other', rpcId: 1 }),
}))
check('错误 type/rpcId → HTTP 400', notRequest.status === 400)

// ── disposer 幂等 ──
for (const d of disposers) await d()
check('disposer 解除后路由清空', registeredRoutes.length === 0)
check('disposer 解除后工具清空', registeredTools.length === 0)

// ── 结论 ──
if (failures.length > 0) {
  console.error(`\n${failures.length} 项检查失败`)
  process.exit(1)
}
console.log('\n全部检查通过')
