// Contact form -> Resend email to owner (2027-01-02)
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  const { name, email, message, honey } = req.body || {};
  if (honey) return res.status(200).json({ ok: true });
  const clean = (v, max) => String(v || '').trim().slice(0, max);
  const n = clean(name, 100), e = clean(email, 200), m = clean(message, 5000);
  if (!n || !m || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) {
    return res.status(400).json({ error: 'invalid input' });
  }
  const key = process.env.RESEND_API_KEY;
  if (!key) return res.status(500).json({ error: 'mail not configured' });
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'INFILL お問い合わせ <onboarding@resend.dev>',
      to: ['taguchihayato.8810@gmail.com'],
      reply_to: e,
      subject: `【INFILL】お問い合わせ: ${n} 様`,
      text: `お名前: ${n}\nメール: ${e}\n\n${m}\n`,
    }),
  });
  if (!r.ok) return res.status(502).json({ error: 'send failed' });
  return res.status(200).json({ ok: true });
}
