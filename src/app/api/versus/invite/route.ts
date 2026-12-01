import { randomBytes } from 'node:crypto';
import { sameOrigin } from '@/lib/http';
import { INVITE_PATTERN } from '@/lib/versus-invite';
import { CodeTaken, randomCode, versusFailure, versusPlayer, versusStore } from '@/lib/versus-store';
const json = (data: unknown) => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });

// POST {} opens an invite for this player; POST { code } joins a friend's invite.
export async function POST(request: Request) {
  if (!sameOrigin(request)) return Response.json({ error: '허용되지 않은 요청입니다.' }, { status: 403 });
  try {
    const text = await request.text();
    if (text.length > 200) return Response.json({ error: '잘못된 요청입니다.' }, { status: 400 });
    const body = text ? JSON.parse(text) : {};
    const store = versusStore(), player = await versusPlayer();
    if (body?.code !== undefined) {
      if (typeof body.code !== 'string' || !INVITE_PATTERN.test(body.code)) return Response.json({ error: '초대 코드가 올바르지 않아요.' }, { status: 400 });
      return json(await store.joinInvite(player, body.code, randomBytes(4).readUInt32LE() || 1));
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try { return json(await store.createInvite(player, randomCode())); }
      catch (error) { if (!(error instanceof CodeTaken)) throw error; }
    }
    return Response.json({ error: '초대를 만들지 못했어요. 다시 시도해 주세요.' }, { status: 503 });
  } catch (error) { return versusFailure(error); }
}
