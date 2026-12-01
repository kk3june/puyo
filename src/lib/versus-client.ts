// Browser side of matchmaking and the WebRTC connection. The server only pairs
// players and relays one offer and one answer; gameplay then flows directly
// between the two browsers over a data channel (relayed by TURN only when no
// direct route exists).
import { STUN_SERVERS } from './turn';
export type Role = 'host' | 'guest';
export type Matched = { matchId: string; role: Role; seed: number };
type Entry = { id: string; status: 'waiting' | 'matched'; matchId: string | null; role: Role | null; seed: number | null };

const POLL_MS = 1000;
const SIGNAL_POLL_MS = 600;
const GATHER_MS = 3000;
const OPEN_MS = 15_000;
/** ICE found no working route between the peers, not even through the relay. */
export class PeerUnreachable extends Error {}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
});

async function request<T>(url: string, init: RequestInit, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { ...init, signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || '매칭 서버에 연결하지 못했어요.');
  return data as T;
}

type Ticket = Entry & { invite?: string | null };

/** Polls a queue ticket until it is paired; aborting withdraws it. */
async function waitMatched(entry: Entry, signal: AbortSignal): Promise<Matched> {
  try {
    while (entry.status !== 'matched') {
      await wait(POLL_MS, signal);
      entry = await request<Entry>(`/api/versus/queue?id=${entry.id}`, {}, signal);
    }
  } catch (error) {
    if (signal.aborted) void fetch(`/api/versus/queue?id=${entry.id}`, { method: 'DELETE', keepalive: true });
    throw error;
  }
  return { matchId: entry.matchId!, role: entry.role!, seed: entry.seed! };
}

/** Joins the random queue and resolves once paired; aborting leaves the queue. */
export async function findMatch(signal: AbortSignal): Promise<Matched> {
  return waitMatched(await request<Entry>('/api/versus/queue', { method: 'POST' }, signal), signal);
}

const postInvite = <T>(body: object, signal: AbortSignal) => request<T>('/api/versus/invite', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}, signal);

/** Opens a friend invite. `ready` resolves once the friend joins; aborting withdraws it. */
export async function createInvite(signal: AbortSignal) {
  const ticket = await postInvite<Ticket>({}, signal);
  return { code: ticket.invite!, ready: waitMatched(ticket, signal) };
}

/** Joins a friend's invite as the guest. */
export async function joinInvite(code: string, signal: AbortSignal): Promise<Matched> {
  const entry = await postInvite<Entry>({ code }, signal);
  return { matchId: entry.matchId!, role: entry.role!, seed: entry.seed! };
}

function signaling(matchId: string, signal: AbortSignal) {
  let after = 0;
  return {
    send: (payload: RTCSessionDescriptionInit) => request('/api/versus/signal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ matchId, payload }),
    }, signal),
    async next(type: RTCSdpType): Promise<RTCSessionDescriptionInit> {
      while (true) {
        const signals = await request<{ id: number; payload: RTCSessionDescriptionInit }[]>(`/api/versus/signal?matchId=${matchId}&after=${after}`, {}, signal);
        for (const item of signals) {
          after = Math.max(after, item.id);
          if (item.payload?.type === type && typeof item.payload.sdp === 'string') return { type, sdp: item.payload.sdp };
        }
        await wait(SIGNAL_POLL_MS, signal);
      }
    },
  };
}

// Without trickle ICE the whole exchange is one offer and one answer.
function gathered(peer: RTCPeerConnection) {
  return new Promise<void>(resolve => {
    if (peer.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, GATHER_MS);
    peer.addEventListener('icegatheringstatechange', () => {
      if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
    });
  });
}

/** STUN plus short-lived TURN credentials; plain STUN if the server has none to give. */
async function iceServers(matchId: string, signal: AbortSignal) {
  try { return (await request<{ iceServers: RTCIceServer[] }>(`/api/versus/ice?matchId=${matchId}`, {}, signal)).iceServers; }
  catch (error) { if (signal.aborted) throw error; return STUN_SERVERS; }
}

export type Route = 'direct' | 'relay';
/** Whether the connected candidate pair goes through the TURN relay. */
async function routeOf(peer: RTCPeerConnection): Promise<Route> {
  try {
    const stats = await peer.getStats();
    let pair: { localCandidateId?: string; remoteCandidateId?: string } | undefined;
    stats.forEach(report => { if (report.type === 'transport' && report.selectedCandidatePairId) pair = stats.get(report.selectedCandidatePairId); });
    stats.forEach(report => { if (!pair && report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) pair = report; });
    if (!pair) return 'direct';
    return [pair.localCandidateId, pair.remoteCandidateId].some(id => id && stats.get(id)?.candidateType === 'relay') ? 'relay' : 'direct';
  } catch { return 'direct'; }
}

export async function connectPeer({ matchId, role }: Matched, signal: AbortSignal) {
  const peer = new RTCPeerConnection({ iceServers: await iceServers(matchId, signal) });
  const relay = signaling(matchId, signal);
  const abort = () => peer.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    let channel: RTCDataChannel;
    if (role === 'host') {
      channel = peer.createDataChannel('versus', { ordered: true });
      await peer.setLocalDescription(await peer.createOffer());
      await gathered(peer);
      await relay.send(peer.localDescription!.toJSON());
      await peer.setRemoteDescription(await relay.next('answer'));
    } else {
      const incoming = new Promise<RTCDataChannel>(resolve => peer.addEventListener('datachannel', event => resolve(event.channel), { once: true }));
      await peer.setRemoteDescription(await relay.next('offer'));
      await peer.setLocalDescription(await peer.createAnswer());
      await gathered(peer);
      await relay.send(peer.localDescription!.toJSON());
      channel = await incoming;
    }
    if (channel.readyState !== 'open') {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new PeerUnreachable('상대와 연결하지 못했어요. 네트워크를 바꾸거나 다시 시도해 주세요.')), OPEN_MS);
        channel.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    }
    signal.removeEventListener('abort', abort);
    return { peer, channel, route: await routeOf(peer) };
  } catch (error) {
    peer.close();
    throw error;
  }
}

// Rooms: the host polls for guests and connects to each over its own pair id.
export type RoomPair = { matchId: string };
const postRoom = <T>(body: object, signal?: AbortSignal) => request<T>('/api/versus/room', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}, signal ?? new AbortController().signal);

export async function createRoom(signal: AbortSignal) {
  return (await postRoom<{ code: string }>({ action: 'create' }, signal)).code;
}
/** Host heartbeat: forgets the dropped pairs and lists every guest pair still in the room. */
export function pollRoom(code: string, drop: string[], signal: AbortSignal) {
  return postRoom<RoomPair[]>({ action: 'poll', code, drop }, signal);
}
export async function joinRoom(code: string, signal: AbortSignal): Promise<Matched> {
  const entry = await postRoom<Entry>({ action: 'join', code }, signal);
  return { matchId: entry.matchId!, role: 'guest', seed: 0 };
}
/** Best effort, also while the page unloads. */
export function closeRoom(code: string) {
  void fetch('/api/versus/room', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'close', code }) }).catch(() => {});
}
