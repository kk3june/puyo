'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { TICK_MS, type Action } from '@/lib/game';
import { GameRenderer, presentation } from '@/lib/game-renderer';
import { catchUp, GuestSession, HostSession, parseMessage, SpectatorSession, type NetMessage } from '@/lib/netplay';
import { track } from '@/lib/analytics';
import { closeRoom, connectPeer, createRoom, joinRoom, PeerUnreachable, pollRoom } from '@/lib/versus-client';
import { INVITE_PATTERN } from '@/lib/versus-invite';
import { aimedAt, createMatch, focusing, pendingGarbage, targetOf, teamOf, type Side, type VersusMatch } from '@/lib/versus';
import { canPick, cleanName, FORMATS, Lobby, NAME_MAX, parseLobby, ROOM_SEATS, TEAM_NAMES, teamCount, type Format, type LobbyMessage, type LobbyView } from '@/lib/lobby';
import { useGameControls } from './useGameControls';
import { ControlModeToggle, useControlMode, usePlayViewport } from './ControlMode';

// A room for 2-6 friends. The host's browser keeps the lobby and runs every
// game; each guest has one data channel to the host (a star). Opening the room
// and introducing each guest goes through the server; everything after that is
// peer-to-peer.
type Phase = 'idle' | 'creating' | 'joining' | 'lobby' | 'countdown' | 'playing' | 'done' | 'error';
type Status = { view: VersusMatch; rtt: number; stalled: boolean };
type Guest = { key: string; channel: RTCDataChannel; peer: RTCPeerConnection; heard: number };
// `side` is the player's seat, or null when watching; `watch` is the seat shown big.
type Game = { side: Side | null; watch: Side; names: string[]; format: Format };
type Session = HostSession | GuestSession | SpectatorSession;
const COUNTDOWN_MS = 3000;
// Once everyone is ready the game starts by itself after this pause.
const AUTO_START_MS = 3000;
const PING_MS = 1000;
const POLL_MS = 1500;
const PLAY_POLL_MS = 4000;
const CONNECT_MS = 45_000;
// A hidden guest tab stops pinging; give it a while before dropping them.
const GUEST_SILENCE_MS = 30_000;
const HOST_SILENCE_MS = 10_000;
const NAME_KEY = 'puyo-name';
const number = (value: number) => value.toLocaleString('ko-KR');
const randomSeed = () => crypto.getRandomValues(new Uint32Array(1))[0] || 1;
const roomUrl = (code: string) => `${location.origin}/room?code=${code}`;
const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});
/** Aborts when either the given signal does or `ms` pass. */
function within(signal: AbortSignal, ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); controller.abort(signal.reason); }, { once: true });
  return controller.signal;
}
const sendOn = (channel: RTCDataChannel | undefined, message: NetMessage | LobbyMessage) => {
  if (channel?.readyState === 'open') channel.send(JSON.stringify(message));
};
const EMPTY: Status = { view: createMatch(2026, [0, 1, 2]), rtt: 0, stalled: false };

function Blob({ color, tiny = false }: { color: number; tiny?: boolean }) {
  return <span className={`blob color-${color}${tiny ? ' tiny' : ''}`}><i /><i /></span>;
}
function GarbageMeter({ count, label }: { count: number; label: string }) {
  const rows = Math.floor(count / 6), singles = count % 6;
  return <div className={`garbage-meter${count ? ' active' : ''}`} aria-label={`${label} 방해뿌요 ${count}개 대기`}>
    {count ? <>{Array.from({ length: Math.min(rows, 5) }, (_, i) => <i key={`r${i}`} className="row" />)}{Array.from({ length: singles }, (_, i) => <i key={`s${i}`} />)}<b>{count}</b></> : <span>대기 중인 방해뿌요 없음</span>}
  </div>;
}

/** 1st place is the last one standing; ties share a place. */
function placeOf(view: VersusMatch, side: Side) {
  const mine = view.out[side];
  if (mine === null) return 1;
  return 1 + view.out.filter(out => out === null || out > mine).length;
}

export default function Room() {
  const card = useRef<HTMLElement>(null);
  const boards = useRef<(HTMLCanvasElement | null)[]>([]);
  const renderers = useRef<GameRenderer[]>([]);
  const [controlMode, setControlMode] = useControlMode();
  const abort = useRef<AbortController | null>(null);
  const session = useRef<Session | null>(null);
  const phaseRef = useRef<Phase>('idle');
  const startAt = useRef(0);
  // Host only
  const lobby = useRef<Lobby | null>(null);
  const guests = useRef(new Map<string, Guest>());
  const seats = useRef<string[]>([]);
  const watchers = useRef<string[]>([]);
  const dropped = useRef<string[]>([]);
  // Guests still connecting (no hello yet): the room does not start by itself without them.
  const arriving = useRef(new Set<string>());
  // Guest only
  const host = useRef<{ channel: RTCDataChannel; peer: RTCPeerConnection } | null>(null);
  const hostHeard = useRef(0);
  const lobbyRef = useRef<LobbyView | null>(null);

  const [phase, setPhaseState] = useState<Phase>('idle');
  const [isHost, setIsHost] = useState(false);
  const [code, setCode] = useState('');
  const [incoming, setIncoming] = useState('');
  const [name, setName] = useState('');
  const [view, setLobbyView] = useState<LobbyView | null>(null);
  const [game, setGame] = useState<Game>({ side: 0, watch: 0, names: [], format: 'ffa' });
  const [status, setStatus] = useState<Status>(EMPTY);
  const [countdown, setCountdown] = useState(3);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [canShare, setCanShare] = useState(false);
  const [copied, setCopied] = useState(false);
  const setPhase = (next: Phase) => { phaseRef.current = next; setPhaseState(next); };
  const gameRef = useRef(game);
  gameRef.current = game;

  // ---- shared -------------------------------------------------------------
  const teardown = useCallback(() => {
    abort.current?.abort(); abort.current = null;
    for (const guest of guests.current.values()) { sendOn(guest.channel, { t: 'leave' }); guest.channel.close(); guest.peer.close(); }
    guests.current.clear();
    if (host.current) { sendOn(host.current.channel, { t: 'leave' }); host.current.channel.close(); host.current.peer.close(); host.current = null; }
    if (lobby.current && codeRef.current) closeRoom(codeRef.current);
    lobby.current = null; session.current = null; seats.current = []; watchers.current = []; dropped.current = []; arriving.current.clear();
  }, []);
  const codeRef = useRef('');
  const fail = useCallback((message: string, reason: string) => {
    track('room_error', { reason, phase: phaseRef.current, role: lobby.current ? 'host' : 'guest' });
    teardown(); setError(message); setPhase('error');
  }, [teardown]);

  useEffect(() => {
    const params = new URLSearchParams(location.search).get('code')?.toUpperCase() ?? '';
    if (INVITE_PATTERN.test(params)) setIncoming(params);
    try { setName(cleanName(localStorage.getItem(NAME_KEY))); } catch {}
    setCanShare(typeof navigator.share === 'function');
    const leave = () => teardown();
    window.addEventListener('pagehide', leave);
    return () => { window.removeEventListener('pagehide', leave); teardown(); };
  }, [teardown]);

  function saveName(value: string) {
    setName(value);
    try { localStorage.setItem(NAME_KEY, cleanName(value)); } catch {}
  }

  const begin = useCallback((current: Session, next: Game) => {
    session.current = current;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    renderers.current = current.view.games.map(() => new GameRenderer(reduced));
    setGame(next);
    setStatus({ view: current.view, rtt: 0, stalled: false });
    setNotice('');
    hostHeard.current = performance.now();
    for (const guest of guests.current.values()) guest.heard = performance.now();
    startAt.current = performance.now() + COUNTDOWN_MS;
    setCountdown(3); setPhase('countdown');
  }, []);

  // ---- host -----------------------------------------------------------------
  const publish = useCallback(() => {
    const room = lobby.current;
    if (!room) return;
    for (const member of room.members) if (member.key !== 'host') sendOn(guests.current.get(member.key)?.channel, { t: 'lobby', ...room.view(member.key) });
    setLobbyView(room.view('host'));
  }, []);

  const removeGuest = useCallback((key: string, why: string) => {
    arriving.current.delete(key);
    const guest = guests.current.get(key);
    if (!guest) return;
    guests.current.delete(key);
    guest.channel.close(); guest.peer.close();
    dropped.current.push(key);
    const room = lobby.current;
    const name = room?.find(key)?.name;
    room?.leave(key);
    watchers.current = watchers.current.filter(other => other !== key);
    const seat = seats.current.indexOf(key);
    if (seat >= 0 && session.current instanceof HostSession && !session.current.match.ended) session.current.forfeit(seat);
    if (name) setNotice(`${name}님이 ${why}`);
    publish();
  }, [publish]);

  const hostSend = useCallback((message: NetMessage, to?: Side) => {
    // Watchers get the broadcast frames too; replies go to one seat.
    seats.current.forEach((key, seat) => { if (key !== 'host' && (to === undefined || to === seat)) sendOn(guests.current.get(key)?.channel, message); });
    if (to === undefined) for (const key of watchers.current) sendOn(guests.current.get(key)?.channel, message);
  }, []);

  const welcome = useCallback(async (matchId: string, signal: AbortSignal) => {
    const timeout = within(signal, CONNECT_MS);
    arriving.current.add(matchId); publish();
    try {
      const { peer, channel } = await connectPeer({ matchId, role: 'host', seed: 0 }, timeout);
      if (signal.aborted) { peer.close(); return; }
      const guest: Guest = { key: matchId, channel, peer, heard: performance.now() };
      guests.current.set(matchId, guest);
      channel.addEventListener('message', event => {
        guest.heard = performance.now();
        const room = lobby.current;
        if (!room) return;
        const said = parseLobby(event.data);
        if (said) {
          if (said.t === 'hello') {
            arriving.current.delete(matchId);
            if (!room.join(matchId, said.name)) { sendOn(channel, { t: 'full' }); removeGuest(matchId, '들어오지 못했어요.'); return; }
            setNotice(`${room.find(matchId)!.name}님이 들어왔어요.`);
          }
          else if (said.t === 'ready') room.setReady(matchId, said.ready);
          else if (said.t === 'team') room.setTeam(matchId, said.team);
          publish();
          return;
        }
        const message = parseMessage(event.data);
        if (!message) return;
        if (message.t === 'leave') { removeGuest(matchId, '나갔어요.'); return; }
        const seat = seats.current.indexOf(matchId);
        if (seat >= 0 && session.current instanceof HostSession) session.current.receive(message, performance.now(), seat);
        else if (message.t === 'ping') sendOn(channel, { t: 'pong', at: message.at });
      });
      channel.addEventListener('close', () => removeGuest(matchId, '연결이 끊겼어요.'));
    } catch {
      // The guest gave up or could not be reached; free their seat.
      arriving.current.delete(matchId);
      if (!signal.aborted) { dropped.current.push(matchId); publish(); }
    }
  }, [publish, removeGuest]);

  async function openRoom() {
    teardown();
    const controller = new AbortController(); abort.current = controller;
    setIsHost(true); setError(''); setNotice(''); setCopied(false); setPhase('creating');
    try {
      const roomCode = await createRoom(controller.signal);
      codeRef.current = roomCode; setCode(roomCode);
      lobby.current = new Lobby(name);
      publish();
      setPhase('lobby');
      track('room_create');
      const known = new Set<string>();
      while (!controller.signal.aborted) {
        try {
          const pairs = await pollRoom(roomCode, dropped.current.splice(0, 10), controller.signal);
          for (const { matchId } of pairs) if (!known.has(matchId)) { known.add(matchId); void welcome(matchId, controller.signal); }
        } catch (caught) {
          if (controller.signal.aborted) return;
          if (caught instanceof Error && caught.message.includes('방이')) { fail(caught.message, 'room_gone'); return; }
        }
        await wait(['countdown', 'playing'].includes(phaseRef.current) ? PLAY_POLL_MS : POLL_MS, controller.signal);
      }
    } catch (caught) {
      if (!controller.signal.aborted) fail(caught instanceof Error ? caught.message : '방을 만들지 못했어요.', 'create');
    }
  }

  function startGame() {
    const room = lobby.current;
    if (!room || room.blocker()) return;
    const seed = randomSeed(), teams = room.teams(), players = room.players(), names = players.map(member => member.name);
    seats.current = players.map(member => member.key);
    watchers.current = room.members.filter(member => member.team === null && member.key !== 'host').map(member => member.key);
    seats.current.forEach((key, side) => { if (key !== 'host') sendOn(guests.current.get(key)?.channel, { t: 'start', countdown: COUNTDOWN_MS, seed, side, teams, names }); });
    for (const key of watchers.current) sendOn(guests.current.get(key)?.channel, { t: 'start', countdown: COUNTDOWN_MS, seed, teams, names, watch: true });
    room.playing = true; room.starting = false;
    publish();
    track('room_start', { players: teams.length, format: room.format, watchers: room.members.length - teams.length });
    const mine = seats.current.indexOf('host');
    begin(new HostSession(seed, hostSend, teams, mine < 0 ? null : mine), { side: mine < 0 ? null : mine, watch: Math.max(0, mine), names, format: room.format });
  }
  function backToLobby(again = false) {
    const room = lobby.current;
    if (!room) return;
    if (!again) room.resetReady();
    room.playing = false; seats.current = []; watchers.current = []; session.current = null;
    publish(); setPhase('lobby');
  }
  function setFormat(format: Format) { lobby.current?.setFormat(format); publish(); }

  // ---- guest ----------------------------------------------------------------
  async function enterRoom() {
    const roomCode = incoming;
    teardown();
    const controller = new AbortController(); abort.current = controller;
    setIsHost(false); setError(''); setNotice(''); setCode(roomCode); setLobbyView(null); setPhase('joining');
    history.replaceState(null, '', '/room');
    try {
      const matched = await joinRoom(roomCode, controller.signal);
      const { peer, channel } = await connectPeer(matched, controller.signal);
      host.current = { peer, channel };
      track('room_join');
      hostHeard.current = performance.now();
      channel.addEventListener('message', event => {
        hostHeard.current = performance.now();
        const said = parseLobby(event.data);
        if (said?.t === 'full') { fail('방이 가득 찼어요. 최대 6명까지 함께할 수 있어요.', 'full'); return; }
        if (said?.t === 'lobby') {
          const { t: _, ...next } = said;
          lobbyRef.current = next;
          setLobbyView(next);
          if (phaseRef.current === 'joining' || (phaseRef.current === 'done' && !next.playing)) setPhase('lobby');
          return;
        }
        const message = parseMessage(event.data);
        if (!message) return;
        if (message.t === 'start' && message.teams) {
          const send = (out: NetMessage) => sendOn(channel, out);
          const names = message.names ?? message.teams.map((_, seat) => `플레이어${seat + 1}`);
          const format = lobbyRef.current?.format ?? 'ffa';
          if (message.watch) begin(new SpectatorSession(message.seed, send, message.teams), { side: null, watch: 0, names, format });
          else if (message.side !== undefined) begin(new GuestSession(message.seed, send, message.side, message.teams), { side: message.side, watch: message.side, names, format });
        }
        else if (message.t === 'leave') fail('방장이 방을 닫았어요.', 'host_left');
        else session.current?.receive(message, performance.now());
      });
      channel.addEventListener('close', () => { if (host.current?.channel === channel) fail('방장과 연결이 끊겼어요.', 'disconnected'); });
      sendOn(channel, { t: 'hello', name: cleanName(name) });
    } catch (caught) {
      if (controller.signal.aborted) return;
      fail(caught instanceof Error ? caught.message : '방에 들어가지 못했어요.', caught instanceof PeerUnreachable ? 'peer_unreachable' : 'join');
    }
  }
  const tell = (message: LobbyMessage) => sendOn(host.current?.channel, message);
  function pickTeam(team: number | null) {
    if (isHost) { lobby.current?.setTeam('host', team); publish(); }
    else tell({ t: 'team', team });
  }
  function leave() { teardown(); setLobbyView(null); setCode(''); setPhase('idle'); }

  async function copyLink() {
    try { await navigator.clipboard.writeText(roomUrl(code)); setCopied(true); } catch { setCopied(false); }
  }
  async function shareLink() {
    try { await navigator.share({ title: 'PUYO ROOM 멀티플레이', text: `뿌요 대전 방에 들어와! 방 코드 ${code}`, url: roomUrl(code) }); } catch { /* dismissed */ }
  }

  // ---- play -----------------------------------------------------------------
  const input = useCallback((action: Action) => phaseRef.current === 'playing' && !!session.current?.input(action), []);
  const { press, boardPointer } = useGameControls(input, phase === 'playing', controlMode === 'gesture');
  // Players aim at a rival; watchers switch which board is shown big.
  const aim = useCallback((seat: Side | null) => {
    const current = session.current;
    if (!current) return;
    const side = gameRef.current.side;
    if (side === null) { const watch = seat; if (watch !== null) setGame(game => ({ ...game, watch })); return; }
    if (!['countdown', 'playing'].includes(phaseRef.current)) return;
    if (seat !== null && focusing(current.view, side) && targetOf(current.view, side) === seat) seat = null;
    current.aim(seat);
  }, []);

  const running = phase === 'countdown' || phase === 'playing';
  usePlayViewport(card, running);
  // Number keys aim at the rivals in the order shown; 0 goes back to cycling.
  useEffect(() => {
    if (!running) return;
    const handler = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || !/^[0-5]$/.test(event.key)) return;
      const current = session.current;
      if (!current) return;
      const { side, watch } = gameRef.current;
      const rivals = current.view.games.map((_, seat) => seat).filter(seat => seat !== (side ?? watch));
      const index = Number(event.key);
      if (index === 0) current.aim(null);
      else if (rivals[index - 1] !== undefined) aim(rivals[index - 1]);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [running, aim]);

  useEffect(() => {
    if (!running) return;
    let frame = 0, accumulator = 0, last = 0, lastPing = 0, lastTick = -1;
    let lastView: VersusMatch | null = null;
    const animate = (now: number) => {
      const current = session.current, painters = renderers.current;
      if (!current) return;
      if (phaseRef.current === 'countdown') {
        const left = startAt.current - now;
        if (left > 0) setCountdown(Math.ceil(left / 1000));
        else { setPhase('playing'); last = startAt.current; }
      }
      if (phaseRef.current === 'playing') {
        accumulator = catchUp(accumulator + now - (last || now)); last = now;
        while (accumulator >= TICK_MS && !current.view.ended) { accumulator -= TICK_MS; current.step(); }
        if (now - lastPing > PING_MS) {
          lastPing = now; current.ping(now);
          if (current instanceof HostSession) {
            for (const key of seats.current.filter(key => key !== 'host')) {
              const guest = guests.current.get(key);
              if (guest && now - guest.heard > GUEST_SILENCE_MS) removeGuest(key, '응답이 없어 탈락했어요.');
            }
          } else if (!current.view.ended && now - hostHeard.current > HOST_SILENCE_MS) { fail('방장의 응답이 없어 게임을 종료했어요.', 'timeout'); return; }
        }
      }
      const view = current.view;
      view.games.forEach((state, seat) => {
        const context = boards.current[seat]?.getContext('2d');
        if (!context || !painters[seat]) return;
        painters[seat].sync(state, now);
        painters[seat].draw(context, state, now);
      });
      if (view.tick !== lastTick || view !== lastView) {
        lastTick = view.tick; lastView = view;
        setStatus({ view, rtt: current.rtt, stalled: current instanceof GuestSession && current.stalled });
      }
      if (view.ended && painters.every(painter => painter.remaining(now) === 0)) {
        const { side, format } = gameRef.current;
        if (side === null) track('room_end', { players: view.games.length, format, role: 'watch', duration: Math.round(view.tick * TICK_MS / 1000) });
        else track('room_end', { players: view.games.length, format, role: current instanceof HostSession ? 'host' : 'guest',
          outcome: view.winner === null ? 'draw' : view.winner === teamOf(view, side) ? 'win' : 'loss', place: placeOf(view, side),
          max_chain: view.games[side].maxChain, score: view.games[side].score, duration: Math.round(view.tick * TICK_MS / 1000), rtt_ms: Math.round(current.rtt) });
        setPhase('done'); return;
      }
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [running, fail, removeGuest]);

  // Outside a game the main board shows an empty field.
  useEffect(() => {
    if (['countdown', 'playing', 'done'].includes(phase)) return;
    const context = boards.current[0]?.getContext('2d');
    if (context) new GameRenderer(true).draw(context, EMPTY.view.games[0], performance.now());
  }, [phase]);

  // Host: when everyone is ready, start on our own after a short pause. Any
  // change in the lobby (someone unreadies, moves or leaves) re-checks.
  useEffect(() => {
    const room = lobby.current;
    if (!isHost || phase !== 'lobby' || !room || room.playing) return;
    const ready = !room.blocker() && arriving.current.size === 0;
    if (ready !== room.starting) { room.starting = ready; publish(); }
    if (!ready) return;
    const timer = setTimeout(startGame, AUTO_START_MS);
    return () => clearTimeout(timer);
    // startGame only reads refs; `view` changes on every lobby update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHost, phase, view]);

  // ---- render ---------------------------------------------------------------
  const inGame = ['countdown', 'playing', 'done'].includes(phase) && session.current !== null;
  const match = status.view;
  const watching = inGame && game.side === null;
  const side = inGame ? game.side : 0;
  // The big board: your own, or whoever a watcher picked.
  const shown = inGame ? game.side ?? Math.min(game.watch, match.games.length - 1) : 0;
  const me = view?.members[view.you];
  const blocker = isHost ? lobby.current?.blocker() ?? null : null;
  const format: Format = inGame ? game.format : view?.format ?? 'ffa';
  const teamPlay = format !== 'ffa';
  const rivals = inGame ? match.games.map((_, seat) => seat).filter(seat => seat !== shown) : [];
  const target = inGame && side !== null ? targetOf(match, side) : null;
  const focused = inGame && side !== null && focusing(match, side);
  const hunters = inGame && side !== null ? aimedAt(match, side) : [];
  const nameOf = (seat: Side) => game.names[seat] ?? `플레이어${seat + 1}`;
  const out = inGame && side !== null && match.out[side] !== null;
  const winners = match.winner === null ? [] : match.games.map((_, seat) => seat).filter(seat => teamOf(match, seat) === match.winner);
  const winnerName = winners.length ? teamPlay ? `${TEAM_NAMES[teamOf(match, winners[0])]}팀` : nameOf(winners[0]) : '';
  const outcome = side === null ? (winners.length ? `${winnerName} 승리` : '무승부')
    : match.winner === null ? '무승부' : match.winner === teamOf(match, side) ? '승리!' : teamPlay ? '패배' : `${placeOf(match, side)}위`;
  const big = presentation(match.games[shown]);
  const teamTag = (team: number | null) => team === null
    ? <span className="team-tag watch">관전</span>
    : <span className={`team-tag team-${team}`}>{TEAM_NAMES[team]}</span>;

  // Where I stand: a team (or "in" for free-for-all), or watching. Full teams are greyed out.
  const places = view ? [...(teamPlay ? TEAM_NAMES.slice(0, FORMATS[view.format].teams).map((label, team) => ({ team: team as number | null, label: `${label}팀 ${teamCount(view.members, team)}/${FORMATS[view.format].size}` })) : [{ team: 0 as number | null, label: '참가' }]), { team: null, label: '관전' }] : [];
  const lobbyPanel = view && <>
    <span className="overlay-eyebrow">ROOM {code}</span>
    <h2>{view.playing && !isHost ? '게임 진행 중' : '대기실'}</h2>
    {isHost && <><strong className="invite-code" aria-label={`방 코드 ${code.split('').join(' ')}`}>{code}</strong>
      <div className="overlay-actions">{canShare && <button className="button primary" onClick={shareLink}>공유하기</button>}<button className={`button${canShare ? '' : ' primary'}`} onClick={copyLink}>{copied ? '복사됨 ✓' : '링크 복사'}</button></div></>}
    {isHost
      ? <div className="segmented" role="group" aria-label="게임 방식">{(Object.keys(FORMATS) as Format[]).map(option => <button key={option} type="button" aria-pressed={view.format === option} onClick={() => setFormat(option)}>{FORMATS[option].label}</button>)}</div>
      : <p>{FORMATS[view.format].label} · {view.members.length}명</p>}
    <div className="segmented places" role="group" aria-label="내 자리">{places.map(({ team, label }) => <button key={label} type="button" aria-pressed={me?.team === team} disabled={!canPick(view.format, view.members, view.you, team)} onClick={() => pickTeam(team)}>{label}</button>)}</div>
    {isHost
      ? <><button className="button primary start" onClick={startGame} disabled={!!blocker}>{view.starting ? '바로 시작' : '게임 시작'} <span>▶</span></button><small className={view.starting ? 'rematch-note' : undefined}>{view.starting ? '모두 준비됐어요! 곧 시작해요.' : blocker ?? (arriving.current.size ? '들어오는 친구를 기다리고 있어요.' : `${lobby.current?.players().length ?? 0}명이 플레이해요.`)}</small></>
      : view.starting
        ? <><small className="rematch-note">모두 준비됐어요! 곧 시작해요.</small>{me?.team !== null && <button className="button start" onClick={() => tell({ t: 'ready', ready: false })}>준비 취소</button>}</>
      : view.playing
        ? <small>이번 판이 끝나면 함께할 수 있어요.</small>
        : me?.team === null
          // Same button slot as "준비" so the panel never jumps when a format change makes you a watcher.
          ? <><button className="button start" disabled>관전 중</button><small>{teamPlay ? '팀을 고르면 플레이, 그대로 두면 관전해요.' : '참가를 누르면 함께 플레이해요.'}</small></>
          : <><button className={`button start${me?.ready ? '' : ' primary'}`} onClick={() => tell({ t: 'ready', ready: !me?.ready })}>{me?.ready ? '준비 취소' : '준비'}</button><small>{me?.ready ? '방장이 시작하면 바로 게임이 열려요.' : '준비를 누르면 방장이 시작할 수 있어요.'}</small></>}
    <button className="text-button overlay-link" onClick={leave}>{isHost ? '방 닫기' : '나가기'}</button>
  </>;

  return <div className="site-shell versus-shell">
    <header className="header"><a className="logo" href="/" aria-label="PUYO ROOM 홈"><span className="logo-mark"><Blob color={2} tiny /></span>puyo<span>room</span><span className="logo-dot">✦</span></a>
      <nav><a href="/">솔로 플레이</a><a href="/versus">1:1 대전</a><a href="/room" aria-current="page">멀티플레이</a></nav>
      <a className="button account" href="/">← 홈</a>
    </header>
    <main>
      <section ref={card} className="game-card versus-card room-card" data-play={running && !watching ? 'on' : undefined} data-controls={watching ? 'gesture' : controlMode} data-rivals={inGame ? rivals.length : 0} aria-label="멀티플레이 방">
        <div className="card-heading"><div><span className="player-chip">{inGame ? match.games.length : view?.members.length ?? 1}P</span><span className="live-dot" /> {teamPlay ? `TEAM ${FORMATS[format].label}` : 'FREE FOR ALL'}{watching && ' · 관전'}</div><div className="heading-tools"><span className="mode-badge">친선전</span><ControlModeToggle mode={controlMode} onChange={setControlMode} disabled={running} /></div></div>
        <div className="versus-layout" {...boardPointer}>
          <div className="versus-main">
            <GarbageMeter count={inGame ? pendingGarbage(match, shown) : 0} label={watching ? nameOf(shown) : '내'} />
            <div className="board-slot"><div className="board-unit"><div className="playfield"><canvas ref={element => { boards.current[shown] = element; }} width={288} height={576} data-phase={phase} aria-label={watching ? `${nameOf(shown)}의 게임판` : '내 게임판. 방향키로 이동 및 회전, 스페이스로 바로 놓기, 숫자키로 공격 대상 선택.'} />
              {(phase !== 'playing' || out) && <div className="board-overlay" role="status">
                {phase === 'idle' && <><div className="overlay-blobs"><Blob color={1}/><Blob color={2}/><Blob color={3}/></div><span className="overlay-eyebrow">MULTIPLAYER</span><h2>{incoming ? '친구의 방' : '멀티플레이'}</h2>
                  <p>{incoming ? <>방 코드 <b className="invite-inline">{incoming}</b></> : <>최대 6명 · 개인전 또는 팀전 · 관전</>}</p>
                  <label className="name-field"><span>내 이름</span><input value={name} maxLength={NAME_MAX} placeholder="비우면 자동으로 정해져요" onChange={event => saveName(event.target.value)} /></label>
                  {incoming
                    ? <><button className="button primary start" onClick={enterRoom}>참가하기 <span>▶</span></button><button className="text-button overlay-link" onClick={() => { setIncoming(''); history.replaceState(null, '', '/room'); }}>내 방 만들기</button></>
                    : <button className="button primary start" onClick={openRoom}>방 만들기 <span>✉</span></button>}
                  <small>친선전 · 기록은 저장되지 않아요</small></>}
                {(phase === 'creating' || phase === 'joining') && <><span className="overlay-eyebrow">CONNECTING</span><h2>{phase === 'creating' ? '방을 여는 중…' : '방에 들어가는 중…'}</h2><p>{phase === 'joining' && '방장 기기와 연결하고 있어요.'}</p><div className="versus-spinner" aria-hidden="true"><Blob color={3} tiny/><Blob color={4} tiny/></div><button className="button start" onClick={leave}>취소</button></>}
                {phase === 'lobby' && lobbyPanel}
                {phase === 'countdown' && <><span className="overlay-eyebrow">{watching ? 'WATCHING' : 'GET READY'}</span><strong className="countdown">{countdown}</strong><small>{watching ? '보드를 탭하면 크게 볼 수 있어요' : '상대를 탭하면 그 사람만 공격해요'}</small></>}
                {phase === 'playing' && out && <><span className="overlay-eyebrow">KNOCKED OUT</span><h2>탈락</h2><p>남은 플레이어의 대전을 지켜보세요.</p></>}
                {phase === 'done' && <><span className="overlay-eyebrow">GAME OVER</span><h2>{outcome}</h2>
                  <p>{side === null ? <>{nameOf(shown)} · 최대 {match.games[shown].maxChain}연쇄 · 점수 {number(match.games[shown].score)}</> : <>{winners.length ? `${winnerName} 승리` : '모두 함께 쓰러졌어요'}<br/>최대 {match.games[side].maxChain}연쇄 · 점수 {number(match.games[side].score)}</>}</p>
                  {isHost
                    ? <><button className="button primary start" onClick={() => { backToLobby(true); startGame(); }} disabled={!!blocker}>한 판 더 <span>↻</span></button><button className="button start" onClick={() => backToLobby()}>대기실로</button>{blocker && <small>{blocker}</small>}</>
                    : <small>방장이 다음 판을 준비하고 있어요.</small>}
                  <button className="text-button overlay-link" onClick={leave}>{isHost ? '방 닫기' : '나가기'}</button></>}
                {phase === 'error' && <><span className="overlay-eyebrow">DISCONNECTED</span><h2>대전 종료</h2><p>{error}</p><button className="button primary start" onClick={() => { setPhase('idle'); }}>처음으로 <span>↻</span></button></>}
              </div>}
            </div><div className="player-banner"><span>{inGame ? nameOf(shown) : 'YOU'}</span><strong>{number(big.score)}</strong><span className="player-star" aria-hidden="true">{big.chain > 0 ? `${big.chain} CHAIN` : '★'}</span></div></div></div>
          </div>
          <aside className="versus-side room-side" aria-label={inGame ? (watching ? '다른 보드' : '상대 보드') : '참가자'}>
            {inGame
              ? <>
                <div className="aim-status">{watching ? <>관전 중 · 보드를 탭하면 크게 봐요</> : focused ? <>지정 공격 → <b>{nameOf(target!)}</b></> : <>순차 공격 → <b>{target !== null ? nameOf(target) : '-'}</b></>}{focused && <button className="text-button" onClick={() => session.current?.aim(null)}>순차로</button>}</div>
                <div className="rivals">
                  {rivals.map((seat, index) => {
                    const ally = side !== null && teamOf(match, seat) === teamOf(match, side);
                    const gone = match.out[seat] !== null;
                    const label = `${nameOf(seat)}${ally ? ' (같은 팀)' : ''}${gone ? ' 탈락' : ''}${seat === target ? ' · 내 공격 대상' : ''}${hunters.includes(seat) ? ' · 나를 노리는 중' : ''}${watching ? ' · 크게 보기' : ''}. 숫자키 ${index + 1}`;
                    return <button key={seat} type="button" className="rival" data-target={seat === target ? (focused ? 'focus' : 'next') : undefined} data-out={gone || undefined} data-ally={ally || undefined}
                      disabled={!watching && (ally || gone || phase === 'done')} onClick={() => aim(seat)} aria-label={label}>
                      <span className="rival-name">{teamPlay && teamTag(teamOf(match, seat))}<span>{nameOf(seat)}</span>{hunters.includes(seat) && <i className="hunter" aria-hidden="true">⚔</i>}</span>
                      <span className="rival-board"><canvas ref={element => { boards.current[seat] = element; }} width={288} height={576} aria-hidden="true" />{gone && <em>{placeOf(match, seat)}위</em>}</span>
                      <span className="rival-garbage" aria-hidden="true">{pendingGarbage(match, seat) ? `▼${pendingGarbage(match, seat)}` : ''}</span>
                    </button>;
                  })}
                </div>
                <div className="net-status" aria-live="polite">{status.stalled ? <b>방장 응답 대기 중…</b> : notice || (phase === 'playing' ? <>지연 {Math.round(status.rtt)}ms</> : null)}</div>
              </>
              : <>
                <ol className="seat-list">
                  {Array.from({ length: ROOM_SEATS }, (_, seat) => {
                    const member = view?.members[seat];
                    return <li key={seat} data-empty={!member || undefined} data-you={view?.you === seat || undefined} data-watch={member?.team === null || undefined}>
                      {member ? <>{teamPlay || member.team === null ? teamTag(member.team) : <span className="team-tag in">참가</span>}<span className="seat-name">{member.name}{seat === 0 && <small> 방장</small>}</span><span className="seat-ready">{seat === 0 || member.team === null ? '' : member.ready ? '준비' : '대기'}</span></> : <span className="seat-name">빈 자리</span>}
                    </li>;
                  })}
                </ol>
                <div className="net-status" aria-live="polite">{notice}</div>
              </>}
          </aside>
        </div>
        <div className="touch-controls" aria-label="게임 조작"><div className="pad move-pad"><button {...press('left')} aria-label="왼쪽 이동">←</button><button {...press('down')} aria-label="아래로 이동">↓</button><button {...press('right')} aria-label="오른쪽 이동">→</button></div><div className="pad action-pad"><button {...press('drop')} className="drop" aria-label="바로 놓기">바로<br/>놓기</button><button {...press('rotate')} className="rotate" aria-label="회전">↻</button></div></div>
        <div className="game-footer"><span className="touch-hint">상대 보드를 탭하면 그 사람만 공격 · 다시 탭하면 순차</span><span className="key-hint"><kbd>←</kbd><kbd>→</kbd> 이동 <kbd>↑</kbd> 회전 <kbd>SPACE</kbd> 바로 놓기 <kbd>1</kbd>~<kbd>5</kbd> 대상 지정 <kbd>0</kbd> 순차</span><span className="connection-dot">P2P · 방장 중심 연결</span></div>
      </section>
    </main>
  </div>;
}
