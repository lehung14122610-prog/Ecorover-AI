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
test('Worker entrypoint verifies JWT, live membership, request shape and quota',async t=>{
  const {env,data}=fixture();
  let hits=0, role='operator', revoked=0, status=200, validSince=0, disabled=false;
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
    hits++;
    return status===200 ? Response.json({candidates:[{content:{parts:[{text:'sample'}]}}]}) : new Response(env.GEMINI_KEY_01,{status});
  });
  const jwt=await token();
  const post=(body,auth=jwt,path='/api/ai/assistant')=>worker.fetch(new Request('https://worker.invalid'+path,{
    method:'POST',headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:JSON.stringify(body)}),env);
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
  data.set('session:mission',199);
  const results=await Promise.all(Array.from({length:15},()=>post({prompt:'x'})));
  assert.equal(results.filter(x=>x.ok).length,1); assert.equal(hits,1);
  assert.equal(data.get('session:mission'),200);
  for(const response of results) assert.ok(!(await response.text()).includes(env.GEMINI_KEY_01));
  data.set('session:mission',0); status=429;
  const limited=await post({prompt:'x'}); assert.equal(limited.status,429);
  assert.ok(!(await limited.text()).includes(env.GEMINI_KEY_01));
  assert.equal((await post({prompt:'x'})).status,429); assert.equal(hits,2);
  data.clear(); status=200;
  assert.equal((await post({prompt:'image',image_base64:'/9j/AA=='},jwt,'/api/ai/er2-snapshot')).status,200);
});
