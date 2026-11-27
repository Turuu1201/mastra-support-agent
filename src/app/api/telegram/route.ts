import crypto from "node:crypto";
import { after } from "next/server";
import { isAuthorized, unauthorized } from "@/lib/guard";
import { handleUpdate, telegramEnabled, tg, webhookSecret, type Update } from "@/lib/telegram";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// Telegram шинэ мессеж бүрийг энд илгээнэ (webhook).
export async function POST(req: Request) {
  if (!telegramEnabled()) return new Response("Telegram бот тохируулаагүй", { status: 404 });
  const given = Buffer.from(req.headers.get("x-telegram-bot-api-secret-token") ?? "");
  const expected = Buffer.from(webhookSecret());
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }
  const update = (await req.json().catch(() => null)) as Update | null;
  // Агент хариулахад хэдэн секунд болдог. Telegram удаан хүлээвэл мессежийг дахин илгээдэг тул
  // эхлээд 200 буцааж, боловсруулалтыг хариу илгээсний дараа үргэлжлүүлнэ.
  if (update) after(() => handleUpdate(update));
  return Response.json({ ok: true });
}

// Нэг удаагийн тохиргоо: нэвтэрсэн хэрэглэгч энэ хаягийг нээхэд Telegram-д webhook-ийн хаягийг бүртгэнэ.
export async function GET(req: Request) {
  if (!isAuthorized(req)) return unauthorized();
  if (!telegramEnabled()) {
    return Response.json({ ok: false, error: "TELEGRAM_BOT_TOKEN тохируулаагүй байна." }, { status: 400 });
  }
  const url = `${new URL(req.url).origin}/api/telegram`;
  const set = await tg("setWebhook", {
    url,
    secret_token: webhookSecret(),
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  await tg("setMyCommands", {
    commands: [
      { command: "start", description: "Танилцуулга" },
      { command: "new", description: "Шинэ яриа эхлүүлэх" },
    ],
  });
  const me = (await tg("getMe")).result as { username?: string } | undefined;
  return Response.json({
    ok: set.ok,
    webhook: url,
    bot: me?.username ? `https://t.me/${me.username}` : null,
    error: set.ok ? undefined : set.description,
  });
}
