// Vercel serverless-функция: ИИ для SPLife внутри Telegram. Работает с разными провайдерами.
// Обязательно: BOT_TOKEN, ALLOWED_IDS (Telegram ID через запятую) и ключ ХОТЯ БЫ ОДНОГО провайдера:
//   ANTHROPIC_API_KEY | OPENAI_API_KEY | GEMINI_API_KEY | XAI_API_KEY (Grok) | OPENROUTER_API_KEY | AI_API_KEY (+AI_BASE_URL)
// Можно задать НЕСКОЛЬКО ключей: если один ИИ не ответил (лимит, ошибка), запрос уйдёт к следующему.
// Необязательно: AI_PROVIDER (кто первый), AI_ORDER (порядок через запятую, напр. "anthropic,openai,gemini"),
//   MODEL_QUICK, MODEL_DEFAULT (модели только для первого провайдера),
//   OPENAI_MODEL, GEMINI_MODEL, XAI_MODEL, ANTHROPIC_MODEL, OPENROUTER_MODEL — своя модель для конкретного ИИ (если старую отключили)
const crypto = require("crypto");

const PROVIDERS = {
  anthropic: { key: "ANTHROPIC_API_KEY", quick: "claude-haiku-5-5", main: "claude-sonnet-5-5" },
  openai: { key: "OPENAI_API_KEY", base: "https://api.openai.com/v1", quick: "gpt-4o-mini", main: "gpt-4o" },
  gemini: { key: "GEMINI_API_KEY", quick: "gemini-3.8-flash", main: "gemini-3.8-flash" },
  openrouter: { key: "OPENROUTER_API_KEY", base: "https://openrouter.ai/api/v1", quick: "openai/gpt-4o-mini", main: "anthropic/claude-sonnet-4.5" },
  xai: { key: "XAI_API_KEY", base: "https://api.x.ai/v1", quick: "grok-4.3", main: "grok-4.6" }, // Grok
  custom: { key: "AI_API_KEY", quick: "", main: "" }, // любой OpenAI-совместимый: DeepSeek, Groq, Mistral... нужен AI_BASE_URL и MODEL_*
};

// Все провайдеры, у которых есть ключ, в порядке попыток
function providerChain(env) {
  const order = [(env.AI_PROVIDER || ""), ...(env.AI_ORDER || "").split(","), ...Object.keys(PROVIDERS)]
    .map(x => x.trim().toLowerCase()).filter(n => PROVIDERS[n] && env[PROVIDERS[n].key]);
  return [...new Set(order)];
}

function checkInitData(initData, botToken) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const calc = crypto.createHmac("sha256", secret).update(str).digest("hex");
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(p.get("auth_date") || 0) > 86400) return null;
  try { return JSON.parse(p.get("user") || "null"); } catch (e) { return null; }
}

async function call(name, env, model, messages, img, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs); // сколько осталось из общего лимита функции
  const key = env[PROVIDERS[name].key];
  const img64 = img && img.data ? img : null;
  if (name === "anthropic") {
    const ms = messages.map(m => ({ ...m }));
    if (img64) ms[ms.length - 1].content = [{ type: "image", source: { type: "base64", media_type: img64.type, data: img64.data } }, { type: "text", text: ms[ms.length - 1].content }];
    const r = await fetch("https://api.anthropic.com/v1/messages", { signal, method: "POST", headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: 1500, messages: ms }) });
    const d = await r.json(); if (!r.ok) throw new Error(d.error && d.error.message);
    return (d.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  }
  if (name === "gemini") {
    const contents = messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
    if (img64) contents[contents.length - 1].parts.unshift({ inline_data: { mime_type: img64.type, data: img64.data } });
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { signal, method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify({ contents }) });
    const d = await r.json(); if (!r.ok) throw new Error(d.error && d.error.message);
    return (((d.candidates || [])[0] || {}).content || { parts: [] }).parts.map(p => p.text || "").join("");
  }
  // OpenAI и совместимые (openai, xai/Grok, openrouter, custom)
  const base = (name === "custom" ? env.AI_BASE_URL : PROVIDERS[name].base || "").replace(/\/$/, "");
  if (!base) throw new Error("AI_BASE_URL не задан");
  const ms = messages.map(m => ({ ...m }));
  if (img64) ms[ms.length - 1].content = [{ type: "text", text: ms[ms.length - 1].content }, { type: "image_url", image_url: { url: `data:${img64.type};base64,${img64.data}` } }];
  const r = await fetch(base + "/chat/completions", { signal, method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key }, body: JSON.stringify({ model, messages: ms, max_tokens: 1500 }) });
  const d = await r.json(); if (!r.ok) throw new Error(d.error && (d.error.message || d.error));
  return (((d.choices || [])[0] || {}).message || {}).content || "";
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const env = process.env, chain = providerChain(env), name = chain[0] || null;
  if (req.method === "GET") return res.status(200).json({ ok: !!(env.BOT_TOKEN && name), provider: name, providers: chain, bot: !!env.BOT_TOKEN, key: !!name, allowed: !!(env.ALLOWED_IDS || "").trim() });
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  if (!env.BOT_TOKEN || !name) return res.status(500).json({ error: "not_configured" });

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  const user = checkInitData(body.initData, env.BOT_TOKEN);
  if (!user) return res.status(401).json({ error: "unauthorized" });
  const allowed = (env.ALLOWED_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
  if (!allowed.includes(String(user.id))) return res.status(403).json({ error: "forbidden", userId: user.id });

  const messages = (body.messages || []).slice(-20).map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content).slice(0, 12000) }));
  if (!messages.length) return res.status(400).json({ error: "empty" });
  const quick = body.tier === "quick", img = body.image ? { data: body.image, type: body.mediaType || "image/jpeg" } : null;
  const errors = [], deadline = Date.now() + 55000; // общий лимит 55 с (функция живёт до 60 с)
  for (const [i, n] of chain.entries()) {
    const P = PROVIDERS[n];
    const custom = i === 0 ? (quick ? env.MODEL_QUICK : env.MODEL_DEFAULT) : ""; // свои модели — только для первого
    const model = custom || env[n.toUpperCase() + "_MODEL"] || (quick ? P.quick : P.main);
    if (!model) { errors.push(`${n}: не задана модель`); continue; }
    try {
      const left = deadline - Date.now();
      if (left < 3000) { errors.push(`${n}: не хватило времени`); break; }
      const last = i === chain.length - 1;
      const text = await call(n, env, model, messages, img, last ? left : Math.min(left, 30000)); // последнему ИИ — всё оставшееся время
      if (!text) throw new Error("пустой ответ");
      return res.status(200).json({ text, provider: n });
    } catch (e) {
      errors.push(`${n}: ${String(e && e.message || e).slice(0, 150)}`); // пробуем следующий ИИ
    }
  }
  return res.status(502).json({ error: "upstream", detail: errors.join(" | ").slice(0, 400) });
};
