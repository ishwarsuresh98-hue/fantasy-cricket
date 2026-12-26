import { describe, it, expect, vi, beforeEach } from 'vitest'
import { KEY, UID, XID, MID, req, fakeAdmin } from './helpers'

let admin: ReturnType<typeof fakeAdmin>
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin }))

import { POST as create } from '@/app/api/xi/users/create/route'
import { POST as perf } from '@/app/api/xi/matches/performance/route'
import { POST as sso } from '@/app/api/xi/sso/token/route'
import { GET as wallet } from '@/app/api/xi/users/[xiUserId]/wallet/route'
import { verifyXiApiKey, safeEqual } from '@/lib/xi/auth'
import { proxy } from '@/proxy'

beforeEach(() => { process.env.XI_API_KEY = KEY; admin = fakeAdmin({}) })

describe('verifyXiApiKey', () => {
  it('accepts only the exact key', () => {
    expect(verifyXiApiKey(req('/api/xi/x'))).toBeNull()
    expect(verifyXiApiKey(req('/api/xi/x', { auth: 'Bearer nope' }))?.status).toBe(401)
    expect(verifyXiApiKey(req('/api/xi/x', { auth: `Bearer ${KEY}x` }))?.status).toBe(401)
    expect(verifyXiApiKey(req('/api/xi/x', { auth: KEY }))?.status).toBe(401)
    expect(verifyXiApiKey(req('/api/xi/x', { auth: null }))?.status).toBe(401)
  })
  it('fails closed (500) when the key is not configured', () => {
    delete process.env.XI_API_KEY
    expect(verifyXiApiKey(req('/api/xi/x'))?.status).toBe(500)
  })
  it('compares in constant time on equal-length digests', () => {
    expect(safeEqual('a', 'a')).toBe(true)
    expect(safeEqual('a', 'ab')).toBe(false)
  })
})

describe('every /api/xi route enforces the bearer key', () => {
  it('returns 401 without a key and never touches the database', async () => {
    const bad = { auth: 'Bearer wrong', body: {} }
    expect((await create(req('/api/xi/users/create', bad))).status).toBe(401)
    expect((await perf(req('/api/xi/matches/performance', bad))).status).toBe(401)
    expect((await sso(req('/api/xi/sso/token', bad))).status).toBe(401)
    const w = await wallet(req('/api/xi/users/x/wallet', { method: 'GET', auth: null }), { params: Promise.resolve({ xiUserId: XID }) })
    expect(w.status).toBe(401)
  })
})

describe('proxy.ts', () => {
  it('lets /api/xi/* through without a login redirect', async () => {
    const res = await proxy(req('/api/xi/users/create', { auth: null, body: {} }))
    expect(res.status).toBe(200)
    expect(res.headers.get('location')).toBeNull()
  })
})

describe('POST /api/xi/users/create (idempotent)', () => {
  const body = { shiftup_user_id: UID, name: 'Sam', email: 'Sam@Example.com' }

  it('creates a new user → 201 already_existed:false, email lower-cased', async () => {
    const calls: { op: string; args: unknown }[] = []
    admin = fakeAdmin({ 'xi_users.select': [{ data: null }], 'xi_users.insert': [{ data: { id: XID } }] }, calls)
    const res = await create(req('/api/xi/users/create', { body }))
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ xi_user_id: XID, already_existed: false })
    expect((calls.find((c) => c.op === 'xi_users.insert')!.args as { email: string }).email).toBe('sam@example.com')
  })

  it('returns 200 already_existed:true (not 409) when the SHIFTUP id exists', async () => {
    admin = fakeAdmin({ 'xi_users.select': [{ data: { id: XID, shiftup_user_id: UID, clubpulse_user_id: UID } }] })
    const res = await create(req('/api/xi/users/create', { body }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ xi_user_id: XID, already_existed: true })
  })

  it('accepts the legacy clubpulse_user_id key', async () => {
    admin = fakeAdmin({ 'xi_users.select': [{ data: { id: XID, shiftup_user_id: UID, clubpulse_user_id: UID } }] })
    const res = await create(req('/api/xi/users/create', { body: { clubpulse_user_id: UID, name: 'Sam', email: 'sam@example.com' } }))
    expect(res.status).toBe(200)
  })

  it('links the SHIFTUP id onto an existing account matched by email', async () => {
    const calls: { op: string; args: unknown }[] = []
    admin = fakeAdmin({
      'xi_users.select': [{ data: null }, { data: null }, { data: { id: XID, shiftup_user_id: null, clubpulse_user_id: null } }],
    }, calls)
    const res = await create(req('/api/xi/users/create', { body }))
    expect(res.status).toBe(200)
    expect((await res.json()).already_existed).toBe(true)
    expect(calls.find((c) => c.op === 'xi_users.update')!.args).toEqual({ shiftup_user_id: UID })
  })

  it('recovers from a concurrent-insert race (23505) with 200', async () => {
    admin = fakeAdmin({
      'xi_users.select': [{ data: null }, { data: null }, { data: null }, { data: { id: XID, shiftup_user_id: UID, clubpulse_user_id: UID } }],
      'xi_users.insert': [{ data: null, error: { code: '23505' } }],
    })
    const res = await create(req('/api/xi/users/create', { body }))
    expect(res.status).toBe(200)
    expect((await res.json()).already_existed).toBe(true)
  })

  it('validates input', async () => {
    expect((await create(req('/api/xi/users/create', { body: { name: 'x', email: 'a@b.co' } }))).status).toBe(400)
    expect((await create(req('/api/xi/users/create', { body: { ...body, shiftup_user_id: 'nope' } }))).status).toBe(400)
    expect((await create(req('/api/xi/users/create', { body: { ...body, email: 'bad' } }))).status).toBe(400)
    expect((await create(req('/api/xi/users/create', { body: '{bad' }))).status).toBe(400)
  })
})

describe('POST /api/xi/matches/performance', () => {
  const ok = { xi_user_id: XID, match_id: MID, match_date: '2026-06-01', opposition: 'Rivals CC', runs_scored: 52, balls_faced: 40,
    fours: 6, sixes: 1, overs_bowled: 3.4, runs_conceded: 22, wickets: 1, catches: 1, run_outs: 0, stumpings: 0, player_of_match: true }

  it('calls the atomic upsert keyed on (xi_user_id, match_id) and returns the delta', async () => {
    const calls: { op: string; args: unknown }[] = []
    admin = fakeAdmin({
      'xi_users.select': [{ data: { id: XID, tier: 'silver' } }],
      'rpc.xi_record_performance': [{ data: { new_wallet_balance: 9, rewards_delta: 9, already_recorded: false } }],
    }, calls)
    const res = await perf(req('/api/xi/matches/performance', { body: ok }))
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j).toMatchObject({ new_wallet_balance: 9, already_recorded: false, tier_multiplier: 1.5 })
    const a = calls.find((c) => c.op === 'rpc.xi_record_performance')!.args as Record<string, unknown>
    expect(a.p_xi_user_id).toBe(XID); expect(a.p_match_id).toBe(MID)
    expect(a.p_stats).toMatchObject({ match_date: '2026-06-01', opposition: 'Rivals CC', overs_bowled: 3.4, runs_conceded: 22, player_of_match: true })
  })

  it('a replay yields the same points and a zero wallet delta', async () => {
    admin = fakeAdmin({
      'xi_users.select': [{ data: { id: XID, tier: 'bronze' } }],
      'rpc.xi_record_performance': [{ data: { new_wallet_balance: 9, rewards_delta: 0, already_recorded: true } }],
    })
    const j = await (await perf(req('/api/xi/matches/performance', { body: ok }))).json()
    expect(j.already_recorded).toBe(true); expect(j.rewards_delta).toBe(0)
  })

  it('rejects bad input and unknown users', async () => {
    expect((await perf(req('/api/xi/matches/performance', { body: { ...ok, match_id: 'x' } }))).status).toBe(400)
    expect((await perf(req('/api/xi/matches/performance', { body: { ...ok, runs_scored: -1 } }))).status).toBe(400)
    expect((await perf(req('/api/xi/matches/performance', { body: { ...ok, overs_bowled: 3.7 } }))).status).toBe(400)
    expect((await perf(req('/api/xi/matches/performance', { body: { ...ok, match_date: '01/06/2026' } }))).status).toBe(400)
    admin = fakeAdmin({ 'xi_users.select': [{ data: null }] })
    expect((await perf(req('/api/xi/matches/performance', { body: ok }))).status).toBe(404)
  })
})
