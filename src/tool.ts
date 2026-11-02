/**
 * dsh-zookeeper 的 agent 工具。
 *
 * 设计：一个操作一个聚焦工具（list/get/create/set/delete/search/execute/shell/acl/servers），
 * 不做 endpoint 万能代理——模型无需先猜端点名，参数即操作语义。
 * 执行体全部复用 RPC 分发器，与浏览器半走完全相同的校验与错误路径。
 */
import { defineTool, type ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { NODE_MODES, type RpcEndpoint } from './rpc.js'

export type RpcDispatch = (endpoint: string, args: Record<string, unknown>) => Promise<unknown>

/** 输出 JSON 截断上限（工具结果过大会挤爆上下文）。 */
const OUTPUT_LIMIT = 256 * 1024

const SERVER_PARAM = {
  type: 'string',
  description: '服务器 id（见 zookeeper_servers）。省略时用插件默认服务器。',
} as const

const MATCH_TYPES = ['contains', 'exact', 'prefix', 'glob', 'regex']

interface ToolSpec {
  name: string
  description: string
  parameters: ParameterSchemaSpec
  endpoint: RpcEndpoint
  /** 把工具参数映射成 RPC args（只带该端点认识的字段）。 */
  pick: (args: Record<string, unknown>) => Record<string, unknown>
}

/** 统一的输出形状与错误折叠（错误走 ok:false，模型可读到完整消息并自行纠正）。 */
function zooTool(spec: ToolSpec, dispatch: RpcDispatch) {
  const okSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', description: '调用是否成功' },
      result: { type: 'string', description: '成功为 JSON 结果；失败为错误消息' },
    },
  } as const

  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: okSchema,
      render: (_args, value) => [
        {
          type: 'text' as const,
          text: value.ok
            ? `${spec.name} → ${value.result}`
            : `${spec.name} failed → ${value.result}`,
        },
      ],
    },
    async execute(args, exec) {
      if (exec.signal?.aborted) throw new Error('Cancelled')
      const rpcArgs = spec.pick((args ?? {}) as Record<string, unknown>)
      try {
        const value = await dispatch(spec.endpoint, rpcArgs)
        let json = JSON.stringify(value, null, 2)
        if (json.length > OUTPUT_LIMIT) {
          json = `${json.slice(0, OUTPUT_LIMIT)}\n…[truncated ${json.length - OUTPUT_LIMIT} chars]`
        }
        return { ok: true, result: json }
      } catch (err) {
        return { ok: false, result: err instanceof Error ? err.message : String(err) }
      }
    },
  })
}

/** 从工具参数里挑出非空的通用字段。 */
function common(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof args.server === 'string' && args.server) out.server = args.server
  if (typeof args.host === 'string' && args.host) out.host = args.host
  if (typeof args.port === 'number') out.port = args.port
  return out
}

function text(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  return typeof v === 'string' ? v : ''
}

function optInt(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function list(args: Record<string, unknown>, key: string): string[] {
  const v = args[key]
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** 一次注册全部工具，返回 disposer 列表（cordis collect 风格由 index 聚合）。 */
export function createZooTools(dispatch: RpcDispatch) {
  const tools = [
    zooTool(
      {
        name: 'zookeeper_servers',
        description:
          'List ZooKeeper servers configured in the dsh-zookeeper plugin (id, host:port, alias, default). ' +
          'Run this first when you do not know which `server` id to pass to other zookeeper_* tools.',
        parameters: {},
        endpoint: 'servers',
        pick: () => ({}),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_list',
        description:
          'List child nodes of a ZooKeeper path (returns each child with its stat: version, dataLength, numChildren, ephemeralOwner).',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path, e.g. / or /app/config' },
          server: SERVER_PARAM,
        },
        endpoint: 'list',
        pick: (args) => ({ ...common(args), path: text(args, 'path') }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_get',
        description:
          'Read a ZooKeeper node: returns stat fields plus text/base64 data (truncated at 512KB).',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path, e.g. /app/config' },
          server: SERVER_PARAM,
        },
        endpoint: 'get',
        pick: (args) => ({ ...common(args), path: text(args, 'path') }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_create',
        description:
          'Create a ZooKeeper node. Modes: ' +
          NODE_MODES.join(', ') +
          '. Sequential modes return the generated path. TTL modes require `ttl` (ms).',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path, e.g. /app/config' },
          data: { type: 'string', description: 'Initial node data (default empty)' },
          mode: { type: 'string', description: `Node mode (default persistent): ${NODE_MODES.join(', ')}` },
          ttl: { type: 'integer', description: 'TTL in ms, required for *_with_ttl modes' },
          acl: { type: 'array', items: { type: 'string' }, description: 'ACL entries like ["world:anyone:crdwa"]' },
          server: SERVER_PARAM,
        },
        endpoint: 'create',
        pick: (args) => ({
          ...common(args),
          path: text(args, 'path'),
          data: text(args, 'data'),
          ...(text(args, 'mode') ? { mode: text(args, 'mode') } : {}),
          ...(optInt(args, 'ttl') !== undefined ? { ttl: optInt(args, 'ttl') } : {}),
          ...(list(args, 'acl').length ? { acl: list(args, 'acl') } : {}),
        }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_set',
        description:
          'Write data to an existing ZooKeeper node (creates no node). Pass `version` for optimistic locking; omit to overwrite any version.',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path' },
          data: { type: 'string', required: true, description: 'New node data' },
          version: { type: 'integer', description: 'Expected node version (-1 style check); omit to skip check' },
          server: SERVER_PARAM,
        },
        endpoint: 'set',
        pick: (args) => ({
          ...common(args),
          path: text(args, 'path'),
          data: text(args, 'data'),
          ...(optInt(args, 'version') !== undefined ? { version: optInt(args, 'version') } : {}),
        }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_delete',
        description:
          'Delete a ZooKeeper node. Fails on non-empty nodes unless `recursive` is true (then deletes the whole subtree).',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path' },
          version: { type: 'integer', description: 'Expected node version; omit to skip check' },
          recursive: { type: 'boolean', description: 'Delete the whole subtree (default false)' },
          server: SERVER_PARAM,
        },
        endpoint: 'delete',
        pick: (args) => ({
          ...common(args),
          path: text(args, 'path'),
          ...(optInt(args, 'version') !== undefined ? { version: optInt(args, 'version') } : {}),
          ...(typeof args.recursive === 'boolean' ? { recursive: args.recursive } : {}),
        }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_search',
        description:
          'Search node paths under a root by pattern (walks the tree, caps at 5000 visited nodes). ' +
          'Match types: contains (default), exact, prefix, glob, regex.',
        parameters: {
          pattern: { type: 'string', required: true, description: 'Pattern, e.g. "config" or "^/app/.*db$"' },
          match: { type: 'string', description: `Match type: ${MATCH_TYPES.join(', ')} (default contains)` },
          path: { type: 'string', description: 'Root path to search from (default /)' },
          limit: { type: 'integer', description: 'Max matches to return (default 100, max 1000)' },
          server: SERVER_PARAM,
        },
        endpoint: 'search',
        pick: (args) => ({
          ...common(args),
          pattern: text(args, 'pattern'),
          ...(text(args, 'match') ? { match: text(args, 'match') } : {}),
          ...(text(args, 'path') ? { path: text(args, 'path') } : {}),
          ...(optInt(args, 'limit') !== undefined ? { limit: optInt(args, 'limit') } : {}),
        }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_execute',
        description:
          'Run a ZooKeeper four-letter-word (4lw) admin command over TCP against the server client port: ' +
          'conf, cons, crst, dirs, dump, envi, freq, isro, mntr, ruok, sbst, srvr, stat, wai, wchc, wchp, wchs. ' +
          'Example: command "srvr" returns server stats, "ruok" checks the server is up.',
        parameters: {
          command: { type: 'string', required: true, description: '4-letter command, e.g. srvr / ruok / mntr / conf' },
          server: SERVER_PARAM,
        },
        endpoint: 'exec',
        pick: (args) => ({ ...common(args), command: text(args, 'command') }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_shell',
        description:
          'Run a ZooKeeper CLI line (PrettyZoo terminal subset): ls, get, stat, ' +
          'create [-s|-e|-t ttl] <path> <data> [acl], set <path> <data> [version], ' +
          'delete <path> [version], rmr <path>, getAcl, setAcl, sync, help. ' +
          'Example: command "ls /app" or "create -e /tmp/x hello".',
        parameters: {
          command: { type: 'string', required: true, description: 'Full CLI line, e.g. "ls /app" or "get /app/config"' },
          server: SERVER_PARAM,
        },
        endpoint: 'shell',
        pick: (args) => ({ ...common(args), command: text(args, 'command') }),
      },
      dispatch,
    ),
    zooTool(
      {
        name: 'zookeeper_acl',
        description:
          'Get or set node ACLs. action "get" lists entries like "world:anyone:crdwa"; ' +
          'action "set" replaces the ACL list (permission letters: r read, w write, c create, d delete, a admin).',
        parameters: {
          path: { type: 'string', required: true, description: 'Node path' },
          action: { type: 'string', description: 'get (default) or set' },
          acl: { type: 'array', items: { type: 'string' }, description: 'For action=set: entries like ["world:anyone:crdwa"]' },
          version: { type: 'integer', description: 'For action=set: expected ACL/node version; omit to skip check' },
          server: SERVER_PARAM,
        },
        endpoint: 'acl',
        pick: (args) => ({
          ...common(args),
          path: text(args, 'path'),
          ...(text(args, 'action') ? { action: text(args, 'action') } : {}),
          ...(list(args, 'acl').length ? { acl: list(args, 'acl') } : {}),
          ...(optInt(args, 'version') !== undefined ? { version: optInt(args, 'version') } : {}),
        }),
      },
      dispatch,
    ),
  ]
  return tools
}
