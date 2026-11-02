/**
 * 冒烟：纯逻辑单元校验（配置解析 / 分发器错误路径），不联网、不依赖 cordis。
 */
import assert from 'node:assert/strict'

const settings = await import('../lib/settings.js')
const rpc = await import('../lib/rpc.js')

/* ── 配置解析 ── */

// 合法列表 + 默认值兜底
const parsed = settings.parseServers(JSON.stringify([
  { id: 'a', host: '127.0.0.1', port: 2181 },
  { host: 'zk2', port: '2182' }, // 无 id + 端口字符串 → 自动补全
  { host: 'zk3' }, // 缺端口 → 2181
]))
assert.equal(parsed.error, undefined)
assert.equal(parsed.servers.length, 3)
assert.equal(parsed.servers[0].port, 2181)
assert.equal(parsed.servers[1].port, 2182)
assert.ok(parsed.servers[1].id, '无 id 条目应自动派生 id')
assert.equal(parsed.servers[2].port, 2181)

// 空 / 非法 JSON / 非数组 / 无 host
assert.deepEqual(settings.parseServers('') , { servers: [] })
assert.match(settings.parseServers('{').error, /JSON 解析失败/)
assert.match(settings.parseServers('{}').error, /必须是 JSON 数组/)
assert.match(settings.parseServers('[{"port":1}]').error, /没有可用条目/)

// 高级连接参数与 auth / aclList 解析
const adv = settings.parseServers(JSON.stringify([{
  id: 'x',
  host: 'h',
  port: 1,
  auth: 'digest:user:pass',
  aclList: ['world:anyone:crdwa'],
  enableConnectionAdvanceConfiguration: true,
  connectionConfiguration: { maxRetries: 5, retryIntervalTime: 500, connectionTimeout: 2000, sessionTimeout: 20000 },
}]))
assert.equal(adv.servers[0].auth, 'digest:user:pass')
assert.deepEqual(adv.servers[0].aclList, ['world:anyone:crdwa'])
assert.equal(adv.servers[0].connectionConfiguration.maxRetries, 5)

/* ── 快照读取（volatile ref + 普通值两种形态） ── */
const snap = settings.readZooSettings({
  servers: { get: () => JSON.stringify([{ id: 't1', host: 'a', port: 1 }]) },
  defaultServer: { get: () => 't1' },
})
assert.equal(snap.defaultServer, 't1')
assert.equal(snap.defaultServerConfig.host, 'a')

const plain = settings.readZooSettings({
  servers: JSON.stringify([{ id: 'p1', host: 'b', port: 2 }]),
  defaultServer: '',
})
assert.equal(plain.defaultServer, 'p1', 'defaultServer 为空时回落列表首项')

const bad = settings.readZooSettings({ servers: '{oops', defaultServer: '' })
assert.equal(bad.servers.length, 0)
assert.match(bad.serverError, /JSON 解析失败/)

/* ── resolveServer ── */
const list = {
  servers: [{ id: 's1', host: 'h1', port: 1 }, { id: 's2', host: 'h2', port: 2 }],
  defaultServer: 's1',
  defaultServerConfig: { id: 's1', host: 'h1', port: 1 },
}
assert.equal(settings.resolveServer(list, 's2').host, 'h2')
assert.equal(settings.resolveServer(list, '').host, 'h1', '缺省用默认服务器')
assert.equal(settings.resolveServer(list, null, { host: 'inline', port: 3 }).host, 'inline')
assert.throws(() => settings.resolveServer(list, 'nope'), /不存在/)
assert.throws(() => settings.resolveServer({ servers: [], defaultServer: '' }, undefined), /未配置/)
assert.throws(() => settings.resolveServer({ servers: [], defaultServer: '', serverError: '坏配置' }, undefined), /坏配置/)

/* ── RPC 常量 ── */
assert.equal(rpc.RPC_BASE, '/api/dsh-zookeeper')
assert.equal(rpc.RPC_PREFIX, 'dsh-zookeeper/')
assert.equal(rpc.RPC_ENDPOINTS.length, 11)
assert.ok(rpc.RPC_ENDPOINTS.includes('shell') && rpc.RPC_ENDPOINTS.includes('exec'))
assert.equal(rpc.NODE_MODES.length, 7)
assert.ok(rpc.FOUR_LETTER_COMMANDS.includes('srvr'))

// 客户端探测：可用与否都返回结构化结果（不抛）
const probe = rpc.probeZkClient()
assert.equal(typeof probe.available, 'boolean')
if (!probe.available) assert.equal(typeof probe.reason, 'string')

/* ── 分发器：不联网的错误路径 ── */
const dispatch = rpc.createRpcDispatcher(() => settings.readZooSettings({
  servers: JSON.stringify([{ id: 't1', host: '127.0.0.1', port: 2181 }]),
  defaultServer: 't1',
}))

const version = await dispatch('version', {})
assert.equal(version.ok, true)
assert.equal(version.value.name, 'dsh-zookeeper')
assert.equal(version.value.endpoints.length, 11)

const serversOut = await dispatch('servers', {})
assert.equal(serversOut.ok, true)
assert.equal(serversOut.value.servers.length, 1)

const unknownEndpoint = await dispatch('nope', {})
assert.equal(unknownEndpoint.ok, false)
assert.match(unknownEndpoint.error.message, /未知端点/)
assert.equal(unknownEndpoint.error.code, 'bad-request')
assert.ok('details' in unknownEndpoint.error)

const missingPath = await dispatch('get', {})
assert.equal(missingPath.ok, false)
assert.match(missingPath.error.message, /缺少参数 path/)

const badRoot = await dispatch('list', { path: 'relative' })
assert.equal(badRoot.ok, false)
assert.match(badRoot.error.message, /必须以 \/ 开头/)

const trailingSlash = await dispatch('list', { path: '/app/' })
assert.equal(trailingSlash.ok, false)
assert.match(trailingSlash.error.message, /不能以 \/ 结尾/)

const unknownServer = await dispatch('list', { path: '/', server: 'ghost' })
assert.equal(unknownServer.ok, false)
assert.match(unknownServer.error.message, /不存在/)

const unknownMode = await dispatch('create', { path: '/x', mode: 'nope' })
assert.equal(unknownMode.ok, false)
assert.match(unknownMode.error.message, /未知 node mode/)

const ttlMissing = await dispatch('create', { path: '/x', mode: 'persistent_with_ttl' })
assert.equal(ttlMissing.ok, false)
assert.match(ttlMissing.error.message, /ttl/)

const badSearch = await dispatch('search', { pattern: '[unclosed', match: 'regex' })
assert.equal(badSearch.ok, false)
assert.match(badSearch.error.message, /regex 非法/)

const badMatch = await dispatch('search', { pattern: 'x', match: 'fuzzy' })
assert.equal(badMatch.ok, false)
assert.match(badMatch.error.message, /未知 match 类型/)

const badAclAction = await dispatch('acl', { path: '/x', action: 'frobnicate' })
assert.equal(badAclAction.ok, false)
assert.match(badAclAction.error.message, /未知 acl action/)

const badAclFormat = await dispatch('acl', { path: '/x', action: 'set', acl: ['nocolon'] })
assert.equal(badAclFormat.ok, false)
assert.match(badAclFormat.error.message, /acl 格式/)

const bad4lw = await dispatch('exec', { command: 'not-four-letters' })
assert.equal(bad4lw.ok, false)
assert.match(bad4lw.error.message, /4lw/)

const emptyShell = await dispatch('shell', { command: '   ' })
assert.equal(emptyShell.ok, false)
assert.match(emptyShell.error.message, /shell/)

console.log('check-parse: ok')
