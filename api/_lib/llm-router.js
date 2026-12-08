// Chooses which AI provider answers, and switches by itself when one fails.
//
//   Gemini (primary)  ->  Cloudflare Workers AI (backup)
//
// A provider that times out, is overloaded or has run out of free quota is
// "cooled down" for a few minutes, so the next visitors go straight to the
// backup instead of each waiting for the first one to fail. Everything is
// optional: with only GEMINI_API_KEY set, behaviour is the same as before.
//
// Environment variables (all optional except the Gemini key you already have):
//   GEMINI_API_KEY                 primary provider (already in use)
//   CLOUDFLARE_ACCOUNT_ID          } both needed to switch the backup on
//   CLOUDFLARE_API_TOKEN           } (token needs the "Workers AI" permission)
//   CLOUDFLARE_CHAT_MODEL          default @cf/meta/llama-3.1-8b-instruct-fp8-fast
//   CLOUDFLARE_STT_MODEL           default @cf/openai/whisper-large-v3-turbo
//   LLM_PROVIDERS                  chat order, default "gemini,cloudflare"
//   LLM_STT_PROVIDERS              speech-to-text order, default "cloudflare,gemini"
//   LLM_TTS_PROVIDERS              text-to-speech order, default "gemini,cloudflare"
//   GEMINI_TTS_MODEL / GEMINI_TTS_VOICE   default gemini-2.5-flash-preview-tts / Kore
//   CLOUDFLARE_TTS_MODEL_EN / _ES  defaults @cf/deepgram/aura-2-en / aura-2-es (the old MeloTTS was retired on 2026-11-20)
//   LLM_FALLBACK_SLUGS             businesses allowed to use the free backup,
//                                  comma separated, default "northstar-plumbing"
//                                  ("*" = all). Real clients' customers should
//                                  only ever reach a paid, no-training provider.
//   LLM_FIRST_TIMEOUT_MS           how long the first provider gets when a
//                                  backup exists, default 5000
//   LLM_COOLDOWN_MS / LLM_QUOTA_COOLDOWN_MS   default 120000 / 300000

const gemini = require('./gemini');

const DEFAULT_CF_CHAT_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8-fast';
const DEFAULT_CF_STT_MODEL = '@cf/openai/whisper-large-v3-turbo';

function envInt(name, fallback) {
  const value = parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// When each provider may be tried first again (per server instance).
const cooldown = { gemini: 0, cloudflare: 0 };

function configured(name) {
  if (name === 'gemini') return Boolean(process.env.GEMINI_API_KEY);
  if (name === 'cloudflare') return Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN);
  return false;
}

function fallbackAllowed(slug) {
  const list = String(process.env.LLM_FALLBACK_SLUGS || 'northstar-plumbing')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes('*') || (slug ? list.includes(slug) : false);
}

// Providers to try for this business, best first. Cloudflare is only used for
// businesses on the allow-list; cooled-down providers go to the back.
function plan(slug, task) {
  // Speech-to-text tries Cloudflare's Whisper first (faster in testing); chat tries Gemini first.
  const order =
    task === 'stt'
      ? process.env.LLM_STT_PROVIDERS || 'cloudflare,gemini'
      : task === 'tts'
        ? process.env.LLM_TTS_PROVIDERS || 'gemini,cloudflare'
        : process.env.LLM_PROVIDERS || 'gemini,cloudflare';
  const wanted = String(order)
    .split(',')
    .map((s) => s.trim())
    .filter((name) => name === 'gemini' || name === 'cloudflare');
  const usable = wanted.filter((name) => configured(name) && (name !== 'cloudflare' || fallbackAllowed(slug)));
  const now = Date.now();
  const ready = usable.filter((name) => cooldown[name] <= now);
  const resting = usable.filter((name) => cooldown[name] > now);
  return ready.concat(resting);
}

function available() {
  return configured('gemini') || configured('cloudflare');
}

// Worth resting a provider for? Timeouts, overload and quota yes; a bad
// request (our bug, not theirs) no.
function cooldownFor(err) {
  const status = err && err.status;
  const message = String((err && err.message) || '');
  if (status === 429 || /quota|rate.?limit|exhaust|neurons|too many/i.test(message)) {
    return envInt('LLM_QUOTA_COOLDOWN_MS', 300000);
  }
  if (!status || status >= 500 || /did not respond|timed? ?out|overload|unavailable|fetch failed|network/i.test(message)) {
    return envInt('LLM_COOLDOWN_MS', 120000);
  }
  return 0;
}

async function postJson(url, headers, body, timeoutMs, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { res, data };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`${label} did not respond within ${Math.round(timeoutMs / 100) / 10}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function cloudflareRun(model, body, timeoutMs) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  return postJson(
    `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`,
    { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
    body,
    timeoutMs,
    'Cloudflare'
  ).then(({ res, data }) => {
    if (!res.ok || !data || data.success === false) {
      const detail = data && Array.isArray(data.errors) && data.errors[0] && data.errors[0].message;
      const err = new Error(detail || `Cloudflare request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data.result || {};
  });
}

// A short description of the JSON the model must return, for models that
// don't take a schema (Cloudflare's). The shared parser then reads it.
function schemaPrompt(schema) {
  const props = (schema && schema.properties) || {};
  const lines = Object.keys(props).map((key) => {
    const p = props[key] || {};
    const kind = p.enum ? `one of ${p.enum.join(' | ')}` : String(p.type || 'string').toLowerCase();
    return `- "${key}" (${kind})${p.description ? `: ${p.description}` : ''}`;
  });
  const language = props.reply
    ? '\nIMPORTANT: write the "reply" value in the same language as the visitor\'s latest message (Spanish for a Spanish message, Arabic for an Arabic message), even though these instructions are in English.'
    : '';
  return `\n\nReturn ONLY one JSON object with exactly these keys, and nothing else (no markdown, no code fence, no commentary):\n${lines.join('\n')}${language}`;
}

// Gemini's schema dialect (upper-case types, propertyOrdering) -> standard JSON Schema.
function toJsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  if (schema.type) out.type = String(schema.type).toLowerCase();
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;
  if (schema.items) out.items = toJsonSchema(schema.items);
  if (schema.properties) {
    out.properties = {};
    Object.keys(schema.properties).forEach((k) => {
      out.properties[k] = toJsonSchema(schema.properties[k]);
    });
  }
  return out;
}

// Cloudflare can force valid JSON ("JSON mode"). If it ever rejects the
// setting, we drop it for this instance and rely on the prompt alone.
const cfSupports = { jsonMode: true };

function toCloudflareMessages(systemInstruction, contents, schema) {
  const messages = [];
  const system = (systemInstruction || '') + (schema ? schemaPrompt(schema) : '');
  if (system) messages.push({ role: 'system', content: system });
  (contents || []).forEach((c) => {
    const text = (c.parts || []).map((p) => p.text || '').join('');
    if (text) messages.push({ role: c.role === 'user' ? 'user' : 'assistant', content: text });
  });
  return messages;
}

// Raw 16-bit mono PCM (what Gemini's speech models return) -> a WAV file the
// browser can play. Uses atob/btoa so it works wherever the code runs.
function pcmToWavBase64(pcmBase64, rate) {
  const bin = atob(pcmBase64);
  const len = bin.length;
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const text = (pos, str) => { for (let i = 0; i < str.length; i++) view.setUint8(pos + i, str.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + len, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, len, true);
  let head = '';
  for (let i = 0; i < 44; i++) head += String.fromCharCode(header[i]);
  return btoa(head + bin);
}

// Cloudflare's speech models (Deepgram Aura-2, which replaced the retired MeloTTS)
// cover English and Spanish. Returns the model for a language, or '' when none speaks it.
function cloudflareTtsModel(code) {
  const base = String(code || 'en').toLowerCase().split(/[-_]/)[0];
  if (base === 'en') return process.env.CLOUDFLARE_TTS_MODEL_EN || process.env.CLOUDFLARE_TTS_MODEL || '@cf/deepgram/aura-2-en';
  if (base === 'es') return process.env.CLOUDFLARE_TTS_MODEL_ES || '@cf/deepgram/aura-2-es';
  return '';
}

// Aura-2 answers with the audio file itself, not JSON.
async function cloudflareSpeak(model, text, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
      body: JSON.stringify({ text }),
      signal: controller.signal
    });
    const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
    if (/audio/i.test(type)) {
      if (!res.ok) throw Object.assign(new Error(`Cloudflare speech request failed (${res.status})`), { status: res.status });
      return { audio: Buffer.from(await res.arrayBuffer()).toString('base64'), mime: type.split(';')[0].trim() || 'audio/mpeg' };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || data.success === false) {
      const detail = data && Array.isArray(data.errors) && data.errors[0] && data.errors[0].message;
      throw Object.assign(new Error(detail || `Cloudflare speech request failed (${res.status})`), { status: res.status });
    }
    const audio = data.result && typeof data.result.audio === 'string' ? data.result.audio : '';
    if (!audio) throw new Error('Cloudflare returned no audio');
    return { audio, mime: 'audio/mpeg' };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Cloudflare did not respond within ${Math.round(timeoutMs / 100) / 10}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const providers = {
  gemini: {
    label: 'Gemini',
    generate: (opts) =>
      gemini.generateAnswer(process.env.GEMINI_API_KEY, {
        systemInstruction: opts.systemInstruction,
        contents: opts.contents,
        generationConfig: opts.generationConfig,
        responseSchema: opts.responseSchema,
        timeoutMs: opts.timeoutMs
      }),
    tts: async (opts) => {
      const model = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
      const voice = opts.voice || process.env.GEMINI_TTS_VOICE || 'Kore';
      const { res, data } = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { 'x-goog-api-key': process.env.GEMINI_API_KEY },
        {
          contents: [{ parts: [{ text: `Say this warmly and naturally, like a friendly receptionist on the phone: ${opts.text}` }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }
        },
        opts.timeoutMs,
        'Gemini'
      );
      if (!res.ok) {
        const err = new Error((data && data.error && data.error.message) || `Gemini speech request failed (${res.status})`);
        err.status = res.status;
        throw err;
      }
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      const inline = (parts || []).map((p) => p.inlineData || p.inline_data).filter(Boolean)[0];
      if (!inline || !inline.data) throw new Error('Gemini returned no audio');
      const mime = String(inline.mimeType || inline.mime_type || '');
      const rate = parseInt((mime.match(/rate=(\d+)/) || [])[1], 10) || 24000;
      // Raw PCM is wrapped as WAV; anything already a container is passed through.
      if (/L16|pcm/i.test(mime) || !mime) return { audio: pcmToWavBase64(inline.data, rate), mime: 'audio/wav' };
      return { audio: inline.data, mime };
    },
    transcribe: async (opts) => {
      const { text, structured } = await gemini.generateAnswer(process.env.GEMINI_API_KEY, {
        systemInstruction: opts.instructions,
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'audio/wav', data: opts.audio } }, { text: 'Write down this voice message.' }] }],
        generationConfig: { temperature: 0 },
        responseSchema: opts.schema,
        timeoutMs: opts.timeoutMs
      });
      if (!structured) return { text: String(text || ''), language: '' };
      try {
        const parsed = JSON.parse(text);
        return { text: typeof parsed.text === 'string' ? parsed.text : '', language: typeof parsed.language === 'string' ? parsed.language : '' };
      } catch {
        return { text: '', language: '' };
      }
    }
  },
  cloudflare: {
    label: 'Cloudflare',
    generate: async (opts) => {
      const model = process.env.CLOUDFLARE_CHAT_MODEL || DEFAULT_CF_CHAT_MODEL;
      const gc = opts.generationConfig || {};
      const body = {
        messages: toCloudflareMessages(opts.systemInstruction, opts.contents, opts.responseSchema),
        max_tokens: gc.maxOutputTokens || 700,
        temperature: typeof gc.temperature === 'number' ? gc.temperature : 0.4
      };
      const useJsonMode = Boolean(opts.responseSchema) && cfSupports.jsonMode;
      if (useJsonMode) body.response_format = { type: 'json_schema', json_schema: toJsonSchema(opts.responseSchema) };
      let result;
      try {
        result = await cloudflareRun(model, body, opts.timeoutMs);
      } catch (err) {
        if (useJsonMode && err.status === 400 && /response_format|json.?schema|json mode/i.test(String(err.message))) {
          cfSupports.jsonMode = false;
          console.error('Cloudflare rejected JSON mode, retrying without it:', err.message);
          delete body.response_format;
          result = await cloudflareRun(model, body, opts.timeoutMs);
        } else {
          throw err;
        }
      }
      // The reply is normally a string; some models return the JSON already parsed.
      const raw = result.response !== undefined ? result.response : result.output_text;
      const text = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? JSON.stringify(raw) : '';
      if (!text.trim()) throw new Error('Cloudflare returned an empty reply');
      return { text, structured: Boolean(opts.responseSchema) };
    },
    tts: async (opts) => {
      const model = cloudflareTtsModel(opts.lang);
      if (!model) throw Object.assign(new Error(`Cloudflare voice does not cover language "${opts.lang}"`), { status: 400 });
      return cloudflareSpeak(model, opts.text, opts.timeoutMs);
    },
    transcribe: async (opts) => {
      const model = process.env.CLOUDFLARE_STT_MODEL || DEFAULT_CF_STT_MODEL;
      const result = await cloudflareRun(model, { audio: opts.audio }, opts.timeoutMs);
      const info = result.transcription_info || {};
      return { text: String(result.text || ''), language: String(info.language || '') };
    }
  }
};

function markFailure(name, err) {
  const rest = cooldownFor(err);
  if (rest) cooldown[name] = Date.now() + rest;
  console.error(`LLM ${name} failed${rest ? ` (resting ${Math.round(rest / 1000)}s)` : ''}:`, (err && err.message) || err);
}

// Gives up on a provider that ignores its own timeout.
function withDeadline(promise, ms, label) {
  let timer;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not respond within ${Math.round(ms / 100) / 10}s`)), ms);
  });
  return Promise.race([promise, stop]).finally(() => clearTimeout(timer));
}

// Runs `task(name, timeoutMs)` on each provider in turn until one works.
async function run(slug, totalMs, kind, task) {
  const deadline = Date.now() + totalMs;
  const order = plan(slug, kind);
  if (!order.length) throw new Error('No AI provider is configured');
  const firstMs = envInt('LLM_FIRST_TIMEOUT_MS', 5000);
  let lastError = null;
  for (let i = 0; i < order.length; i++) {
    const name = order[i];
    const remaining = deadline - Date.now();
    if (i > 0 && remaining < 800) break;
    const isLast = i === order.length - 1;
    const timeoutMs = Math.max(800, isLast ? remaining : Math.min(firstMs, remaining));
    const t0 = Date.now();
    try {
      const out = await withDeadline(task(name, timeoutMs), timeoutMs + 700, providers[name].label);
      return { ...out, provider: name, providerMs: Date.now() - t0, attempts: i + 1 };
    } catch (err) {
      lastError = err;
      markFailure(name, err);
    }
  }
  throw lastError || new Error('No AI provider answered');
}

// Text answer. Returns { text, structured, provider, providerMs, attempts }.
function generate(opts) {
  return run(opts.slug, opts.timeoutMs || 15000, 'chat', (name, timeoutMs) => providers[name].generate({ ...opts, timeoutMs }));
}

// Speech to text. Returns { text, language, provider, providerMs, attempts }.
function transcribe(opts) {
  return run(opts.slug, opts.timeoutMs || 20000, 'stt', (name, timeoutMs) => providers[name].transcribe({ ...opts, timeoutMs }));
}

// Text to speech. Returns { audio (base64), mime, provider, providerMs, attempts }.
function tts(opts) {
  return run(opts.slug, opts.timeoutMs || 12000, 'tts', (name, timeoutMs) => providers[name].tts({ ...opts, timeoutMs }));
}

// For tests and the admin: which providers would be used, and are any resting?
function status(slug, kind) {
  const now = Date.now();
  return plan(slug, kind).map((name) => ({ name, restingMs: Math.max(0, cooldown[name] - now) }));
}

function resetForTests() {
  cooldown.gemini = 0;
  cooldown.cloudflare = 0;
  cfSupports.jsonMode = true;
}

module.exports = { generate, transcribe, tts, pcmToWavBase64, cloudflareTtsModel, available, status, plan, schemaPrompt, toJsonSchema, toCloudflareMessages, providers, resetForTests };
