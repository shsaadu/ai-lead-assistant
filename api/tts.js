const { getSupabase } = require('./_lib/supabase');
const llm = require('./_lib/llm-router');
const rateLimit = require('./_lib/rate-limit');
const { handleCors, originAllowed, ORIGIN_NOT_ALLOWED } = require('./_lib/cors');

// Turns a short assistant reply into natural-sounding speech for the voice
// demo. Only the reply text is sent to the speech provider, never a visitor's
// voice. The browser plays the audio; if this fails the page falls back to the
// device's own voice, so it never blocks a call.

const MAX_TEXT_LENGTH = 500;

module.exports = async function handler(req, res) {
  if (handleCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { text, language, business: businessSlug } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'Some text is required.' });
  if (text.length > MAX_TEXT_LENGTH) return res.status(400).json({ error: `Please keep it under ${MAX_TEXT_LENGTH} characters.` });
  if (!llm.available()) return res.status(503).json({ error: 'Spoken replies are not available right now.' });

  try {
    const supabase = getSupabase();
    const { data: business } = await supabase.from('businesses').select('*').eq('slug', businessSlug || '').maybeSingle();
    if (!business) return res.status(404).json({ error: 'Business configuration not found' });
    if (!originAllowed(req, business)) return res.status(403).json({ error: ORIGIN_NOT_ALLOWED });

    const [visitorOk, businessOk] = await Promise.all([
      rateLimit.allow(supabase, rateLimit.ipKey(req, 'tts'), 60, rateLimit.envInt('TTS_LIMIT_PER_MINUTE', 24)),
      rateLimit.allow(supabase, `tts:biz:${business.id}`, 24 * 60 * 60, rateLimit.envInt('TTS_LIMIT_PER_BUSINESS_PER_DAY', 600))
    ]);
    if (!visitorOk || !businessOk) return res.status(429).json({ error: 'Too many spoken replies just now.' });

    const t0 = Date.now();
    const out = await llm.tts({
      slug: business.slug,
      text: text.trim(),
      lang: typeof language === 'string' ? language.slice(0, 10) : 'en',
      timeoutMs: 12000
    });
    console.log('tts', { business: business.slug, provider: out.provider, ms: Date.now() - t0, chars: text.length, mime: out.mime });
    return res.status(200).json({ audio: out.audio, mime: out.mime, provider: out.provider, ms: Date.now() - t0 });
  } catch (err) {
    console.error('TTS failed:', err.message || err);
    return res.status(502).json({ error: "Couldn't make the voice just now." });
  }
};
