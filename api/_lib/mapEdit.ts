import { nanoid } from 'nanoid'
import { findBackEdges, totalDuration } from '../../src/graph.js'
import { STATUSES } from '../../src/types.js'
import type { FlowEdge, Status, StepData, StepNode } from '../../src/types.js'

/** Graph edits as plain functions over a document, for the MCP tools.
 *
 * Everything here works on a copy and returns it: the caller writes the result
 * back against the revision it read, and if that write loses a race it simply
 * reruns the edit on the newer document. Validation of the finished document
 * is left to `sanitizeMapInput`, the same gate the website's saves go through. */

export type Graph = { name: string; nodes: StepNode[]; edges: FlowEdge[] }

/** A mistake in what was asked for, phrased for the model to correct itself. */
export class EditError extends Error {}

/** Horizontal distance between steps in a row, and vertical between rows —
 * the same spacing the seeded example map uses. */
const COLUMN = 260
const ROW = 140
const ORIGIN = { x: 80, y: 200 }

export type StepFields = {
  title?: string
  owner?: string
  duration_minutes?: number
  status?: string
  notes?: string
}

function applyFields(data: StepData, fields: StepFields): StepData {
  const next = { ...data }
  if (fields.title !== undefined) next.title = fields.title
  if (fields.owner !== undefined) next.owner = fields.owner
  if (fields.notes !== undefined) next.notes = fields.notes
  if (fields.duration_minutes !== undefined) {
    if (!Number.isFinite(fields.duration_minutes) || fields.duration_minutes < 0) {
      throw new EditError('duration_minutes must be a number of minutes, 0 or more (0 means unset).')
    }
    next.duration = Math.round(fields.duration_minutes)
  }
  if (fields.status !== undefined) {
    if (!(STATUSES as readonly string[]).includes(fields.status)) {
      throw new EditError(`status must be one of: ${STATUSES.join(', ')}.`)
    }
    next.status = fields.status as Status
  }
  return next
}

function blank(): StepData {
  return { title: 'New step', notes: '', owner: '', duration: 0, status: 'not-started' }
}

export function findStep(g: Graph, id: string): StepNode {
  const node = g.nodes.find((n) => n.id === id)
  if (!node) throw new EditError(`There is no step with id "${id}" in this map. Call get_map to see the step ids.`)
  return node
}

function findEdge(g: Graph, id: string): FlowEdge {
  const edge = g.edges.find((e) => e.id === id)
  if (!edge) {
    throw new EditError(`There is no connection with id "${id}" in this map. Call get_map to see the connection ids.`)
  }
  return edge
}

/** Somewhere a new step won't sit on top of an existing one: one column right
 * of the anchor (or of the rightmost step), dropping a row at a time while
 * that spot is taken. */
function placeNear(g: Graph, anchor?: { x: number; y: number }): { x: number; y: number } {
  let spot: { x: number; y: number }
  if (anchor) spot = { x: anchor.x + COLUMN, y: anchor.y }
  else if (g.nodes.length === 0) spot = { ...ORIGIN }
  else {
    const rightmost = g.nodes.reduce((a, b) => (b.position.x > a.position.x ? b : a))
    spot = { x: rightmost.position.x + COLUMN, y: rightmost.position.y }
  }
  const taken = () =>
    g.nodes.some((n) => Math.abs(n.position.x - spot.x) < COLUMN - 60 && Math.abs(n.position.y - spot.y) < ROW - 40)
  while (taken()) spot.y += ROW
  return spot
}

function loopHandles(edge: FlowEdge): FlowEdge {
  return { ...edge, sourceHandle: 'loop', targetHandle: 'back' }
}

export function addStep(
  g: Graph,
  input: StepFields & {
    connect_from?: string
    connect_to?: string
    insert_between?: boolean
    x?: number
    y?: number
  },
): { graph: Graph; step: StepNode; removed?: string } {
  const from = input.connect_from ? findStep(g, input.connect_from) : undefined
  const to = input.connect_to ? findStep(g, input.connect_to) : undefined

  let nodes = g.nodes
  let edges = g.edges
  let removed: string | undefined

  if (input.insert_between) {
    if (!from || !to) throw new EditError('insert_between needs both connect_from and connect_to.')
    const existing = edges.find((e) => e.source === from.id && e.target === to.id)
    if (existing) {
      edges = edges.filter((e) => e.id !== existing.id)
      removed = existing.id
    }
    // Make room: everything from the target's column rightwards moves over one
    // column, so the new step lands in the gap instead of on top of the target.
    if (to.position.x > from.position.x) {
      const cut = from.position.x + COLUMN / 2
      nodes = nodes.map((n) =>
        n.position.x > cut ? { ...n, position: { ...n.position, x: n.position.x + COLUMN } } : n,
      )
    }
  }

  const position =
    input.x !== undefined && input.y !== undefined
      ? { x: input.x, y: input.y }
      : placeNear({ ...g, nodes }, from ? nodes.find((n) => n.id === from.id)!.position : undefined)

  const step: StepNode = {
    id: nanoid(8),
    type: 'step',
    position,
    data: applyFields(blank(), input),
  }
  nodes = [...nodes, step]
  if (from) edges = [...edges, { id: nanoid(8), source: from.id, target: step.id, data: {} }]
  if (to) edges = [...edges, { id: nanoid(8), source: step.id, target: to.id, data: {} }]

  return { graph: { ...g, nodes, edges }, step, removed }
}

export function updateStep(g: Graph, id: string, input: StepFields & { x?: number; y?: number }): Graph {
  findStep(g, id)
  return {
    ...g,
    nodes: g.nodes.map((n) => {
      if (n.id !== id) return n
      const position = {
        x: input.x ?? n.position.x,
        y: input.y ?? n.position.y,
      }
      return { ...n, position, data: applyFields(n.data, input) }
    }),
  }
}

/** Removes a step and every connection touching it. With `reconnect`, each
 * step that led into it is wired to each step it led to, so removing a step
 * from the middle of a chain doesn't break the chain. */
export function deleteStep(g: Graph, id: string, reconnect: boolean): Graph {
  findStep(g, id)
  const loops = findBackEdges(g.nodes, g.edges)
  const incoming = g.edges.filter((e) => e.target === id && e.source !== id && !loops.has(e.id))
  const outgoing = g.edges.filter((e) => e.source === id && e.target !== id && !loops.has(e.id))
  let edges = g.edges.filter((e) => e.source !== id && e.target !== id)
  if (reconnect) {
    for (const a of incoming) {
      for (const b of outgoing) {
        if (edges.some((e) => e.source === a.source && e.target === b.target)) continue
        edges = [...edges, { id: nanoid(8), source: a.source, target: b.target, data: {} }]
      }
    }
  }
  return { ...g, nodes: g.nodes.filter((n) => n.id !== id), edges }
}

export function connect(
  g: Graph,
  fromId: string,
  toId: string,
  opts: { label?: string; loop?: boolean },
): { graph: Graph; edge: FlowEdge } {
  findStep(g, fromId)
  findStep(g, toId)
  const duplicate = g.edges.find((e) => e.source === fromId && e.target === toId)
  if (duplicate) {
    throw new EditError(
      `Those steps are already connected (connection "${duplicate.id}"). Use update_connection to change its label.`,
    )
  }
  let edge: FlowEdge = { id: nanoid(8), source: fromId, target: toId, data: { label: opts.label ?? '' } }
  if (opts.loop) edge = loopHandles(edge)
  return { graph: { ...g, edges: [...g.edges, edge] }, edge }
}

export function updateConnection(g: Graph, id: string, label: string): Graph {
  findEdge(g, id)
  return { ...g, edges: g.edges.map((e) => (e.id === id ? { ...e, data: { ...e.data, label } } : e)) }
}

export function deleteConnection(g: Graph, id: string): Graph {
  findEdge(g, id)
  return { ...g, edges: g.edges.filter((e) => e.id !== id) }
}

/** Builds a whole map in one go, for create_map. Steps are laid out left to
 * right by how far along the flow they are; a connection back to a step listed
 * earlier is treated as a loop and drawn over the top, as the editor would. */
export function buildGraph(
  name: string,
  steps: (StepFields & { key?: string })[],
  connections: { from: string; to: string; label?: string; loop?: boolean }[] | undefined,
): Graph {
  const nodes: StepNode[] = steps.map((s) => ({
    id: nanoid(8),
    type: 'step',
    position: { x: 0, y: 0 },
    data: applyFields(blank(), s),
  }))

  const byKey = new Map<string, number>()
  const byTitle = new Map<string, number | null>()
  steps.forEach((s, i) => {
    if (s.key !== undefined) {
      if (byKey.has(s.key)) throw new EditError(`Two steps share the key "${s.key}".`)
      byKey.set(s.key, i)
    }
    const t = nodes[i].data.title
    byTitle.set(t, byTitle.has(t) ? null : i)
  })
  const resolve = (ref: string, field: string): number => {
    const k = byKey.get(ref)
    if (k !== undefined) return k
    const t = byTitle.get(ref)
    if (t === null) throw new EditError(`${field} "${ref}" matches more than one step title; give the steps keys.`)
    if (t !== undefined) return t
    throw new EditError(`${field} "${ref}" is not the key or title of any step in this map.`)
  }

  // No connections given means "these steps happen in this order".
  const links =
    connections ??
    steps.slice(1).map((_, i) => ({ from: String(i), to: String(i + 1), label: undefined, loop: false, byIndex: true }))

  const resolved = links.map((c) => {
    const byIndex = (c as { byIndex?: boolean }).byIndex
    const from = byIndex ? Number(c.from) : resolve(c.from, 'from')
    const to = byIndex ? Number(c.to) : resolve(c.to, 'to')
    return { from, to, label: c.label, loop: Boolean(c.loop) || to <= from }
  })

  // Column = longest forward path to the step. Forward edges only ever point
  // to a later-listed step, so this is a single pass in list order.
  const column = nodes.map(() => 0)
  for (let i = 0; i < nodes.length; i++) {
    for (const c of resolved) {
      if (!c.loop && c.to === i) column[i] = Math.max(column[i], column[c.from] + 1)
    }
  }
  const rowsUsed = new Map<number, number>()
  nodes.forEach((n, i) => {
    const row = rowsUsed.get(column[i]) ?? 0
    rowsUsed.set(column[i], row + 1)
    n.position = { x: ORIGIN.x + column[i] * COLUMN, y: ORIGIN.y + row * ROW }
  })

  const edges: FlowEdge[] = resolved.map((c) => {
    const edge: FlowEdge = {
      id: nanoid(8),
      source: nodes[c.from].id,
      target: nodes[c.to].id,
      data: { label: c.label ?? '' },
    }
    return c.loop ? loopHandles(edge) : edge
  })

  return { name, nodes, edges }
}

/** The map as the model reads it: steps in reading order (left to right, then
 * top to bottom) and connections marked as loops the same way the editor
 * decides it. Durations are spelled out with their unit so nobody guesses. */
export function describeGraph(g: Graph) {
  const loops = findBackEdges(g.nodes, g.edges)
  const ordered = [...g.nodes].sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y)
  return {
    name: g.name,
    total_duration_minutes: totalDuration(g.nodes),
    steps: ordered.map((n) => ({
      id: n.id,
      title: n.data.title,
      owner: n.data.owner,
      duration_minutes: n.data.duration,
      status: n.data.status,
      notes: n.data.notes,
      x: Math.round(n.position.x),
      y: Math.round(n.position.y),
    })),
    connections: g.edges.map((e) => ({
      id: e.id,
      from: e.source,
      to: e.target,
      label: e.data?.label ?? '',
      is_loop: loops.has(e.id),
    })),
  }
}
