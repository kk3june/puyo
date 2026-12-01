import { sameOrigin } from '@/lib/http';
import { INVITE_PATTERN } from '@/lib/versus-invite';
import { CodeTaken, randomCode, versusFailure, versusPlayer, versusStore } from '@/lib/versus-store';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const json = (data: unknown) => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
const bad = (error: string) => Response.json({ error }, { status: 400 });

// Rooms for up to six friends. POST { action }:
//   create            the caller hosts a new room
//   poll  { code, drop } host heartbeat; lists guests to connect, forgets dropped pairs
//   join  { code }    the caller takes a guest seat
//   close { code }    the host closes the room
export async function POST(request: Request) {
  if (!sameOrigin(request)) return Response.json({ error: '허용되지 않은 요청입니다.' }, { status: 403 });
  try {
    const text = await request.text();
    if (text.length > 1000) return bad('잘못된 요청입니다.');
    const body = text ? JSON.parse(text) : {};
    const store = versusStore(), player = await versusPlayer();
    if (body?.action === 'create') {
      for (let attempt = 0; attempt < 5; attempt++) {
        try { return json(await store.createRoom(player, randomCode())); }
        catch (error) { if (!(error instanceof CodeTaken)) throw error; }
      }
      return Response.json({ error: '방을 만들지 못했어요. 다시 시도해 주세요.' }, { status: 503 });
    }
    if (typeof body?.code !== 'string' || !INVITE_PATTERN.test(body.code)) return bad('방 코드가 올바르지 않아요.');
    switch (body.action) {
      case 'join': return json(await store.joinRoom(player, body.code));
      case 'close': await store.closeRoom(player, body.code); return json({ ok: true });
      case 'poll': {
        const drop = body.drop ?? [];
        if (!Array.isArray(drop) || drop.length > 10 || !drop.every(id => typeof id === 'string' && UUID.test(id))) return bad('잘못된 요청입니다.');
        return json(await store.pollRoom(player, body.code, drop));
      }
      default: return bad('잘못된 요청입니다.');
    }
  } catch (error) { return versusFailure(error); }
}
