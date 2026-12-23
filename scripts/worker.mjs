const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_KEY");
  process.exit(1);
}

const headers = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  "Content-Type": "application/json",
};

async function sbFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase lỗi ${res.status}: ${errText}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function main() {
  console.log("Bắt đầu quét hàng đợi nhà máy phim...");

  // 1. Lấy các chương đang ở trạng thái RAW có nội dung raw_text
  const episodes = await sbFetch(
    "episodes?select=id,series_id,chapter_no,title,raw_text,status&status=eq.RAW&order=chapter_no.asc&limit=5"
  );

  if (!episodes || episodes.length === 0) {
    console.log("Không có chương RAW nào chờ xử lý.");
    return;
  }

  for (const ep of episodes) {
    if (!ep.raw_text || ep.raw_text.trim().length === 0) {
      console.log(`Chương ${ep.chapter_no} (${ep.title}) chưa có raw_text — bỏ qua.`);
      continue;
    }

    console.log(`Đang sẵn sàng xử lý Chương ${ep.chapter_no}: ${ep.title}`);
    // Tại đây sẽ nối các API AI (Gemini/Groq/OpenRouter) để:
    // - Sinh kịch bản/cảnh quay -> cập nhật scenes_json
    // - Gọi Hội đồng 3 giám khảo chấm chéo (điểm > 3.0)
    // - Ghi log vào bảng failover_logs nếu gặp lỗi 429
  }

  console.log("Hoàn tất lượt quét.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
