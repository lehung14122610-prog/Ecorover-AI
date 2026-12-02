const MODELS = {
  '/api/ai/er2-snapshot': 'gemini-robotics-er-2-preview',
  '/api/ai/assistant': 'gemini-2.5-flash'
};
const MAX_BODY = 256 * 1024;
const json = (value, status = 200) => Response.json(value, {status});
const ptDay = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'});

export async function boundedJson(request) {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) throw 415;
  if (Number(request.headers.get('Content-Length')) > MAX_BODY) throw 413;
  const reader = request.body?.getReader();
  if (!reader) throw 400;
  let size = 0;
  const chunks = [];
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) { await reader.cancel(); throw 413; }
    chunks.push(value);
  }
  try { return JSON.parse(await new Blob(chunks).text()); } catch { throw 400; }
}

export class AiBudget {
  constructor(ctx) {
    this.storage = ctx.storage;
  }

  async fetch(request) {
    const {uid, project, session, action, lease, cooldown, rpm=5, rpd=20} = await request.json();
    const now = Date.now();
    const store = this.storage;
    const result = await store.transaction(async tx => {
      const sessionKey = 'session:' + session;
      const projectKey = 'project:' + project;
      const userKey = 'user:' + uid;
      const used = (await tx.get(sessionKey)) || 0;
      const p = (await tx.get(projectKey)) || {};
      const u = (await tx.get(userKey)) || {};
      const quota = {calls_used: used, max_calls: 200};
      const active = (p.active || []).filter(x => x.until > now);
      if (action === 'status') return {ok:true, ...quota};
      if (action === 'finish') {
        await tx.put(projectKey, {...p, active: active.filter(x => x.id !== lease),
          until: Math.max(p.until || 0, now + cooldown)});
        if (u.lease===lease) await tx.put(userKey,{...u, lease:null, activeUntil:0});
        return {ok:true};
      }
      const minute = (p.minute || []).filter(t => t > now - 60000);
      const userMinute = (u.minute || []).filter(t => t > now - 60000);
      const day = ptDay.format(now);
      const daily = p.day === day ? p.daily : 0;
      if (used >= 200 || daily >= rpd || minute.length >= rpm || userMinute.length >= 3 ||
          p.until > now || u.activeUntil > now || active.length >= 2 || active.some(x => x.uid === uid)) {
        return {ok:false, ...quota};
      }
      const id = crypto.randomUUID();
      await tx.put(sessionKey, used + 1);
      await tx.put(projectKey, {minute: [...minute, now], day, daily: daily + 1,
        active: [...active, {uid, id, until:now + 45000}], until:p.until || 0});
      await tx.put(userKey, {minute:[...userMinute, now],lease:id,activeUntil:now+45000});
      return {ok:true, lease:id, calls_used:used + 1, max_calls:200};
    });
    return json(result, result.ok ? 200 : 429);
  }
}

export async function handleAi(request, env, path, {authenticateRequest, rtdbRequest, jsonResponse}, ctx) {
  const reply = (s, value) => jsonResponse(request, s, value);
  const auth = await authenticateRequest(request, env, {requiredRole:'operator'});
  if (!auth.ok) return reply(auth.status, {ok:false, error:auth.error});
  const uid = auth.user.uid;
  const member = await rtdbRequest(env, 'GET', '/ai_members/' + uid);
  if (!member || member.enabled !== true || !Number.isSafeInteger(member.valid_after || 0) ||
      auth.authTime <= (member.valid_after || 0) || !/^[a-zA-Z0-9_-]{1,80}$/.test(member.session || '') ||
      !/^GEMINI_KEY_(0[1-9]|[12][0-9]|3[0-5])$/.test(member.alias || '')) {
    return reply(403, {ok:false, error:'Membership required'});
  }
  const project = await rtdbRequest(env, 'GET', '/ai_projects/' + member.alias);
  if (project?.enabled !== true || !/^[a-z0-9-]{3,63}$/.test(project.project_id || '')) {
    return reply(403, {ok:false, error:'Project unavailable'});
  }
  const rpm=project.rpm ?? 5, rpd=project.rpd ?? 20;
  if (!Number.isInteger(rpm) || rpm<1 || rpm>5 || !Number.isInteger(rpd) || rpd<1 || rpd>20) {
    return reply(503,{ok:false,error:'Invalid project limits'});
  }
  const stub = env.AI_BUDGET.get(env.AI_BUDGET.idFromName('team-v1'));
  const budget = async (action, extra = {}) => {
    const response = await stub.fetch('https://budget.internal/', {method:'POST',
      body:JSON.stringify({uid, project:project.project_id, session:member.session, rpm, rpd, action, ...extra})});
    return response.json();
  };
  if (path === '/api/ai/quota') return reply(200, await budget('status'));
  const model = MODELS[path];
  if (!model || !env[member.alias]) return reply(503, {ok:false, error:'Provider unavailable'});
  let body;
  try { body = await boundedJson(request); } catch (s) { return reply(Number.isInteger(s) ? s : 400, {ok:false}); }
  const vision = path === '/api/ai/er2-snapshot';
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !(vision ? ['prompt','image_base64'] : ['prompt']).includes(k)) ||
      typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 4096) return reply(400,{ok:false});
  const parts = [{text:body.prompt}];
  if (vision) {
    const img = body.image_base64;
    if (typeof img !== 'string' || img.length % 4 || !img.startsWith('/9j/') ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(img)) return reply(400,{ok:false});
    parts.push({inlineData:{mimeType:'image/jpeg',data:img}});
  }
  const {lease, ...quota} = await budget('reserve');
  if (!quota.ok) return reply(429, {...quota, error:'Quota or concurrency limit'});
  let cooldown = 0;
  let outcome = 503;
  try {
    const upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json','x-goog-api-key':env[member.alias]},
      body:JSON.stringify({contents:[{role:'user',parts}], generationConfig:{maxOutputTokens:1024,
        ...(vision ? {responseMimeType:'application/json'} : {})}})
    });
    outcome=upstream.status;
    if (!upstream.ok) {
      const retry=upstream.headers.get('Retry-After') || '';
      const wait=/^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
      cooldown=upstream.status===429 ? Math.max(60000,Number.isFinite(wait) ? wait : 0) : 10000;
      return reply(upstream.status === 429 ? 429 : 502, {...quota, ok:false, error:'Provider unavailable'});
    }
    const data = await upstream.json();
    const output = data.candidates?.[0]?.content?.parts?.filter(p=>!p.thought).map(p=>p.text || '').join('');
    if (!output || output.includes(env[member.alias])) return reply(502, {...quota,ok:false,error:'Invalid provider response'});
    return reply(200, {...quota, model, raw_text:output});
  } catch {
    cooldown = 15000;
    return reply(503, {...quota, ok:false, error:'Offline'});
  } finally {
    await budget('finish', {lease, cooldown});
    // Only operational metadata is projected to RTDB. Admission remains transactional.
    const audit = {uid, alias:member.alias, project:project.project_id, session:member.session,
      calls_used:quota.calls_used, model, upstream_status:outcome, cooldown_until:cooldown ? Date.now()+cooldown : 0,
      at:Date.now()};
    const writeAudit=rtdbRequest(env,'PUT','/ai_audit/'+lease,{body:audit});
    if (ctx) ctx.waitUntil(writeAudit);
    else await writeAudit;
  }
}
