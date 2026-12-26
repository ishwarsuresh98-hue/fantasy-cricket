import { NextRequest } from 'next/server'

export const KEY = 'test-xi-api-key-123'
export const UID = '11111111-1111-4111-8111-111111111111'
export const XID = '22222222-2222-4222-8222-222222222222'
export const MID = '33333333-3333-4333-8333-333333333333'

export function req(url: string, init: { method?: string; auth?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (init.auth !== null) headers.authorization = init.auth ?? `Bearer ${KEY}`
  return new NextRequest(`https://www.the-xi.app${url}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
  })
}

type Result = { data?: unknown; error?: unknown; count?: number }

/** Tiny chainable fake of the Supabase query builder. `script` maps "table.op" → results consumed in order. */
export function fakeAdmin(script: Record<string, Result[]>, calls: { op: string; args: unknown }[] = []) {
  const take = (key: string): Result => {
    const q = script[key]
    return q && q.length ? (q.length > 1 ? q.shift()! : q[0]) : { data: null, error: null }
  }
  const from = (table: string) => {
    let op = 'select'
    const chain: Record<string, unknown> = {}
    const fin = () => Promise.resolve(take(`${table}.${op}`))
    for (const m of ['select', 'eq', 'is', 'gt', 'not', 'order', 'limit', 'in']) chain[m] = () => chain
    chain.insert = (a: unknown) => { op = 'insert'; calls.push({ op: `${table}.insert`, args: a }); return chain }
    chain.update = (a: unknown) => { op = 'update'; calls.push({ op: `${table}.update`, args: a }); return chain }
    chain.maybeSingle = fin
    chain.single = fin
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => fin().then(res, rej)
    return chain
  }
  return {
    from,
    rpc: (name: string, args: unknown) => { calls.push({ op: `rpc.${name}`, args }); return Promise.resolve(take(`rpc.${name}`)) },
    auth: { admin: {} as Record<string, unknown> },
  }
}
