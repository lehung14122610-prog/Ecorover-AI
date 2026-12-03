import {saveDrop,withDrops,recentEvidence,validEventId} from './collections.js';
import {handleAi, boundedJson} from './ai.js';
export {AiBudget} from './ai.js';
/**
 * EcoRover AI — Cloudflare Worker API Gateway (ecorover-ai-api)
 * - Xác thực Google OAuth2 JWT RS256 bằng Web Crypto API (crypto.subtle)
 * - Xác thực Firebase Auth Google ID Token (RS256 JWK) bằng Web Crypto API
 * - Phân quyền 4 tầng RBAC: user < operator < admin < super_admin (Tier Ngầm)
 * - Đọc/Ghi Firebase Realtime Database qua REST API (không dùng firebase-admin)
 * - Bảo vệ các thao tác ghi bằng Firebase ID token và vai trò đang hoạt động.
 */


const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const MAX_IMAGE_BASE64_BYTES = 150 * 1024; // Giới hạn 150KB
const PLASTIC_GRAMS_PER_BOTTLE = 18;
const CO2_GRAMS_PER_BOTTLE = 27;
const PAPER_GRAMS_PER_ITEM = 5;
const PAPER_CO2_MULTIPLIER = 1.5;
const CO2_GRAMS_PER_PAPER = Number((PAPER_GRAMS_PER_ITEM * PAPER_CO2_MULTIPLIER).toFixed(1)); // 7.5g CO2
function roundMetric(val) {
  const num = Number(val || 0);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Number(num.toFixed(1));
}

const ROLE_LEVELS = {
  user: 1,
  operator: 2,
  admin: 3,
  super_admin: 4
};

const DEFAULT_PERMISSIONS_BY_ROLE = {
  user: {
    can_drive_cockpit: false,
    can_upload_logs: false,
    can_reset_demo: false,
    can_manage_users: false
  },
  operator: {
    can_drive_cockpit: true,
    can_upload_logs: true,
    can_reset_demo: false,
    can_manage_users: false
  },
  admin: {
    can_drive_cockpit: true,
    can_upload_logs: true,
    can_reset_demo: true,
    can_manage_users: true
  },
  super_admin: {
    can_drive_cockpit: true,
    can_upload_logs: true,
    can_reset_demo: true,
    can_manage_users: true
  }
};

const WASTE_CATALOG = {
  plastic_bottle: {
    vi: 'Chai nhựa PET',
    en: 'PET Plastic Bottle',
    weight_grams: PLASTIC_GRAMS_PER_BOTTLE,
    plastic_grams: PLASTIC_GRAMS_PER_BOTTLE,
    paper_grams: 0,
    co2_grams: CO2_GRAMS_PER_BOTTLE
  },
  plastic_cup: {
    vi: 'Ly / Hộp nhựa',
    en: 'Plastic Cup / Box',
    weight_grams: PLASTIC_GRAMS_PER_BOTTLE,
    plastic_grams: PLASTIC_GRAMS_PER_BOTTLE,
    paper_grams: 0,
    co2_grams: CO2_GRAMS_PER_BOTTLE
  },
  aluminum_can: {
    vi: 'Lon nhôm tái chế',
    en: 'Aluminum Can',
    weight_grams: 15,
    plastic_grams: 0,
    paper_grams: 0,
    co2_grams: CO2_GRAMS_PER_BOTTLE
  },
  paper: {
    vi: 'Giấy / Bìa carton',
    en: 'Paper / Cardboard',
    weight_grams: PAPER_GRAMS_PER_ITEM,
    plastic_grams: 0,
    paper_grams: PAPER_GRAMS_PER_ITEM,
    co2_grams: CO2_GRAMS_PER_PAPER
  },
  other: {
    vi: 'Rác tái chế khác',
    en: 'Other Recyclable',
    weight_grams: PLASTIC_GRAMS_PER_BOTTLE,
    plastic_grams: PLASTIC_GRAMS_PER_BOTTLE,
    paper_grams: 0,
    co2_grams: CO2_GRAMS_PER_BOTTLE
  }
};

// Bộ nhớ đệm token OAuth2 & JWKS trong phạm vi isolate
let cachedToken = {
  accessToken: null,
  expiresAtMs: 0,
  clientEmail: null
};

let cachedCryptoKey = {
  pem: null,
  key: null
};

let cachedJwks = {
  keys: [],
  fetchedAtMs: 0,
  expiresAtMs: 0
};

function isAllowedOrigin(origin) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') {
      return url.protocol === 'http:' || url.protocol === 'https:';
    }
    if (host.endsWith('.netlify.app') && url.protocol === 'https:') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function buildCorsHeaders(request) {
  const origin = request.headers.get('Origin');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(request, status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...buildCorsHeaders(request),
      ...extraHeaders
    }
  });
}

function base64UrlEncodeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlEncodeText(str) {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlDecodeToBytes(b64url) {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlDecodeJson(b64url) {
  const bytes = base64UrlDecodeToBytes(b64url);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function pemToArrayBuffer(pem) {
  const normalized = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function importPrivateKey(pem) {
  if (cachedCryptoKey.key && cachedCryptoKey.pem === pem) {
    return cachedCryptoKey.key;
  }
  const keyBuffer = pemToArrayBuffer(pem);
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    keyBuffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  cachedCryptoKey = { pem, key: cryptoKey };
  return cryptoKey;
}

async function getFirebaseAccessToken(env) {
  const clientEmail = (env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKeyPem = (env.FIREBASE_PRIVATE_KEY || '').trim();
  if (!clientEmail || !privateKeyPem) {
    throw new Error('Thiếu FIREBASE_CLIENT_EMAIL hoặc FIREBASE_PRIVATE_KEY trong cấu hình Worker.');
  }

  const nowMs = Date.now();
  if (
    cachedToken.accessToken &&
    cachedToken.clientEmail === clientEmail &&
    nowMs < cachedToken.expiresAtMs - 60_000
  ) {
    return cachedToken.accessToken;
  }

  const nowSec = Math.floor(nowMs / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: clientEmail,
    sub: clientEmail,
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600,
    scope: 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/identitytoolkit'
  };

  const signingInput = `${base64UrlEncodeText(JSON.stringify(header))}.${base64UrlEncodeText(JSON.stringify(payload))}`;
  const cryptoKey = await importPrivateKey(privateKeyPem);
  const signatureBuffer = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  const assertion = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signatureBuffer))}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', signal:AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });

  if (!res.ok) {
    throw new Error(`Google OAuth2 token error (${res.status})`);
  }

  const data = await res.json();
  const expiresInSec = Number(data.expires_in || 3600);
  cachedToken = {
    accessToken: data.access_token,
    expiresAtMs: nowMs + expiresInSec * 1000,
    clientEmail
  };
  return data.access_token;
}

async function getFirebaseJwks(forceRefresh = false) {
  const nowMs = Date.now();
  if (!forceRefresh && cachedJwks.keys.length > 0 && nowMs < cachedJwks.expiresAtMs) {
    return cachedJwks.keys;
  }

  const res = await fetch(FIREBASE_JWKS_URL, {signal:AbortSignal.timeout(5000)});
  if (!res.ok) {
    throw new Error(`Không thể tải Google JWKS (${res.status})`);
  }
  const cacheControl = res.headers.get('Cache-Control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  const data = await res.json();
  cachedJwks = {
    keys: Array.isArray(data.keys) ? data.keys : [],
    fetchedAtMs: nowMs,
    expiresAtMs: nowMs + maxAgeSec * 1000
  };
  return cachedJwks.keys;
}

async function verifyFirebaseIdToken(idToken, env) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) {
    return { ok: false, status: 401, error: 'Token không đúng định dạng JWT' };
  }

  let header;
  let payload;
  try {
    header = base64UrlDecodeJson(parts[0]);
    payload = base64UrlDecodeJson(parts[1]);
  } catch {
    return { ok: false, status: 401, error: 'Không thể giải mã JWT' };
  }

  if (!payload || !header || header.alg !== 'RS256' || !header.kid) {
    return { ok: false, status: 401, error: 'JWT thiếu alg RS256 hoặc kid' };
  }

  const projectId = env.FIREBASE_PROJECT_ID?.trim();
  if (!projectId) throw new Error("Firebase project is not configured");
  const nowSec = Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId) {
    return { ok: false, status: 401, error: 'JWT audience không khớp project' };
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    return { ok: false, status: 401, error: 'JWT issuer không hợp lệ' };
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    return { ok: false, status: 401, error: 'JWT thiếu subject (uid)' };
  }
  if (!Number.isSafeInteger(payload.exp) || payload.exp <= nowSec) {
    return { ok: false, status: 401, error: 'Phiên đăng nhập Google đã hết hạn, vui lòng đăng nhập lại' };
  }
  if (!Number.isSafeInteger(payload.iat) || payload.iat > nowSec || !Number.isSafeInteger(payload.auth_time) || payload.auth_time > nowSec || payload.auth_time <= 0) {
    return { ok: false, status: 401, error: 'JWT iat không hợp lệ' };
  }

  let keys = await getFirebaseJwks(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk && Date.now()-cachedJwks.fetchedAtMs>60000) {
    keys = await getFirebaseJwks(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    return { ok: false, status: 401, error: 'Không tìm thấy khóa công khai Google cho JWT' };
  }

  const publicKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  let signature;
  try { signature = base64UrlDecodeToBytes(parts[2]); }
  catch { return {ok:false,status:401,error:'Invalid token signature'}; }
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, signingInput);

  if (!valid) {
    return { ok: false, status: 401, error: 'Chữ ký Google ID Token không hợp lệ' };
  }

  const accountResponse = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`,
    {method:'POST',signal:AbortSignal.timeout(5000),
     headers:{Authorization:'Bearer '+await getFirebaseAccessToken(env),'Content-Type':'application/json'},
     body:JSON.stringify({localId:[payload.sub]})});
  if (!accountResponse.ok) throw new Error('Authentication service unavailable');
  const account=(await accountResponse.json()).users?.find(u=>u.localId===payload.sub);
  const validSince=Number(account?.validSince ?? 0);
  if (!account || account.disabled || !Number.isSafeInteger(validSince) || payload.auth_time<validSince) {
    return {ok:false,status:401,error:'Firebase session revoked'};
  }

  return {
    ok: true,
    claims: {
      uid: payload.sub,
      auth_time: payload.auth_time,
      email: String(payload.email || '').trim().toLowerCase(),
      email_verified: payload.email_verified === true,
      name: String(payload.name || '').trim(),
      picture: String(payload.picture || '').trim()
    }
  };
}

function getDbBaseUrl(env) {
  if (!env.FIREBASE_DATABASE_URL) throw new Error('Firebase database is not configured');
  return env.FIREBASE_DATABASE_URL.replace(/\/+$/, '');
}

async function rtdbRequest(env, method, dbPath, { query = '', body = undefined, createOnly = false } = {}) {
  const token = await getFirebaseAccessToken(env);
  const cleanPath = dbPath.startsWith('/') ? dbPath : `/${dbPath}`;
  const qs = query ? `?${query}` : '';
  const url = `${getDbBaseUrl(env)}${cleanPath}.json${qs}`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(5000), method,
    headers: {
      ...(createOnly ? {"if-match":"null_etag"} : {}),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  if (createOnly && res.status === 412) return res.json();
  if (!res.ok) {
    throw new Error(`Database request failed (${res.status})`);
  }

  return res.json();
}

function randomShortHex(bytesLen = 3) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function makeChronoId(prefix, nowMs = Date.now()) {
  return `${prefix}_${String(nowMs).padStart(13, '0')}_${randomShortHex(3)}`;
}

function sanitizeText(val, maxLen = 120, fallback = '') {
  if (typeof val !== 'string') return fallback;
  return val.trim().slice(0, maxLen) || fallback;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function emailToRtdbKey(email) {
  return normalizeEmail(email).replace(/[.#$\[\]/]/g, '_');
}

function getSoleSuperAdminEmail(env) {
  return normalizeEmail(env?.SUPER_ADMIN_EMAIL || '');
}

function isSoleSuperAdminEmail(email, env) {
  const norm = normalizeEmail(email);
  return Boolean(norm) && norm === getSoleSuperAdminEmail(env);
}

function normalizeRole(role) {
  if (ROLE_LEVELS[role]) return role;
  return 'user';
}

function normalizePermissions(role, customPerms) {
  const base = DEFAULT_PERMISSIONS_BY_ROLE[normalizeRole(role)] || DEFAULT_PERMISSIONS_BY_ROLE.user;
  if (!customPerms || typeof customPerms !== 'object') {
    return { ...base };
  }
  return {
    can_drive_cockpit: Boolean(
      customPerms.can_drive_cockpit !== undefined ? customPerms.can_drive_cockpit : base.can_drive_cockpit
    ),
    can_upload_logs: Boolean(
      customPerms.can_upload_logs !== undefined ? customPerms.can_upload_logs : base.can_upload_logs
    ),
    can_reset_demo: Boolean(
      customPerms.can_reset_demo !== undefined ? customPerms.can_reset_demo : base.can_reset_demo
    ),
    can_manage_users: Boolean(
      customPerms.can_manage_users !== undefined ? customPerms.can_manage_users : base.can_manage_users
    )
  };
}

function sanitizeUidKey(uid) {
  return String(uid || '')
    .trim()
    .replace(/[.#$\[\]/]/g, '_')
    .slice(0, 128);
}

async function appendAuditLog(env, { actorUid, actorEmail, actorRole, action, target, detail }) {
  const nowMs = Date.now();
  const auditId = makeChronoId('aud', nowMs);
  const entry = {
    audit_id: auditId,
    actor_uid: actorUid || 'system',
    actor_email: actorEmail || 'system',
    actor_role: actorRole || 'super_admin',
    action: sanitizeText(action, 64, 'unknown'),
    target: sanitizeText(target, 128, ''),
    detail: sanitizeText(detail, 240, ''),
    created_at: new Date(nowMs).toISOString(),
    timestamp_ms: nowMs
  };
  await rtdbRequest(env, 'PUT', `/admin_audit_logs/${auditId}`, { body: entry });
  return entry;
}

async function syncUserFromClaims(claims, env, extraProfile = {}) {
  const uid = sanitizeUidKey(claims.uid);
  const email = normalizeEmail(claims.email);
  const nowIso = new Date().toISOString();

  const existing = await rtdbRequest(env, 'GET', `/users/${uid}`);
  if (existing) return existing;
  const isRootSuper = isSoleSuperAdminEmail(email, env);

  let preassigned = null;
  if (email && !isRootSuper) {
    preassigned = await rtdbRequest(env, 'GET', `/preassigned_roles/${emailToRtdbKey(email)}`);
  }

  const hasGrant = preassigned?.role && normalizeEmail(preassigned.email) === email;
  const role = isRootSuper ? 'super_admin' : (hasGrant ? normalizeRole(preassigned.role) : 'user');
  const assignedRole = !isRootSuper && role === 'super_admin' ? 'admin' : role;
  const userDoc = {
    uid, email, role:assignedRole, permissions:normalizePermissions(assignedRole,hasGrant ? preassigned.permissions : null),
    status:'active', stealth_badge:isRootSuper, provider:'google', created_at:nowIso, updated_at:nowIso, last_login_at:nowIso,
    display_name:sanitizeText(extraProfile.display_name || claims.name,80,email.split('@')[0]),
    photo_url:sanitizeText(extraProfile.photo_url || claims.picture,400,'')
  };
  return rtdbRequest(env, 'PUT', `/users/${uid}`, { body: userDoc, createOnly: true });
}

async function authenticateRequest(request, env, { requiredRole = 'user', requiredPermission = null } = {}) {
  const authHeader = (request.headers.get('Authorization') || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Cần đăng nhập Google'
    };
  }

  const token = authHeader.slice(7).trim();
  const verified = await verifyFirebaseIdToken(token, env);
  if (!verified.ok) {
    return verified;
  }

  const {uid, email_verified} = verified.claims;
  if (uid !== sanitizeUidKey(uid) || !email_verified) return {ok:false, status:403, error:'Verified account required'};
  const user = await rtdbRequest(env, 'GET', '/users/' + uid);
  if (!user || user.uid !== uid || user.status !== 'active') return {ok:false,status:403,error:'Inactive account'};
  if (user.status === 'banned') {
    return {
      ok: false,
      status: 403,
      error: 'Tài khoản của bạn đã bị tạm khóa bởi quản trị viên.'
    };
  }

  const userLevel = ROLE_LEVELS[user.role] || 1;
  const minLevel = ROLE_LEVELS[requiredRole] || 1;
  const hasPerm = requiredPermission ? Boolean(user.permissions && user.permissions[requiredPermission]) : false;

  if (userLevel < minLevel && !hasPerm) {
    return {
      ok: false,
      status: 403,
      error: `Không đủ quyền truy cập (Yêu cầu: ${requiredRole})`
    };
  }

  return {
    ok: true,
    authType: 'firebase_google',
    authTime: verified.claims.auth_time,
    role: user.role,
    user
  };
}

function createEmptySummary(nowIso = new Date().toISOString()) {
  return {
    active_session_id: null,
    active_session_name: null,
    total_items: 0,
    total_plastic_grams: 0,
    total_paper_grams: 0,
    total_co2_grams: 0,
    total_sessions: 0,
    by_type: {
      plastic_bottle: 0,
      plastic_cup: 0,
      aluminum_can: 0,
      paper: 0,
      other: 0
    },
    conversion_rate: {
      plastic_grams_per_bottle: PLASTIC_GRAMS_PER_BOTTLE,
      co2_grams_per_bottle: CO2_GRAMS_PER_BOTTLE,
      paper_grams_per_item: PAPER_GRAMS_PER_ITEM,
      co2_grams_per_paper: CO2_GRAMS_PER_PAPER
    },
    updated_at: nowIso
  };
}

function normalizeWasteType(rawType) {
  if (!rawType || typeof rawType !== 'string') return 'plastic_bottle';
  const cleaned = rawType.trim().toLowerCase();
  if (WASTE_CATALOG[cleaned]) return cleaned;
  if (cleaned.includes('bottle') || cleaned.includes('chai') || cleaned === 'plastic') {
    return 'plastic_bottle';
  }
  if (cleaned.includes('cup') || cleaned.includes('ly_nhua')) {
    return 'plastic_cup';
  }
  if (cleaned.includes('can') || cleaned.includes('lon') || cleaned.includes('metal')) {
    return 'aluminum_can';
  }
  if (cleaned.includes('paper') || cleaned.includes('giay') || cleaned.includes('cardboard')) {
    return 'paper';
  }
  return 'other';
}

/* ==========================================================================
   AUTH & SUPER ADMIN (TIER NGẦM) HANDLERS
   ========================================================================== */

async function handleAuthSync(request, env) {
  const authHeader = (request.headers.get('Authorization') || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return jsonResponse(request, 401, { ok: false, error: 'Thiếu Google ID Token' });
  }
  const token = authHeader.slice(7).trim();
  const verified = await verifyFirebaseIdToken(token, env);
  if (!verified.ok) {
    return jsonResponse(request, verified.status, { ok: false, error: verified.error });
  }

  let body = {};
  try {
    const raw = await request.text();
    if (raw.trim()) body = JSON.parse(raw);
  } catch {}

  if (!verified.claims.email_verified || sanitizeUidKey(verified.claims.uid) !== verified.claims.uid) return jsonResponse(request,403,{ok:false});
  const user = await syncUserFromClaims(verified.claims, env, body);
  if (user.status === 'banned') {
    return jsonResponse(request, 403, {
      ok: false,
      error: 'Tài khoản này đã bị quản trị viên khóa quyền truy cập.',
      user
    });
  }

  return jsonResponse(request, 200, {
    ok: true,
    user
  });
}

async function handleToggleStealthBadge(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'super_admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }
  if (auth.authType === 'secret') {
    return jsonResponse(request, 400, { ok: false, error: 'Cần đăng nhập Google Super Admin.' });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const stealthBadge = Boolean(body.stealth_badge);
  const nowIso = new Date().toISOString();
  const updated = {
    ...auth.user,
    stealth_badge: stealthBadge,
    updated_at: nowIso
  };
  await rtdbRequest(env, 'PUT', `/users/${updated.uid}`, { body: updated });

  return jsonResponse(request, 200, {
    ok: true,
    user: updated
  });
}

/* ==========================================================================
   ADMIN & SUPER ADMIN (TIER NGẦM) MANAGEMENT HANDLERS
   ========================================================================== */

async function handleAdminOverview(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  const isSuperAdmin = auth.role === 'super_admin';

  const [usersRaw, preRaw, summaryRaw, sessionsRaw, logsRaw, auditRaw] = await Promise.all([
    rtdbRequest(env, 'GET', '/users'),
    isSuperAdmin ? rtdbRequest(env, 'GET', '/preassigned_roles') : Promise.resolve(null),
    rtdbRequest(env, 'GET', '/live_summary'),
    rtdbRequest(env, 'GET', '/mission_sessions', {
      query: 'orderBy=%22$key%22&limitToLast=20'
    }),
    rtdbRequest(env, 'GET', '/collection_logs', {
      query: 'orderBy=%22$key%22&limitToLast=25'
    }),
    rtdbRequest(env, 'GET', '/admin_audit_logs', {
      query: 'orderBy=%22$key%22&limitToLast=30'
    })
  ]);

  // Với Admin thường: ẩn thân phận Tier Ngầm (super_admin) -> hiển thị như admin được bảo vệ
  const usersList = usersRaw
    ? Object.values(usersRaw)
        .filter((u) => u && typeof u === 'object')
        .map((u) => {
          const isTargetSuper = u.role === 'super_admin';
          if (!isSuperAdmin && isTargetSuper) {
            return {
              uid: u.uid,
              email: u.email,
              display_name: u.display_name,
              photo_url: u.photo_url,
              role: 'admin',
              permissions: u.permissions,
              status: u.status,
              protected_tier: true,
              created_at: u.created_at,
              last_login_at: u.last_login_at
            };
          }
          return {
            ...u,
            protected_tier: isTargetSuper && !isSuperAdmin
          };
        })
        .sort((a, b) => {
          const lvlDiff = (ROLE_LEVELS[b.role] || 1) - (ROLE_LEVELS[a.role] || 1);
          if (lvlDiff !== 0) return lvlDiff;
          return String(b.last_login_at || '').localeCompare(String(a.last_login_at || ''));
        })
    : [];

  const preassignedList =
    isSuperAdmin && preRaw
      ? Object.values(preRaw)
          .filter((p) => p && typeof p === 'object')
          .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      : [];

  const sessionsList = sessionsRaw
    ? Object.values(sessionsRaw)
        .filter((s) => s && typeof s === 'object')
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    : [];

  const logsList = logsRaw
    ? Object.values(logsRaw)
        .filter((l) => l && typeof l === 'object')
        .sort((a, b) => Number(b.timestamp_ms || 0) - Number(a.timestamp_ms || 0))
    : [];

  const auditList = auditRaw
    ? Object.values(auditRaw)
        .filter((a) => a && typeof a === 'object')
        .filter((a) => isSuperAdmin || a.action !== 'claim_super_admin')
        .sort((a, b) => Number(b.timestamp_ms || 0) - Number(a.timestamp_ms || 0))
    : [];



  const events=Object.values(await rtdbRequest(env,"GET","/drop_events") || {});
  return jsonResponse(request, 200, {
    ok: true,
    actor: {
      uid: auth.user.uid,
      email: auth.user.email,
      role: auth.role,
      is_super_admin: isSuperAdmin,
      stealth_badge: Boolean(auth.user.stealth_badge)
    },
    users: usersList,
    preassigned_roles: preassignedList,
    summary: withDrops(summaryRaw || createEmptySummary(),events),
    sessions: sessionsList.map(x=>withDrops(x,events,x.session_id)),
    recent_logs: await recentEvidence(logsList,events,rtdbRequest.bind(null,env),25),
    audit_logs: auditList
  });
}

async function handleAdminUpdateUserRole(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const targetUid = sanitizeUidKey(body.uid);
  if (!targetUid) {
    return jsonResponse(request, 400, { ok: false, error: 'Thiếu uid tài khoản mục tiêu' });
  }

  const targetUser = await rtdbRequest(env, 'GET', `/users/${targetUid}`);
  if (!targetUser) {
    return jsonResponse(request, 404, { ok: false, error: 'Không tìm thấy tài khoản trong hệ thống' });
  }

  const isSuperAdmin = auth.role === 'super_admin';
  const targetCurrentRole = normalizeRole(targetUser.role);
  const nextRole = body.role ? normalizeRole(body.role) : targetCurrentRole;
  const nextStatus = body.status === 'banned' ? 'banned' : body.status === 'active' ? 'active' : targetUser.status || 'active';

  // Bảo vệ tuyệt đối tài khoản Super Admin duy nhất (lehung14122610@gmail.com)
  const targetIsSoleSuper = isSoleSuperAdminEmail(targetUser.email, env);
  if (targetIsSoleSuper) {
    return jsonResponse(request, 403, {
      ok: false,
      error: 'Không thể hạ quyền, thay đổi hoặc khóa tài khoản Super Admin tối cao.'
    });
  }

  // Không cho phép cấp vai trò super_admin cho bất kỳ tài khoản nào khác
  if (nextRole === 'super_admin') {
    return jsonResponse(request, 403, {
      ok: false,
      error: 'Hệ thống chỉ cho phép duy nhất 1 tài khoản Super Admin tối cao.'
    });
  }

  // Bảo vệ phân cấp RBAC cho Admin thường
  if (!isSuperAdmin) {
    if (targetCurrentRole === 'super_admin' || targetCurrentRole === 'admin') {
      return jsonResponse(request, 403, {
        ok: false,
        error: 'Chỉ Super Admin mới có quyền chỉnh sửa tài khoản Admin trở lên.'
      });
    }
    if (nextRole === 'admin') {
      return jsonResponse(request, 403, {
        ok: false,
        error: 'Chỉ Super Admin mới có quyền cấp vai trò Admin.'
      });
    }
  }

  const mergedPermissions =
    body.permissions && typeof body.permissions === 'object'
      ? normalizePermissions(nextRole, body.permissions)
      : normalizePermissions(nextRole);

  const nowIso = new Date().toISOString();
  const updatedUser = {
    ...targetUser,
    role: nextRole,
    status: nextStatus,
    permissions: mergedPermissions,
    stealth_badge: nextRole === 'super_admin' ? Boolean(targetUser.stealth_badge ?? true) : false,
    updated_at: nowIso
  };

  await rtdbRequest(env, 'PUT', `/users/${targetUid}`, { body: updatedUser });

  await appendAuditLog(env, {
    actorUid: auth.user.uid,
    actorEmail: auth.user.email,
    actorRole: auth.role,
    action: 'update_user_role',
    target: targetUser.email || targetUid,
    detail: `Vai trò: ${targetCurrentRole} → ${nextRole}, Trạng thái: ${nextStatus}`
  });

  return jsonResponse(request, 200, {
    ok: true,
    user: updatedUser
  });
}

async function handleAdminPreassignRole(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'super_admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, {
      ok: false,
      error: 'Chỉ Super Admin (Tier Ngầm) mới được cấp quyền trước theo Email.'
    });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const email = normalizeEmail(body.email);
  if (!email || !email.includes('@')) {
    return jsonResponse(request, 400, { ok: false, error: 'Email Google không hợp lệ.' });
  }

  const emailKey = emailToRtdbKey(email);

  if (body.action === 'remove') {
    await rtdbRequest(env, 'DELETE', `/preassigned_roles/${emailKey}`);
    await appendAuditLog(env, {
      actorUid: auth.user.uid,
      actorEmail: auth.user.email,
      actorRole: auth.role,
      action: 'remove_preassign',
      target: email,
      detail: 'Đã xóa lệnh cấp quyền trước theo Email'
    });
    return jsonResponse(request, 200, { ok: true, removed: email });
  }

  const role = normalizeRole(body.role);
  if (role === 'super_admin') {
    return jsonResponse(request, 403, {
      ok: false,
      error: 'Không thể cấp vai trò Super Admin cho email khác. Chỉ được cấp Operator hoặc Admin.'
    });
  }
  if (isSoleSuperAdminEmail(email, env)) {
    return jsonResponse(request, 400, {
      ok: false,
      error: 'Email này đã là Super Admin tối cao mặc định của hệ thống.'
    });
  }
  const nowIso = new Date().toISOString();
  const record = {
    email,
    role,
    permissions: normalizePermissions(role),
    note: sanitizeText(body.note, 120, ''),
    assigned_by: auth.user.email || auth.user.uid,
    updated_at: nowIso
  };

  await rtdbRequest(env, 'PUT', `/preassigned_roles/${emailKey}`, { body: record });

  // Nếu user với email này đã từng đăng nhập rồi, cập nhật luôn quyền hiện tại!
  const allUsers = (await rtdbRequest(env, 'GET', '/users')) || {};
  const matchedUser = Object.values(allUsers).find(
    (u) => u && normalizeEmail(u.email) === email
  );
  if (matchedUser && matchedUser.uid) {
    await rtdbRequest(env, 'PATCH', `/users/${matchedUser.uid}`, {
      body: {
        role,
        permissions: normalizePermissions(role),
        updated_at: nowIso
      }
    });
  }

  await appendAuditLog(env, {
    actorUid: auth.user.uid,
    actorEmail: auth.user.email,
    actorRole: auth.role,
    action: 'preassign_role',
    target: email,
    detail: `Cấp quyền trước: ${role}${record.note ? ' (' + record.note + ')' : ''}`
  });

  return jsonResponse(request, 200, {
    ok: true,
    preassigned: record
  });
}

async function handleAdminDeleteLog(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const logId = sanitizeText(body.log_id, 80, '');
  if (!logId || !logId.startsWith('log_')) {
    return jsonResponse(request, 400, { ok: false, error: 'log_id không hợp lệ' });
  }

  if (logId.startsWith("log_event_") && validEventId(logId.slice(10))) {
    await rtdbRequest(env,"PATCH","/drop_events/"+logId.slice(10),{body:{deleted:true}});
    return jsonResponse(request,200,{ok:true});
  }
  const logDoc = await rtdbRequest(env, 'GET', `/collection_logs/${logId}`);
  if (!logDoc) {
    return jsonResponse(request, 404, { ok: false, error: 'Không tìm thấy bản ghi log' });
  }

  const qty = Number(logDoc.quantity || 1);
  const plastic = Number(logDoc.plastic_grams || 0);
  const paper = Number(logDoc.paper_grams || (normalizeWasteType(logDoc.waste_type) === 'paper' ? PAPER_GRAMS_PER_ITEM * qty : 0));
  const co2 = Number(logDoc.co2_grams || 0);
  const wasteType = normalizeWasteType(logDoc.waste_type);
  const nowIso = new Date().toISOString();

  const currentSummary = (await rtdbRequest(env, 'GET', '/live_summary')) || createEmptySummary(nowIso);
  const byType = {
    ...createEmptySummary(nowIso).by_type,
    ...(currentSummary.by_type || {})
  };
  byType[wasteType] = Math.max(0, Number(byType[wasteType] || 0) - qty);

  const updatedSummary = {
    ...createEmptySummary(nowIso),
    ...currentSummary,
    total_items: Math.max(0, Number(currentSummary.total_items || 0) - qty),
    total_plastic_grams: roundMetric(Number(currentSummary.total_plastic_grams || 0) - plastic),
    total_paper_grams: roundMetric(Number(currentSummary.total_paper_grams || 0) - paper),
    total_co2_grams: roundMetric(Number(currentSummary.total_co2_grams || 0) - co2),
    by_type: byType,
    updated_at: nowIso
  };

  const patchBody = {
    [`collection_logs/${logId}`]: null,
    live_summary: updatedSummary
  };

  if (logDoc.session_id) {
    const sess = await rtdbRequest(env, 'GET', `/mission_sessions/${logDoc.session_id}`);
    if (sess) {
      const sByType = { ...(sess.by_type || {}) };
      sByType[wasteType] = Math.max(0, Number(sByType[wasteType] || 0) - qty);
      patchBody[`mission_sessions/${logDoc.session_id}`] = {
        ...sess,
        total_items: Math.max(0, Number(sess.total_items || 0) - qty),
        total_plastic_grams: roundMetric(Number(sess.total_plastic_grams || 0) - plastic),
        total_paper_grams: roundMetric(Number(sess.total_paper_grams || 0) - paper),
        total_co2_grams: roundMetric(Number(sess.total_co2_grams || 0) - co2),
        by_type: sByType,
        updated_at: nowIso
      };
    }
  }

  await rtdbRequest(env, 'PATCH', '/', { body: patchBody });
  await appendAuditLog(env, {
    actorUid: auth.user.uid,
    actorEmail: auth.user.email,
    actorRole: auth.role,
    action: 'delete_log',
    target: logId,
    detail: `Đã xóa log ${wasteType} (-${qty} món)`
  });

  return jsonResponse(request, 200, {
    ok: true,
    deleted: logId,
    summary: updatedSummary
  });
}

/* ==========================================================================
   CORE ECOROVER TELEMETRY HANDLERS
   ========================================================================== */

async function handleCreateSession(request, env) {
  const auth = await authenticateRequest(request, env, {
    requiredRole: 'operator',
    requiredPermission: 'can_upload_logs'
  });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    const raw = await request.text();
    if (raw.trim()) body = JSON.parse(raw);
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const sessionId = makeChronoId('ses', nowMs);

  const currentSummary = (await rtdbRequest(env, 'GET', '/live_summary')) || createEmptySummary(nowIso);
  const nextSessionNum = Number(currentSummary.total_sessions || 0) + 1;

  const title = sanitizeText(
    body.title || body.name,
    100,
    `Phiên STEM #${nextSessionNum}`
  );
  const defaultOperator =
    auth.authType === 'firebase_google' && auth.user.display_name
      ? `${auth.user.display_name} — EcoRover AI`
      : 'EcoRover Team — THCS Lương Thế Vinh';
  const operator = sanitizeText(body.operator, 80, defaultOperator);
  const mode = sanitizeText(body.mode, 30, 'demo');

  const sessionDoc = {
    session_id: sessionId,
    title,
    operator,
    mode,
    status: 'active',
    total_items: 0,
    total_plastic_grams: 0,
    total_co2_grams: 0,
    by_type: {
      plastic_bottle: 0,
      plastic_cup: 0,
      aluminum_can: 0,
      paper: 0,
      other: 0
    },
    created_at: nowIso,
    updated_at: nowIso
  };

  const updatedSummary = {
    ...createEmptySummary(nowIso),
    ...currentSummary,
    by_type: {
      ...createEmptySummary(nowIso).by_type,
      ...(currentSummary.by_type || {})
    },
    active_session_id: sessionId,
    active_session_name: title,
    total_sessions: nextSessionNum,
    updated_at: nowIso
  };

  await rtdbRequest(env, 'PATCH', '/', {
    body: {
      [`mission_sessions/${sessionId}`]: sessionDoc,
      live_summary: updatedSummary
    }
  });

  return jsonResponse(request, 201, {
    ok: true,
    session: sessionDoc,
    summary: updatedSummary
  });
}

async function handleCreateLog(request, env) {
  const auth = await authenticateRequest(request, env, {
    requiredRole: 'operator',
    requiredPermission: 'can_upload_logs'
  });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body;
  try { body = await boundedJson(request); }
  catch (status) { return jsonResponse(request,Number.isInteger(status) ? status : 400,{ok:false}); }
  const {status,...result}=await saveDrop(body,auth.user.uid,WASTE_CATALOG,rtdbRequest.bind(null,env));
  return jsonResponse(request,status,result);
}

async function handleGetLive(request, env) {
  const nowIso = new Date().toISOString();
  const [summaryRaw, logsRaw] = await Promise.all([
    rtdbRequest(env, 'GET', '/live_summary'),
    rtdbRequest(env, 'GET', '/collection_logs', {
      query: 'orderBy=%22$key%22&limitToLast=20'
    })
  ]);

  const events=Object.values(await rtdbRequest(env,"GET","/drop_events") || {});
  const summary = withDrops({
    ...createEmptySummary(nowIso),
    ...(summaryRaw || {}),
    by_type: {
      ...createEmptySummary(nowIso).by_type,
      ...((summaryRaw && summaryRaw.by_type) || {})
    }
  },events);

  let activeSession = null;
  if (summary.active_session_id) {
    activeSession = await rtdbRequest(env, 'GET', `/mission_sessions/${summary.active_session_id}`);
  }

  const recentLogs = logsRaw
    ? Object.values(logsRaw)
        .filter((item) => item && typeof item === 'object')
        .sort((a, b) => Number(b.timestamp_ms || 0) - Number(a.timestamp_ms || 0))
        .slice(0, 20)
    : [];

  return jsonResponse(request, 200, {
    ok: true,
    summary,
    active_session: activeSession ? withDrops(activeSession, events, activeSession.session_id) : null,
    recent_logs: await recentEvidence(recentLogs, events, rtdbRequest.bind(null,env)),
    conversion: {
      plastic_grams_per_bottle: PLASTIC_GRAMS_PER_BOTTLE,
      co2_grams_per_bottle: CO2_GRAMS_PER_BOTTLE,
      paper_grams_per_item: PAPER_GRAMS_PER_ITEM,
      co2_grams_per_paper: CO2_GRAMS_PER_PAPER
    }
  });
}

async function handleResetDemo(request, env) {
  const auth = await authenticateRequest(request, env, {
    requiredRole: 'admin',
    requiredPermission: 'can_reset_demo'
  });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  const resetSummary = createEmptySummary(new Date().toISOString());
  const events=Object.values(await rtdbRequest(env,'GET','/drop_events') || {});
  const simulated=Object.fromEntries(events.filter(e=>e.source==='SIMULATOR' && validEventId(e.event_id))
    .map(e=>['drop_events/'+e.event_id+'/deleted',true]));
  // Dùng PATCH để chỉ xóa dữ liệu nhiệm vụ & logs, BẢO TOÀN danh sách users và audit_logs!
  await rtdbRequest(env, 'PATCH', '/', {
    body: {
      live_summary: resetSummary,
      mission_sessions: null,
      ...simulated, collection_logs: null
    }
  });

  if (auth.authType === 'firebase_google') {
    await appendAuditLog(env, {
      actorUid: auth.user.uid,
      actorEmail: auth.user.email,
      actorRole: auth.role,
      action: 'reset_demo',
      target: 'mission_sessions & collection_logs',
      detail: 'Đã đặt lại toàn bộ dữ liệu mẫu nhiệm vụ và ảnh bằng chứng'
    });
  }

  return jsonResponse(request, 200, {
    ok: true,
    message: 'Đã xóa toàn bộ dữ liệu mẫu trên Firebase RTDB.',
    summary: withDrops(resetSummary,events)
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('Origin');
      if (origin && !isAllowedOrigin(origin)) {
        return new Response('Forbidden Origin', { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(request)
      });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (request.method === 'GET' && (pathname === '/api/health' || pathname === '/')) {
        return jsonResponse(request, 200, {
          ok: true,
          service: 'ecorover-ai-api',
          environment: env.WORKER_ENV || 'production',
          status: 'healthy',
          database: 'firebase-realtime-database',
          features: ['telemetry', 'google-auth-jwt', 'rbac-super-admin', 'authenticated-ai-proxy'],
          timestamp: new Date().toISOString(),
          conversion: {
            plastic_grams_per_bottle: PLASTIC_GRAMS_PER_BOTTLE,
            co2_grams_per_bottle: CO2_GRAMS_PER_BOTTLE
          }
        });
      }

      // Auth endpoints
      if (request.method === 'POST' && pathname === '/api/auth/sync') {
        return await handleAuthSync(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/auth/stealth') {
        return await handleToggleStealthBadge(request, env);
      }

      // Admin & Super Admin endpoints
      if (request.method === 'GET' && pathname === '/api/admin/overview') {
        return await handleAdminOverview(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/users/role') {
        return await handleAdminUpdateUserRole(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/users/preassign') {
        return await handleAdminPreassignRole(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/logs/delete') {
        return await handleAdminDeleteLog(request, env);
      }

      if ((request.method === 'POST' && ['/api/ai/er2-snapshot','/api/ai/assistant'].includes(pathname)) ||
          (request.method === 'GET' && pathname === '/api/ai/quota')) {
        return await handleAi(request, env, pathname, {authenticateRequest, rtdbRequest, jsonResponse}, ctx);
      }

      // Core EcoRover telemetry endpoints
      if (request.method === 'POST' && pathname === '/api/sessions') {
        return await handleCreateSession(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/logs') {
        return await handleCreateLog(request, env);
      }
      if (request.method === 'GET' && pathname === '/api/live') {
        return await handleGetLive(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/reset-demo') {
        return await handleResetDemo(request, env);
      }

      return jsonResponse(request, 404, {
        ok: false,
        error: 'Unknown endpoint'
      });
    } catch (err) {
      return jsonResponse(request, 500, {
        ok: false,
        error: 'Service unavailable'
      });
    }
  }
};
