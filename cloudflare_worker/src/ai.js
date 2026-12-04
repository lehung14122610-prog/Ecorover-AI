const MODELS = {
  '/api/ai/er2-snapshot': 'gemini-robotics-er-2-preview',
  '/api/ai/assistant': 'gemini-flash-latest'
};
const MAX_BODY = 256 * 1024;
const ptDay = new Intl.DateTimeFormat('en-CA', {timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit'});

function msUntilNextPtDay(now) {
  const cur = ptDay.format(now);
  let lo = now, hi = now + 26 * 3600000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (ptDay.format(mid) === cur) lo = mid; else hi = mid;
  }
  return Math.max(1000, hi - now);
}

function parseRetryAfterMs(headerVal, now = Date.now()) {
  const raw = String(headerVal || '').trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Math.max(0, Number(raw) * 1000);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? Math.max(0, parsed - now) : 0;
}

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
    const {uid, project, session, action, lease, cooldown = 0, rpm = 5, rpd = 20} = await request.json();
    const now = Date.now();
    const store = this.storage;
    const result = await store.transaction(async tx => {
      const sessionKey = 'session:' + session;
      const projectKey = 'project:' + project;
      const userKey = 'user:' + uid;
      const used = (await tx.get(sessionKey)) || 0;
      const p = (await tx.get(projectKey)) || {};
      const u = (await tx.get(userKey)) || {};
      const active = (p.active || []).filter(x => x.until > now);
      const minute = (p.minute || []).filter(t => t > now - 60000);
      const day = ptDay.format(now);
      const daily = p.day === day ? (p.daily || 0) : 0;
      const userBusy = (u.activeUntil || 0) > now || active.some(x => x.uid === uid);

      const snapshot = (nextUsed, nextMinute, nextDaily, nextUntil, nextActive, nextUserBusy, limitReason = null, retryMs = 0) => {
        const oldest = nextMinute.length ? Math.min(...nextMinute) : 0;
        const nextSlotMs = nextMinute.length >= rpm ? Math.max(1000, (oldest + 60000) - now) : 0;
        const cdMs = Math.max(0, (nextUntil || 0) - now);
        return {
          calls_used: nextUsed,
          max_calls: 200,
          project_rpm_used: nextMinute.length,
          project_rpm_limit: rpm,
          project_rpm_remaining: Math.max(0, rpm - nextMinute.length),
          project_rpd_used: nextDaily,
          project_rpd_limit: rpd,
          project_rpd_remaining: Math.max(0, rpd - nextDaily),
          project_active: nextActive.length,
          project_max_concurrent: 2,
          user_in_flight: nextUserBusy,
          cooldown_remaining_sec: cdMs > 0 ? Math.ceil(cdMs / 1000) : 0,
          next_slot_in_sec: nextSlotMs > 0 ? Math.ceil(nextSlotMs / 1000) : 0,
          retry_after_sec: retryMs > 0 ? Math.ceil(retryMs / 1000) : 0,
          limit_reason: limitReason,
          day_pt: day,
        };
      };

      if (action === 'status') {
        let reason = null;
        let retryMs = 0;
        if (used >= 200) {
          reason = 'mission_limit';
        } else if (daily >= rpd) {
          reason = 'project_rpd';
          retryMs = msUntilNextPtDay(now);
        } else if ((p.until || 0) > now) {
          reason = 'project_cooldown';
          retryMs = p.until - now;
        } else if (minute.length >= rpm) {
          reason = 'project_rpm';
          retryMs = Math.max(1000, (Math.min(...minute) + 60000) - now);
        } else if (userBusy) {
          reason = 'user_in_flight';
          retryMs = 3000;
        } else if (active.length >= 2) {
          reason = 'project_concurrency';
          retryMs = 3000;
        }
        return {ok: true, ...snapshot(used, minute, daily, p.until || 0, active, userBusy, reason, retryMs)};
      }

      if (action === 'finish') {
        const nextUntil = Math.max(p.until || 0, cooldown > 0 ? now + cooldown : 0);
        await tx.put(projectKey, {...p, active: active.filter(x => x.id !== lease), until: nextUntil});
        if (u.lease === lease) await tx.put(userKey, {lease: null, activeUntil: 0});
        return {ok: true};
      }

      // Enforce 200/mission, per-project RPM (<=5) & RPD (<=20 PT), project cooldown,
      // max 1 in-flight request per user, and max 2 concurrent calls per project.
      let limitReason = null;
      let retryMs = 0;
      if (used >= 200) {
        limitReason = 'mission_limit';
      } else if (daily >= rpd) {
        limitReason = 'project_rpd';
        retryMs = msUntilNextPtDay(now);
      } else if ((p.until || 0) > now) {
        limitReason = 'project_cooldown';
        retryMs = p.until - now;
      } else if (minute.length >= rpm) {
        limitReason = 'project_rpm';
        retryMs = Math.max(1000, (Math.min(...minute) + 60000) - now);
      } else if (userBusy) {
        limitReason = 'user_in_flight';
        retryMs = 3000;
      } else if (active.length >= 2) {
        limitReason = 'project_concurrency';
        retryMs = 3000;
      }
      if (limitReason) {
        return {ok: false, ...snapshot(used, minute, daily, p.until || 0, active, userBusy, limitReason, retryMs)};
      }

      const id = crypto.randomUUID();
      const nextMinute = [...minute, now];
      const nextDaily = daily + 1;
      const nextUsed = used + 1;
      const nextActive = [...active, {uid, id, until: now + 45000}];
      await tx.put(sessionKey, nextUsed);
      await tx.put(projectKey, {
        minute: nextMinute,
        day,
        daily: nextDaily,
        active: nextActive,
        until: p.until || 0,
      });
      await tx.put(userKey, {lease: id, activeUntil: now + 45000});
      const res = snapshot(nextUsed, nextMinute, nextDaily, p.until || 0, nextActive, true, null, 0);
      if (nextDaily >= rpd) {
        res.next_slot_in_sec = Math.max(res.next_slot_in_sec, Math.ceil(msUntilNextPtDay(now) / 1000));
      }
      return {ok: true, lease: id, ...res};
    });
    const headers = !result.ok && result.retry_after_sec > 0 ? {'Retry-After': String(result.retry_after_sec)} : {};
    return Response.json(result, {status: result.ok ? 200 : 429, headers});
  }
}

export async function handleAi(request, env, path, {authenticateRequest, rtdbRequest, jsonResponse}, ctx) {
  const reply = (s, value, headers = {}) => jsonResponse(request, s, value, headers);
  const auth = await authenticateRequest(request, env, {requiredRole: 'operator'});
  if (!auth.ok) return reply(auth.status, {ok: false, error: auth.error});
  const uid = auth.user.uid;
  const member = await rtdbRequest(env, 'GET', '/ai_members/' + uid);
  if (!member || member.enabled !== true || !Number.isSafeInteger(member.valid_after || 0) ||
      auth.authTime <= (member.valid_after || 0) || !/^[a-zA-Z0-9_-]{1,80}$/.test(member.session || '') ||
      !/^GEMINI_KEY_(0[1-9]|[12][0-9]|3[0-5])$/.test(member.alias || '')) {
    return reply(403, {ok: false, error: 'Membership required'});
  }
  const project = await rtdbRequest(env, 'GET', '/ai_projects/' + member.alias);
  if (project?.enabled !== true || !/^[a-z0-9-]{3,63}$/.test(project.project_id || '')) {
    return reply(403, {ok: false, error: 'Project unavailable'});
  }
  const rpm = project.rpm ?? 5, rpd = project.rpd ?? 20;
  if (!Number.isInteger(rpm) || rpm < 1 || rpm > 5 || !Number.isInteger(rpd) || rpd < 1 || rpd > 20) {
    return reply(503, {ok: false, error: 'Invalid project limits'});
  }
  const stub = env.AI_BUDGET.get(env.AI_BUDGET.idFromName('team-v1'));
  const budget = async (action, extra = {}) => {
    const response = await stub.fetch('https://budget.internal/', {
      method: 'POST',
      body: JSON.stringify({uid, project: project.project_id, session: member.session, rpm, rpd, action, ...extra}),
    });
    return response.json();
  };
  if (path === '/api/ai/quota') return reply(200, await budget('status'));
  const model = MODELS[path];
  if (!model || !env[member.alias]) return reply(503, {ok: false, error: 'Provider unavailable'});
  let body;
  try { body = await boundedJson(request); } catch (s) { return reply(Number.isInteger(s) ? s : 400, {ok: false}); }
  const vision = path === '/api/ai/er2-snapshot';
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !(vision ? ['prompt', 'image_base64'] : ['prompt']).includes(k)) ||
      typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 4096) return reply(400, {ok: false});
  const parts = [{text: body.prompt}];
  if (vision) {
    const img = body.image_base64;
    if (typeof img !== 'string' || img.length % 4 || !img.startsWith('/9j/') ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(img)) return reply(400, {ok: false});
    parts.push({inlineData: {mimeType: 'image/jpeg', data: img}});
  }
  const {lease, ...quota} = await budget('reserve');
  if (!quota.ok) {
    const hdrs = quota.retry_after_sec > 0 ? {'Retry-After': String(quota.retry_after_sec)} : {};
    return reply(429, {...quota, error: 'Quota or concurrency limit'}, hdrs);
  }
  const settledQuota = {
    ...quota,
    user_in_flight: false,
    project_active: Math.max(0, (quota.project_active || 1) - 1),
  };
  let cooldown = 0;
  let outcome = 503;
  try {
    const upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(25000),
      headers: {'Content-Type': 'application/json', 'x-goog-api-key': env[member.alias]},
      body: JSON.stringify({
        contents: [{role: 'user', parts}],
        generationConfig: {
          maxOutputTokens: vision ? 512 : 1024,
          ...(vision ? {responseMimeType: 'application/json', thinkingConfig: {thinkingBudget: 0}} : {}),
        },
      }),
    });
    outcome = upstream.status;
    if (!upstream.ok) {
      const wait = parseRetryAfterMs(upstream.headers.get('Retry-After'));
      cooldown = upstream.status === 429 ? Math.max(60000, wait) : Math.max(10000, wait);
      const retrySec = Math.ceil(cooldown / 1000);
      return reply(
        upstream.status === 429 ? 429 : 502,
        {
          ...settledQuota,
          ok: false,
          error: 'Provider unavailable',
          limit_reason: upstream.status === 429 ? 'upstream_429' : 'upstream_error',
          cooldown_remaining_sec: retrySec,
          retry_after_sec: retrySec,
        },
        {'Retry-After': String(retrySec)}
      );
    }
    const data = await upstream.json();
    const output = data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('');
    if (!output || output.includes(env[member.alias])) return reply(502, {...settledQuota, ok: false, error: 'Invalid provider response'});
    return reply(200, {...settledQuota, model, raw_text: output});
  } catch {
    cooldown = 15000;
    const retrySec = 15;
    return reply(
      503,
      {
        ...settledQuota,
        ok: false,
        error: 'Offline',
        limit_reason: 'upstream_offline',
        cooldown_remaining_sec: retrySec,
        retry_after_sec: retrySec,
      },
      {'Retry-After': String(retrySec)}
    );
  } finally {
    await budget('finish', {lease, cooldown});
    // Only operational metadata is projected to RTDB. Admission remains transactional.
    const audit = {
      uid, alias: member.alias, project: project.project_id, session: member.session,
      calls_used: quota.calls_used, model, upstream_status: outcome,
      cooldown_until: cooldown ? Date.now() + cooldown : 0,
      at: Date.now(),
    };
    const writeAudit = rtdbRequest(env, 'PUT', '/ai_audit/' + lease, {body: audit});
    if (ctx) ctx.waitUntil(writeAudit);
    else await writeAudit;
  }
}
