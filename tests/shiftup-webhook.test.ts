import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { sendShiftupWebhook, signWebhookBody, classifyRank, percentileFor, eventIdFor, DEFAULT_SHIFTUP_WEBHOOK_URL, type ContestEvent } from '@/lib/shiftup/webhook'

const ev: ContestEvent = { event_id: 'e', event_type: 'contest_winner', xi_user_id: 'u', contest_id: 'c', match_id: 'm', rank: 1, percentile: 100, is_prize_contest: true }

beforeEach(() => { process.env.XI_WEBHOOK_SECRET = 'whsec'; delete process.env.SHIFTUP_WEBHOOK_URL })
afterEach(() => vi.restoreAllMocks())

describe('signing', () => {
  it('produces sha256=<hmac hex> over the exact body', () => {
    const body = JSON.stringify(ev)
    expect(signWebhookBody(body, 'whsec')).toBe('sha256=' + createHmac('sha256', 'whsec').update(body).digest('hex'))
  })
})

describe('sendShiftupWebhook', () => {
  it('POSTs the signed body to the default SHIFTUP url', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }))
    expect(await sendShiftupWebhook(ev)).toBe(true)
    const [url, init] = f.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(DEFAULT_SHIFTUP_WEBHOOK_URL)
    const h = init.headers as Record<string, string>
    expect(h['X-XI-Signature']).toBe(signWebhookBody(init.body as string, 'whsec'))
    expect(JSON.parse(init.body as string)).toEqual(ev)
  })
  it('honours SHIFTUP_WEBHOOK_URL', async () => {
    process.env.SHIFTUP_WEBHOOK_URL = 'https://example.test/hook'
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))
    await sendShiftupWebhook(ev)
    expect(f.mock.calls[0][0]).toBe('https://example.test/hook')
  })
  it('swallows network errors, non-2xx and a missing secret', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('boom'))
    await expect(sendShiftupWebhook(ev)).resolves.toBe(false)
    f.mockResolvedValue(new Response('no', { status: 500 }))
    await expect(sendShiftupWebhook(ev)).resolves.toBe(false)
    delete process.env.XI_WEBHOOK_SECRET
    f.mockClear()
    await expect(sendShiftupWebhook(ev)).resolves.toBe(false)
    expect(f).not.toHaveBeenCalled()   // never sends unsigned
  })
})

describe('event classification', () => {
  it('maps rank → most specific event', () => {
    expect(classifyRank(1, 40)).toBe('contest_winner')
    expect(classifyRank(2, 40)).toBe('contest_top_3')
    expect(classifyRank(3, 40)).toBe('contest_top_3')
    expect(classifyRank(10, 40)).toBe('contest_top_25')
    expect(classifyRank(11, 40)).toBeNull()
    expect(classifyRank(1, 1)).toBe('contest_winner')
    expect(classifyRank(0, 5)).toBeNull()
  })
  it('percentile is 100 for the best rank', () => {
    expect(percentileFor(1, 40)).toBe(100)
    expect(percentileFor(10, 40)).toBe(77.5)
  })
  it('event ids are deterministic per (type, contest, user)', () => {
    expect(eventIdFor('contest_entered', 'c', 'u')).toBe(eventIdFor('contest_entered', 'c', 'u'))
    expect(eventIdFor('contest_entered', 'c', 'u')).not.toBe(eventIdFor('contest_top_3', 'c', 'u'))
  })
})
