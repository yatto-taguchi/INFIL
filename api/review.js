// Review form -> Resend email to owner (2027-01-02)
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  const { name, email, product, rating, message, publish, honey } = req.body || {};
  if (honey) return res.status(200).json({ ok: true });
  const clean = (v, max) => String(v || '').trim().slice(0, max);
  const n = clean(name, 100), e = clean(email, 200), p = clean(product, 100), m = clean(message, 5000);
  const r = Number(rating);
  if (!n || !m || !p || !(r >= 1 && r <= 5) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) {
    return res.status(400).json({ error: 'invalid input' });
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) return res.status(500).json({ error: 'mail not configured' });
  const stars = '★'.repeat(r) + '☆'.repeat(5 - r);
  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'INFILL レビュー <onboarding@resend.dev>',
      to: ['taguchihayato.8810@gmail.com'],
      reply_to: e,
      subject: `【INFILL】レビュー ${stars} ${p}: ${n} 様`,
      text: `商品: ${p}\n評価: ${stars} (${r}/5)\nお名前: ${n}\nメール: ${e}\nサイト掲載OK: ${publish ? 'はい' : 'いいえ'}\n\n${m}\n\n※500円オフクーポンの発行・送信をお願いします。\n`,
    }),
  });
  if (!resp.ok) return res.status(502).json({ error: 'send failed' });
  return res.status(200).json({ ok: true });
}
