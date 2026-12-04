import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {AiBudget} from '../src/index.js';

const rsa = {name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'};
const keys = await crypto.subtle.generateKey(rsa,true,['sign','verify']);
const jwk = {...await crypto.subtle.exportKey('jwk',keys.publicKey),kid:'test'};
const pem = Buffer.from(await crypto.subtle.exportKey('pkcs8',keys.privateKey)).toString('base64');
const now = Math.floor(Date.now()/1000);
async function token(claims={}) {
  const encode = o=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = encode({alg:'RS256',kid:'test'})+'.'+encode({sub:'member',email_verified:true,
    aud:'demo',iss:'https://securetoken.google.com/demo',iat:now,auth_time:now,exp:now+3600,...claims});
  return unsigned+'.'+Buffer.from(await crypto.subtle.sign(rsa,keys.privateKey,Buffer.from(unsigned))).toString('base64url');
}
// Model the serialization contract of Durable Object storage transactions.
function fixture() {
  const data = new Map();
  let tail = Promise.resolve();
  const ai = new AiBudget({storage:{transaction(fn) {
    const run=tail.then(()=>fn({get:k=>data.get(k),put:(k,v)=>data.set(k,v)}));
    tail=run.catch(()=>{}); return run;
  }}});
  const env = {FIREBASE_PROJECT_ID:'demo',FIREBASE_DATABASE_URL:'https://db.invalid',
    FIREBASE_CLIENT_EMAIL:'dummy@example.invalid',FIREBASE_PRIVATE_KEY:'-----BEGIN PRIVATE KEY-----\n'+pem+'\n-----END PRIVATE KEY-----',
    GEMINI_KEY_01:'dummy-secret-never-return', AI_BUDGET:{idFromName:x=>x,get:()=>({fetch:(url,init)=>ai.fetch(new Request(url,init))})}};
  return {env,data};
}
test('Worker entrypoint verifies JWT, live membership, request shape, Retry-After and project quotas',async t=>{
  const {env,data}=fixture();
  let hits=0, role='operator', revoked=0, status=200, validSince=0, disabled=false, upstreamRetryAfter='';
  let holdUpstream=null;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url.includes('/jwk/')) return Response.json({keys:[jwk]});
    if(url.includes('oauth2.googleapis.com')) return Response.json({access_token:'dummy'});
    if(url.includes('identitytoolkit.googleapis.com')) return Response.json({users:[{localId:'member',validSince,disabled}]});
    if(url.includes('/ai_audit/')) { assert.ok(!init.body.includes(env.GEMINI_KEY_01)); return Response.json({}); }
    if(url.includes('/users/member.json')) return Response.json({uid:'member',role,status:'active'});
    if(url.includes('/ai_members/member.json')) return Response.json({enabled:true,alias:'GEMINI_KEY_01',session:'mission',valid_after:revoked});
    if(url.includes('/ai_projects/')) return Response.json({enabled:true,project_id:'project-one'});
    assert.match(url,/^https:\/\/generativelanguage.googleapis.com\/v1beta\/models\//);
    assert.equal(init.headers['x-goog-api-key'],env.GEMINI_KEY_01);
    assert.equal(init.redirect,'manual');
    const reqBody = JSON.parse(init.body);
    if (url.includes('gemini-robotics-er-2-preview')) {
      assert.equal(reqBody.generationConfig.thinkingConfig.thinkingBudget, 0);
      assert.equal(reqBody.generationConfig.maxOutputTokens, 512);
    } else {
      assert.match(url, /gemini-flash-latest:generateContent$/);
    }
    hits++;
    if (holdUpstream) await holdUpstream;
    const hdrs = upstreamRetryAfter ? {'Retry-After': upstreamRetryAfter} : {};
    return status===200 ? Response.json({candidates:[{content:{parts:[{text:'sample'}]}}]}) : new Response(env.GEMINI_KEY_01,{status, headers:hdrs});
  });
  const jwt=await token();
  const post=(body,auth=jwt,path='/api/ai/assistant')=>worker.fetch(new Request('https://worker.invalid'+path,{
    method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
  const get=(path,auth=jwt)=>worker.fetch(new Request('https://worker.invalid'+path,{
    method:'GET',headers:{Authorization:'Bearer '+auth}}),env);

  for(const invalid of ['',await token({exp:now-1}),await token({aud:'other'}),await token({iss:'wrong'}),jwt.slice(0,-8)+'AAAAAAAA']) {
    assert.equal((await post({prompt:'x'},invalid)).status,401);
  }
  disabled=true; assert.equal((await post({prompt:'x'})).status,401); disabled=false;
  validSince=now+1; assert.equal((await post({prompt:'x'})).status,401); validSince=0;
  role='user'; assert.equal((await post({prompt:'x'})).status,403); role='operator';
  revoked=now; assert.equal((await post({prompt:'x'})).status,403); revoked=0;
  assert.equal((await post({prompt:'x',model:'other'})).status,400);
  assert.equal((await post({prompt:'x'.repeat(270000)})).status,413);
  assert.equal((await post({},jwt,'/api/ai/keys/lease')).status,404);
  const obsolete=new Request('https://worker.invalid/api/ai/assistant',{method:'POST',
    headers:{'x-ecorover-secret':'dummy-shared-secret'}});
  assert.equal((await worker.fetch(obsolete,env)).status,401);
  assert.equal((await post({prompt:'image',image_base64:'invalid'},jwt,'/api/ai/er2-snapshot')).status,400);
  assert.equal(hits,0);

  // Mission cap 200 under concurrent flood
  data.set('session:mission',199);
  const results=await Promise.all(Array.from({length:15},()=>post({prompt:'x'})));
  assert.equal(results.filter(x=>x.ok).length,1); assert.equal(hits,1);
  assert.equal(data.get('session:mission'),200);
  for(const response of results) assert.ok(!(await response.text()).includes(env.GEMINI_KEY_01));

  // Upstream 429 with Retry-After: 75 propagates Retry-After and puts project in cooldown
  data.clear(); status=429; upstreamRetryAfter='75';
  const limited=await post({prompt:'x'});
  assert.equal(limited.status,429);
  assert.equal(limited.headers.get('Retry-After'),'75');
  const limitedBody=await limited.json();
  assert.equal(limitedBody.limit_reason,'upstream_429');
  assert.equal(limitedBody.retry_after_sec,75);
  assert.ok(!JSON.stringify(limitedBody).includes(env.GEMINI_KEY_01));
  const duringCooldown=await post({prompt:'x'});
  assert.equal(duringCooldown.status,429);
  assert.ok(Number(duringCooldown.headers.get('Retry-After'))>=70);
  assert.equal((await duringCooldown.json()).limit_reason,'project_cooldown');
  assert.equal(hits,2);

  // Same user can complete 5 calls in 60s; 6th call is blocked by project 5 RPM with Retry-After
  data.clear(); status=200; upstreamRetryAfter='';
  const hitsBeforeFive = hits;
  for (let i = 1; i <= 5; i++) {
    const res = await post({prompt:'image',image_base64:'/9j/AA=='},jwt,'/api/ai/er2-snapshot');
    assert.equal(res.status, 200, `call ${i}/5 must succeed`);
    const body = await res.json();
    assert.equal(body.project_rpm_used, i);
    assert.equal(body.project_rpm_limit, 5);
    assert.equal(body.project_rpd_used, i);
    assert.equal(body.project_rpd_limit, 20);
    if (i === 5) assert.ok(body.next_slot_in_sec >= 1);
  }
  assert.equal(hits - hitsBeforeFive, 5);
  const sixth = await post({prompt:'image',image_base64:'/9j/AA=='},jwt,'/api/ai/er2-snapshot');
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get('Retry-After')) >= 1);
  const sixthBody = await sixth.json();
  assert.equal(sixthBody.limit_reason, 'project_rpm');
  assert.equal(hits - hitsBeforeFive, 5);

  // GET /api/ai/quota reports authoritative project RPM/RPD counters
  const quotaRes = await get('/api/ai/quota');
  assert.equal(quotaRes.status, 200);
  const quotaBody = await quotaRes.json();
  assert.equal(quotaBody.calls_used, 5);
  assert.equal(quotaBody.project_rpm_used, 5);
  assert.equal(quotaBody.project_rpm_limit, 5);
  assert.equal(quotaBody.project_rpd_used, 5);
  assert.equal(quotaBody.project_rpd_limit, 20);
  assert.equal(quotaBody.limit_reason, 'project_rpm');

  // 20 RPD limit still blocks call #21 for the same user after rolling minute clears
  for (let wave = 0; wave < 3; wave++) {
    const proj = data.get('project:project-one');
    data.set('project:project-one', {...proj, minute: []});
    for (let j = 0; j < 5; j++) {
      const res = await post({prompt:'x'});
      assert.equal(res.status, 200);
    }
  }
  const projAt20 = data.get('project:project-one');
  data.set('project:project-one', {...projAt20, minute: []});
  const twentyFirst = await post({prompt:'x'});
  assert.equal(twentyFirst.status, 429);
  assert.ok(Number(twentyFirst.headers.get('Retry-After')) >= 1);
  const twentyFirstBody = await twentyFirst.json();
  assert.equal(twentyFirstBody.limit_reason, 'project_rpd');
  assert.equal(twentyFirstBody.project_rpd_used, 20);
  assert.equal(twentyFirstBody.project_rpd_limit, 20);

  // Max 1 in-flight request per user
  data.clear();
  let releaseHold;
  holdUpstream = new Promise(resolve => { releaseHold = resolve; });
  const firstInFlight = post({prompt:'x'});
  await new Promise(r => setTimeout(r, 20));
  const secondInFlight = await post({prompt:'x'});
  assert.equal(secondInFlight.status, 429);
  assert.equal((await secondInFlight.json()).limit_reason, 'user_in_flight');
  releaseHold();
  holdUpstream = null;
  assert.equal((await firstInFlight).status, 200);

  // Health endpoint exposes Worker environment and authenticated-ai-proxy feature
  const healthRes = await worker.fetch(new Request('https://worker.invalid/api/health'), {...env, WORKER_ENV: 'staging'});
  assert.equal(healthRes.status, 200);
  const healthBody = await healthRes.json();
  assert.equal(healthBody.environment, 'staging');
  assert.ok(healthBody.features.includes('authenticated-ai-proxy'));
});
