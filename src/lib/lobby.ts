// Room lobby, kept by the host and mirrored to every guest over the data
// channels. The host only picks the format and starts; every member picks
// their own place: a team (or "in" for free-for-all), or watching. Teams have
// fixed sizes, so a full team must lose a member before anyone else can join
// it; stepping out to watch is how players swap.
import type { Team } from './battle';

export const ROOM_SEATS = 6;
export const TEAM_NAMES = ['A', 'B', 'C'] as const;
export const NAME_MAX = 10;
export const FORMATS = {
  ffa: { label: '개인전', teams: 0, size: 0 },
  '2v2': { label: '2:2', teams: 2, size: 2 },
  '3v3': { label: '3:3', teams: 2, size: 3 },
  '2v2v2': { label: '2:2:2', teams: 3, size: 2 },
} as const;
export type Format = keyof typeof FORMATS;
/** `team` is null while watching. In free-for-all a player's team is 0 ("in"). */
export type Member = { key: string; name: string; team: Team | null; ready: boolean };
/** What a guest sees: everyone in join order, which one is them, and whether a game is on. */
/** `starting`: everyone is ready and the game begins on its own in a moment. */
export type LobbyView = { format: Format; members: Omit<Member, 'key'>[]; you: number; playing: boolean; starting: boolean };

export type LobbyMessage =
  | { t: 'hello'; name: string } // guest → host, first message on the channel
  | { t: 'ready'; ready: boolean } // guest → host
  | { t: 'team'; team: Team | null } // guest → host: join a team (or play), or null to watch
  | ({ t: 'lobby' } & LobbyView) // host → one guest
  | { t: 'full' }; // host → guest: no seat left

/** Trimmed, single-line, at most NAME_MAX characters; empty means "use the default". */
export function cleanName(raw: unknown) {
  if (typeof raw !== 'string') return '';
  return [...raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, NAME_MAX).join('');
}

const isFormat = (value: unknown): value is Format => typeof value === 'string' && Object.hasOwn(FORMATS, value);
const validTeam = (team: unknown): team is Team | null => team === null || Number.isInteger(team) && (team as number) >= 0 && (team as number) < TEAM_NAMES.length;

export function parseLobby(raw: unknown): LobbyMessage | null {
  if (typeof raw !== 'string' || raw.length > 4000) return null;
  try {
    const message = JSON.parse(raw) as LobbyMessage;
    switch (message?.t) {
      case 'hello': return typeof message.name === 'string' && message.name.length <= 100 ? message : null;
      case 'ready': return typeof message.ready === 'boolean' ? message : null;
      case 'team': return validTeam(message.team) ? message : null;
      case 'full': return message;
      case 'lobby': {
        const { format, members, you, playing, starting } = message;
        const ok = isFormat(format) && typeof playing === 'boolean' && typeof starting === 'boolean' && Array.isArray(members) &&
          members.length >= 1 && members.length <= ROOM_SEATS && Number.isInteger(you) && you >= 0 && you < members.length &&
          members.every(member => typeof member?.name === 'string' && member.name.length <= NAME_MAX * 2 && validTeam(member.team) && typeof member.ready === 'boolean');
        return ok ? message : null;
      }
      default: return null;
    }
  } catch { return null; }
}

/** How many of the members are on `team` (0 = "in" for free-for-all). */
export function teamCount(members: readonly { team: Team | null }[], team: Team) {
  return members.filter(member => member.team === team).length;
}

/** Whether member `you` may move to `team` (null = watch) under the format's sizes. */
export function canPick(format: Format, members: readonly { team: Team | null }[], you: number, team: Team | null) {
  if (team === null) return true;
  const { teams, size } = FORMATS[format];
  if (teams === 0) return team === 0;
  if (team >= teams) return false;
  return members[you]?.team === team || teamCount(members, team) < size;
}

export class Lobby {
  format: Format = 'ffa';
  playing = false;
  starting = false;
  readonly members: Member[];
  private joined = 1;
  constructor(hostName: string) {
    this.members = [{ key: 'host', name: cleanName(hostName) || '방장', team: 0, ready: true }];
  }

  find(key: string) { return this.members.find(member => member.key === key); }
  private index(key: string) { return this.members.findIndex(member => member.key === key); }

  /** Seats a guest (playing in free-for-all, watching in team play until they pick); false when the room is full. */
  join(key: string, name: unknown) {
    if (this.find(key)) return true;
    if (this.members.length >= ROOM_SEATS) return false;
    this.joined++;
    this.members.push({ key, name: cleanName(name) || `플레이어${this.joined}`, team: this.format === 'ffa' ? 0 : null, ready: false });
    return true;
  }

  leave(key: string) {
    const index = this.index(key);
    if (index > 0) this.members.splice(index, 1);
  }

  setReady(key: string, ready: boolean) {
    const member = this.find(key);
    if (member && member.key !== 'host' && member.team !== null) member.ready = ready;
  }

  /** After a game everyone confirms again, so the next one never starts by itself straight away. */
  resetReady() {
    for (const member of this.members) if (member.key !== 'host') member.ready = false;
  }

  /** Moves a member to a team, or to watching with null. Refused when that team is full. */
  setTeam(key: string, team: Team | null) {
    const member = this.find(key);
    if (!member || !validTeam(team) || !canPick(this.format, this.members, this.index(key), team)) return false;
    if (member.team !== team && member.key !== 'host') member.ready = false;
    member.team = team;
    return true;
  }

  /** A new format puts everyone back to choosing: playing in free-for-all, watching in team play. */
  setFormat(format: Format) {
    if (!isFormat(format) || format === this.format) return;
    this.format = format;
    for (const member of this.members) {
      member.team = format === 'ffa' ? 0 : null;
      if (member.key !== 'host') member.ready = false;
    }
  }

  /** Members who will play, in join order: their order is the seat order of the match. */
  players() { return this.members.filter(member => member.team !== null); }

  /** Why the game cannot start yet, or null when it can. */
  blocker() {
    const { teams, size } = FORMATS[this.format];
    const players = this.players();
    if (teams === 0 && players.length < 2) return '참가자가 2명 이상이어야 해요.';
    for (let team = 0; team < teams; team++) {
      const missing = size - teamCount(players, team);
      if (missing > 0) return `${TEAM_NAMES[team]}팀 자리가 ${missing}개 비어 있어요.`;
    }
    if (players.some(member => !member.ready)) return '참가자가 모두 준비하면 시작할 수 있어요.';
    return null;
  }

  /** Teams per seat for the match: one team per player in free-for-all, the picked letter (A=0) in team play. */
  teams(): Team[] {
    return this.players().map((member, seat) => this.format === 'ffa' ? seat : member.team!);
  }

  view(key: string): LobbyView {
    return {
      format: this.format, playing: this.playing, starting: this.starting,
      members: this.members.map(({ name, team, ready }) => ({ name, team, ready })),
      you: Math.max(0, this.index(key)),
    };
  }
}
