import crypto from "node:crypto";
import { mastra, hasGeminiKey } from "@/mastra";
import { getDb } from "./db";
import { rateLimit } from "./guard";

// Telegram бот: вэб чаттай ижил агентыг Telegram-аар ашиглана.
// Telegram шинэ мессеж бүрийг /api/telegram руу илгээдэг (webhook).

const token = () => process.env.TELEGRAM_BOT_TOKEN ?? "";
export const telegramEnabled = () => token() !== "";

/** Webhook-ийн хүсэлт үнэхээр Telegram-аас ирснийг шалгах нууц. Bot token-оос гаргадаг тул тусад нь тохируулах шаардлагагүй. */
export const webhookSecret = () => crypto.createHash("sha256").update(`tg-webhook:${token()}`).digest("hex");

type TgResult = { ok: boolean; description?: string; result?: unknown };

export async function tg(method: string, body: Record<string, unknown> = {}): Promise<TgResult> {
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResult;
  if (!json.ok) console.error(`Telegram ${method} амжилтгүй: ${json.description}`);
  return json;
}

// --- Төлөв: чат бүрийн одоогийн яриа, хүлээгдэж буй зөвшөөрлүүд ---

let tables: Promise<unknown> | null = null;
async function db() {
  const client = await getDb();
  tables ??= client
    .executeMultiple(
      `CREATE TABLE IF NOT EXISTS tg_chats (chat_id TEXT PRIMARY KEY, thread TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS tg_approvals (
         id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, run_id TEXT NOT NULL,
         tool_call_id TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL
       );`,
    )
    .catch((e) => {
      tables = null;
      throw e;
    });
  await tables;
  return client;
}

async function currentThread(chatId: string, fresh = false): Promise<string> {
  const client = await db();
  if (!fresh) {
    const { rows } = await client.execute({ sql: "SELECT thread FROM tg_chats WHERE chat_id = ?", args: [chatId] });
    if (rows[0]) return String(rows[0].thread);
  }
  const thread = `tg-${chatId}-${Date.now()}`;
  await client.execute({
    sql: "INSERT INTO tg_chats (chat_id, thread) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET thread = excluded.thread",
    args: [chatId, thread],
  });
  return thread;
}

// --- Telegram-аас ирэх өгөгдлийн хэлбэр (хэрэглэдэг талбарууд л) ---

export type Update = {
  message?: { chat: { id: number; type: string }; text?: string };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } };
};

type Output = {
  text?: string;
  finishReason?: string;
  runId?: string;
  // Мэргэжилтэн агентын дотор зогссон бол жинхэнэ tool-ийн нэр, оролт delegatedToolName болон дотоод suspendPayload-д байна.
  suspendPayload?: {
    toolCallId?: string;
    toolName?: string;
    args?: Record<string, unknown>;
    delegatedToolName?: string;
    suspendPayload?: { args?: Record<string, unknown> };
  };
};

const HELP = `Сайн байна уу! Би ТехМаркет дэлгүүрийн туслах.

Дараах зүйлд тусална:
• Бараа хайх: «1 саяас доош үнэтэй утас юу байна?»
• Захиалга шалгах: «ORD-1002 захиалга маань хаана явж байна?»
• Захиалга цуцлах: «ORD-1004 захиалгаа цуцлмаар байна»
• Баталгаа, хүргэлт, төлбөрийн нөхцөл: «Орон нутагт хүргэлт хэд хоног болох вэ?»

/new — шинэ яриа эхлүүлэх`;

const MINUTE = 60_000;
const envInt = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};

/** Чат бүрд минутын, бүх хэрэглэгчид өдрийн хязгаар (вэб чаттай нэг тоолуур). */
function limited(chatId: string): string | null {
  const perMinute = rateLimit(`tg:${chatId}`, envInt("CHAT_LIMIT_PER_MINUTE", 4), MINUTE);
  if (!perMinute.ok) return `Хэт олон мессеж илгээлээ. ${perMinute.retryAfter} секундын дараа дахин оролдоно уу.`;
  const perDay = rateLimit("chat:all", envInt("CHAT_LIMIT_PER_DAY", 200), 24 * 60 * MINUTE);
  if (!perDay.ok) return "Өнөөдрийн хүсэлтийн хязгаар дууслаа. Маргааш дахин оролдоно уу.";
  return null;
}

/** Агент ажиллаж байх хооронд «бичиж байна…» төлөвийг харуулна (Telegram 5 секунд тутам сунгуулахыг шаарддаг). */
async function whileTyping<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const ping = () => void tg("sendChatAction", { chat_id: chatId, action: "typing" });
  ping();
  const timer = setInterval(ping, 4500);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

async function sendText(chatId: string, text: string, extra: Record<string, unknown> = {}) {
  // Telegram нэг мессежид 4096 тэмдэгт зөвшөөрдөг.
  const parts = text.match(/[\s\S]{1,4000}/g) ?? [""];
  for (const [i, part] of parts.entries()) {
    await tg("sendMessage", { chat_id: chatId, text: part, ...(i === parts.length - 1 ? extra : {}) });
  }
}

/** Агентын хариуг илгээнэ. Tool зөвшөөрөл хүлээж зогссон бол товчтой мессеж илгээнэ (human-in-the-loop). */
async function deliver(chatId: string, out: Output) {
  if (out.finishReason === "suspended" && out.runId && out.suspendPayload?.toolCallId) {
    const { toolCallId } = out.suspendPayload;
    const toolName = out.suspendPayload.delegatedToolName ?? out.suspendPayload.toolName;
    const args = out.suspendPayload.suspendPayload?.args ?? out.suspendPayload.args;
    const summary =
      toolName === "cancelOrder" && args?.orderId
        ? `${String(args.orderId)} захиалгыг цуцлах`
        : `${toolName ?? "үйлдэл"} ${JSON.stringify(args ?? {})}`;
    const id = crypto.randomBytes(8).toString("hex");
    const client = await db();
    await client.execute({
      sql: "INSERT INTO tg_approvals (id, chat_id, run_id, tool_call_id, summary, created_at) VALUES (?,?,?,?,?,?)",
      args: [id, chatId, out.runId, toolCallId, summary, new Date().toISOString()],
    });
    await sendText(chatId, `⚠️ Зөвшөөрөл шаардлагатай\n\n${summary} гэж байна. Энэ үйлдлийг буцаах боломжгүй. Үргэлжлүүлэх үү?`, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Зөвшөөрөх", callback_data: `ok:${id}` },
            { text: "🚫 Татгалзах", callback_data: `no:${id}` },
          ],
        ],
      },
    });
    return;
  }
  await sendText(chatId, out.text?.trim() || "Уучлаарай, хариу гаргаж чадсангүй. Дахин оролдоно уу.");
}

async function onMessage(chatId: string, text: string) {
  if (text === "/start" || text === "/help") return sendText(chatId, HELP);
  if (text === "/new") {
    await currentThread(chatId, true);
    return sendText(chatId, "Шинэ яриа эхэллээ. Асуултаа бичнэ үү.");
  }
  if (!hasGeminiKey) return sendText(chatId, "Серверт Gemini API түлхүүр тохируулаагүй байна.");
  const wait = limited(chatId);
  if (wait) return sendText(chatId, wait);

  const agent = mastra.getAgent("supportAgent");
  const thread = await currentThread(chatId);
  const out = (await whileTyping(chatId, () =>
    agent.generate(text, { memory: { thread, resource: `tg-${chatId}` }, maxSteps: 6 }),
  )) as unknown as Output;
  await deliver(chatId, out);
}

async function onDecision(q: NonNullable<Update["callback_query"]>) {
  const chatId = String(q.message?.chat.id ?? "");
  const [action, id] = (q.data ?? "").split(":");
  const client = await db();
  const { rows } = await client.execute({
    sql: "SELECT run_id, tool_call_id, summary FROM tg_approvals WHERE id = ? AND chat_id = ?",
    args: [id ?? "", chatId],
  });
  const row = rows[0];
  if (!row || (action !== "ok" && action !== "no")) {
    await tg("answerCallbackQuery", { callback_query_id: q.id, text: "Энэ хүсэлт хүчингүй болсон байна." });
    return;
  }
  // Нэг товчийг хоёр удаа дарахаас сэргийлж бичлэгийг эхлээд устгана.
  const del = await client.execute({ sql: "DELETE FROM tg_approvals WHERE id = ?", args: [id] });
  if (del.rowsAffected === 0) return;

  const approved = action === "ok";
  await tg("answerCallbackQuery", { callback_query_id: q.id });
  await tg("editMessageText", {
    chat_id: chatId,
    message_id: q.message?.message_id,
    text: `${approved ? "✅ Зөвшөөрсөн" : "🚫 Татгалзсан"}: ${String(row.summary)}`,
  });

  const agent = mastra.getAgent("supportAgent");
  const ref = { runId: String(row.run_id), toolCallId: String(row.tool_call_id) };
  const out = (await whileTyping(chatId, () =>
    approved
      ? agent.approveToolCallGenerate(ref)
      : agent.declineToolCallGenerate({ ...ref, reason: "Хэрэглэгч цуцлахаас татгалзсан" }),
  )) as unknown as Output;
  await deliver(chatId, out);
}

/** Telegram-аас ирсэн нэг үйл явдлыг боловсруулна. */
export async function handleUpdate(update: Update) {
  const chatId = String(update.message?.chat.id ?? update.callback_query?.message?.chat.id ?? "");
  if (!chatId) return;
  try {
    if (update.callback_query) return await onDecision(update.callback_query);
    const msg = update.message;
    if (!msg) return;
    // Бүлгийн чатад хариулахгүй: хэн нэгний захиалгыг бусдад харуулахгүйн тулд.
    if (msg.chat.type !== "private") return;
    if (!msg.text) return await sendText(chatId, "Одоогоор зөвхөн текст мессеж ойлгоно.");
    await onMessage(chatId, msg.text.trim());
  } catch (e) {
    console.error("Telegram update боловсруулахад алдаа:", e);
    await sendText(chatId, "Алдаа гарлаа. Хэсэг хугацааны дараа дахин оролдоно уу.");
  }
}
