import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

type Entry = { id: string; status: 'waiting' | 'matched'; matchId: string | null; role: 'host' | 'guest' | null; seed: number | null };

test('matchmaking pairs two players and relays signals only within the match', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    await db.exec(await readFile(new URL('../supabase/migrations/202611020001_versus_matchmaking.sql', import.meta.url), 'utf8'));
    const call = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ r: T }>(`select ${sql} as r`, params)).rows[0].r;
    await db.exec('set role service_role');

    const a = await call<Entry>('versus_enqueue($1, $2)', ['alice', 11]);
    assert.equal(a.status, 'waiting');
    const again = await call<Entry>('versus_enqueue($1, $2)', ['alice', 12]);
    assert.equal(again.status, 'waiting', 'a player never matches themself');
    assert.equal(await call('versus_poll($1, $2)', [a.id, 'alice']), null, 'requeueing replaces the old ticket');

    const b = await call<Entry>('versus_enqueue($1, $2)', ['bob', 13]);
    assert.equal(b.status, 'matched');
    assert.equal(b.role, 'guest');
    const host = await call<Entry>('versus_poll($1, $2)', [again.id, 'alice']);
    assert.deepEqual([host.status, host.role, host.matchId, host.seed], ['matched', 'host', b.matchId, 13]);
    assert.equal(await call('versus_poll($1, $2)', [b.id, 'mallory']), null, 'tickets are bound to their player');

    await call('versus_post_signal($1, $2, $3)', [b.matchId, 'alice', JSON.stringify({ type: 'offer', sdp: 'x' })]);
    assert.deepEqual(await call('versus_read_signals($1, $2, 0)', [b.matchId, 'alice']), [], 'own signals are not echoed');
    const received = await call<{ id: number; payload: { type: string } }[]>('versus_read_signals($1, $2, 0)', [b.matchId, 'bob']);
    assert.equal(received[0].payload.type, 'offer');
    assert.deepEqual(await call('versus_read_signals($1, $2, $3)', [b.matchId, 'bob', received[0].id]), []);
    await assert.rejects(() => call('versus_post_signal($1, $2, $3)', [b.matchId, 'mallory', '{}']), /not a match member/);
    await assert.rejects(() => call('versus_read_signals($1, $2, 0)', [b.matchId, 'mallory']), /not a match member/);
    for (let i = 0; i < 20; i++) await call('versus_post_signal($1, $2, $3)', [b.matchId, 'bob', '{}']);
    await assert.rejects(() => call('versus_post_signal($1, $2, $3)', [b.matchId, 'bob', '{}']), /too many signals/);

    const c = await call<Entry>('versus_enqueue($1, $2)', ['carol', 14]);
    await db.exec(`update versus_queue set seen_at = now() - interval '30 seconds' where id = '${c.id}'`);
    assert.equal((await call<Entry>('versus_enqueue($1, $2)', ['dave', 15])).status, 'waiting', 'abandoned tickets are skipped');
    await call('versus_cancel($1, $2)', [c.id, 'carol']);
    assert.equal(await call('versus_poll($1, $2)', [c.id, 'carol']), null);

    await db.exec('reset role; set role anon');
    await assert.rejects(() => db.query('select * from versus_queue'), /permission denied/);
    await assert.rejects(() => db.query(`select versus_enqueue('eve', 1)`), /permission denied/);
  } finally { await db.close(); }
});

test('friend invites pair exactly one friend and stay out of random matchmaking', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const file of ['202611020001_versus_matchmaking.sql', '202611240001_versus_invites.sql'])
      await db.exec(await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8'));
    const call = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ r: T }>(`select ${sql} as r`, params)).rows[0].r;
    await db.exec('set role service_role');

    const invite = await call<Entry & { invite: string }>('versus_create_invite($1, $2)', ['alice', 'ABC234']);
    assert.deepEqual([invite.status, invite.invite], ['waiting', 'ABC234']);
    await assert.rejects(() => call('versus_create_invite($1, $2)', ['bob', 'ABC234']), /duplicate key/, 'codes are unique');
    await assert.rejects(() => call('versus_create_invite($1, $2)', ['bob', 'abc1o0']), /check constraint/, 'look-alike characters are rejected');
    assert.equal((await call<Entry>('versus_enqueue($1, $2)', ['stranger', 5])).status, 'waiting', 'a stranger never lands in an invite');
    await assert.rejects(() => call('versus_join_invite($1, $2, $3)', ['alice', 'ABC234', 7]), /own invite/);

    const friend = await call<Entry>('versus_join_invite($1, $2, $3)', ['bob', 'ABC234', 7]);
    assert.deepEqual([friend.status, friend.role, friend.seed], ['matched', 'guest', 7]);
    const host = await call<Entry>('versus_poll($1, $2)', [invite.id, 'alice']);
    assert.deepEqual([host.status, host.role, host.matchId], ['matched', 'host', friend.matchId]);
    await assert.rejects(() => call('versus_join_invite($1, $2, $3)', ['carol', 'ABC234', 8]), /invite not found/, 'only one friend can join');

    await call('versus_post_signal($1, $2, $3)', [friend.matchId, 'alice', JSON.stringify({ type: 'offer', sdp: 'x' })]);
    assert.equal((await call<unknown[]>('versus_read_signals($1, $2, 0)', [friend.matchId, 'bob'])).length, 1, 'signaling works for invited matches');

    // The host may be away sharing the link: an invite outlives the 8s random-queue window.
    const away = await call<Entry>('versus_create_invite($1, $2)', ['dave', 'XYZ789']);
    await db.exec(`update versus_queue set seen_at = now() - interval '5 minutes' where id = '${away.id}'`);
    assert.equal((await call<Entry>('versus_join_invite($1, $2, $3)', ['erin', 'XYZ789', 9])).status, 'matched');
    const stale = await call<Entry>('versus_create_invite($1, $2)', ['frank', 'QRS456']);
    await db.exec(`update versus_queue set seen_at = now() - interval '11 minutes' where id = '${stale.id}'`);
    await assert.rejects(() => call('versus_join_invite($1, $2, $3)', ['gina', 'QRS456', 10]), /invite not found/, 'invites expire');

    await db.exec('reset role; set role anon');
    await assert.rejects(() => db.query(`select versus_create_invite('eve', 'EVE234')`), /permission denied/);
    await assert.rejects(() => db.query(`select versus_join_invite('eve', 'ABC234', 1)`), /permission denied/);
  } finally { await db.close(); }
});

test('rooms seat up to five guests, each with its own signaling pair', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const file of ['202611020001_versus_matchmaking.sql', '202611240001_versus_invites.sql', '202611260001_versus_rooms.sql'])
      await db.exec(await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8'));
    const call = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ r: T }>(`select ${sql} as r`, params)).rows[0].r;
    await db.exec('set role service_role');
    type Pair = { matchId: string };
    const poll = (drop: string[] = []) => call<Pair[]>('versus_poll_room($1, $2, $3)', ['host', 'RXM234', drop]);

    assert.deepEqual(await call('versus_create_room($1, $2)', ['host', 'RXM234']), { code: 'RXM234' });
    await assert.rejects(() => call('versus_create_room($1, $2)', ['other', 'RXM234']), /duplicate key/, 'codes are unique');
    await assert.rejects(() => call('versus_join_room($1, $2)', ['host', 'RXM234']), /own room/);
    await assert.rejects(() => call('versus_join_room($1, $2)', ['g1', 'NNNE23']), /room not found/);
    assert.deepEqual(await poll(), []);

    const guests: Entry[] = [];
    for (const name of ['g1', 'g2', 'g3', 'g4', 'g5']) guests.push(await call<Entry>('versus_join_room($1, $2)', [name, 'RXM234']));
    assert.ok(guests.every(guest => guest.status === 'matched' && guest.role === 'guest'));
    assert.equal(new Set(guests.map(guest => guest.matchId)).size, 5, 'one pair per guest');
    await assert.rejects(() => call('versus_join_room($1, $2)', ['g6', 'RXM234']), /room full/);
    assert.deepEqual((await poll()).map(pair => pair.matchId), guests.map(guest => guest.matchId));

    // Each pair signals privately between the host and that guest.
    await call('versus_post_signal($1, $2, $3)', [guests[0].matchId, 'host', JSON.stringify({ type: 'offer', sdp: 'one' })]);
    assert.equal((await call<unknown[]>('versus_read_signals($1, $2, 0)', [guests[0].matchId, 'g1'])).length, 1);
    await assert.rejects(() => call('versus_read_signals($1, $2, 0)', [guests[0].matchId, 'g2']), /not a match member/);

    // A guest rejoining replaces their pair; a dropped pair frees its seat.
    const again = await call<Entry>('versus_join_room($1, $2)', ['g2', 'RXM234']);
    assert.notEqual(again.matchId, guests[1].matchId);
    assert.equal((await poll()).length, 5);
    assert.equal((await poll([guests[0].matchId!])).length, 4);
    assert.equal((await call<Entry>('versus_join_room($1, $2)', ['g6', 'RXM234'])).status, 'matched');
    assert.equal((await call<unknown[]>('versus_poll_room($1, $2, $3)', ['host', 'RXM234', null])).length, 5);

    // Room pairs never show up in random matchmaking, and only the host can poll or close.
    assert.equal((await call<Entry>('versus_enqueue($1, $2)', ['stranger', 5])).status, 'waiting');
    await assert.rejects(() => call('versus_poll_room($1, $2, $3)', ['g1', 'RXM234', []]), /room not found/);
    await call('versus_close_room($1, $2)', ['g1', 'RXM234']);
    assert.equal((await poll()).length, 5, 'a guest cannot close the room');
    await call('versus_close_room($1, $2)', ['host', 'RXM234']);
    await assert.rejects(() => poll(), /room not found/);
    assert.equal((await db.query<{ n: number }>(`select count(*)::int as n from versus_queue where room is not null`)).rows[0].n, 0, 'closing removes the pairs');

    // Rooms expire when the host stops polling; a host has one room at a time.
    await call('versus_create_room($1, $2)', ['host', 'RXM456']);
    await call('versus_create_room($1, $2)', ['host', 'RXM678']);
    await assert.rejects(() => call('versus_join_room($1, $2)', ['g1', 'RXM456']), /room not found/);
    await db.exec(`update versus_rooms set seen_at = now() - interval '11 minutes' where code = 'RXM678'`);
    await assert.rejects(() => call('versus_join_room($1, $2)', ['g1', 'RXM678']), /room not found/);

    await db.exec('reset role; set role anon');
    await assert.rejects(() => db.query('select * from versus_rooms'), /permission denied/);
    await assert.rejects(() => db.query(`select versus_join_room('eve', 'RXM678')`), /permission denied/);
  } finally { await db.close(); }
});
