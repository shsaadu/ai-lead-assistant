// Shared Gemini API helpers used by both the public chat endpoint and the
// admin document-indexing endpoint.

const EMBED_MODEL = 'gemini-embedding-001';
// Set GEMINI_CHAT_MODEL in Vercel to switch models without a code change
// (e.g. a faster "flash-lite" model if replies are slow on the free tier).
const CHAT_MODEL = process.env.GEMINI_CHAT_MODEL || 'gemini-3.5-flash';
const EMBED_DIMENSIONS = 768; // must match the `vector(768)` column in supabase/schema.sql

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Gemini's free tier sometimes takes 30s+ to answer. Every request gets a hard
// deadline so a slow response turns into a handled error (and a fallback
// reply) instead of the whole serverless function timing out.
async function postJson(url, apiKey, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    return { res, data: await res.json() };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Gemini did not respond within ${timeoutMs / 1000}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Gemini accepts at most 100 texts per batchEmbedContents call.
const EMBED_BATCH_SIZE = 100;

async function embedTexts(apiKey, texts, taskType = 'RETRIEVAL_DOCUMENT', { timeoutMs = 25000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const embeddings = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH_SIZE) {
    const requests = texts.slice(start, start + EMBED_BATCH_SIZE).map((text) => ({
      model: `models/${EMBED_MODEL}`,
      content: { parts: [{ text: String(text).slice(0, 6000) }] },
      taskType,
      outputDimensionality: EMBED_DIMENSIONS
    }));
    const { res, data } = await postJson(
      `${API_BASE}/${EMBED_MODEL}:batchEmbedContents`,
      apiKey,
      { requests },
      Math.max(1000, deadline - Date.now())
    );
    if (!res.ok) throw new Error((data && data.error && data.error.message) || 'Embedding request failed');
    embeddings.push(...(data.embeddings || []).map((e) => e.values || []));
  }
  return embeddings;
}

// Optional request features, tried in this order of preference. Short
// FAQ-style answers don't benefit from the model "thinking" first, and a JSON
// schema lets the model report intent/hand-off alongside its reply. If the
// model rejects one with a 400, retry without it and remember that, so later
// requests on this instance don't pay for a failed call first.
const THINKING_CONFIG = { thinkingLevel: 'minimal' };
const supported = { thinking: true, schema: true };

// Returns { text, structured }: `structured` is true when the model was asked
// for JSON matching `responseSchema` (the caller parses `text`).
async function generateAnswer(apiKey, { systemInstruction, contents, generationConfig, responseSchema, timeoutMs = 15000 }) {
  const deadline = Date.now() + timeoutMs;
  const url = `${API_BASE}/${CHAT_MODEL}:generateContent`;

  for (;;) {
    const useThinking = supported.thinking;
    const useSchema = Boolean(responseSchema) && supported.schema;

    const config = { ...(generationConfig || {}) };
    if (useThinking) config.thinkingConfig = THINKING_CONFIG;
    if (useSchema) {
      config.responseMimeType = 'application/json';
      config.responseSchema = responseSchema;
    }
    const body = { contents, generationConfig: config };
    if (systemInstruction) body.system_instruction = { parts: [{ text: systemInstruction }] };

    // Whatever time is left of the overall deadline (at least 1s).
    const { res, data } = await postJson(url, apiKey, body, Math.max(1000, deadline - Date.now()));
    const message = (data && data.error && data.error.message) || 'Gemini request failed';

    if (res.status === 400 && (useThinking || useSchema)) {
      // Drop the feature the error names; if it names neither, drop thinking
      // first, then the schema.
      const blamesSchema = /schema|mime|response_?(mime|schema)/i.test(message);
      const drop = useSchema && (blamesSchema || !useThinking) ? 'schema' : 'thinking';
      console.error(`Gemini (${CHAT_MODEL}) rejected ${drop} setting, retrying without it:`, message);
      supported[drop] = false;
      continue;
    }

    if (!res.ok) {
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    const candidate = data.candidates && data.candidates[0];
    const parts = candidate && candidate.content && candidate.content.parts;
    return { text: (parts || []).map((p) => p.text || '').join(''), structured: useSchema };
  }
}

module.exports = { embedTexts, generateAnswer, EMBED_DIMENSIONS, CHAT_MODEL };
