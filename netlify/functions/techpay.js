// /api/techpay — online payment for gift certificates through TechPay's hosted
// checkout (QR Ph: GCash, Maya, bank apps; plus cards if enabled on the account).
//
//   GET  ?action=config&test=1   → { online }  is "Pay online" offered right now?
//   POST ?action=start  {ref}    → { pay_url } TechPay checkout for that gift request
//   GET  ?action=status&ref=GR-… → { paid }    polled by /gift after the customer returns
//   POST ?action=webhook         ← TechPay. Never trusted: we ask TechPay what really
//                                  happened, then settle once (settle_gateway_payment).
//
// Secrets live only in Netlify environment variables:
//   TECHPAY_HOST            api-stg.techpay.com.ph (sandbox) or api.techpay.com.ph (live)
//   TECHPAY_USER / _PASS    API user for that environment (not the dashboard login)
//   TECHPAY_SIGNATURE_KEY   webhook HMAC key (logged for checking, not relied on)
//   TECHPAY_MODE            off | test | on   (test = only shown on /gift?paytest=1)

import crypto from 'node:crypto'
import { sb, json, oops, env, sendEmail, emailShell, esc, IZZA_NUMBER, CHAT_APPS } from './lib/core.js'
import { notifyStudio } from './lib/push.js'

const HOST    = () => process.env.TECHPAY_HOST || 'api-stg.techpay.com.ph'
const USER    = () => process.env.TECHPAY_USER || ''
const PASS    = () => process.env.TECHPAY_PASS || ''
const SIG_KEY = () => process.env.TECHPAY_SIGNATURE_KEY || ''
const MODE    = () => (process.env.TECHPAY_MODE || 'test').toLowerCase()
const PREFIX  = 'BBM'      // identifies Bloom Bar in TechPay settlement reports

const configured = () => Boolean(USER() && PASS())
const isSandbox  = () => HOST().includes('stg')
const online     = (testFlag) => configured() && (MODE() === 'on' || (MODE() === 'test' && testFlag))
const peso       = (n) => '₱' + Number(n).toLocaleString('en-PH')

async function token() {
  const r = await fetch(`https://${HOST()}/v1/biller/token/create`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username: USER(), password: PASS() }),
  })
  const j = await r.json().catch(() => ({}))
  const t = j?.data?.token
  if (!t) throw new Error(`TechPay refused our credentials (${j?.message ?? r.status})`)
  return t
}

async function lookUp(reference) {
  const t = await token()
  const r = await fetch(`https://${HOST()}/v1/biller/transactions?reference_no=${encodeURIComponent(reference)}&per_page=5`,
    { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } })
  const j = await r.json().catch(() => ({}))
  const list = j?.data?.transactions
  if (!Array.isArray(list)) return null
  return list.find((x) => x.reference_no === reference) ?? null
}

const hmacHex = (msg) => SIG_KEY() ? crypto.createHmac('sha256', SIG_KEY()).update(msg).digest('hex') : ''

const makeRef = () => `${PREFIX}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`

// ─── After a verified payment: tell Izza and the buyer ────────────────────────
async function announcePaid(giftId, reference) {
  const rows = await sb(`gift_requests?id=eq.${giftId}&select=*`)
  const g = rows?.[0]
  if (!g) return
  const label = g.gift === 'retouch' ? 'Annual retouch' : 'Brow treatment'
  await notifyStudio({
    title: 'Gift certificate paid online',
    body: `${label} · ${peso(g.amount)} · ready to make the certificate`,
    url: `/?screen=bookings&sec=gifts&ref=${encodeURIComponent(g.ref)}`, tag: g.ref,
  })
  const { owner, studio } = env()
  const app = CHAT_APPS[g.chat_app] || 'Viber'
  await sendEmail({
    to: owner, replyTo: g.email || undefined,
    subject: `Paid online: gift certificate — ${g.buyer_name}`,
    html: emailShell(`
      <p style="font-size:17px;"><strong>Gift certificate paid online</strong></p>
      <p>${esc(g.buyer_name)} paid ${peso(g.amount)} through TechPay for a ${label.toLowerCase()} for <strong>${esc(g.recipient_name)}</strong>.</p>
      <p style="color:#8B7E6C;font-size:13px;">Gift ref ${g.ref} · payment ref ${reference}</p>
      <p>Make the certificate and send it on ${app} (${esc(g.contact)}).</p>
      <p style="margin-top:6px;"><a href="${studio}" style="display:inline-block;background:#1A1612;color:#FFFFFF;text-decoration:none;padding:10px 20px;border-radius:999px;font-size:14px;">Open studio app</a></p>
    `),
  })
  if (g.email) {
    await sendEmail({
      to: g.email, replyTo: owner,
      subject: 'Payment received — your Bloom Bar gift certificate',
      html: emailShell(`
        <p>Hi ${esc(g.buyer_name.split(' ')[0])},</p>
        <p>We've received your payment of <strong>${peso(g.amount)}</strong> for a gift for <strong>${esc(g.recipient_name)}</strong>. Thank you!</p>
        <p>Izza will send you the certificate on <strong>${app}</strong> at <strong>${esc(g.contact)}</strong>.</p>
        <p>Questions? Message her at <strong>${IZZA_NUMBER}</strong> and mention <strong>${g.ref}</strong>.</p>
        <p style="margin-top:22px;">Warmly,<br/><strong>Izza</strong><br/><span style="color:#8B7E6C;font-size:13px;">Bloom Bar MNL</span></p>
      `),
    })
  }
}

export default async (req) => {
  const url = new URL(req.url)
  const action = url.searchParams.get('action')

  // ── Is the online option shown?
  if (action === 'config') {
    return json({ online: online(url.searchParams.get('test') === '1') })
  }

  // ── Has this gift request been paid? (only says yes/no)
  if (action === 'status') {
    const ref = String(url.searchParams.get('ref') || '').slice(0, 12)
    if (!/^GR-[A-Z0-9]{5}$/.test(ref)) return oops('Bad reference')
    try {
      const rows = await sb(`gift_requests?ref=eq.${encodeURIComponent(ref)}&select=paid_online,status`)
      const g = rows?.[0]
      return json({ paid: Boolean(g && (g.paid_online || ['paid', 'issued', 'redeemed'].includes(g.status))) })
    } catch { return oops('Try again', 500) }
  }

  // ── Open TechPay's checkout for one gift request
  if (action === 'start') {
    if (req.method !== 'POST') return oops('Method not allowed', 405)
    let body = {}
    try { body = await req.json() } catch { return oops('Bad request') }
    if (!online(body.test === true)) return oops('Online payment is not available right now. Izza will message you to arrange payment.', 503)
    const ref = String(body.ref || '').slice(0, 12)
    if (!/^GR-[A-Z0-9]{5}$/.test(ref)) return oops('Bad reference')
    let reference = null
    try {
      const rows = await sb(`gift_requests?ref=eq.${encodeURIComponent(ref)}&select=id,ref,amount,status,paid_online`)
      const g = rows?.[0]
      if (!g) return oops('We could not find that request.', 404)
      if (g.paid_online || g.status !== 'new') return oops('This gift certificate is already paid or being handled by Izza.', 409)

      // Amount always comes from our own record, never from the browser.
      reference = makeRef()
      await sb('payments', {
        method: 'POST',
        body: JSON.stringify({ purpose: 'gift', purpose_id: g.id, purpose_ref: g.ref, amount: g.amount,
          gateway_ref: reference, gateway_status: 'pending', is_test: isSandbox() }),
      })

      const site = env().site
      const back = (k) => `${site}/gift?${k}=${encodeURIComponent(g.ref)}`
      const t = await token()
      const r = await fetch(`https://${HOST()}/v1/biller/links/generate`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${t}` },
        body: JSON.stringify({            // no `items`: TechPay then shows one clean total
          amount: Number(g.amount), reference_no: reference,
          success_redirect_url: back('paid'),
          failure_redirect_url: back('payfail'),
          callback_webhook_url: `${site}/api/techpay?action=webhook`,
        }),
      })
      const j = await r.json().catch(() => ({}))
      const payUrl = j?.data?.web_payment_url ?? j?.data?.link_url
      if (!payUrl) {
        await sb(`payments?gateway_ref=eq.${reference}`, { method: 'PATCH', body: JSON.stringify({
          status: 'rejected', gateway_status: 'failed',
          admin_note: `TechPay would not create the payment: ${JSON.stringify(j?.errors ?? j?.message ?? r.status)}`.slice(0, 900) }) })
        console.error('techpay start: no pay url', r.status, j?.message)
        return oops('The payment page would not open. Please try again, or Izza can send GCash details.', 502)
      }
      await sb(`payments?gateway_ref=eq.${reference}`, { method: 'PATCH', body: JSON.stringify({
        gateway_payload: j?.data ?? null, gateway_fee: j?.data?.service_fee ?? null }) })
      return json({ ok: true, pay_url: payUrl, expires_at: j?.data?.link_expires_at ?? null })
    } catch (e) {
      console.error('techpay start:', e)
      if (reference) { try { await sb(`payments?gateway_ref=eq.${reference}&status=eq.pending`, { method: 'PATCH',
        body: JSON.stringify({ status: 'rejected', gateway_status: 'failed', admin_note: String(e.message).slice(0, 300) }) }) } catch {} }
      return oops('The payment page would not open. Please try again, or Izza can send GCash details.', 500)
    }
  }

  // ── TechPay → us. Verify by asking TechPay; settle once; always log.
  if (action === 'webhook') {
    let body = {}
    try { body = await req.json() } catch {}
    const ip = (req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    const data = body?.data ?? {}
    const reference = String(data.reference_no ?? '')
    const claimed   = String(data.status ?? '')
    const received  = String(data.signature ?? '').toLowerCase()
    const expected  = reference ? hmacHex(`${String(data.amount)}@${reference}`) : ''
    const note = async (outcome, ok) => {
      try {
        await sb('rpc/log_gateway_webhook', { method: 'POST', body: JSON.stringify({
          p_ip: ip || null, p_reference: reference || null, p_amount: Number(data.amount) || null,
          p_status: claimed || null, p_sig_recv: received || null, p_sig_exp: expected || null,
          p_ok: ok, p_outcome: outcome, p_payload: body }) })
      } catch {}
    }

    if (!reference.startsWith(PREFIX)) {
      await note(reference ? 'ignored: not a Bloom Bar reference' : 'ignored: no reference', false)
      return reference ? json({ ok: true }) : oops('bad payload', 400)
    }
    let real = null
    try { real = await lookUp(reference) }
    catch (e) { await note(`could not verify: ${e.message}`, false); return oops('retry', 500) }
    if (!real) { await note('REJECTED: TechPay has no such transaction', false); return oops('unknown transaction', 404) }

    const trueStatus = String(real.status ?? '')
    const trueAmount = Number(real.subtotal_amount ?? real.total_amount ?? 0)
    let result
    try {
      result = await sb('rpc/settle_gateway_payment', { method: 'POST', body: JSON.stringify({
        p_reference: reference, p_amount: trueAmount, p_status: trueStatus,
        p_fee: Number(real.service_fee ?? 0) || null, p_payload: { webhook: body, verified: real } }) })
    } catch (e) { await note(`database error: ${e.message}`, true); return oops('retry', 500) }

    await note(`verified: ${trueStatus} ₱${trueAmount} — ${JSON.stringify(result)}` +
      (claimed && claimed !== trueStatus ? ` (webhook claimed '${claimed}')` : '') +
      (expected && received && expected !== received ? ' (signature mismatch)' : ''), true)

    if (result?.fulfilled && result?.purpose === 'gift') {
      try { await announcePaid(result.purpose_id, reference) } catch (e) { console.error('techpay announce:', e) }
    }
    return json({ ok: true })
  }

  return oops('unknown action', 400)
}

export const config = { path: '/api/techpay' }
