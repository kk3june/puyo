import 'server-only';
import { randomInt, randomUUID } from 'node:crypto';
import { cookies } from 'next/headers';
import { database } from './supabase/server';
import { INVITE_ALPHABET } from './versus-invite';

export type Role = 'host' | 'guest';
export type QueueEntry = { id: string; status: 'waiting' | 'matched'; matchId: string | null; role: Role | null; seed: number | null; invite?: string | null };
export type Signal = { id: number; payload: unknown };
export interface VersusStore {
  enqueue(player: string, seed: number): Promise<QueueEntry>;
  poll(id: string, player: string): Promise<QueueEntry | null>;
  cancel(id: string, player: string): Promise<void>;
  postSignal(matchId: string, player: string, payload: unknown): Promise<void>;
  readSignals(matchId: string, player: string, after: number): Promise<Signal[]>;
  /** Opens a friend invite; throws CodeTaken if the code is in use. */
  createInvite(player: string, code: string): Promise<QueueEntry>;
  joinInvite(player: string, code: string, seed: number): Promise<QueueEntry>;
  /** Opens a room for up to five guests; throws CodeTaken if the code is in use. */
  createRoom(player: string, code: string): Promise<{ code: string }>;
  /** Host heartbeat: drops the given pairs and lists the guests waiting to connect. */
  pollRoom(player: string, code: string, drop: string[]): Promise<RoomPair[]>;
  joinRoom(player: string, code: string): Promise<QueueEntry>;
  closeRoom(player: string, code: string): Promise<void>;
}
export type RoomPair = { matchId: string };
export class VersusError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
/** A fresh 6-character invite or room code. */
export const randomCode = () => Array.from({ length: 6 }, () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]).join('');
/** An invite or room code is already in use; retry with another. */
export class CodeTaken extends Error {}
const INVITE_GONE = new VersusError('초대가 만료됐거나 이미 다른 사람이 들어갔어요. 친구에게 새 링크를 받아 주세요.', 404);
const ROOM_GONE = new VersusError('방이 닫혔거나 찾을 수 없어요. 친구에게 새 링크를 받아 주세요.', 404);
const ROOM_FULL = new VersusError('방이 가득 찼어요. 최대 6명까지 함께할 수 있어요.', 409);
const OWN_ROOM = new VersusError('내가 만든 방이에요. 친구에게 링크를 보내 주세요.', 409);
const OWN_INVITE = new VersusError('내가 만든 초대 링크예요. 친구에게 보내 주세요.', 409);

const supabaseConfigured = () => !!(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await database().rpc(name, args);
  if (error) {
    if (error.code === '42501') throw new VersusError('대전 참가자가 아닙니다.', 403);
    if (error.code === '54000') throw new VersusError('연결 요청이 너무 많습니다.', 429);
    const room = name.includes('room');
    if (error.code === 'P0002') throw room ? ROOM_GONE : INVITE_GONE;
    if (error.code === '22023') throw room ? OWN_ROOM : OWN_INVITE;
    if (error.code === '53400') throw ROOM_FULL;
    if (error.code === '23505') throw new CodeTaken();
    throw new VersusError('매칭 서버에 연결하지 못했어요.', 502);
  }
  return data as T;
}

const supabaseStore: VersusStore = {
  enqueue: (player, seed) => rpc('versus_enqueue', { p_player: player, p_seed: seed }),
  poll: (id, player) => rpc('versus_poll', { p_id: id, p_player: player }),
  cancel: (id, player) => rpc('versus_cancel', { p_id: id, p_player: player }),
  postSignal: (matchId, player, payload) => rpc('versus_post_signal', { p_match: matchId, p_player: player, p_payload: payload }),
  readSignals: (matchId, player, after) => rpc('versus_read_signals', { p_match: matchId, p_player: player, p_after: after }),
  createInvite: (player, code) => rpc('versus_create_invite', { p_player: player, p_code: code }),
  joinInvite: (player, code, seed) => rpc('versus_join_invite', { p_player: player, p_code: code, p_seed: seed }),
  createRoom: (player, code) => rpc('versus_create_room', { p_player: player, p_code: code }),
  pollRoom: (player, code, drop) => rpc('versus_poll_room', { p_player: player, p_code: code, p_drop: drop }),
  joinRoom: (player, code) => rpc('versus_join_room', { p_player: player, p_code: code }),
  closeRoom: (player, code) => rpc('versus_close_room', { p_player: player, p_code: code }),
};

// Single-process fallback for local development without Supabase. It mirrors
// the SQL functions in supabase/migrations/*_versus_*.sql.
type MemoryRow = { id: string; player: string; created: number; seen: number; matchId: string | null; role: Role | null; seed: number | null; invite: string | null; room?: string };
type MemoryRoom = { code: string; host: string; seen: number };
type MemoryState = { queue: MemoryRow[]; signals: { id: number; matchId: string; sender: Role; payload: unknown; created: number }[]; nextSignal: number; rooms?: MemoryRoom[] };
const memory: MemoryState = ((globalThis as { __puyoVersus?: MemoryState }).__puyoVersus ??= { queue: [], signals: [], nextSignal: 1 });
const rooms = () => (memory.rooms ??= []);
const removeRoom = (code: string) => {
  memory.rooms = rooms().filter(room => room.code !== code);
  memory.queue = memory.queue.filter(row => row.room !== code);
};
const entry = (row: MemoryRow): QueueEntry => ({ id: row.id, status: row.matchId ? 'matched' : 'waiting', matchId: row.matchId, role: row.role, seed: row.seed });
const sweep = (player: string, now: number) => {
  memory.queue = memory.queue.filter(row => row.seen >= now - 600_000 && !(row.player === player && !row.matchId));
  memory.signals = memory.signals.filter(signal => signal.created >= now - 600_000);
};
function memberRole(matchId: string, player: string) {
  const role = memory.queue.find(row => row.matchId === matchId && row.player === player)?.role;
  if (!role) throw new VersusError('대전 참가자가 아닙니다.', 403);
  return role;
}
const memoryStore: VersusStore = {
  async enqueue(player, seed) {
    const now = Date.now();
    sweep(player, now);
    const other = memory.queue.find(row => !row.matchId && !row.invite && row.player !== player && row.seen > now - 8_000);
    const mine: MemoryRow = { id: randomUUID(), player, created: now, seen: now, matchId: null, role: null, seed: null, invite: null };
    if (other) {
      const matchId = randomUUID();
      Object.assign(other, { matchId, role: 'host', seed });
      Object.assign(mine, { matchId, role: 'guest', seed });
    }
    memory.queue.push(mine);
    return entry(mine);
  },
  async poll(id, player) {
    const row = memory.queue.find(candidate => candidate.id === id && candidate.player === player);
    if (!row) return null;
    row.seen = Date.now();
    return entry(row);
  },
  async cancel(id, player) {
    memory.queue = memory.queue.filter(row => !(row.id === id && row.player === player && !row.matchId));
  },
  async postSignal(matchId, player, payload) {
    const sender = memberRole(matchId, player);
    if (memory.signals.filter(signal => signal.matchId === matchId && signal.sender === sender).length >= 20) throw new VersusError('연결 요청이 너무 많습니다.', 429);
    memory.signals.push({ id: memory.nextSignal++, matchId, sender, payload, created: Date.now() });
  },
  async readSignals(matchId, player, after) {
    const role = memberRole(matchId, player);
    return memory.signals.filter(signal => signal.matchId === matchId && signal.sender !== role && signal.id > after).map(({ id, payload }) => ({ id, payload }));
  },
  async createInvite(player, code) {
    const now = Date.now();
    sweep(player, now);
    if (memory.queue.some(row => row.invite === code)) throw new CodeTaken();
    const mine: MemoryRow = { id: randomUUID(), player, created: now, seen: now, matchId: null, role: null, seed: null, invite: code };
    memory.queue.push(mine);
    return { ...entry(mine), invite: code };
  },
  async joinInvite(player, code, seed) {
    const now = Date.now();
    const other = memory.queue.find(row => row.invite === code && !row.matchId && row.seen >= now - 600_000);
    if (!other) throw INVITE_GONE;
    if (other.player === player) throw OWN_INVITE;
    const matchId = randomUUID();
    Object.assign(other, { matchId, role: 'host', seed });
    const mine: MemoryRow = { id: randomUUID(), player, created: now, seen: now, matchId, role: 'guest', seed, invite: null };
    memory.queue.push(mine);
    return entry(mine);
  },
  async createRoom(player, code) {
    const now = Date.now();
    for (const room of rooms().filter(room => room.seen < now - 600_000 || room.host === player)) removeRoom(room.code);
    if (rooms().some(room => room.code === code)) throw new CodeTaken();
    rooms().push({ code, host: player, seen: now });
    return { code };
  },
  async pollRoom(player, code, drop) {
    const room = rooms().find(room => room.code === code && room.host === player);
    if (!room) throw ROOM_GONE;
    const now = Date.now();
    room.seen = now;
    memory.queue = memory.queue.filter(row => !(row.room === code && drop.includes(row.matchId!)));
    for (const row of memory.queue) if (row.room === code) row.seen = now;
    return memory.queue.filter(row => row.room === code && row.role === 'guest').map(row => ({ matchId: row.matchId! }));
  },
  async joinRoom(player, code) {
    const now = Date.now();
    const room = rooms().find(room => room.code === code && room.seen > now - 600_000);
    if (!room) throw ROOM_GONE;
    if (room.host === player) throw OWN_ROOM;
    const old = memory.queue.find(row => row.room === code && row.player === player && row.role === 'guest')?.matchId;
    if (old) memory.queue = memory.queue.filter(row => row.matchId !== old);
    if (memory.queue.filter(row => row.room === code && row.role === 'guest').length >= 5) throw ROOM_FULL;
    const matchId = randomUUID();
    const pair = (who: string, role: Role): MemoryRow => ({ id: randomUUID(), player: who, created: now, seen: now, matchId, role, seed: null, invite: null, room: code });
    const mine = pair(player, 'guest');
    memory.queue.push(pair(room.host, 'host'), mine);
    return entry(mine);
  },
  async closeRoom(player, code) {
    if (rooms().some(room => room.code === code && room.host === player)) removeRoom(code);
  },
};

/** Supabase in production; an in-memory store only where one process serves everything. */
export function versusStore(): VersusStore {
  if (supabaseConfigured()) return supabaseStore;
  if (process.env.VERCEL) throw new VersusError('대전 매칭 서버가 아직 연결되지 않았어요.', 503);
  return memoryStore;
}

/** The same anonymous browser id the solo game uses; set on first visit. */
export async function versusPlayer() {
  const jar = await cookies();
  let player = jar.get('puyo_guest')?.value;
  if (!player) {
    player = randomUUID();
    jar.set('puyo_guest', player, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 86400 * 7 });
  }
  return player;
}

export function versusFailure(error: unknown) {
  const known = error instanceof VersusError;
  return Response.json({ error: known ? error.message : '요청을 처리하지 못했어요.' }, { status: known ? error.status : 400, headers: { 'Cache-Control': 'no-store' } });
}
