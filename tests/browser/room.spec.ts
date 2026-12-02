import { test, expect, type Page } from '@playwright/test';

// Once everyone is ready the game starts by itself; the host may also skip the wait.
const startNow = async (host: Page) => {
  await host.getByRole('button', { name: /바로 시작|게임 시작/ }).click({ timeout: 2000 }).catch(() => {});
};

// Three isolated contexts are three anonymous players. The dev server keeps
// rooms in memory; the game itself runs over real WebRTC channels to the host.
test('three friends fill a room, play free-for-all, aim, and survive a leaver', async ({ browser }) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext()));
  const [host, ann, bo] = await Promise.all(contexts.map(context => context.newPage()));
  const errors: string[] = [];
  for (const page of [host, ann, bo]) page.on('pageerror', error => errors.push(error.message));

  await host.goto('/room');
  await host.getByLabel('내 이름').fill('방장');
  await host.getByRole('button', { name: '방 만들기' }).click();
  const code = (await host.locator('.invite-code').textContent())!.trim();
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  await expect(host.getByRole('button', { name: /게임 시작/ })).toBeDisabled();

  const join = async (page: Page, name: string) => {
    await page.goto(`/room?code=${code}`);
    await page.getByLabel('내 이름').fill(name);
    await page.getByRole('button', { name: '참가하기' }).click();
    await expect(page.getByRole('heading', { name: '대기실' })).toBeVisible({ timeout: 20_000 });
  };
  await join(ann, '애나');
  await join(bo, '보');
  const seats = host.locator('.seat-list li:not([data-empty])');
  await expect(seats).toHaveCount(3);
  await expect(seats).toContainText(['방장', '애나', '보']);
  await expect(bo.locator('.seat-list li[data-you]')).toContainText('보');

  // Everyone must be ready; the host's start button waits for it.
  await ann.getByRole('button', { name: '준비', exact: true }).click();
  await expect(host.getByText('모두 준비하면 시작할 수 있어요.')).toBeVisible();
  await bo.getByRole('button', { name: '준비', exact: true }).click();
  await expect(host.getByRole('button', { name: '바로 시작' })).toBeEnabled();
  await startNow(host);
  for (const page of [host, ann, bo]) await expect(page.locator('canvas[data-phase="playing"]')).toBeVisible({ timeout: 10_000 });
  for (const page of [host, ann, bo]) await expect(page.locator('.rival')).toHaveCount(2);

  // Ann focuses on Bo; the host sees Ann's attack is no longer aimed at them.
  await expect(ann.locator('.aim-status')).toContainText('순차 공격');
  await ann.locator('.rival', { hasText: '보' }).click();
  await expect(ann.locator('.aim-status')).toContainText('지정 공격 → 보');
  await expect(ann.locator('.rival[data-target=focus]')).toContainText('보');
  await expect(bo.locator('.rival', { hasText: '애나' }).locator('.hunter')).toBeVisible();
  await ann.keyboard.press('0');
  await expect(ann.locator('.aim-status')).toContainText('순차 공격');

  // Bo leaves mid-game: Bo is knocked out for everyone, the other two play on.
  await bo.close();
  await expect(host.locator('.rival[data-out]')).toContainText('보', { timeout: 15_000 });
  await expect(ann.locator('.rival[data-out]')).toContainText('보');
  await expect(host.locator('.net-status')).toContainText('보님이');
  await expect(host.locator('canvas[data-phase="playing"]')).toBeVisible();

  // The host tops out by hard-dropping; Ann wins and the host can go again.
  for (let i = 0; i < 40 && await host.locator('canvas[data-phase="playing"]').isVisible(); i++) {
    await host.keyboard.press('Space');
    await host.waitForTimeout(400);
  }
  await expect(host.getByRole('heading', { name: '2위' })).toBeVisible({ timeout: 20_000 });
  await expect(ann.getByRole('heading', { name: '승리!' })).toBeVisible({ timeout: 20_000 });
  await host.getByRole('button', { name: '대기실로' }).click();
  await expect(ann.getByRole('heading', { name: '대기실' })).toBeVisible();
  await expect(host.locator('.seat-list li:not([data-empty])')).toHaveCount(2);

  // Closing the room tells the guest.
  await host.getByRole('button', { name: '방 닫기' }).click();
  await expect(ann.getByText('방장이 방을 닫았어요.')).toBeVisible({ timeout: 10_000 });
  expect(errors).toEqual([]);
  for (const context of contexts) await context.close();
});

test('team play: players pick their own teams, full teams block, and a spectator watches', async ({ browser }) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all([0, 1, 2, 3, 4].map(() => browser.newContext()));
  const pages = await Promise.all(contexts.map(context => context.newPage()));
  const [host, ann, bo, cy, dee] = pages;
  await host.goto('/room');
  await host.getByLabel('내 이름').fill('방장');
  await host.getByRole('button', { name: '방 만들기' }).click();
  const code = (await host.locator('.invite-code').textContent())!.trim();
  for (const [page, name] of [[ann, '애나'], [bo, '보'], [cy, '씨'], [dee, '디']] as const) {
    await page.goto(`/room?code=${code}`);
    await page.getByLabel('내 이름').fill(name);
    await page.getByRole('button', { name: '참가하기' }).click();
    await expect(page.getByRole('heading', { name: '대기실' })).toBeVisible({ timeout: 20_000 });
  }
  await expect(host.locator('.seat-list li:not([data-empty])')).toHaveCount(5);
  await host.getByRole('group', { name: '게임 방식' }).getByRole('button', { name: '2:2', exact: true }).click();
  // Nobody is placed for them: everyone starts out watching and picks a team.
  await expect(host.locator('.seat-list .team-tag')).toHaveText(['관전', '관전', '관전', '관전', '관전']);
  await expect(ann.getByRole('button', { name: '준비', exact: true })).toHaveCount(0);
  const place = (page: typeof host, label: RegExp) => page.getByRole('group', { name: '내 자리' }).getByRole('button', { name: label });
  await place(host, /^A팀/).click();
  await place(ann, /^A팀/).click();
  await expect(place(bo, /^A팀/)).toHaveText('A팀 2/2');
  await expect(place(bo, /^A팀/)).toBeDisabled();
  await place(bo, /^B팀/).click();
  await place(cy, /^B팀/).click();
  await expect(place(dee, /^B팀/)).toBeDisabled();
  await expect(host.getByText('참가자가 모두 준비하면 시작할 수 있어요.')).toBeVisible();
  // Ann and Dee swap: Ann steps out to watch, freeing a seat on A.
  await place(ann, /관전/).click();
  await expect(place(dee, /^A팀/)).toBeEnabled();
  await place(dee, /^A팀/).click();
  await expect(place(ann, /^A팀/)).toBeDisabled();
  await expect(host.locator('.seat-list .team-tag')).toHaveText(['A', '관전', 'B', 'B', 'A']);
  for (const page of [bo, cy, dee]) await page.getByRole('button', { name: '준비', exact: true }).click();
  await expect(host.getByRole('button', { name: '바로 시작' })).toBeEnabled();
  await startNow(host);

  for (const page of [host, bo, cy, dee]) await expect(page.locator('canvas[data-phase="playing"]')).toBeVisible({ timeout: 10_000 });
  await expect(host.locator('.rival[data-ally]')).toHaveCount(1);
  await expect(host.locator('.rival[data-ally]')).toBeDisabled();
  await expect(host.locator('.aim-status')).toContainText('순차 공격 → 보');
  // The spectator sees all four boards and can pick which one to watch big.
  await expect(ann.locator('canvas[data-phase="playing"]')).toBeVisible();
  await expect(ann.locator('.aim-status')).toContainText('관전 중');
  await expect(ann.locator('.rival')).toHaveCount(3);
  await expect(ann.locator('.player-banner')).toContainText('방장');
  await ann.locator('.rival', { hasText: '씨' }).click();
  await expect(ann.locator('.player-banner')).toContainText('씨');
  // The spectator follows the real game: the host's drops show up on its board.
  await host.keyboard.press('Space');
  await expect.poll(() => ann.locator('.rival', { hasText: '방장' }).locator('canvas').evaluate((el: HTMLCanvasElement) => {
    const data = el.getContext('2d')!.getImageData(0, 500, 288, 76).data;
    let bright = 0; for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 330) bright++;
    return bright;
  }), { timeout: 5000 }).toBeGreaterThan(0);
  for (const context of contexts) await context.close();
});

test('the host can just watch while two guests play', async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext()));
  const [host, ann, bo] = await Promise.all(contexts.map(context => context.newPage()));
  await host.goto('/room');
  await host.getByRole('button', { name: '방 만들기' }).click();
  const code = (await host.locator('.invite-code').textContent())!.trim();
  for (const page of [ann, bo]) {
    await page.goto(`/room?code=${code}`);
    await page.getByRole('button', { name: '참가하기' }).click();
    await expect(page.getByRole('heading', { name: '대기실' })).toBeVisible({ timeout: 20_000 });
  }
  // Everyone is in before anyone is ready, or the room would start without Bo.
  await host.getByRole('group', { name: '내 자리' }).getByRole('button', { name: '관전' }).click();
  for (const page of [ann, bo]) await page.getByRole('button', { name: '준비', exact: true }).click();
  await startNow(host);
  for (const page of [ann, bo]) await expect(page.locator('canvas[data-phase="playing"]')).toBeVisible({ timeout: 10_000 });
  await expect(ann.locator('.rival')).toHaveCount(1);
  await expect(host.locator('.aim-status')).toContainText('관전 중');
  // Bo tops out; Ann wins, and the watching host saw it all.
  for (let i = 0; i < 40 && await bo.locator('canvas[data-phase="playing"]').isVisible(); i++) { await bo.keyboard.press('Space'); await bo.waitForTimeout(400); }
  await expect(ann.getByRole('heading', { name: '승리!' })).toBeVisible({ timeout: 20_000 });
  await expect(host.getByRole('heading', { name: /승리/ })).toBeVisible();
  for (const context of contexts) await context.close();
});

test('the game starts by itself a moment after everyone is ready', async ({ browser }) => {
  test.setTimeout(60_000);
  const contexts = await Promise.all([0, 1].map(() => browser.newContext()));
  const [host, ann] = await Promise.all(contexts.map(context => context.newPage()));
  await host.goto('/room');
  await host.getByRole('button', { name: '방 만들기' }).click();
  const code = (await host.locator('.invite-code').textContent())!.trim();
  await ann.goto(`/room?code=${code}`);
  await ann.getByRole('button', { name: '참가하기' }).click();
  await ann.getByRole('button', { name: '준비', exact: true }).click();
  await expect(ann.getByText('모두 준비됐어요! 곧 시작해요.')).toBeVisible();
  // Unreadying in time cancels it.
  await ann.getByRole('button', { name: '준비 취소' }).click();
  await expect(host.getByText('참가자가 모두 준비하면 시작할 수 있어요.')).toBeVisible();
  await ann.waitForTimeout(3500);
  await expect(ann.getByRole('heading', { name: '대기실' })).toBeVisible();
  await ann.getByRole('button', { name: '준비', exact: true }).click();
  for (const page of [host, ann]) await expect(page.locator('canvas[data-phase="playing"]')).toBeVisible({ timeout: 10_000 });
  for (const context of contexts) await context.close();
});

test('room API: only the host polls, codes are validated, and a full room turns people away', async ({ request, playwright, baseURL }) => {
  const origin = { Origin: new URL(baseURL!).origin };
  const created = await (await request.post('/api/versus/room', { headers: origin, data: { action: 'create' } })).json();
  expect(created.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  expect((await request.post('/api/versus/room', { headers: origin, data: { action: 'join', code: 'bad' } })).status()).toBe(400);
  expect((await request.post('/api/versus/room', { headers: { Origin: 'https://evil.example' }, data: { action: 'create' } })).status()).toBe(403);
  expect((await request.post('/api/versus/room', { headers: origin, data: { action: 'join', code: created.code } })).status()).toBe(409);
  const players = await Promise.all(Array.from({ length: 6 }, () => playwright.request.newContext({ baseURL })));
  const statuses = [];
  for (const player of players) statuses.push((await player.post('/api/versus/room', { headers: origin, data: { action: 'join', code: created.code } })).status());
  expect(statuses).toEqual([200, 200, 200, 200, 200, 409]);
  expect((await players[0].post('/api/versus/room', { headers: origin, data: { action: 'poll', code: created.code } })).status()).toBe(404);
  const pairs = await (await request.post('/api/versus/room', { headers: origin, data: { action: 'poll', code: created.code, drop: [] } })).json();
  expect(pairs).toHaveLength(5);
  await request.post('/api/versus/room', { headers: origin, data: { action: 'close', code: created.code } });
  expect((await players[5].post('/api/versus/room', { headers: origin, data: { action: 'join', code: created.code } })).status()).toBe(404);
  for (const player of players) await player.dispose();
});
