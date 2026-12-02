// Run separately with the Miniflare version supplied by Wrangler.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { Miniflare, convertV4MiniflareOptions } = require('miniflare');

async function main() {
  const source = await readFile(join(__dirname,'../src/ai.js'),'utf8');
  const harness = `
    export class TestBudget extends AiBudget {
      async fetch(request) {
        if (new URL(request.url).pathname==='/seed') {
          await this.storage.put('session:near-limit',199);
          return new Response('ok');
        }
        return super.fetch(request);
      }
    }
    export default {fetch(request,env) {
      return env.BUDGET.get(env.BUDGET.idFromName('team')).fetch(request);
    }};
  `;
  const mf = new Miniflare(convertV4MiniflareOptions({cf:false, modules:true,script:source+harness,compatibilityDate:'2025-01-01',
    durableObjects:{BUDGET:{className:'TestBudget',useSQLite:true}}}));
  const post=async obj=>(await mf.dispatchFetch('http://local/budget',{method:'POST',body:JSON.stringify(obj)})).json();
  const base={project:'p',session:'mission',action:'reserve',uid:'a'};
  try {
    const first=await Promise.all(['a','b','c','d','e'].map(uid=>post({...base,uid})));
    assert.equal(first.filter(r=>r.ok).length,2);
    for(const [i,r] of first.entries()) {
      if(r.ok) await post({...base,uid:'abcde'[i],action:'finish',lease:r.lease,cooldown:0});
    }
    const serial={...base,uid:'single',project:'serial'};
    for(let i=0;i<3;i++) {
      const r=await post(serial); assert.ok(r.ok);
      await post({...serial,action:'finish',lease:r.lease,cooldown:0});
    }
    assert.equal((await post(serial)).ok,false);
    for(let i=0;i<5;i++) {
      const req={...base,project:'project-cap',uid:'member'+i};
      const r=await post(req); assert.ok(r.ok);
      await post({...req,action:'finish',lease:r.lease,cooldown:0});
    }
    assert.equal((await post({...base,project:'project-cap',uid:'new'})).ok,false);
    const day={...base,uid:'owner',project:'low-daily',rpd:1};
    const dayCall=await post(day); assert.ok(dayCall.ok);
    await post({...day,action:'finish',lease:dayCall.lease,cooldown:0});
    assert.equal((await post({...day,uid:'second-owner'})).ok,false);
    const busy=await post({...base,uid:'shared-user',project:'east'});
    assert.ok(busy.ok);
    assert.equal((await post({...base,uid:'shared-user',project:'west'})).ok,false);
    await mf.dispatchFetch('http://local/seed');
    const flood=await Promise.all(Array.from({length:20},(_,i)=>post({...base,uid:'u'+i,project:'p'+i,session:'near-limit'})));
    assert.equal(flood.filter(r=>r.ok).length,1);
    assert.equal((await post({...base,session:'near-limit',action:'status'})).calls_used,200);
    console.log('PASS workerd SQLite DO: concurrent leases, user and project RPM, shared session cap');
  } finally { await mf.dispose(); }
}
main().catch(err=>{console.error(err);process.exitCode=1});
