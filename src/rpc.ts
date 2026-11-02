/**
 * dsh-zookeeper 宿主半 RPC：把浏览器半 / agent 工具的请求桥接到 ZooKeeper。
 *
 * 通道契约（harness 0.1.5+，0.1.7 验证不变）：
 * - 插件 RPC 的唯一正解是 `connection.fetch.register()` 注册 `/api/dsh-zookeeper/<endpoint>`
 *   精确路由（exact 路由优先于 /api prefix，鉴权与体积上限由 Connection 统一施加）。
 * - 浏览器 transport POST `{ type:'client-request', rpcId, method:'dsh-zookeeper/<endpoint>', payload:{args} }`；
 *   本端回 `HTTP 200` + `{ type:'server-response', rpcId, result }`。
 * - result 必须是 `{ ok:true, value }` 或 `{ ok:false, error:{ code, message, details } }`；
 *   code/details 不可省略，浏览器信封校验会拒绝残缺错误。
 * - 业务错误一律 HTTP 200 + 错误分支；错误码用闭合集里的 'bad-request'。
 *
 * ZooKeeper 访问走 npm `zookeeper`（官方 C 客户端绑定，promise API）：
 * 每次操作新建连接、用完即关（无状态），配置每次请求现读（volatile 热改立即生效）。
 */
import { createRequire } from 'node:module'
import * as net from 'node:net'
import type { ConnectionConfig, ZooServer, ZooSettings } from './settings.js'
import { resolveServer } from './settings.js'

/** 宿主 connection.fetch 的最小形状（见 harness connection/src/rpc.ts）。 */
export interface HostConnectionFetch {
  register(route: {
    path: string
    methods: readonly ('GET' | 'HEAD' | 'POST')[]
    requestBody: 'buffered' | 'streaming'
    fetch: (request: Request) => Promise<Response>
  }): () => Promise<void>
}

/** 载体中立的 RPC 结果（浏览器 transport 严格要求 code/details）。 */
export interface RpcResult {
  ok: boolean
  value?: unknown
  error?: { code: string; message: string; details: object }
}

/** 精确 Fetch 路由的 base（必须在 /api 下）。 */
export const RPC_BASE = '/api/dsh-zookeeper'
/** 端点前缀（rpc.call 的 method 字段）。 */
export const RPC_PREFIX = 'dsh-zookeeper/'
/** 暴露为精确路由的端点清单。 */
export const RPC_ENDPOINTS = [
  'version',
  'servers',
  'list',
  'get',
  'create',
  'set',
  'delete',
  'search',
  'acl',
  'exec',
  'shell',
] as const

export type RpcEndpoint = (typeof RPC_ENDPOINTS)[number]

/** 插件版本（与 package.json 保持一致）。 */
export const PLUGIN_VERSION = '0.1.0'

/** 节点创建模式（与 PrettyZoo `NodeMode` 对齐）。 */
export const NODE_MODES = [
  'persistent',
  'persistent_sequential',
  'ephemeral',
  'ephemeral_sequential',
  'persistent_with_ttl',
  'persistent_sequential_with_ttl',
  'container',
] as const
export type NodeMode = (typeof NODE_MODES)[number]

/** 4lw 四字命令（与 ZooKeeper 官方 four letter words 对齐，PrettyZoo 终端可用集）。 */
export const FOUR_LETTER_COMMANDS = [
  'conf', 'cons', 'crst', 'dirs', 'dump', 'envi', 'freq', 'isro',
  'mntr', 'ruok', 'sbst', 'srvr', 'stat', 'wai', 'wchc', 'wchp', 'wchs',
] as const

/** 搜索默认遍历上限（防全树扫描打爆会话）。 */
const SEARCH_MAX_VISITED = 5000
/** 数据回传上限（防超大节点挤爆响应体）。 */
const DATA_PREVIEW_LIMIT = 512 * 1024

// ────────────────────────────────────────────────────────────── ZooKeeper 客户端

/** C 绑定的 stat 对象（long 字段可能以字符串形式回传）。 */
interface ZkStatLike {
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

export interface ZkAcl {
  perms: number
  scheme: string
  auth: string
}

/** promise 版客户端的最小接口（与 node_modules/zookeeper 的 typedeclarations 对齐）。 */
interface ZkClientLike {
  connect(options: object, cb: (err: Error | null, client?: unknown) => void): void
  close(): void
  create(path: string, data: string | Buffer, flags: number, ttl?: number): Promise<string>
  exists(path: string, watch: boolean): Promise<ZkStatLike | null>
  pathExists(path: string, watch: boolean): Promise<boolean>
  get(path: string, watch: boolean): Promise<[ZkStatLike, Buffer | string]>
  get_children(path: string, watch: boolean): Promise<string[]>
  get_children2(path: string, watch: boolean): Promise<[string[], ZkStatLike]>
  set(path: string, data: string | Buffer, version: number): Promise<ZkStatLike>
  delete_(path: string, version: number): Promise<unknown>
  get_acl(path: string): Promise<{ acls?: ZkAcl[] } | ZkAcl[] | unknown>
  set_acl(path: string, version: number, acl: ZkAcl[]): Promise<unknown>
  sync(path: string): Promise<unknown>
  add_auth(scheme: string, auth: string, cb?: (rc: number, err?: string) => void): unknown
}

interface ZkModule {
  new (config: object): ZkClientLike
  constants: Record<string, number>
}

let zkModuleCache: ZkModule | null = null
let zkModuleFailure: string | null = null

/** 探测客户端可用性（version 端点用；不抛）。 */
export function probeZkClient(): { available: boolean; reason?: string; clientVersion?: string } {
  try {
    loadZkModule()
    let clientVersion: string | undefined
    try {
      const req = createRequire(import.meta.url)
      clientVersion = (req('zookeeper/package.json') as { version?: string }).version
    } catch {
      // package.json 不可读不影响功能
    }
    return clientVersion ? { available: true, clientVersion } : { available: true }
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

/** 惰性加载 npm `zookeeper`（原生绑定缺失时缓存失败原因，不炸插件）。 */
function loadZkModule(): ZkModule {
  if (zkModuleCache) return zkModuleCache
  if (zkModuleFailure) throw new Error(`zookeeper 客户端不可用：${zkModuleFailure}`)
  try {
    const req = createRequire(import.meta.url)
    const mod = req('zookeeper') as ZkModule
    if (typeof mod !== 'function') throw new Error('zookeeper 模块导出不是构造器')
    zkModuleCache = mod
    return mod
  } catch (err) {
    zkModuleFailure = err instanceof Error ? err.message : String(err)
    throw new Error(
      `zookeeper 客户端不可用：${zkModuleFailure}（请在插件目录执行 npm install，并确保原生绑定构建完成）`,
    )
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 连接参数：启用高级配置时取自服务器配置，否则用 PrettyZoo 默认值。 */
function connectionOf(server: ZooServer): ConnectionConfig {
  return server.enableConnectionAdvanceConfiguration && server.connectionConfiguration
    ? server.connectionConfiguration
    : { maxRetries: 3, retryIntervalTime: 1000, connectionTimeout: 3000, sessionTimeout: 30000 }
}

function connectOnce(zk: ZkClientLike, address: string, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false
    // C 客户端自身 timeout 之外再兜一层，避免 connect 回调永远不来。
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`连接 ${address} 超时（${timeoutMs}ms）`))
    }, Math.max(timeoutMs, 1000))
    try {
      zk.connect({ connect: address, timeout: timeoutMs }, (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(new Error(`连接 ${address} 失败：${err.message || String(err)}`))
        else resolve()
      })
    } catch (err) {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    }
  })
}

/** add_auth 的双保险包装（promise 版/回调版都可能命中，Promise 状态只会定一次）。 */
function addAuth(zk: ZkClientLike, auth: string): Promise<void> {
  const sep = auth.indexOf(':')
  if (sep <= 0) throw new Error(`server.auth 格式应为 scheme:auth（如 digest:user:password），实际: ${auth}`)
  const scheme = auth.slice(0, sep)
  const credential = auth.slice(sep + 1)
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => (err ? reject(err) : resolve())
    try {
      const ret = zk.add_auth(scheme, credential, (rc, errMsg) => {
        if (rc !== 0) done(new Error(`addauth 失败（rc=${rc}）：${errMsg || 'unknown'}`))
        else done()
      })
      if (ret && typeof (ret as Promise<unknown>).then === 'function') {
        ;(ret as Promise<unknown>).then(() => done(), (err: unknown) => done(err instanceof Error ? err : new Error(String(err))))
      }
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 建连（含 PrettyZoo ConnectionConfiguration 语义的重试），成功即返回已连接客户端。 */
async function openZk(server: ZooServer): Promise<ZkClientLike> {
  const mod = loadZkModule()
  const conn = connectionOf(server)
  const address = `${server.host}:${server.port}`
  const connectTimeout = Math.min(Math.max(conn.connectionTimeout || 3000, 1000), 60000)
  const constants = mod.constants ?? {}
  const config = {
    connect: address,
    timeout: connectTimeout,
    debug_level: constants.ZOO_LOG_LEVEL_ERROR ?? 1,
    host_order_deterministic: false,
    data_as_buffer: true,
  }
  let lastError: unknown
  for (let attempt = 0; attempt <= Math.max(0, conn.maxRetries); attempt += 1) {
    if (attempt > 0) await sleep(Math.min(Math.max(conn.retryIntervalTime || 1000, 0), 30000))
    const zk = new mod(config)
    try {
      await connectOnce(zk, address, connectTimeout)
      if (server.auth) await addAuth(zk, server.auth)
      return zk
    } catch (err) {
      lastError = err
      try {
        zk.close()
      } catch {
        // 关闭失败不影响重试
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** 无状态执行：新建连接 → fn → 关闭（与 PrettyZoo 一次操作一个连接的语义一致）。 */
async function runZk<T>(server: ZooServer, fn: (zk: ZkClientLike) => Promise<T>): Promise<T> {
  const zk = await openZk(server)
  try {
    return await fn(zk)
  } finally {
    try {
      zk.close()
    } catch {
      // 已断开的连接关闭失败无害
    }
  }
}

// ────────────────────────────────────────────────────────────── 参数与路径工具

type Args = Record<string, unknown>

function str(args: Args, key: string, fallback = ''): string {
  const v = args[key]
  return typeof v === 'string' ? v : fallback
}

function optStr(args: Args, key: string): string | undefined {
  const v = str(args, key).trim()
  return v ? v : undefined
}

function num(args: Args, key: string, fallback: number): number {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function optNum(args: Args, key: string): number | undefined {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function bool(args: Args, key: string, fallback = false): boolean {
  const v = args[key]
  return typeof v === 'boolean' ? v : fallback
}

function strArray(args: Args, key: string): string[] {
  const v = args[key]
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** ZK 路径必须以 / 开头（给出可读错误而不是底层 -8）。 */
function requirePath(args: Args, key = 'path'): string {
  const path = str(args, key).trim()
  if (!path) throw new Error(`缺少参数 ${key}`)
  if (!path.startsWith('/')) throw new Error(`${key} 必须以 / 开头，实际: ${path}`)
  if (path.length > 1 && path.endsWith('/')) throw new Error(`${key} 不能以 / 结尾，实际: ${path}`)
  return path
}

function joinPath(parent: string, child: string): string {
  return parent === '/' ? `/${child}` : `${parent}/${child}`
}

/** 定位本次操作的服务器（server id → 内联 host:port → 默认服务器）。 */
function pickServer(settings: ZooSettings & { serverError?: string }, args: Args): ZooServer {
  const inline =
    typeof args.host === 'string' && args.host.trim()
      ? { host: args.host.trim(), port: optNum(args, 'port') }
      : undefined
  return resolveServer(settings, optStr(args, 'server'), inline)
}

// ────────────────────────────────────────────────────────────── stat / 节点形状

/** stat 平铺（字段名与 PrettyZoo `ZkNode` 对齐）。 */
function flatStat(stat: ZkStatLike | null | undefined): Record<string, number | string> {
  const out: Record<string, number | string> = {}
  if (!stat) return out
  const keys = ['czxid', 'mzxid', 'ctime', 'mtime', 'version', 'cversion', 'aversion', 'ephemeralOwner', 'dataLength', 'numChildren', 'pzxid'] as const
  for (const key of keys) {
    const v = stat[key]
    if (v !== undefined && v !== null) out[key] = v
  }
  return out
}

function makeNode(name: string, path: string, stat: ZkStatLike | null | undefined): Record<string, unknown> {
  return { name, path, ...flatStat(stat) }
}

/** 便捷的 join-path stat 列表（list 端点用，逐子节点取 stat，限并发）。 */
async function childNodes(zk: ZkClientLike, path: string, children: string[]): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  const CONCURRENCY = 16
  for (let i = 0; i < children.length; i += CONCURRENCY) {
    const slice = children.slice(i, i + CONCURRENCY)
    const stats = await Promise.all(slice.map((name) => zk.exists(joinPath(path, name), false).catch(() => null)))
    slice.forEach((name, idx) => out.push(makeNode(name, joinPath(path, name), stats[idx])))
  }
  return out
}

// ────────────────────────────────────────────────────────────── 数据 / ACL 编解码

interface DecodedData {
  text: string
  base64: string
  truncated: boolean
  previewLimit: number
}

function decodeData(data: Buffer | string | null | undefined): DecodedData {
  if (data === null || data === undefined) return { text: '', base64: '', truncated: false, previewLimit: DATA_PREVIEW_LIMIT }
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  const truncated = buf.length > DATA_PREVIEW_LIMIT
  const view = truncated ? buf.subarray(0, DATA_PREVIEW_LIMIT) : buf
  return {
    text: view.toString('utf8'),
    base64: view.toString('base64'),
    truncated,
    previewLimit: DATA_PREVIEW_LIMIT,
  }
}

/** `cdrwa` 权限串 → 位掩码（c=create 4, d=delete 8, r=read 1, w=write 2, a=admin 16）。 */
function permsToBits(perm: string): number {
  if (!/^[rcdwa]+$/i.test(perm)) throw new Error(`非法权限串: ${perm}（可用字母 c r d w a）`)
  let bits = 0
  for (const ch of perm.toLowerCase()) {
    if (ch === 'r') bits |= 1
    else if (ch === 'w') bits |= 2
    else if (ch === 'c') bits |= 4
    else if (ch === 'd') bits |= 8
    else if (ch === 'a') bits |= 16
  }
  return bits
}

function bitsToPerms(bits: number): string {
  let out = ''
  if (bits & 1) out += 'r'
  if (bits & 2) out += 'w'
  if (bits & 4) out += 'c'
  if (bits & 8) out += 'd'
  if (bits & 16) out += 'a'
  return out
}

/**
 * 解析 ACL 字符串：`scheme:auth:perms`（如 `world:anyone:crdwa`）或 `scheme:auth`（perms=全部）。
 * 与 PrettyZoo 配置里的 aclList 写法一致。
 */
function parseAclList(entries: string[]): ZkAcl[] {
  if (entries.length === 0) throw new Error('acl 不能为空')
  return entries.map((entry) => {
    const parts = entry.split(':')
    if (parts.length < 2) throw new Error(`acl 格式应为 scheme:auth[:perms]，实际: ${entry}`)
    const scheme = parts[0]
    if (!scheme) throw new Error(`acl 缺少 scheme: ${entry}`)
    if (parts.length === 2) return { perms: 31, scheme, auth: parts[1] }
    const auth = parts.slice(1, -1).join(':')
    return { perms: permsToBits(parts[parts.length - 1]), scheme, auth }
  })
}

function aclOutput(acls: ZkAcl[]): Array<Record<string, unknown>> {
  return acls.map((acl) => ({
    perms: acl.perms,
    perm: bitsToPerms(acl.perms),
    scheme: acl.scheme,
    auth: acl.auth,
    text: `${acl.scheme}:${acl.auth}:${bitsToPerms(acl.perms)}`,
  }))
}

function readAcls(raw: unknown): ZkAcl[] {
  if (Array.isArray(raw)) return raw.filter((x): x is ZkAcl => !!x && typeof x === 'object')
  const holder = raw as { acls?: unknown } | null
  if (holder && Array.isArray(holder.acls)) return holder.acls.filter((x): x is ZkAcl => !!x && typeof x === 'object')
  return []
}

// ────────────────────────────────────────────────────────────── 节点操作（ZK 会话内）

function modeFlags(mode: NodeMode, constants: Record<string, number>): number {
  // 优先取客户端常量，缺失时退回 ZooKeeper C 头文件的标准位值。
  const fallback: Record<NodeMode, number> = {
    persistent: 0,
    persistent_sequential: 2,
    ephemeral: 1,
    ephemeral_sequential: 3,
    container: 4,
    persistent_with_ttl: 8,
    persistent_sequential_with_ttl: 16,
  }
  const names: Record<NodeMode, string> = {
    persistent: 'ZOO_PERSISTENT',
    persistent_sequential: 'ZOO_PERSISTENT_SEQUENTIAL',
    ephemeral: 'ZOO_EPHEMERAL',
    ephemeral_sequential: 'ZOO_EPHEMERAL_SEQUENTIAL',
    container: 'ZOO_CONTAINER',
    persistent_with_ttl: 'ZOO_PERSISTENT_WITH_TTL',
    persistent_sequential_with_ttl: 'ZOO_PERSISTENT_SEQUENTIAL_WITH_TTL',
  }
  const value = constants[names[mode]]
  return typeof value === 'number' ? value : fallback[mode]
}

function parseNodeMode(raw: unknown): NodeMode {
  const mode = typeof raw === 'string' && raw ? raw : 'persistent'
  if (!(NODE_MODES as readonly string[]).includes(mode)) {
    throw new Error(`未知 node mode "${mode}"，可用: ${NODE_MODES.join(', ')}`)
  }
  return mode as NodeMode
}

async function zkList(zk: ZkClientLike, path: string): Promise<Record<string, unknown>> {
  const [children, stat] = await zk.get_children2(path, false)
  return { path, stat: flatStat(stat), children: await childNodes(zk, path, children) }
}

async function zkGet(zk: ZkClientLike, path: string): Promise<Record<string, unknown>> {
  const [stat, data] = await zk.get(path, false)
  const decoded = decodeData(data)
  return { node: makeNode(pathName(path), path, stat), ...decoded }
}

async function zkCreate(
  zk: ZkClientLike,
  input: { path: string; mode: NodeMode; data: string; ttl?: number; acl?: string[]; constants: Record<string, number> },
): Promise<Record<string, unknown>> {
  const flags = modeFlags(input.mode, input.constants)
  const usesTtl = input.mode === 'persistent_with_ttl' || input.mode === 'persistent_sequential_with_ttl'
  if (usesTtl) {
    if (!input.ttl || input.ttl <= 0) throw new Error(`mode ${input.mode} 需要正整数 ttl（毫秒）`)
    const created = await zk.create(input.path, input.data, flags, input.ttl)
    return { path: created, mode: input.mode, ttl: input.ttl }
  }
  const acl = input.acl && input.acl.length ? parseAclList(input.acl) : null
  if (acl) {
    // 客户端 create 没有 ACL 形参：先建节点再补 set_acl（节点存在即可设）。
    const created = await zk.create(input.path, input.data, flags)
    try {
      await zk.set_acl(created, -1, acl)
    } catch (err) {
      try {
        await zk.delete_(created, -1)
      } catch {
        // 回滚失败不掩盖原始错误
      }
      throw err
    }
    return { path: created, mode: input.mode, acl }
  }
  const created = await zk.create(input.path, input.data, flags)
  return { path: created, mode: input.mode }
}

async function zkSet(zk: ZkClientLike, path: string, data: string, version?: number): Promise<Record<string, unknown>> {
  const stat = await zk.set(path, data, typeof version === 'number' ? version : -1)
  return { node: makeNode(pathName(path), path, stat), data }
}

async function zkDelete(
  zk: ZkClientLike,
  path: string,
  version?: number,
  recursive = false,
): Promise<{ path: string; deleted: string[] }> {
  const deleted: string[] = []
  if (recursive) {
    const children = await zk.get_children(path, false).catch((err: unknown) => {
      if (isNoNode(err)) return [] as string[]
      throw err
    })
    for (const child of children) {
      const result = await zkDelete(zk, joinPath(path, child), undefined, true)
      deleted.push(...result.deleted)
    }
  }
  try {
    await zk.delete_(path, typeof version === 'number' ? version : -1)
  } catch (err) {
    if (isNotEmpty(err)) {
      throw new Error(`节点非空: ${path}（可用 recursive:true 递归删除）`)
    }
    if (isNoNode(err) && recursive) {
      // 并发/重复删除时子节点可能已消失，保持幂等
      return { path, deleted }
    }
    throw err
  }
  deleted.push(path)
  return { path, deleted }
}

async function zkSearch(
  zk: ZkClientLike,
  input: { root: string; matches: (path: string) => boolean; limit: number },
): Promise<Record<string, unknown>> {
  const queue: string[] = [input.root]
  const found: string[] = []
  let visited = 0
  let truncated = false
  while (queue.length > 0) {
    if (visited >= SEARCH_MAX_VISITED || found.length >= input.limit) {
      truncated = true
      break
    }
    const path = queue.shift() as string
    visited += 1
    if (path !== input.root && input.matches(path)) found.push(path)
    const children = await zk.get_children(path, false).catch((err: unknown) => {
      if (isNoNode(err)) return [] as string[]
      throw err
    })
    for (const child of children) queue.push(joinPath(path, child))
  }
  return { root: input.root, matches: found, visited, truncated, maxVisited: SEARCH_MAX_VISITED }
}

async function zkAclGet(zk: ZkClientLike, path: string): Promise<Record<string, unknown>> {
  const raw = await zk.get_acl(path)
  return { path, acl: aclOutput(readAcls(raw)) }
}

async function zkAclSet(zk: ZkClientLike, path: string, acl: string[], version?: number): Promise<Record<string, unknown>> {
  const parsed = parseAclList(acl)
  await zk.set_acl(path, typeof version === 'number' ? version : -1, parsed)
  return { path, acl: aclOutput(parsed) }
}

function pathName(path: string): string {
  if (path === '/') return '/'
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function isNoNode(err: unknown): boolean {
  const text = errText(err)
  return /-101\b/.test(text) || /No such node/i.test(text) || /no node/i.test(text) || /NONODE/i.test(text)
}

function isNotEmpty(err: unknown): boolean {
  const text = errText(err)
  return /-111\b/.test(text) || /not empty/i.test(text) || /NOTEMPTY/i.test(text)
}

function isNodeExists(err: unknown): boolean {
  const text = errText(err)
  return /-110\b/.test(text) || /already exists/i.test(text) || /NODEEXISTS/i.test(text)
}

// ────────────────────────────────────────────────────────────── 4lw 与 zkCli shell

function runFourLetter(server: ZooServer, command: string, timeoutMs = 5000): Promise<string> {
  const word = command.trim().toLowerCase()
  if (!/^[a-z]{4}$/.test(word)) {
    throw new Error(`4lw 命令必须是 4 个小写字母，实际: "${command}"（如 srvr / ruok / mntr / conf / stat / envi / cons）`)
  }
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const done = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const socket = net.createConnection({ host: server.host, port: server.port })
    const timer = setTimeout(() => done(new Error(`4lw ${word} @ ${server.host}:${server.port} 超时（${timeoutMs}ms）`)), timeoutMs)
    socket.on('connect', () => socket.write(`${word}\n`))
    socket.on('data', (chunk) => chunks.push(chunk))
    socket.on('end', () => done())
    socket.on('close', () => done())
    socket.on('error', (err) => done(new Error(`4lw 连接 ${server.host}:${server.port} 失败：${err.message}`)))
  })
}

/** zkCli 风格的行分词（支持双引号包裹的参数）。 */
function tokenize(line: string): string[] {
  const tokens: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3])
  }
  return tokens
}

function statText(stat: Record<string, number | string>): string {
  return Object.entries(stat)
    .map(([k, v]) => `${k} = ${v}`)
    .join('\n')
}

/**
 * zkCli 行命令（PrettyZoo 终端的移植子集）。
 * 与 `ZooKeeperMain.commandMap` 的常用命令对齐。
 */
async function runShellLine(zk: ZkClientLike, line: string, constants: Record<string, number>): Promise<string> {
  const tokens = tokenize(line.trim())
  if (tokens.length === 0) return ''
  const [cmd, ...rest] = tokens

  switch (cmd) {
    case 'help':
    case '?':
      return [
        'ZooKeeper shell（PrettyZoo 终端移植子集）:',
        '  ls <path>                 列出子节点',
        '  get <path>                读取节点数据',
        '  stat <path>               查看节点 stat',
        '  create [-s] [-e] [-t ttl] <path> <data> [acl]   创建节点',
        '  set <path> <data> [version]                      写入数据',
        '  delete <path> [version]                          删除节点',
        '  rmr <path>                                       递归删除',
        '  getAcl <path> / setAcl <path> <acl[,acl...]>     查看/设置 ACL',
        '  sync <path>                                      同步节点',
        '  history / version / quit                         历史/版本/退出',
      ].join('\n')
    case 'quit':
    case 'exit':
      return 'bye'
    case 'version':
      return `dsh-zookeeper ${PLUGIN_VERSION}`
    case 'ls':
    case 'ls2': {
      const path = requireShellPath(rest, cmd)
      const result = await zkList(zk, path)
      const children = (result.children as Array<{ path: string }>).map((c) => c.path)
      if (cmd === 'ls') return JSON.stringify(children)
      return `${JSON.stringify(children)}\n${statText(result.stat as Record<string, number | string>)}`
    }
    case 'get': {
      const path = requireShellPath(rest, cmd)
      const result = await zkGet(zk, path)
      return result.text as string
    }
    case 'stat': {
      const path = requireShellPath(rest, cmd)
      const [stat] = await zk.get(path, false)
      return statText(flatStat(stat))
    }
    case 'create': {
      const flags = new Set<string>()
      const positional: string[] = []
      let ttl: number | undefined
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]
        if (token === '-t') {
          const value = Number(rest[i + 1])
          if (!Number.isFinite(value) || value <= 0) throw new Error('-t 需要正整数 ttl（毫秒）')
          ttl = value
          i += 1
        } else if (token.startsWith('-')) {
          flags.add(token)
        } else {
          positional.push(token)
        }
      }
      const path = positional[0]
      if (!path) throw new Error('用法: create [-s] [-e] [-t ttl] <path> <data> [acl]')
      if (!path.startsWith('/')) throw new Error(`path 必须以 / 开头: ${path}`)
      const data = positional[1] ?? ''
      const acl = positional[2] ? positional[2].split(',') : undefined
      let mode: NodeMode = 'persistent'
      if (flags.has('-s') && flags.has('-e')) mode = 'ephemeral_sequential'
      else if (flags.has('-s')) mode = 'persistent_sequential'
      else if (flags.has('-e')) mode = 'ephemeral'
      if (ttl !== undefined && mode === 'persistent') mode = 'persistent_with_ttl'
      if (ttl !== undefined && mode === 'persistent_sequential') mode = 'persistent_sequential_with_ttl'
      const created = await zkCreate(zk, { path, mode, data, ttl, acl, constants })
      return `Created ${created.path}`
    }
    case 'set': {
      const [path, data, versionText] = rest
      if (!path || data === undefined) throw new Error('用法: set <path> <data> [version]')
      const version = versionText !== undefined ? Number(versionText) : undefined
      if (versionText !== undefined && !Number.isInteger(version)) throw new Error(`version 必须是整数: ${versionText}`)
      const result = await zkSet(zk, path, data, version)
      return `Modified ${path}\n${statText(result.node as Record<string, number | string>)}`
    }
    case 'delete': {
      const [path, versionText] = rest
      if (!path) throw new Error('用法: delete <path> [version]')
      const version = versionText !== undefined ? Number(versionText) : undefined
      if (versionText !== undefined && !Number.isInteger(version)) throw new Error(`version 必须是整数: ${versionText}`)
      await zkDelete(zk, path, version, false)
      return `Deleted ${path}`
    }
    case 'rmr': {
      const path = requireShellPath(rest, cmd)
      const result = await zkDelete(zk, path, undefined, true)
      return `Deleted ${result.deleted.length} node(s) under ${path}`
    }
    case 'getAcl': {
      const path = requireShellPath(rest, cmd)
      const result = await zkAclGet(zk, path)
      const acl = result.acl as Array<{ text: string }>
      return acl.map((a) => a.text).join('\n') || '(empty)'
    }
    case 'setAcl': {
      const [path, aclText] = rest
      if (!path || !aclText) throw new Error('用法: setAcl <path> <acl[,acl...]>')
      const result = await zkAclSet(zk, path, aclText.split(','))
      return `ACL updated for ${path}: ${(result.acl as Array<{ text: string }>).map((a) => a.text).join(',')}`
    }
    case 'sync': {
      const path = requireShellPath(rest, cmd)
      await zk.sync(path)
      return `Synced ${path}`
    }
    case 'history':
      return 'history 由会话维护，单次执行不保留'
    default:
      throw new Error(`未知命令 "${cmd}"，输入 help 查看可用命令`)
  }
}

function requireShellPath(rest: string[], cmd: string): string {
  const path = rest[0]
  if (!path) throw new Error(`用法: ${cmd} <path>`)
  if (!path.startsWith('/')) throw new Error(`path 必须以 / 开头: ${path}`)
  return path
}

// ────────────────────────────────────────────────────────────── 搜索匹配器

type SearchMatch = 'contains' | 'exact' | 'prefix' | 'glob' | 'regex'

function buildMatcher(pattern: string, match: SearchMatch): (path: string) => boolean {
  if (!pattern) throw new Error('缺少搜索 pattern')
  switch (match) {
    case 'exact':
      return (path) => path === pattern
    case 'prefix':
      return (path) => path.startsWith(pattern)
    case 'glob': {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '.')
      const re = new RegExp(`^${escaped}$`)
      return (path) => re.test(path)
    }
    case 'regex': {
      let re: RegExp
      try {
        re = new RegExp(pattern)
      } catch (err) {
        throw new Error(`regex 非法: ${errText(err)}`)
      }
      return (path) => re.test(path)
    }
    case 'contains':
    default:
      return (path) => path.includes(pattern)
  }
}

// ────────────────────────────────────────────────────────────── 端点分发

/** 每次请求现读的配置快照器（volatile 字段热改立即生效）。 */
export type SettingsReader = () => ZooSettings & { serverError?: string }

async function runEndpoint(endpoint: string, args: Args, settings: ZooSettings & { serverError?: string }): Promise<unknown> {
  switch (endpoint) {
    case 'version': {
      const probe = probeZkClient()
      return {
        name: 'dsh-zookeeper',
        version: PLUGIN_VERSION,
        endpoints: [...RPC_ENDPOINTS],
        nodeModes: [...NODE_MODES],
        fourLetterCommands: [...FOUR_LETTER_COMMANDS],
        client: probe,
      }
    }
    case 'servers': {
      return {
        servers: settings.servers.map(sanitizeServer),
        defaultServer: settings.defaultServer,
        error: settings.serverError ?? null,
      }
    }
    case 'list': {
      const path = requirePath(args)
      const server = pickServer(settings, args)
      return { serverId: server.id, ...(await runZk(server, (zk) => zkList(zk, path))) }
    }
    case 'get': {
      const path = requirePath(args)
      const server = pickServer(settings, args)
      return { serverId: server.id, ...(await runZk(server, (zk) => zkGet(zk, path))) }
    }
    case 'create': {
      const path = requirePath(args)
      const mode = parseNodeMode(args.mode)
      const data = str(args, 'data')
      const ttl = optNum(args, 'ttl')
      const acl = strArray(args, 'acl')
      // 参数校验放在建连之前：错误输入不该先付一次 ZooKeeper 连接成本
      if ((mode === 'persistent_with_ttl' || mode === 'persistent_sequential_with_ttl') && (!ttl || ttl <= 0)) {
        throw new Error(`mode ${mode} 需要正整数 ttl（毫秒）`)
      }
      if (acl.length) parseAclList(acl)
      const server = pickServer(settings, args)
      const constants = loadZkModule().constants ?? {}
      try {
        const result = await runZk(server, (zk) => zkCreate(zk, { path, mode, data, ttl, acl: acl.length ? acl : undefined, constants }))
        return { serverId: server.id, ...result }
      } catch (err) {
        if (isNodeExists(err)) throw new Error(`节点已存在: ${path}`)
        throw err
      }
    }
    case 'set': {
      const path = requirePath(args)
      const data = str(args, 'data')
      const version = optNum(args, 'version')
      const server = pickServer(settings, args)
      return { serverId: server.id, ...(await runZk(server, (zk) => zkSet(zk, path, data, version))) }
    }
    case 'delete': {
      const path = requirePath(args)
      const version = optNum(args, 'version')
      const recursive = bool(args, 'recursive')
      const server = pickServer(settings, args)
      return { serverId: server.id, ...(await runZk(server, (zk) => zkDelete(zk, path, version, recursive))) }
    }
    case 'search': {
      const pattern = str(args, 'pattern')
      const match = (str(args, 'match', 'contains') as SearchMatch) || 'contains'
      const valid: SearchMatch[] = ['contains', 'exact', 'prefix', 'glob', 'regex']
      if (!valid.includes(match)) throw new Error(`未知 match 类型 "${match}"，可用: ${valid.join(', ')}`)
      const root = args.path ? requirePath(args) : '/'
      const limit = Math.min(Math.max(num(args, 'limit', 100), 1), 1000)
      const matcher = buildMatcher(pattern, match)
      const server = pickServer(settings, args)
      return { serverId: server.id, ...(await runZk(server, (zk) => zkSearch(zk, { root, matches: matcher, limit }))) }
    }
    case 'acl': {
      const path = requirePath(args)
      const action = str(args, 'action', 'get')
      const server = pickServer(settings, args)
      if (action === 'get') return { serverId: server.id, ...(await runZk(server, (zk) => zkAclGet(zk, path))) }
      if (action === 'set') {
        const acl = strArray(args, 'acl')
        parseAclList(acl) // 建连前先校验 ACL 格式
        const version = optNum(args, 'version')
        return { serverId: server.id, ...(await runZk(server, (zk) => zkAclSet(zk, path, acl, version))) }
      }
      throw new Error(`未知 acl action "${action}"，可用: get, set`)
    }
    case 'exec': {
      const command = str(args, 'command').trim()
      const server = pickServer(settings, args)
      const output = await runFourLetter(server, command)
      return { serverId: server.id, command: command.toLowerCase(), output }
    }
    case 'shell': {
      const line = str(args, 'command').trim()
      if (!line) throw new Error('缺少 shell 命令行（command）')
      const server = pickServer(settings, args)
      const constants = loadZkModule().constants ?? {}
      const output = await runZk(server, (zk) => runShellLine(zk, line, constants))
      return { serverId: server.id, command: line, output }
    }
    default:
      throw new Error(`未知端点 "${endpoint}"，可用: ${RPC_ENDPOINTS.join(', ')}`)
  }
}

/** servers 端点脱敏（auth 可能带密码）。 */
function sanitizeServer(server: ZooServer): Record<string, unknown> {
  const sep = server.auth ? server.auth.indexOf(':') : -1
  return {
    id: server.id,
    host: server.host,
    port: server.port,
    ...(server.alias ? { alias: server.alias } : {}),
    ...(server.auth
      ? { auth: `${server.auth.slice(0, sep)}:${'*'.repeat(Math.max(1, server.auth.length - sep - 1))}` }
      : {}),
    ...(server.aclList ? { aclList: server.aclList } : {}),
    ...(server.enableConnectionAdvanceConfiguration
      ? { enableConnectionAdvanceConfiguration: true, connectionConfiguration: server.connectionConfiguration }
      : {}),
  }
}

/** 把任意异常折叠成合法的 RpcResult 错误分支。 */
function failure(err: unknown): RpcResult {
  const message = err instanceof Error ? err.message : String(err)
  return { ok: false, error: { code: 'bad-request', message, details: {} } }
}

/**
 * RPC 分发器（浏览器半 + agent 工具共用同一条校验与错误路径）。
 *
 * @param readSettings 每次调用现读配置（volatile 快照）
 */
export function createRpcDispatcher(readSettings: SettingsReader) {
  return async (endpoint: string, args: Args): Promise<RpcResult> => {
    try {
      const settings = readSettings()
      const value = await runEndpoint(endpoint, args ?? {}, settings)
      return { ok: true, value }
    } catch (err) {
      return failure(err)
    }
  }
}

interface ClientRequestEnvelope {
  type?: unknown
  rpcId?: unknown
  method?: unknown
  payload?: unknown
}

/**
 * 为每个端点注册精确 Fetch 路由，并回填 0.1.5 信封。
 *
 * @returns 解除全部路由的 disposer（幂等）
 */
export function registerRpcRoutes(
  connection: unknown,
  dispatch: (endpoint: string, args: Args) => Promise<RpcResult>,
  log: (message: string) => void,
): () => void {
  const registry = (connection as { fetch?: HostConnectionFetch } | undefined)?.fetch
  if (!registry || typeof registry.register !== 'function') {
    log('connection.fetch registry unavailable; Web client RPC disabled')
    return () => {}
  }

  /** 回填 server-response 信封（业务错误也保持 HTTP 200）。 */
  const answer = (endpoint: string) => async (request: Request): Promise<Response> => {
    let rpcId = ''
    // 信封解析/校验失败 → 400（浏览器 transport 能感知载体层错误）
    let body: ClientRequestEnvelope
    try {
      body = (await request.json()) as ClientRequestEnvelope
    } catch {
      return new Response('malformed rpc envelope', { status: 400 })
    }
    if (body?.type !== 'client-request' || typeof body.rpcId !== 'string') {
      return new Response('malformed rpc envelope', { status: 400 })
    }
    rpcId = body.rpcId
    try {
      const payload = (body.payload ?? {}) as { args?: Args }
      const args = payload.args ?? {}
      const result = await dispatch(endpoint, args)
      return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
        headers: { 'content-type': 'application/json' },
      })
    } catch (err) {
      // dispatch 内部已把业务错误折叠进 RpcResult；到这里说明框架级异常。
      void rpcId
      return new Response(`dsh-zookeeper rpc failed: ${err instanceof Error ? err.message : String(err)}`, {
        status: 500,
      })
    }
  }

  const disposers: Array<() => unknown> = []
  for (const endpoint of RPC_ENDPOINTS) {
    try {
      const remove = registry.register({
        path: `${RPC_BASE}/${endpoint}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: answer(endpoint),
      })
      disposers.push(remove)
    } catch (err) {
      log(`failed to register route ${RPC_BASE}/${endpoint}: ${String(err)}`)
    }
  }

  return () => {
    for (const dispose of disposers) {
      try {
        void dispose()
      } catch {
        // 单个路由解除失败不阻断其余清理
      }
    }
  }
}
