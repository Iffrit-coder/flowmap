import { nanoid } from 'nanoid'
import { canWrite, roleForUser } from './access.js'
import sql from './db.js'
import { toMapDoc } from './maps.js'
import {
  EditError,
  addStep,
  buildGraph,
  connect,
  deleteConnection,
  deleteStep,
  describeGraph,
  updateConnection,
  updateStep,
} from './mapEdit.js'
import type { Graph, StepFields } from './mapEdit.js'
import { InvalidMap, LIMITS, sanitizeMapInput } from '../../src/mapSchema.js'
import { STATUSES } from '../../src/types.js'

/** The MCP tools: what Claude can do with a signed-in user's maps.
 *
 * They act with exactly the reach the user has on the website — their own maps
 * plus anything shared with them by name — and every write goes through the
 * same validation and the same optimistic-concurrency check as an editor save,
 * so a tool call and someone typing in the browser can't silently overwrite
 * each other. */

export type ToolContext = { userId: string; origin: string }

/** A failure the model should read and act on. Returned as a tool result with
 * `isError`, not a protocol error, so the model sees the message. */
export class ToolError extends Error {}

type JsonSchema = Record<string, unknown>

export type Tool = {
  name: string
  title: string
  description: string
  inputSchema: JsonSchema
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint: false }
  run: (args: Args, ctx: ToolContext) => Promise<unknown>
}

// ---------------------------------------------------------------------------
// Argument reading. The schemas tell the model what to send; this is what
// actually holds it to them.

class Args {
  private readonly raw: Record<string, unknown>

  constructor(raw: unknown) {
    this.raw = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  }

  str(name: string, max: number): string {
    const v = this.optStr(name, max)
    if (v === undefined) throw new ToolError(`${name} is required.`)
    return v
  }

  optStr(name: string, max: number): string | undefined {
    const v = this.raw[name]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new ToolError(`${name} must be a string.`)
    if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters.`)
    return v
  }

  optNum(name: string): number | undefined {
    const v = this.raw[name]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new ToolError(`${name} must be a number.`)
    return v
  }

  optBool(name: string): boolean | undefined {
    const v = this.raw[name]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'boolean') throw new ToolError(`${name} must be true or false.`)
    return v
  }

  optArray(name: string, max: number): Args[] | undefined {
    const v = this.raw[name]
    if (v === undefined || v === null) return undefined
    if (!Array.isArray(v)) throw new ToolError(`${name} must be an array.`)
    if (v.length > max) throw new ToolError(`${name} has more than ${max} entries.`)
    return v.map((item) => new Args(item))
  }

  stepFields(): StepFields {
    return {
      title: this.optStr('title', LIMITS.title),
      owner: this.optStr('owner', LIMITS.owner),
      notes: this.optStr('notes', LIMITS.notes),
      status: this.optStr('status', 32),
      duration_minutes: this.optNum('duration_minutes'),
    }
  }
}

// ---------------------------------------------------------------------------
// Reading and writing maps

const NOT_FOUND = 'No map with that id is available to you. Call list_maps to see the maps you can reach.'

function mapUrl(ctx: ToolContext, id: string): string {
  return `${ctx.origin}/#/map/${id}`
}

async function load(ctx: ToolContext, mapId: string) {
  const role = await roleForUser(ctx.userId, mapId)
  if (!role) throw new ToolError(NOT_FOUND)
  const rows = await sql`select id, name, nodes, edges, pinned, updated_at, version from maps where id = ${mapId}`
  if (rows.length === 0) throw new ToolError(NOT_FOUND)
  return { role, doc: toMapDoc(rows[0]) }
}

/** Read the map, apply `edit`, write it back against the revision that was
 * read. If someone saved in between, the edit is simply rerun on their
 * version — the edits are small and expressed by id, so they compose. */
async function mutate(
  ctx: ToolContext,
  mapId: string,
  edit: (g: Graph) => { graph: Graph; result?: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { role, doc } = await load(ctx, mapId)
    if (!canWrite(role)) {
      throw new ToolError('You have view-only access to this map, so it cannot be changed. Ask its owner for edit access.')
    }

    const { graph, result } = edit({ name: doc.name, nodes: doc.nodes, edges: doc.edges })
    let clean
    try {
      clean = sanitizeMapInput({ name: graph.name, nodes: graph.nodes, edges: graph.edges })
    } catch (err) {
      if (err instanceof InvalidMap) throw new ToolError(`That change would make an invalid map: ${err.message}.`)
      throw err
    }

    const updated = await sql`
      update maps set
        name = ${clean.name},
        nodes = ${JSON.stringify(clean.nodes)}::jsonb,
        edges = ${JSON.stringify(clean.edges)}::jsonb,
        version = version + 1,
        updated_at = now()
      where id = ${mapId} and version = ${doc.rev}
      returning id, name, nodes, edges, pinned, updated_at, version
    `
    if (updated.length > 0) {
      const saved = toMapDoc(updated[0])
      return {
        ...result,
        map: {
          id: saved.id,
          name: saved.name,
          rev: saved.rev,
          step_count: saved.nodes.length,
          connection_count: saved.edges.length,
          url: mapUrl(ctx, saved.id),
        },
      }
    }
  }
  throw new ToolError('The map kept changing while this edit was being saved. Call get_map and try again.')
}

/** Every EditError is the model's to fix, so it surfaces as a tool error. */
function editing<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof EditError) throw new ToolError(err.message)
    throw err
  }
}

// ---------------------------------------------------------------------------
// Schemas shared between tools

const STEP_PROPERTIES = {
  title: { type: 'string', description: 'Short name of the step, shown on its box.', maxLength: LIMITS.title },
  owner: { type: 'string', description: 'Who does this step (a person, role or team).', maxLength: LIMITS.owner },
  duration_minutes: {
    type: 'number',
    minimum: 0,
    description: 'How long the step takes, in minutes. 0 means unknown/unset.',
  },
  status: { type: 'string', enum: [...STATUSES], description: 'Progress of the step.' },
  notes: { type: 'string', description: 'Free-form notes about the step.', maxLength: LIMITS.notes },
} as const

const MAP_ID = { type: 'string', description: 'The map id, from list_maps or create_map.' } as const

function object(properties: Record<string, unknown>, required: string[] = []): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false }
}

// ---------------------------------------------------------------------------
// The tools

export const TOOLS: Tool[] = [
  {
    name: 'list_maps',
    title: 'List maps',
    description:
      'List every process map the user can open: their own, plus maps other people shared with them by name. ' +
      'Returns each map\'s id, name, your role on it (owner, editor or viewer), and its size.',
    inputSchema: object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (_args, ctx) => {
      const rows = await sql`
        select m.id, m.name, m.nodes, m.edges, m.pinned, m.updated_at, 'owner' as role, null as owner_email
          from maps m where m.user_id = ${ctx.userId}
        union all
        select m.id, m.name, m.nodes, m.edges, m.pinned, m.updated_at, g.role, u.email as owner_email
          from map_grants g
          join maps m on m.id = g.map_id
          join users u on u.id = m.user_id
         where g.user_id = ${ctx.userId}
         order by updated_at desc
      `
      return {
        maps: rows.map((r) => ({
          id: r.id,
          name: r.name,
          role: r.role,
          ...(r.owner_email ? { owner_email: r.owner_email } : {}),
          pinned: r.pinned,
          step_count: (r.nodes as unknown[]).length,
          connection_count: (r.edges as unknown[]).length,
          updated_at: new Date(r.updated_at as string).toISOString(),
          url: mapUrl(ctx, r.id as string),
        })),
      }
    },
  },

  {
    name: 'get_map',
    title: 'Read a map',
    description:
      'Read one map in full: every step (id, title, owner, duration in minutes, status, notes, canvas position) ' +
      'in left-to-right reading order, and every connection (id, from step id, to step id, label, and whether it ' +
      'is a loop back to an earlier step). Call this before editing so you have the current step and connection ids.',
    inputSchema: object({ map_id: MAP_ID }, ['map_id']),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const { role, doc } = await load(ctx, args.str('map_id', LIMITS.id))
      return {
        id: doc.id,
        rev: doc.rev,
        your_role: role,
        url: mapUrl(ctx, doc.id),
        updated_at: doc.updatedAt,
        ...describeGraph(doc),
      }
    },
  },

  {
    name: 'create_map',
    title: 'Create a map',
    description:
      'Create a new process map owned by the user, optionally filled in with steps and connections in one call. ' +
      'Give each step a short `key` and refer to those keys in `connections` (a step title also works when it is ' +
      'unique). If `connections` is omitted, the steps are connected one after another in the order given. A ' +
      'connection to a step listed earlier is a loop (e.g. "back to Draft if changes are requested"). Steps are ' +
      'laid out automatically.',
    inputSchema: object(
      {
        name: { type: 'string', description: 'Name of the map.', maxLength: LIMITS.name },
        steps: {
          type: 'array',
          maxItems: 500,
          items: object({ key: { type: 'string', description: 'Your own label for this step, used only in `connections`.' }, ...STEP_PROPERTIES }),
        },
        connections: {
          type: 'array',
          maxItems: 1000,
          items: object(
            {
              from: { type: 'string', description: 'Key (or unique title) of the step the arrow starts at.' },
              to: { type: 'string', description: 'Key (or unique title) of the step the arrow points to.' },
              label: { type: 'string', description: 'Text on the arrow, e.g. a condition.' },
              loop: { type: 'boolean', description: 'Draw as a loop back over the top. Implied when `to` is listed before `from`.' },
            },
            ['from', 'to'],
          ),
        },
      },
      ['name'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (args, ctx) => {
      const name = args.str('name', LIMITS.name)
      const steps = (args.optArray('steps', 500) ?? []).map((s) => ({ key: s.optStr('key', LIMITS.id), ...s.stepFields() }))
      const connections = args.optArray('connections', 1000)?.map((c) => ({
        from: c.str('from', LIMITS.title),
        to: c.str('to', LIMITS.title),
        label: c.optStr('label', LIMITS.title),
        loop: c.optBool('loop'),
      }))
      const graph = editing(() => buildGraph(name, steps, connections))
      let clean
      try {
        clean = sanitizeMapInput(graph)
      } catch (err) {
        if (err instanceof InvalidMap) throw new ToolError(`That would make an invalid map: ${err.message}.`)
        throw err
      }
      const id = nanoid(8)
      await sql`
        insert into maps (id, user_id, name, nodes, edges)
        values (${id}, ${ctx.userId}, ${clean.name}, ${JSON.stringify(clean.nodes)}::jsonb, ${JSON.stringify(clean.edges)}::jsonb)
      `
      return {
        created: true,
        id,
        url: mapUrl(ctx, id),
        ...describeGraph(clean),
      }
    },
  },

  {
    name: 'rename_map',
    title: 'Rename a map',
    description: 'Change the name of a map.',
    inputSchema: object({ map_id: MAP_ID, name: { type: 'string', maxLength: LIMITS.name } }, ['map_id', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const name = args.str('name', LIMITS.name)
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) => ({ graph: { ...g, name } }))
    },
  },

  {
    name: 'add_step',
    title: 'Add a step',
    description:
      'Add a step to a map. Optionally connect it: `connect_from` draws an arrow from an existing step to the new ' +
      'one, `connect_to` draws one from the new step to an existing step. With both and `insert_between: true`, ' +
      'the new step is spliced into the existing arrow between those two steps (the old arrow is removed and the ' +
      'steps after it shift right to make room). Placed automatically unless `x` and `y` are given.',
    inputSchema: object(
      {
        map_id: MAP_ID,
        ...STEP_PROPERTIES,
        connect_from: { type: 'string', description: 'Id of an existing step that should lead into the new step.' },
        connect_to: { type: 'string', description: 'Id of an existing step the new step should lead to.' },
        insert_between: { type: 'boolean', description: 'Replace the arrow connect_from → connect_to with one through the new step.' },
        x: { type: 'number', description: 'Canvas x position (steps are about 260 apart left to right).' },
        y: { type: 'number', description: 'Canvas y position (rows are about 140 apart).' },
      },
      ['map_id', 'title'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (args, ctx) => {
      const input = {
        ...args.stepFields(),
        title: args.str('title', LIMITS.title),
        connect_from: args.optStr('connect_from', LIMITS.id),
        connect_to: args.optStr('connect_to', LIMITS.id),
        insert_between: args.optBool('insert_between'),
        x: args.optNum('x'),
        y: args.optNum('y'),
      }
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => {
          const { graph, step, removed } = addStep(g, input)
          return {
            graph,
            result: { added_step: { id: step.id, title: step.data.title }, ...(removed ? { removed_connection: removed } : {}) },
          }
        }),
      )
    },
  },

  {
    name: 'update_step',
    title: 'Edit a step',
    description:
      'Change any of a step\'s title, owner, duration, status or notes, or move it on the canvas. Only the fields you ' +
      'send are changed.',
    inputSchema: object(
      {
        map_id: MAP_ID,
        step_id: { type: 'string', description: 'Id of the step, from get_map.' },
        ...STEP_PROPERTIES,
        x: { type: 'number' },
        y: { type: 'number' },
      },
      ['map_id', 'step_id'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const stepId = args.str('step_id', LIMITS.id)
      const input = { ...args.stepFields(), x: args.optNum('x'), y: args.optNum('y') }
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => ({ graph: updateStep(g, stepId, input), result: { updated_step: stepId } })),
      )
    },
  },

  {
    name: 'delete_step',
    title: 'Delete a step',
    description:
      'Remove a step and every connection touching it. With `reconnect: true`, the steps that led into it are ' +
      'connected straight to the steps it led to, so a chain stays unbroken.',
    inputSchema: object(
      {
        map_id: MAP_ID,
        step_id: { type: 'string', description: 'Id of the step, from get_map.' },
        reconnect: { type: 'boolean', description: 'Bridge the gap left by the removed step. Default false.' },
      },
      ['map_id', 'step_id'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const stepId = args.str('step_id', LIMITS.id)
      const reconnect = args.optBool('reconnect') ?? false
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => ({ graph: deleteStep(g, stepId, reconnect), result: { deleted_step: stepId } })),
      )
    },
  },

  {
    name: 'connect_steps',
    title: 'Connect two steps',
    description:
      'Draw an arrow from one step to another, optionally labelled (e.g. a condition such as "if approved"). Set ' +
      '`loop: true` for an arrow that goes back to an earlier step, so it is drawn over the top of the row.',
    inputSchema: object(
      {
        map_id: MAP_ID,
        from_step_id: { type: 'string' },
        to_step_id: { type: 'string' },
        label: { type: 'string', maxLength: LIMITS.title },
        loop: { type: 'boolean' },
      },
      ['map_id', 'from_step_id', 'to_step_id'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    run: async (args, ctx) => {
      const from = args.str('from_step_id', LIMITS.id)
      const to = args.str('to_step_id', LIMITS.id)
      const opts = { label: args.optStr('label', LIMITS.title), loop: args.optBool('loop') }
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => {
          const { graph, edge } = connect(g, from, to, opts)
          return { graph, result: { added_connection: edge.id } }
        }),
      )
    },
  },

  {
    name: 'update_connection',
    title: 'Relabel a connection',
    description: 'Change the label on an arrow. Send an empty string to clear it.',
    inputSchema: object(
      {
        map_id: MAP_ID,
        connection_id: { type: 'string', description: 'Id of the connection, from get_map.' },
        label: { type: 'string', maxLength: LIMITS.title },
      },
      ['map_id', 'connection_id', 'label'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const id = args.str('connection_id', LIMITS.id)
      const label = args.str('label', LIMITS.title)
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => ({ graph: updateConnection(g, id, label), result: { updated_connection: id } })),
      )
    },
  },

  {
    name: 'delete_connection',
    title: 'Remove a connection',
    description: 'Remove one arrow between two steps. The steps themselves stay.',
    inputSchema: object(
      { map_id: MAP_ID, connection_id: { type: 'string', description: 'Id of the connection, from get_map.' } },
      ['map_id', 'connection_id'],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const id = args.str('connection_id', LIMITS.id)
      return mutate(ctx, args.str('map_id', LIMITS.id), (g) =>
        editing(() => ({ graph: deleteConnection(g, id), result: { deleted_connection: id } })),
      )
    },
  },

  {
    name: 'delete_map',
    title: 'Delete a map',
    description:
      'Permanently delete a whole map, along with everyone\'s access to it. Only the map\'s owner can do this, and it ' +
      'cannot be undone — confirm with the user first.',
    inputSchema: object({ map_id: MAP_ID }, ['map_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const { role, doc } = await load(ctx, args.str('map_id', LIMITS.id))
      if (role !== 'owner') throw new ToolError('Only the owner of this map can delete it.')
      await sql`delete from maps where id = ${doc.id} and user_id = ${ctx.userId}`
      return { deleted: true, id: doc.id, name: doc.name }
    },
  },
]

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

export function toolListing() {
  return TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations,
  }))
}

export async function callTool(name: string, rawArgs: unknown, ctx: ToolContext) {
  const tool = TOOLS_BY_NAME.get(name)
  if (!tool) return null
  try {
    const result = await tool.run(new Args(rawArgs), ctx)
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 1) }],
      structuredContent: result,
      isError: false,
    }
  } catch (err) {
    if (err instanceof ToolError) {
      return { content: [{ type: 'text', text: err.message }], isError: true }
    }
    throw err
  }
}
