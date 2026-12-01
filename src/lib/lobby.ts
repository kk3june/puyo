// Room lobby, kept by the host and mirrored to every guest over the data
// channels. Seat order is join order (the host is seat 0). In free-for-all
// every seat is its own team; in team play each player picks team A, B or C.
import type { Team } from './battle';

export const ROOM_SEATS = 6;
export const TEAM_NAMES = ['A', 'B', 'C'] as const;
export const NAME_MAX = 10;
export type Format = 'ffa' | 'teams';
export type Member = { key: string; name: string; team: Team; ready: boolean };
/** What a guest sees: everyone in seat order, which seat is theirs, and whether a game is on. */
export type LobbyView = { format: Format; members: Omit<Member, 'key'>[]; you: number; playing: boolean };

export type LobbyMessage =
  | { t: 'hello'; name: string } // guest → host, first message on the channel
  | { t: 'ready'; ready: boolean } // guest → host
  | { t: 'team'; team: Team } // guest → host
  | ({ t: 'lobby' } & LobbyView) // host → one guest
  | { t: 'full' }; // host → guest: no seat left

/** Trimmed, single-line, at most NAME_MAX characters; empty means "use the default". */
export function cleanName(raw: unknown) {
  if (typeof raw !== 'string') return '';
  return [...raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, NAME_MAX).join('');
}

const validTeam = (team: unknown): team is Team => Number.isInteger(team) && (team as number) >= 0 && (team as number) < TEAM_NAMES.length;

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
        const { format, members, you, playing } = message;
        const ok = (format === 'ffa' || format === 'teams') && typeof playing === 'boolean' && Array.isArray(members) &&
          members.length >= 1 && members.length <= ROOM_SEATS && Number.isInteger(you) && you >= 0 && you < members.length &&
          members.every(member => typeof member?.name === 'string' && member.name.length <= NAME_MAX * 2 && validTeam(member.team) && typeof member.ready === 'boolean');
        return ok ? message : null;
      }
      default: return null;
    }
  } catch { return null; }
}

export class Lobby {
  format: Format = 'ffa';
  playing = false;
  readonly members: Member[];
  private joined = 1;
  constructor(hostName: string) {
    this.members = [{ key: 'host', name: cleanName(hostName) || '방장', team: 0, ready: true }];
  }

  find(key: string) { return this.members.find(member => member.key === key); }

  /** Seats a guest; false when the room is full. */
  join(key: string, name: unknown) {
    if (this.find(key)) return true;
    if (this.members.length >= ROOM_SEATS) return false;
    this.joined++;
    this.members.push({ key, name: cleanName(name) || `플레이어${this.joined}`, team: this.format === 'teams' ? this.smallestTeam() : 0, ready: false });
    return true;
  }

  leave(key: string) {
    const index = this.members.findIndex(member => member.key === key);
    if (index > 0) this.members.splice(index, 1);
  }

  setReady(key: string, ready: boolean) {
    const member = this.find(key);
    if (member && member.key !== 'host') member.ready = ready;
  }

  setTeam(key: string, team: Team) {
    const member = this.find(key);
    if (member && this.format === 'teams' && validTeam(team)) member.team = team;
  }

  /** Switching format asks everyone to confirm again; team play starts as A/B alternating. */
  setFormat(format: Format) {
    if (format === this.format) return;
    this.format = format;
    this.members.forEach((member, seat) => {
      member.team = format === 'teams' ? seat % 2 : 0;
      if (member.key !== 'host') member.ready = false;
    });
  }

  private smallestTeam() {
    const sizes = [0, 1].map(team => this.members.filter(member => member.team === team).length);
    return sizes[1] < sizes[0] ? 1 : 0;
  }

  /** Why the game cannot start yet, or null when it can. */
  blocker() {
    if (this.members.length < 2) return '친구가 들어오면 시작할 수 있어요.';
    if (this.members.some(member => !member.ready)) return '모두 준비하면 시작할 수 있어요.';
    if (this.format === 'teams' && new Set(this.members.map(member => member.team)).size < 2) return '두 팀 이상으로 나눠 주세요.';
    return null;
  }

  /** Teams per seat for the match: one team per seat in free-for-all, the picked letter (A=0) in team play. */
  teams(): Team[] {
    return this.members.map((member, seat) => this.format === 'ffa' ? seat : member.team);
  }

  view(key: string): LobbyView {
    return {
      format: this.format, playing: this.playing,
      members: this.members.map(({ name, team, ready }) => ({ name, team, ready })),
      you: Math.max(0, this.members.findIndex(member => member.key === key)),
    };
  }
}
