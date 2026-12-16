// GET /api/glance — what Izza's iPhone widget shows: how many requests wait for
// her, and the next confirmed appointments. Counts, dates, times and service
// names only: no client names, contacts or notes, since it needs no login.

import { sb, json, oops, todayManila, addDays } from './lib/core.js'

export default async () => {
  try {
    const today = todayManila()
    const until = addDays(today, 30)
    const [pending, checks, gifts, next] = await Promise.all([
      sb('bookings?status=eq.pending&select=id'),
      sb('consult_requests?status=eq.new&select=id'),
      sb('gift_requests?status=in.(new,paid)&select=status'),
      sb(`bookings?status=eq.confirmed&booking_date=gte.${today}&booking_date=lte.${until}` +
         '&select=booking_date,start_time,service_name&order=booking_date.asc,start_time.asc&limit=12'),
    ])
    return new Response(JSON.stringify({
      today,
      requests: pending.length,
      checks: checks.length,
      gifts: gifts.length,
      giftsPaid: gifts.filter(g => g.status === 'paid').length,
      next: next.map(b => ({ date: b.booking_date, time: String(b.start_time).slice(0, 5), service: b.service_name })),
    }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' } })
  } catch (e) {
    console.error('glance:', e)
    return oops('unavailable', 500)
  }
}

export const config = { path: '/api/glance' }
