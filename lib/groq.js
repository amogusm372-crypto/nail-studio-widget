// Мини-клиент Groq для админки: один запрос, ответ в виде JSON-объекта.
// Модели берём из списка, который отдаёт сам Groq (названия у них меняются), как и в чате.
const BASE = 'https://api.groq.com/openai/v1';
const DEFAULT_MODELS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
const PATTERNS = [/llama-3\.3-70b/, /llama-3\.1-8b/, /gpt-oss-20b/, /gpt-oss-120b/, /llama/, /qwen/, /gemma/];
const EXCLUDE = /whisper|guard|safeguard|tts|playai|orpheus|embed|compound|transcri|speech/i;
const MAX_MODELS = 5;
const MODELS_TTL_MS = 10 * 60 * 1000;

const clean = (v) => (typeof v === 'string' ? v.trim().replace(/^["']+|["']+$/g, '').trim() : '');
const cache = { at: 0, ids: null };

function parseJsonLoose(raw) {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a !== -1 && b > a) {
      try {
        return JSON.parse(text.slice(a, b + 1));
      } catch {
        /* ниже */
      }
    }
  }
  return null;
}

async function discoverModels(apiKey) {
  if (cache.ids && Date.now() - cache.at < MODELS_TTL_MS) return cache.ids;
  try {
    const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const data = await res.json();
    const score = (id) => {
      const i = PATTERNS.findIndex((re) => re.test(id));
      return i === -1 ? 99 : i;
    };
    const ids = (data?.data ?? [])
      .filter((m) => m?.id && m.active !== false && !EXCLUDE.test(m.id))
      .map((m) => m.id)
      .sort((a, b) => score(a) - score(b));
    cache.ids = ids;
    cache.at = Date.now();
    return ids;
  } catch {
    return [];
  }
}

export async function groqJson({ system, user, maxTokens = 1500, timeoutMs = 25000 }) {
  const apiKey = clean(process.env.GROQ_API_KEY);
  if (!apiKey) throw new Error('GROQ_API_KEY не задан');

  const discovered = await discoverModels(apiKey);
  const queue = [...new Set([clean(process.env.GROQ_MODEL), ...(discovered.length ? discovered : DEFAULT_MODELS)].filter(Boolean))].slice(0, MAX_MODELS);

  const attempts = [];
  let rateLimited = 0;
  let retryAfter = 0;

  for (const model of queue) {
    // «Рассуждающие» модели тратят токены на размышления: просим короткие и даём запас.
    const thinking = /gpt-oss|qwen3|deepseek-r1/i.test(model);
    const effort = /gpt-oss/i.test(model);
    const variants = [
      { json: true, effort },
      ...(effort ? [{ json: true, effort: false }] : []),
      { json: false, effort: false },
    ];

    const call = (v) =>
      fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: thinking ? Math.max(maxTokens, 3000) : maxTokens,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          ...(v.json ? { response_format: { type: 'json_object' } } : {}),
          ...(v.effort ? { reasoning_effort: 'low' } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

    try {
      let res;
      let body = '';
      for (const v of variants) {
        res = await call(v);
        body = res.ok ? '' : await res.text().catch(() => '');
        if (res.ok || !(res.status === 400 && /response_format|json|reasoning/i.test(body))) break;
      }

      if (!res.ok) {
        attempts.push(`${model}: ${res.status === 404 ? 'модель не найдена (404)' : `HTTP ${res.status}`}`);
        if (res.status === 429) {
          rateLimited += 1;
          retryAfter = Math.max(retryAfter, Number(res.headers?.get?.('retry-after')) || 0);
        }
        // модель недоступна, слишком большой запрос или лимит: пробуем следующую
        if ([404, 413, 429].includes(res.status) || /model_not_found|decommission/i.test(body)) continue;
        throw new Error(`Groq HTTP ${res.status} (${model})`);
      }

      const data = await res.json();
      const parsed = parseJsonLoose(data?.choices?.[0]?.message?.content);
      if (parsed && typeof parsed === 'object') return parsed;
      attempts.push(`${model}: ответ не JSON`);
    } catch (error) {
      const text = String(error?.message ?? error).replace(apiKey, '***');
      if (/^Groq HTTP/.test(text)) throw new Error(text);
      attempts.push(error?.name === 'TimeoutError' ? `${model}: таймаут` : `${model}: ${text}`);
    }
  }

  // Все модели ответили «слишком много запросов»: говорим об этом прямо.
  if (rateLimited && rateLimited === attempts.length) {
    const wait = retryAfter ? `примерно ${retryAfter >= 60 ? `${Math.ceil(retryAfter / 60)} мин` : `${retryAfter} с`}` : 'минуту-две';
    const err = new Error(
      `Лимит Groq исчерпан (${attempts.join('; ')}). Подождите ${wait} и повторите. Если ошибка держится часами, закончился дневной лимит бесплатного тарифа: он сбросится сам, либо перейдите на платный тариф Groq.`,
    );
    err.rateLimited = true;
    throw err;
  }
  throw new Error(`ИИ недоступен: ${attempts.join('; ') || 'нет моделей'}`);
}
