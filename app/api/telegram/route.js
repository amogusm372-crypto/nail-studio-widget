// Webhook бота: на /start отвечает пользователю его chat_id.
// Так владелец бизнеса узнаёт свой chat_id и присылает его вам (вписываете в админке).
// Регистрация (один раз; подставьте свои значения):
//   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<сайт>/api/telegram&secret_token=<TELEGRAM_WEBHOOK_SECRET>
import { NextResponse } from 'next/server';
import { tgApi } from '../../../lib/telegram.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const clean = (v) => (typeof v === 'string' ? v.trim().replace(/^["']+|["']+$/g, '').trim() : '');

export async function POST(req) {
  const secret = clean(process.env.TELEGRAM_WEBHOOK_SECRET);
  if (!secret || req.headers.get('x-telegram-bot-api-secret-token') !== secret) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const update = await req.json().catch(() => null);

  try {
    // Старые сообщения могли содержать кнопку «Взять в работу»: просто гасим индикатор загрузки.
    if (update?.callback_query?.id) {
      await tgApi('answerCallbackQuery', { callback_query_id: update.callback_query.id });
      return NextResponse.json({ ok: true });
    }

    const msg = update?.message;
    const chatId = msg?.chat?.id;
    const text = typeof msg?.text === 'string' ? msg.text : '';
    if (chatId && text.startsWith('/start')) {
      const sent = await tgApi('sendMessage', {
        chat_id: chatId,
        text: `Вітаю! Це бот, який надсилатиме вам заявки з чату.\n\nВаш chat_id: ${chatId}\n\nНадішліть це число тому, хто вас підключає.`,
      });
      if (!sent.ok) console.error(`[tg-webhook] sendMessage: ${sent.description}`);
    }
  } catch (error) {
    console.error('[tg-webhook] ошибка:', String(error?.message ?? error));
  }

  // Telegram всегда ждёт 200, иначе будет повторять доставку.
  return NextResponse.json({ ok: true });
}
