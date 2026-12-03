// Run separately with the Miniflare version supplied by Wrangler.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');

async function main() {
  const source = await readFile(join(__dirname, '../src/ai.js'), 'utf8');
  const harness = `
    export class TestBudget extends AiBudget {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/seed') {
          await this.storage.put('session:near-limit', 199);
          return new Response('ok');
        }
        if (url.pathname === '/expire-minute') {
          const { project } = await request.json();
          const key = 'project:' + project;
          const p = (await this.storage.get(key)) || {};
          await this.storage.put(key, { ...p, minute: [] });
          return new Response('ok');
        }
        return super.fetch(request);
      }
    }
    export default {fetch(request, env) {
      return env.BUDGET.get(env.BUDGET.idFromName('team')).fetch(request);
    }};
  `;
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    modules: true,
    script: source + harness,
    compatibilityDate: '2025-01-01',
    durableObjects: { BUDGET: { className: 'TestBudget', useSQLite: true } },
  }));
  const postRaw = async obj => mf.dispatchFetch('http://local/budget', { method: 'POST', body: JSON.stringify(obj) });
  const post = async obj => (await postRaw(obj)).json();
  const base = { project: 'p', session: 'mission', action: 'reserve', uid: 'a' };
  try {
    // 1. Project concurrency cap: max 2 parallel requests per project
    const first = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(uid => post({ ...base, uid })));
    assert.equal(first.filter(r => r.ok).length, 2);
    assert.ok(first.filter(r => !r.ok).every(r => r.limit_reason === 'project_concurrency'));
    for (const [i, r] of first.entries()) {
      if (r.ok) await post({ ...base, uid: 'abcde'[i], action: 'finish', lease: r.lease, cooldown: 0 });
    }

    // 2. Same user can make 5 successful calls in 60s (3 RPM per-user hard cap removed); 6th call blocked by project 5 RPM
    const serial = { ...base, uid: 'single', project: 'serial-5rpm' };
    for (let i = 0; i < 5; i++) {
      const r = await post(serial);
      assert.equal(r.ok, true, `call ${i + 1}/5 should succeed`);
      assert.equal(r.project_rpm_used, i + 1);
      assert.equal(r.project_rpm_limit, 5);
      assert.equal(r.project_rpd_used, i + 1);
      assert.equal(r.project_rpd_limit, 20);
      if (i === 4) assert.ok(r.next_slot_in_sec >= 1, '5th call should report next_slot_in_sec');
      await post({ ...serial, action: 'finish', lease: r.lease, cooldown: 0 });
    }
    const sixthRes = await postRaw(serial);
    assert.equal(sixthRes.status, 429);
    assert.ok(Number(sixthRes.headers.get('Retry-After')) >= 1);
    const sixth = await sixthRes.json();
    assert.equal(sixth.ok, false);
    assert.equal(sixth.limit_reason, 'project_rpm');
    assert.ok(sixth.retry_after_sec >= 1);

    // 3. Project RPM cap across multiple users still enforces 5 RPM
    for (let i = 0; i < 5; i++) {
      const req = { ...base, project: 'project-cap', uid: 'member' + i };
      const r = await post(req);
      assert.ok(r.ok);
      await post({ ...req, action: 'finish', lease: r.lease, cooldown: 0 });
    }
    const sixthMulti = await post({ ...base, project: 'project-cap', uid: 'new' });
    assert.equal(sixthMulti.ok, false);
    assert.equal(sixthMulti.limit_reason, 'project_rpm');

    // 4. Project 20 RPD limit still works (4 rolling-minute waves x 5 calls = 20 calls; 21st blocked)
    const rpdProject = { ...base, uid: 'rpd-user', project: 'project-20rpd', session: 'rpd-mission' };
    for (let wave = 0; wave < 4; wave++) {
      for (let j = 0; j < 5; j++) {
        const r = await post(rpdProject);
        assert.equal(r.ok, true, `wave ${wave + 1} call ${j + 1} should succeed`);
        await post({ ...rpdProject, action: 'finish', lease: r.lease, cooldown: 0 });
      }
      await mf.dispatchFetch('http://local/expire-minute', {
        method: 'POST',
        body: JSON.stringify({ project: 'project-20rpd' }),
      });
    }
    const twentyFirstRes = await postRaw(rpdProject);
    assert.equal(twentyFirstRes.status, 429);
    assert.ok(Number(twentyFirstRes.headers.get('Retry-After')) >= 1);
    const twentyFirst = await twentyFirstRes.json();
    assert.equal(twentyFirst.ok, false);
    assert.equal(twentyFirst.limit_reason, 'project_rpd');
    assert.equal(twentyFirst.project_rpd_used, 20);
    assert.equal(twentyFirst.project_rpd_limit, 20);

    // Lower project RPD override still works
    const day = { ...base, uid: 'owner', project: 'low-daily', rpd: 1 };
    const dayCall = await post(day);
    assert.ok(dayCall.ok);
    await post({ ...day, action: 'finish', lease: dayCall.lease, cooldown: 0 });
    const dayBlocked = await post({ ...day, uid: 'second-owner' });
    assert.equal(dayBlocked.ok, false);
    assert.equal(dayBlocked.limit_reason, 'project_rpd');

    // 5. Max 1 in-flight request per user across projects
    const busy = await post({ ...base, uid: 'shared-user', project: 'east' });
    assert.ok(busy.ok);
    const busySecond = await post({ ...base, uid: 'shared-user', project: 'west' });
    assert.equal(busySecond.ok, false);
    assert.equal(busySecond.limit_reason, 'user_in_flight');
    await post({ ...base, uid: 'shared-user', project: 'east', action: 'finish', lease: busy.lease, cooldown: 0 });

    // 6. Shared 200 calls/mission ceiling under concurrency
    await mf.dispatchFetch('http://local/seed');
    const flood = await Promise.all(
      Array.from({ length: 20 }, (_, i) => post({ ...base, uid: 'u' + i, project: 'p' + i, session: 'near-limit' }))
    );
    assert.equal(flood.filter(r => r.ok).length, 1);
    const st = await post({ ...base, session: 'near-limit', action: 'status' });
    assert.equal(st.calls_used, 200);
    assert.equal(st.limit_reason, 'mission_limit');

    console.log('PASS workerd SQLite DO: single-user 5 RPM (6th blocked), 20 RPD, 1 in-flight/user, 2 concurrent/project, 200/mission cap');
  } finally {
    await mf.dispose();
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
