// @dsh-version 0.1.7-rc.2
/**
 * dsh-zookeeper · 宿主半（Node / Cordis 插件）。
 *
 * 职责：
 * 1. 经 `connection.fetch.register()` 注册 `/api/dsh-zookeeper/<endpoint>` 精确路由
 *    （0.1.5 起 rpc.handle 对插件失效，这是插件 RPC 的唯一正解）；
 * 2. 注册 `zookeeper_*` agent 工具（复用 RPC 分发器，浏览器半与工具同一条校验路径）。
 *
 * 浏览器半（lib/client.js）通过 `connection.rpc.call('/api', 'dsh-zookeeper/<endpoint>', …)`
 * 调用这里注册的路由 —— npm zookeeper 的原生绑定永远不进浏览器，RPC 桥是唯一通路。
 */
import type { Context } from '@deepseek-ai/cordis'

import { ZooConfigSchema, readZooSettings, type ZooConfig } from './settings.js'
import { createRpcDispatcher, registerRpcRoutes } from './rpc.js'
import { createZooTools } from './tool.js'

/** Plugin id — must be unique within the composed plugin tree. */
export const name = 'dsh-zookeeper'

/** Declare the host services this plugin needs; the loader waits for them. */
export const inject = ['connection', 'tools'] as const

/**
 * 插件配置 schema（dsh ≥ 0.1.7 的配置载体）。
 * volatile 字段改动不重挂插件：loader 原地更新引用并广播 loader/volatile-update；
 * 本插件所有 RPC 请求都现读配置（readZooSettings），无需监听也能生效。
 */
export const Config = ZooConfigSchema

/**
 * 配置命名空间 = profile 条目 id（本插件的 bundle patch 用 `id: dsh-zookeeper`）。
 */
function settingsNamespace(ctx: Context): string {
  const fiber = (ctx as unknown as { fiber?: { entry?: { options?: { id?: string } } } }).fiber
  return fiber?.entry?.options?.id ?? 'dsh-zookeeper'
}

export function apply(ctx: Context, config: ZooConfig): void {
  const logger = ctx.logger('zookeeper')

  // volatile 配置现读快照器：每次请求现取，引用不变、值在变。
  const settings = () => readZooSettings(config)

  // ── RPC 分发器（浏览器半 + agent 工具共用） ───────────────────────────────
  const dispatch = createRpcDispatcher(settings)

  // ── 注册 Fetch 精确路由（ctx.effect 保证 HMR/卸载可逆） ───────────────────
  const connection = ctx.get('connection')
  ctx.effect(() => {
    const dispose = registerRpcRoutes(connection, dispatch, (m) => logger.warn('dsh-zookeeper: %s', m))
    logger.info('dsh-zookeeper: /api/dsh-zookeeper/* routes registered (ns=%s)', settingsNamespace(ctx))
    return dispose
  }, 'dsh-zookeeper: rpc routes')

  // ── 注册 agent 工具 ──────────────────────────────────────────────────────
  ctx.effect(() => {
    // tools 服务由 loader 提供；ctx.get 兼容测试替身，属性访问只适用于真实 cordis。
    const tools = (ctx as unknown as { get?: (n: string) => unknown }).get?.('tools')
      ?? (ctx as unknown as { tools?: { register: unknown } }).tools
    const registry = tools as { register: (t: unknown) => unknown } | undefined
    if (!registry || typeof registry.register !== 'function') {
      // 无工具注册表时退化为空 effect（仍返回合法 disposer）。
      logger.warn('dsh-zookeeper: tools registry unavailable; agent tools not registered')
      return () => {}
    }
    const toolsList = createZooTools(async (endpoint, args) => {
      const result = await dispatch(endpoint, args)
      if (result.ok) return result.value
      throw new Error(result.error?.message ?? 'dsh-zookeeper rpc failed')
    })
    const disposers = toolsList.map((tool) => registry.register(tool) as () => void)
    logger.info('dsh-zookeeper: %d agent tools registered (%s)', toolsList.length, toolsList.map((t) => t.name).join(', '))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 单个工具解除失败不阻断其余清理
        }
      }
    }
  }, 'dsh-zookeeper: agent tools')
}
