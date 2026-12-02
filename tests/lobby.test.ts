import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canPick, cleanName, Lobby, parseLobby, ROOM_SEATS } from '../src/lib/lobby';
import { createMatch } from '../src/lib/versus';

test('guests take places in join order, up to six members', () => {
  const lobby = new Lobby('준');
  for (let i = 1; i < ROOM_SEATS; i++) assert.equal(lobby.join(`g${i}`, ''), true);
  assert.equal(lobby.join('late', 'x'), false, 'the seventh person is turned away');
  assert.equal(lobby.join('g1', 'again'), true, 'a seated guest is not added twice');
  assert.deepEqual(lobby.members.map(member => member.name), ['준', '플레이어2', '플레이어3', '플레이어4', '플레이어5', '플레이어6']);
  lobby.leave('g2');
  lobby.leave('host');
  assert.deepEqual(lobby.members.map(member => member.key), ['host', 'g1', 'g3', 'g4', 'g5'], 'the host never leaves the list');
  assert.equal(lobby.view('g3').you, 2);
});

test('free-for-all: everyone plays unless they step out to watch', () => {
  const lobby = new Lobby('host');
  assert.match(lobby.blocker()!, /2명/);
  lobby.join('a', 'A'); lobby.join('b', 'B'); lobby.join('w', 'W');
  assert.equal(lobby.setTeam('w', null), true);
  assert.equal(lobby.setTeam('w', 2), false, 'free-for-all has no teams to pick');
  lobby.setReady('w', true);
  assert.equal(lobby.find('w')!.ready, false, 'watchers have nothing to be ready for');
  assert.match(lobby.blocker()!, /준비/);
  lobby.setReady('a', true); lobby.setReady('b', true);
  assert.equal(lobby.blocker(), null, 'watchers do not hold up the start');
  assert.deepEqual(lobby.players().map(member => member.key), ['host', 'a', 'b']);
  assert.deepEqual(lobby.teams(), [0, 1, 2]);
  assert.doesNotThrow(() => createMatch(1, lobby.teams()));
});

test('team play: everyone picks their own team; a full team must lose someone first', () => {
  const lobby = new Lobby('host');
  for (const key of ['a', 'b', 'c', 'd', 'e']) lobby.join(key, key);
  lobby.setFormat('2v2v2');
  assert.ok(lobby.members.every(member => member.team === null), 'nobody is placed for them');
  const picks: [string, number][] = [['host', 0], ['a', 0], ['b', 1], ['c', 1], ['d', 2], ['e', 2]];
  for (const [key, team] of picks) assert.equal(lobby.setTeam(key, team), true);
  assert.equal(lobby.setTeam('a', 1), false, 'B is full (2/2)');
  assert.equal(lobby.find('a')!.team, 0);
  // Swap a and b through watching.
  assert.equal(lobby.setTeam('b', null), true);
  assert.equal(lobby.setTeam('a', 1), true);
  assert.equal(lobby.setTeam('b', 0), true);
  assert.deepEqual(lobby.members.map(member => member.team), [0, 1, 0, 1, 2, 2]);
  for (const [key] of picks.slice(1)) lobby.setReady(key, true);
  assert.equal(lobby.blocker(), null);
  assert.deepEqual(lobby.teams(), [0, 1, 0, 1, 2, 2]);
  assert.doesNotThrow(() => createMatch(1, lobby.teams()));
  assert.equal(lobby.setTeam('c', 0), false, 'A is full too');
  assert.equal(lobby.setTeam('c', 1), true, 'staying put is always allowed');
});

test('team sizes must be filled exactly; extra members watch', () => {
  const lobby = new Lobby('host');
  for (const key of ['a', 'b', 'c', 'd']) lobby.join(key, key);
  lobby.setFormat('2v2');
  lobby.setTeam('host', 0); lobby.setTeam('a', 1);
  assert.equal(lobby.blocker(), 'A팀 자리가 1개 비어 있어요.');
  lobby.setTeam('b', 0); lobby.setTeam('c', 1);
  assert.equal(lobby.setTeam('d', 2), false, '2:2 has no team C');
  for (const key of ['a', 'b', 'c']) lobby.setReady(key, true);
  assert.equal(lobby.blocker(), null);
  assert.deepEqual(lobby.players().map(member => member.key), ['host', 'a', 'b', 'c'], 'd watches');
  lobby.setTeam('b', null);
  assert.match(lobby.blocker()!, /A팀/);
  lobby.setTeam('b', 0);
  assert.match(lobby.blocker()!, /준비/, 'moving cancels ready');
});

test('changing the format sends everyone back to choosing', () => {
  const lobby = new Lobby('host');
  lobby.join('a', ''); lobby.setReady('a', true);
  lobby.setFormat('3v3');
  assert.deepEqual(lobby.members.map(member => [member.team, member.ready]), [[null, true], [null, false]]);
  lobby.setFormat('ffa');
  assert.deepEqual(lobby.members.map(member => member.team), [0, 0]);
  lobby.join('late', '');
  assert.equal(lobby.find('late')!.team, 0, 'free-for-all newcomers play');
  lobby.setFormat('2v2');
  lobby.join('later', '');
  assert.equal(lobby.find('later')!.team, null, 'team-play newcomers watch until they pick');
});

test('canPick mirrors the host rules for the buttons a guest sees', () => {
  const members = [{ team: 0 }, { team: 0 }, { team: 1 }, { team: null }];
  assert.equal(canPick('2v2', members, 3, 0), false);
  assert.equal(canPick('2v2', members, 3, 1), true);
  assert.equal(canPick('2v2', members, 0, 0), true);
  assert.equal(canPick('ffa', members, 3, 0), true);
  assert.equal(canPick('3v3', members, 3, 2), false);
});

test('names are cleaned and lobby messages validated', () => {
  assert.equal(cleanName('  가나다라마바사아자차카타  '), '가나다라마바사아자차');
  assert.equal(cleanName('a‮b\nc'), 'abc');
  assert.equal(cleanName(42), '');
  const lobby = new Lobby('host'); lobby.join('a', '친구'); lobby.setTeam('a', null);
  const view = { t: 'lobby', ...lobby.view('a') };
  assert.deepEqual(parseLobby(JSON.stringify(view)), view);
  assert.deepEqual(parseLobby(JSON.stringify({ t: 'team', team: null })), { t: 'team', team: null });
  for (const bad of [{ t: 'team', team: 3 }, { t: 'ready', ready: 'yes' }, { t: 'lobby', ...lobby.view('a'), you: 5 }, { t: 'lobby', ...lobby.view('a'), format: 'teams' }, { t: 'nope' }])
    assert.equal(parseLobby(JSON.stringify(bad)), null);
  assert.equal(parseLobby('{'), null);
});

test('after a game everyone confirms again', () => {
  const lobby = new Lobby('host');
  lobby.join('a', ''); lobby.join('b', '');
  lobby.setReady('a', true); lobby.setReady('b', true);
  assert.equal(lobby.blocker(), null);
  lobby.resetReady();
  assert.deepEqual(lobby.members.map(member => member.ready), [true, false, false]);
  assert.match(lobby.blocker()!, /준비/);
  assert.equal(lobby.view('a').starting, false);
});
