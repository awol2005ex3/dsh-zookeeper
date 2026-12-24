import z from '@deepseek-ai/schemastery'

/**
 * dsh-zookeeper 设置模型（与 dsh-hdfs 同构）。
 *
 * - 服务器列表存成 JSON 字符串（schemastery 表单对「对象数组」编辑体验差，
 *   JSON 文本域 + 校验更实用），字段标 `.volatile()` 后改完立刻对下一次 RPC 生效；
 * - 每次请求经 {@link readZooSettings} 现读快照，不缓存 apply 时的引用。
 *
 * 字段语义对齐 PrettyZoo 的 ServerConfiguration：
 * 参考实现：`app/src/main/java/cc/cc1234/configuration/entity/ServerConfiguration.java`
 */

/** volatile 引用（dsh ≥ 0.1.7 的 Volatile<T>）或普通值（旧版 / 测试替身）。 */
export interface VolatileRef<T> {
  get(): T
}

export type MaybeVolatile<T> = T | VolatileRef<T>

/** 高级连接参数（PrettyZoo `ConnectionConfiguration`）。 */
export interface ConnectionConfig {
  maxRetries: number
  retryIntervalTime: number
  connectionTimeout: number
  sessionTimeout: number
}

/** 一个 ZooKeeper 服务器的**普通值**配置。 */
export interface ZooServer {
  /** 面板下拉与工具参数使用的 id */
  id: string
  host: string
  /** ZooKeeper 客户端端口（PrettyZoo 默认 2181） */
  port: number
  /** 展示名，缺省显示 host:port */
  alias?: string
  /** 连接鉴权，形如 `digest:user:password`（对应 PrettyZoo aclList 的 digest 段） */
  auth?: string
  /** ACL 预设，形如 `world:anyone:crdwa`（PrettyZoo aclList） */
  aclList?: string[]
  enableConnectionAdvanceConfiguration?: boolean
  connectionConfiguration?: ConnectionConfig
}

/** 宿主半与工具使用的**普通值**配置快照。 */
export interface ZooSettings {
  servers: ZooServer[]
  /** 默认服务器 id（已按 defaultServer / 列表首项解析） */
  defaultServer: string
  defaultServerConfig?: ZooServer
}

/**
 * 插件 Config schema（dsh ≥ 0.1.7 配置载体）。
 * 只有 `.volatile()` 字段会进「设置 → 插件」表单并被允许热改。
 */
export const ZooConfigSchema : z<any> = z.object({
  servers: z.string().default('[]').volatile().description(
    'ZooKeeper 服务器列表（JSON 数组）：' +
    '[{"id":"local","host":"127.0.0.1","port":2181,"alias":"local"}]。' +
    '可选字段：auth("digest:user:pass")、aclList、' +
    'enableConnectionAdvanceConfiguration、connectionConfiguration',
  ),
  defaultServer: z.string().default('').volatile().description(
    '默认服务器 id（面板与工具省略 server 参数时使用）。留空取列表第一个',
  ),
})

/** `Config` schema 的解析结果：每个字段可能是 volatile 引用。 */
export interface ZooConfig {
  servers?: MaybeVolatile<string>
  defaultServer?: MaybeVolatile<string>
}

/** 与 Schema 默认值一致的兜底。 */
const DEFAULTS = {
  servers: '[]',
  defaultServer: '',
}

/** 解包 volatile 引用或普通值。 */
function unwrap<T>(value: MaybeVolatile<T> | undefined | null): T | undefined {
  if (value === undefined || value === null) return undefined
  const ref = value as VolatileRef<T>
  if (typeof ref.get === 'function') {
    try {
      return ref.get()
    } catch {
      // 引用被替换/尚未提交时不致命：退回默认值。
      return undefined
    }
  }
  return value as T
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback
}

function asOptionalString(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : ''
  return s ? s : undefined
}

function asPort(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback
}

function asNumber(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * 解析 `servers` JSON：坏条目跳过并收集错误消息（不抛，让面板能显示）。
 *
 * @param raw Config.servers 的原始值（volatile 已解包）
 */
export function parseServers(raw: string | undefined): { servers: ZooServer[]; error?: string } {
  const text = (raw ?? '').trim()
  if (!text) return { servers: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { servers: [], error: `servers JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!Array.isArray(parsed)) return { servers: [], error: 'servers 必须是 JSON 数组' }

  const servers: ZooServer[] = []
  const seen = new Set<string>()
  for (const [index, item] of parsed.entries()) {
    const row = item as Record<string, unknown> | null
    const host = asString(row?.host).trim()
    if (!host || typeof row !== 'object') continue
    const port = asPort(row?.port, 2181)

    let id = asString(row?.id).trim()
    if (!id) id = `${host}-${port}`.replace(/[^\w.-]+/g, '-')
    let unique = id
    for (let n = 2; seen.has(unique); n += 1) unique = `${id}-${n}`
    seen.add(unique)

    const server: ZooServer = { id: unique, host, port }
    const alias = asOptionalString(row?.alias)
    if (alias) server.alias = alias
    const auth = asOptionalString(row?.auth)
    if (auth) server.auth = auth

    if (Array.isArray(row?.aclList)) {
      server.aclList = row.aclList.filter((x): x is string => typeof x === 'string')
    }
    if (row?.enableConnectionAdvanceConfiguration === true) {
      server.enableConnectionAdvanceConfiguration = true
      const adv = row.connectionConfiguration as Record<string, unknown> | undefined
      server.connectionConfiguration = {
        maxRetries: asNumber(adv?.maxRetries, 3),
        retryIntervalTime: asNumber(adv?.retryIntervalTime, 1000),
        connectionTimeout: asNumber(adv?.connectionTimeout, 3000),
        sessionTimeout: asNumber(adv?.sessionTimeout, 30000),
      }
    }
    servers.push(server)
  }
  if (servers.length === 0 && parsed.length > 0) {
    return { servers, error: 'servers 里没有可用条目（每项至少要有 host）' }
  }
  return { servers }
}

/**
 * 取一份**普通值**配置快照。
 *
 * 每次 RPC / 工具调用前都调用（volatile 值随时可能被设置页改写）。
 */
export function readZooSettings(config?: ZooConfig | null): ZooSettings & { serverError?: string } {
  const source: ZooConfig = config ?? {}
  const { servers, error } = parseServers(unwrap(source.servers))
  const wanted = asString(unwrap(source.defaultServer)).trim()
  const defaultConfig =
    (wanted ? servers.find((s) => s.id === wanted) : undefined) ?? servers[0]

  return {
    servers,
    defaultServer: defaultConfig?.id ?? '',
    defaultServerConfig: defaultConfig,
    ...(error ? { serverError: error } : {}),
  }
}

/**
 * 解析工具/RPC 的 `server` 参数：id → 内联 host/port → 默认服务器。
 *
 * @throws 未配置或 id 不存在时抛可读错误（RPC 层折叠成 bad-request）
 */
export function resolveServer(
  settings: ZooSettings & { serverError?: string },
  server?: string | null,
  inline?: { host?: string; port?: number },
): ZooServer {
  const wanted = asString(server).trim()
  if (wanted) {
    const found = settings.servers.find((s) => s.id === wanted)
    if (!found) {
      const known = settings.servers.map((s) => s.id).join(', ') || '(空)'
      throw new Error(`server "${wanted}" 不存在于 dsh-zookeeper 设置，已配置: ${known}`)
    }
    return found
  }
  if (inline && typeof inline.host === 'string' && inline.host.trim()) {
    return { id: 'inline', host: inline.host.trim(), port: asPort(inline.port, 2181) }
  }
  if (settings.defaultServerConfig) return settings.defaultServerConfig
  if (settings.serverError) throw new Error(settings.serverError)
  throw new Error('未配置 ZooKeeper 服务器，请在「设置 → 插件 → dsh-zookeeper」里添加 servers')
}
