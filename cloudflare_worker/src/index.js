import {handleAi} from './ai.js';
export {AiBudget} from './ai.js';
/**
 * EcoRover AI — Cloudflare Worker API Gateway (ecorover-ai-api)
 * - Xác thực Google OAuth2 JWT RS256 bằng Web Crypto API (crypto.subtle)
 * - Xác thực Firebase Auth Google ID Token (RS256 JWK) bằng Web Crypto API
 * - Phân quyền 4 tầng RBAC: user < operator < admin < super_admin (Tier Ngầm)
 * - Đọc/Ghi Firebase Realtime Database qua REST API (không dùng firebase-admin)
 * - Hỗ trợ đồng thời header x-ecorover-secret và Authorization: Bearer <idToken>
 */

const DEFAULT_DB_URL = 'https://ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app';
const DEFAULT_PROJECT_ID = 'ecorover-ai';
const SOLE_SUPER_ADMIN_EMAIL = 'lehung14122610@gmail.com';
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
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonResponse(request, status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...buildCorsHeaders(request)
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
    scope: 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/firebase.database'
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
    const errText = await res.text();
    throw new Error(`Google OAuth2 token error (${res.status}): ${errText}`);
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
    expiresAtMs: nowMs + Math.max(300, maxAgeSec) * 1000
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

  const projectId = (env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID).trim();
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
  if (!jwk) {
    keys = await getFirebaseJwks(false);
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
  const signature = base64UrlDecodeToBytes(parts[2]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, signingInput);

  if (!valid) {
    return { ok: false, status: 401, error: 'Chữ ký Google ID Token không hợp lệ' };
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
  return (env.FIREBASE_DATABASE_URL || DEFAULT_DB_URL).replace(/\/+$/, '');
}

async function rtdbRequest(env, method, dbPath, { query = '', body = undefined } = {}) {
  const token = await getFirebaseAccessToken(env);
  const cleanPath = dbPath.startsWith('/') ? dbPath : `/${dbPath}`;
  const qs = query ? `?${query}` : '';
  const url = `${getDbBaseUrl(env)}${cleanPath}.json${qs}`;

  const res = await fetch(url, {
    signal: AbortSignal.timeout(5000), method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Firebase RTDB ${method} ${cleanPath} lỗi (${res.status}): ${text}`);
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
  return normalizeEmail((env && env.SUPER_ADMIN_EMAIL) || SOLE_SUPER_ADMIN_EMAIL);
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

  let role = existing ? normalizeRole(existing.role) : 'user';
  // Chỉ duy nhất email Super Admin được phép giữ vai trò super_admin
  if (!isRootSuper && role === 'super_admin') {
    role = 'admin';
  }
  let permissions = existing ? normalizePermissions(role, existing.permissions) : normalizePermissions(role);

  if (isRootSuper) {
    role = 'super_admin';
    permissions = normalizePermissions('super_admin');
  } else if (preassigned && preassigned.role) {
    const preRole = preassigned.role === 'super_admin' ? 'admin' : normalizeRole(preassigned.role);
    if (!existing || ROLE_LEVELS[preRole] > ROLE_LEVELS[role]) {
      role = preRole;
      permissions = normalizePermissions(role, preassigned.permissions);
    }
  }

  const displayName =
    sanitizeText(extraProfile.display_name || claims.name, 80, '') ||
    (existing && existing.display_name) ||
    (email ? email.split('@')[0] : 'EcoRover User');

  const photoUrl =
    sanitizeText(extraProfile.photo_url || claims.picture, 400, '') ||
    (existing && existing.photo_url) ||
    '';

  const status = isRootSuper ? 'active' : existing && existing.status === 'banned' ? 'banned' : 'active';

  const userDoc = {
    uid,
    email,
    display_name: displayName,
    photo_url: photoUrl,
    role,
    permissions,
    status,
    stealth_badge:
      role === 'super_admin'
        ? existing && existing.stealth_badge !== undefined
          ? Boolean(existing.stealth_badge)
          : true
        : false,
    provider: 'google',
    created_at: (existing && existing.created_at) || nowIso,
    last_login_at: nowIso,
    updated_at: nowIso
  };

  await rtdbRequest(env, 'PUT', `/users/${uid}`, { body: userDoc });
  return userDoc;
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
    summary: summaryRaw || createEmptySummary(),
    sessions: sessionsList,
    recent_logs: logsList,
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
   CORE ECOROVER TELEMETRY HANDLERS (Tương thích 100% với x-ecorover-secret + Google Auth)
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

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  // Kiểm tra kích thước image_base64 (< 150KB)
  let imageBase64 = '';
  if (body.image_base64 !== undefined && body.image_base64 !== null && body.image_base64 !== '') {
    if (typeof body.image_base64 !== 'string') {
      return jsonResponse(request, 400, { ok: false, error: 'image_base64 must be a string' });
    }
    const trimmedImg = body.image_base64.trim();
    const byteLength = new TextEncoder().encode(trimmedImg).byteLength;
    if (byteLength > MAX_IMAGE_BASE64_BYTES) {
      return jsonResponse(request, 413, {
        ok: false,
        error: `image_base64 vượt quá giới hạn 150KB (${Math.round(byteLength / 1024)}KB > 150KB)`
      });
    }
    imageBase64 = trimmedImg.startsWith('data:image/')
      ? trimmedImg
      : `data:image/jpeg;base64,${trimmedImg}`;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const wasteType = normalizeWasteType(body.waste_type || body.item_type || body.category);
  const catalogEntry = WASTE_CATALOG[wasteType] || WASTE_CATALOG.plastic_bottle;

  const quantity = Math.max(1, Math.min(20, Math.floor(Number(body.quantity || 1) || 1)));
  const weightGrams = roundMetric((catalogEntry.weight_grams || 0) * quantity);
  const plasticGrams = roundMetric((catalogEntry.plastic_grams || 0) * quantity);
  const paperGrams = roundMetric((catalogEntry.paper_grams || 0) * quantity);
  const co2Grams = roundMetric((catalogEntry.co2_grams || 0) * quantity);
  const confidenceRaw = Number(body.confidence);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, Number(confidenceRaw.toFixed(3))))
    : 0.95;

  const currentSummary = (await rtdbRequest(env, 'GET', '/live_summary')) || createEmptySummary(nowIso);

  let sessionId = sanitizeText(body.session_id, 80, '') || currentSummary.active_session_id;
  let sessionDoc = sessionId
    ? await rtdbRequest(env, 'GET', `/mission_sessions/${sessionId}`)
    : null;

  let extraSessionCount = 0;
  if (!sessionDoc) {
    sessionId = sessionId || makeChronoId('ses', nowMs - 1);
    extraSessionCount = 1;
    sessionDoc = {
      session_id: sessionId,
      title: `Phiên STEM #${Number(currentSummary.total_sessions || 0) + 1}`,
      operator:
        auth.authType === 'firebase_google' && auth.user.display_name
          ? `${auth.user.display_name} — EcoRover AI`
          : 'EcoRover Team — THCS Lương Thế Vinh',
      mode: sanitizeText(body.source, 30, 'demo'),
      status: 'active',
      total_items: 0,
      total_plastic_grams: 0,
      total_paper_grams: 0,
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
  }

  const updatedSession = {
    ...sessionDoc,
    total_items: Number(sessionDoc.total_items || 0) + quantity,
    total_plastic_grams: roundMetric(Number(sessionDoc.total_plastic_grams || 0) + plasticGrams),
    total_paper_grams: roundMetric(Number(sessionDoc.total_paper_grams || 0) + paperGrams),
    total_co2_grams: roundMetric(Number(sessionDoc.total_co2_grams || 0) + co2Grams),
    by_type: {
      plastic_bottle: 0,
      plastic_cup: 0,
      aluminum_can: 0,
      paper: 0,
      other: 0,
      ...(sessionDoc.by_type || {}),
      [wasteType]: Number((sessionDoc.by_type || {})[wasteType] || 0) + quantity
    },
    updated_at: nowIso
  };

  const baseByType = {
    ...createEmptySummary(nowIso).by_type,
    ...(currentSummary.by_type || {})
  };
  baseByType[wasteType] = Number(baseByType[wasteType] || 0) + quantity;

  const updatedSummary = {
    ...createEmptySummary(nowIso),
    ...currentSummary,
    active_session_id: sessionId,
    active_session_name: updatedSession.title,
    total_items: Number(currentSummary.total_items || 0) + quantity,
    total_plastic_grams: roundMetric(Number(currentSummary.total_plastic_grams || 0) + plasticGrams),
    total_paper_grams: roundMetric(Number(currentSummary.total_paper_grams || 0) + paperGrams),
    total_co2_grams: roundMetric(Number(currentSummary.total_co2_grams || 0) + co2Grams),
    total_sessions: Number(currentSummary.total_sessions || 0) + extraSessionCount,
    by_type: baseByType,
    updated_at: nowIso
  };

  const logId = makeChronoId('log', nowMs);
  const logDoc = {
    log_id: logId,
    session_id: sessionId,
    session_title: updatedSession.title,
    waste_type: wasteType,
    waste_label_vi: catalogEntry.vi,
    waste_label_en: catalogEntry.en,
    quantity,
    weight_grams: weightGrams,
    plastic_grams: plasticGrams,
    paper_grams: paperGrams,
    co2_grams: co2Grams,
    confidence,
    source: sanitizeText(body.source, 40, 'cockpit_manual'),
    operator_email: auth.authType === 'firebase_google' ? auth.user.email : '',
    note: sanitizeText(body.note, 240, ''),
    image_base64: imageBase64,
    created_at: nowIso,
    timestamp_ms: nowMs
  };

  await rtdbRequest(env, 'PATCH', '/', {
    body: {
      [`collection_logs/${logId}`]: logDoc,
      [`mission_sessions/${sessionId}`]: updatedSession,
      live_summary: updatedSummary
    }
  });

  return jsonResponse(request, 201, {
    ok: true,
    log: logDoc,
    session: updatedSession,
    summary: updatedSummary
  });
}

async function handleGetLive(request, env) {
  const nowIso = new Date().toISOString();
  const [summaryRaw, logsRaw] = await Promise.all([
    rtdbRequest(env, 'GET', '/live_summary'),
    rtdbRequest(env, 'GET', '/collection_logs', {
      query: 'orderBy=%22$key%22&limitToLast=20'
    })
  ]);

  const summary = {
    ...createEmptySummary(nowIso),
    ...(summaryRaw || {}),
    by_type: {
      ...createEmptySummary(nowIso).by_type,
      ...((summaryRaw && summaryRaw.by_type) || {})
    }
  };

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
    active_session: activeSession,
    recent_logs: recentLogs,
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
  // Dùng PATCH để chỉ xóa dữ liệu nhiệm vụ & logs, BẢO TOÀN danh sách users và audit_logs!
  await rtdbRequest(env, 'PATCH', '/', {
    body: {
      live_summary: resetSummary,
      mission_sessions: null,
      collection_logs: null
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
    summary: resetSummary
  });
}

export default {
  async fetch(request, env) {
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
        return await handleAi(request, env, pathname, {authenticateRequest, rtdbRequest, jsonResponse});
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
        error: `Endpoint không tồn tại: ${request.method} ${pathname}`
      });
    } catch (err) {
      return jsonResponse(request, 500, {
        ok: false,
        error: 'Service unavailable'
      });
    }
  }
};
