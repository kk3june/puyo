import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanName, Lobby, parseLobby, ROOM_SEATS } from '../src/lib/lobby';
import { createMatch } from '../src/lib/versus';

test('guests take seats in join order, up to six players', () => {
  const lobby = new Lobby('준');
  for (let i = 1; i < ROOM_SEATS; i++) assert.equal(lobby.join(`g${i}`, ''), true);
  assert.equal(lobby.join('late', 'x'), false, 'the seventh player is turned away');
  assert.equal(lobby.join('g1', 'again'), true, 'a seated guest is not added twice');
  assert.deepEqual(lobby.members.map(member => member.name), ['준', '플레이어2', '플레이어3', '플레이어4', '플레이어5', '플레이어6']);
  lobby.leave('g2');
  lobby.leave('host');
  assert.deepEqual(lobby.members.map(member => member.key), ['host', 'g1', 'g3', 'g4', 'g5'], 'the host never leaves the list');
  assert.equal(lobby.view('g3').you, 2);
});

test('free-for-all starts once every guest is ready, one team per seat', () => {
  const lobby = new Lobby('host');
  assert.match(lobby.blocker()!, /친구/);
  lobby.join('a', 'A'); lobby.join('b', 'B');
  assert.match(lobby.blocker()!, /준비/);
  lobby.setReady('a', true); lobby.setReady('b', true);
  assert.equal(lobby.blocker(), null);
  assert.deepEqual(lobby.teams(), [0, 1, 2]);
  assert.doesNotThrow(() => createMatch(1, lobby.teams()));
});

test('team play alternates teams, lets players switch, and needs two teams', () => {
  const lobby = new Lobby('host');
  lobby.join('a', ''); lobby.join('b', ''); lobby.join('c', '');
  for (const key of ['a', 'b', 'c']) lobby.setReady(key, true);
  lobby.setFormat('teams');
  assert.deepEqual(lobby.members.map(member => member.team), [0, 1, 0, 1]);
  assert.match(lobby.blocker()!, /준비/, 'changing the format asks guests to confirm again');
  for (const key of ['a', 'b', 'c']) lobby.setReady(key, true);
  assert.deepEqual(lobby.teams(), [0, 1, 0, 1]);
  for (const key of ['a', 'b', 'c']) lobby.setTeam(key, 2);
  lobby.setTeam('host', 2);
  assert.match(lobby.blocker()!, /두 팀/);
  lobby.setTeam('c', 1);
  assert.equal(lobby.blocker(), null);
  assert.deepEqual(lobby.teams(), [2, 2, 2, 1], 'the match keeps the team letters');
  assert.doesNotThrow(() => createMatch(1, lobby.teams()));
  lobby.setTeam('a', 7);
  assert.equal(lobby.members[1].team, 2, 'unknown teams are ignored');
  lobby.join('d', '');
  assert.equal(lobby.members[4].team, 0, 'a newcomer joins the smaller of A (empty) and B (one)');
});

test('names are cleaned and lobby messages validated', () => {
  assert.equal(cleanName('  가나다라마바사아자차카타  '), '가나다라마바사아자차');
  assert.equal(cleanName('a\u202eb\nc'), 'abc');
  assert.equal(cleanName(42), '');
  const lobby = new Lobby('host'); lobby.join('a', '친구');
  const view = { t: 'lobby', ...lobby.view('a') };
  assert.deepEqual(parseLobby(JSON.stringify(view)), view);
  for (const bad of [{ t: 'team', team: 3 }, { t: 'ready', ready: 'yes' }, { t: 'lobby', ...lobby.view('a'), you: 5 }, { t: 'lobby', ...lobby.view('a'), format: 'duel' }, { t: 'nope' }])
    assert.equal(parseLobby(JSON.stringify(bad)), null);
  assert.equal(parseLobby('{'), null);
});
