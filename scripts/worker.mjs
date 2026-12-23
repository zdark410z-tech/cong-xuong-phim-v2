const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const parseKeys = (raw) =>
  (raw || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);

const GEMINI_KEYS = parseKeys(process.env.GEMINI_KEYS);
const GROQ_KEYS = parseKeys(process.env.GROQ_KEYS);
const OPENROUTER_KEYS = parseKeys(process.env.OPENROUTER_KEYS);

const GEMINI_MODELS = ["gemini-3.0-flash", "gemini-2.5-flash"];
const GROQ_MODELS = ["llama-3.1-8b-instant", "openai/gpt-oss-120b"];
const OPENROUTER_MODELS = [
  "meta-llama/llama-3.3-70b-instruct",
  "google/gemini-2.5-flash",
  "openrouter/free",
];

console.log(
  `Đã nạp key -> Gemini: ${GEMINI_KEYS.length}, Groq: ${GROQ_KEYS.length}, OpenRouter: ${OPENROUTER_KEYS.length}`
);

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_KEY");
  process.exit(1);
}

const sbHeaders = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  "Content-Type": "application/json",
};

async function sbFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: { ...sbHeaders, ...(options.headers || {}) },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase lỗi ${res.status}: ${errText}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function logFailover(stage, httpStatus, fromModel, toModel, episodeId = null) {
  try {
    await sbFetch("failover_logs", {
      method: "POST",
      body: JSON.stringify({
        episode_id: episodeId,
        stage,
        http_status: Number(httpStatus) || 0,
        from_model: fromModel,
        to_model: toModel,
      }),
    });
  } catch (e) {
    console.warn("Bỏ qua lỗi ghi failover_logs:", e.message);
  }
}

async function callGemini(prompt, key, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  if (!res.ok) {
    const msg = await res.text();
    const err = new Error(`Gemini (${model}) ${res.status}: ${msg.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "";
}

async function callOpenAICompat(url, model, prompt, key, name) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.4,
    }),
  });
  if (!res.ok) {
    const msg = await res.text();
    const err = new Error(`${name} (${model}) ${res.status}: ${msg.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

async function callWithFailover(providerOrder, prompt, episodeId, stage = "script") {
  const errors = [];
  for (let i = 0; i < providerOrder.length; i++) {
    const p = providerOrder[i];
    const nextP = providerOrder[i + 1] || "none";

    if (p === "gemini") {
      if (GEMINI_KEYS.length === 0) {
        errors.push("gemini: chưa có key");
        continue;
      }
      for (const model of GEMINI_MODELS) {
        for (const k of GEMINI_KEYS) {
          try {
            return { provider: "gemini", text: await callGemini(prompt, k, model) };
          } catch (e) {
            console.error("[LỖI GEMINI]", e.message);
            errors.push(e.message);
            await logFailover(stage, e.status || 0, model, nextP, episodeId);
          }
        }
      }
    }

    if (p === "groq") {
      if (GROQ_KEYS.length === 0) {
        errors.push("groq: chưa có key");
        continue;
      }
      for (const model of GROQ_MODELS) {
        for (const k of GROQ_KEYS) {
          try {
            return {
              provider: "groq",
              text: await callOpenAICompat(
                "https://api.groq.com/openai/v1/chat/completions",
                model,
                prompt,
                k,
                "Groq"
              ),
            };
          } catch (e) {
            console.error("[LỖI GROQ]", e.message);
            errors.push(e.message);
            await logFailover(stage, e.status || 0, model, nextP, episodeId);
          }
        }
      }
    }

    if (p === "openrouter") {
      if (OPENROUTER_KEYS.length === 0) {
        errors.push("openrouter: chưa có key");
        continue;
      }
      for (const model of OPENROUTER_MODELS) {
        for (const k of OPENROUTER_KEYS) {
          try {
            return {
              provider: "openrouter",
              text: await callOpenAICompat(
                "https://openrouter.ai/api/v1/chat/completions",
                model,
                prompt,
                k,
                "OpenRouter"
              ),
            };
          } catch (e) {
            console.error("[LỖI OPENROUTER]", e.message);
            errors.push(e.message);
            await logFailover(stage, e.status || 0, model, nextP, episodeId);
          }
        }
      }
    }
  }
  throw new Error("Tất cả API AI đều thất bại: " + errors.join(" | "));
}

function safeParseJson(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  return JSON.parse(cleaned);
}

async function main() {
  console.log("Bắt đầu quét hàng đợi nhà máy phim...");

  const episodes = await sbFetch(
    "episodes?select=id,series_id,chapter_no,title,raw_text,status&status=eq.RAW&order=chapter_no.asc&limit=3"
  );

  if (!episodes || episodes.length === 0) {
    console.log("Không có chương RAW nào chờ xử lý.");
    return;
  }

  for (const ep of episodes) {
    if (!ep.raw_text || ep.raw_text.trim().length < 20) {
      console.log(`Chương ${ep.chapter_no} (${ep.title}) chưa có raw_text — bỏ qua.`);
      continue;
    }

    console.log(`Đang xử lý Chương ${ep.chapter_no}: ${ep.title}`);

    const scriptPrompt = `Bạn là đạo diễn phim hoạt hình. Hãy chuyển chương truyện sau thành JSON gồm mảng "scenes" (3-5 cảnh). Mỗi cảnh có: "scene_no", "setting", "action", "dialogue", "visual_prompt". Chỉ trả về JSON thuần.\n\nTiêu đề: ${ep.title}\nNội dung:\n${ep.raw_text.slice(0, 8000)}`;
    const draft = await callWithFailover(
      ["gemini", "groq", "openrouter"],
      scriptPrompt,
      ep.id,
      "script"
    );

    let scenesJson;
    try {
      scenesJson = safeParseJson(draft.text);
    } catch {
      scenesJson = { raw_output: draft.text, writer: draft.provider };
    }

    const judgePrompt = `Chấm điểm kịch bản phân cảnh sau theo thang 1.0 đến 5.0 (cần > 3.0 để đạt). Chỉ trả về JSON thuần: {"score": 4.2, "comment": "nhận xét ngắn bằng tiếng Việt"}\n\nKịch bản:\n${JSON.stringify(scenesJson).slice(0, 6000)}`;

    const judges = [
      ["groq", "openrouter", "gemini"],
      ["openrouter", "groq", "gemini"],
      ["gemini", "groq", "openrouter"],
    ];

    const scores = [];
    for (const order of judges) {
      try {
        const res = await callWithFailover(order, judgePrompt, ep.id, "judge");
        const parsed = safeParseJson(res.text);
        if (typeof parsed.score === "number") scores.push(parsed.score);
      } catch (e) {
        console.warn("Một giám khảo lỗi:", e.message);
      }
    }

    const avgScore =
      scores.length > 0
        ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2))
        : 0;

    const newStatus = avgScore > 3.0 ? "APPROVED" : "REVIEW";

    await sbFetch(`episodes?id=eq.${ep.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        scenes_json: scenesJson,
        status: newStatus,
      }),
    });

    console.log(
      `Hoàn tất Chương ${ep.chapter_no}: điểm TB ${avgScore} -> trạng thái ${newStatus}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
