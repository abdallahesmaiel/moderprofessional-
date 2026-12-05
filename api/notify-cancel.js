// إشعار صاحب المتجر على واتساب عند رفض/إلغاء طلب من لوحة التحكم (CallMeBot).
// متغيرات Vercel: CALLMEBOT_APIKEY و OWNER_WHATSAPP (بصيغة دولية بدون +).
// يعيد دائمًا 200 حتى لا يعطل الرفض لو الإشعار فشل.
const { requireAdmin, onlyPost } = require('./lib/auth');
const DEFAULT_ENDPOINT = 'https://api.callmebot.com/whatsapp.php';

const money = (n) => (Number(n) || 0).toFixed(2) + ' ج';

function ownerText(b) {
  const lines = [
    '🚫 رفض طلب (من لوحة التحكم)',
    'رقم الطلب: #' + String(b.orderId || '').slice(-8),
    'العميل: ' + (b.name || '—'),
    'الهاتف: ' + (b.phone || '—'),
    'الإجمالي: ' + money(b.total)
  ];
  const reason = String(b.reason || '').trim();
  if (reason) lines.push('السبب: ' + reason.slice(0, 120));
  const details = String(b.details || '').trim();
  if (details) lines.push('ملاحظات: ' + details.slice(0, 120));
  return lines.join('\n');
}

module.exports = async function handler(req, res) {
  if (!onlyPost(req, res)) return;
  const user = await requireAdmin(req, res);
  if (!user) return;

  const b = req.body || {};
  const apikey = String(process.env.CALLMEBOT_APIKEY || '').trim();
  const phone = String(process.env.OWNER_WHATSAPP || '').replace(/\D/g, '');
  const text = ownerText(b);
  if (!apikey || !phone) { res.status(200).json({ ok: true, sent: false, reason: 'not_configured' }); return; }

  const base = String(process.env.CALLMEBOT_ENDPOINT || DEFAULT_ENDPOINT);
  const url = base + '?phone=' + encodeURIComponent('+' + phone) + '&text=' + encodeURIComponent(text) + '&apikey=' + encodeURIComponent(apikey);
  try {
    const r = await fetch(url, { method: 'GET' });
    const body = String(await r.text().catch(() => '')).slice(0, 200);
    const sent = r.ok && !/error/i.test(body);
    if (!sent) console.error('callmebot not sent', r.status, body);
    res.status(200).json({ ok: true, sent, status: r.status });
  } catch (e) {
    console.error('callmebot network', e && e.message);
    res.status(200).json({ ok: true, sent: false, reason: 'network' });
  }
};
