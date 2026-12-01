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
const AI_KEY_DEFAULT_RPM = 5;
const AI_KEY_DEFAULT_RPD = 20;
const AI_KEY_RPM_WINDOW_MS = 60_000;
const AI_KEY_COOLDOWN_429_MS = 62_000;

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

let cachedAesVaultKey = {
  materialHash: null,
  cryptoKey: null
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
    'Access-Control-Allow-Headers': 'Content-Type, x-ecorover-secret, Authorization',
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

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length || aBytes.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

function verifySecretValue(providedRaw, env) {
  const expected = (env.ECOROVER_SECRET || '').trim();
  if (!expected) {
    return { ok: false, status: 500, error: 'Server misconfigured: missing ECOROVER_SECRET' };
  }
  const provided = (providedRaw || '').trim();
  if (!provided || !timingSafeEqualStr(provided, expected)) {
    return { ok: false, status: 401, error: 'Unauthorized: Invalid or missing x-ecorover-secret' };
  }
  return { ok: true };
}

function verifySecret(request, env) {
  return verifySecretValue(request.headers.get('x-ecorover-secret'), env);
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
    method: 'POST',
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

  const res = await fetch(FIREBASE_JWKS_URL);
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

  if (header.alg !== 'RS256' || !header.kid) {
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
  if (!payload.exp || Number(payload.exp) <= nowSec) {
    return { ok: false, status: 401, error: 'Phiên đăng nhập Google đã hết hạn, vui lòng đăng nhập lại' };
  }
  if (payload.iat && Number(payload.iat) > nowSec + 300) {
    return { ok: false, status: 401, error: 'JWT iat không hợp lệ' };
  }

  let keys = await getFirebaseJwks(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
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
  const signature = base64UrlDecodeToBytes(parts[2]);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, signingInput);

  if (!valid) {
    return { ok: false, status: 401, error: 'Chữ ký Google ID Token không hợp lệ' };
  }

  return {
    ok: true,
    claims: {
      uid: payload.sub,
      email: String(payload.email || '').trim().toLowerCase(),
      email_verified: Boolean(payload.email_verified),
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
    method,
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

/**
 * Xác thực request đa phương thức:
 * 1) Header x-ecorover-secret (dành cho script E2E, backend Python AI hoặc Cockpit thủ công)
 * 2) Header Authorization: Bearer <Firebase ID Token> (dành cho người dùng đăng nhập Google)
 */
async function authenticateRequest(request, env, { requiredRole = 'user', requiredPermission = null } = {}) {
  const secretHeader = (request.headers.get('x-ecorover-secret') || '').trim();
  if (secretHeader) {
    const secCheck = verifySecretValue(secretHeader, env);
    if (!secCheck.ok) {
      return secCheck;
    }
    return {
      ok: true,
      authType: 'secret',
      role: 'super_admin',
      user: {
        uid: 'system_secret',
        email: 'system@ecorover.local',
        display_name: 'System Secret',
        role: 'super_admin',
        permissions: normalizePermissions('super_admin'),
        status: 'active',
        stealth_badge: false
      }
    };
  }

  const authHeader = (request.headers.get('Authorization') || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Cần đăng nhập Google hoặc cung cấp x-ecorover-secret'
    };
  }

  const token = authHeader.slice(7).trim();
  const verified = await verifyFirebaseIdToken(token, env);
  if (!verified.ok) {
    return verified;
  }

  const user = await syncUserFromClaims(verified.claims, env);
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

  const [usersRaw, preRaw, summaryRaw, sessionsRaw, logsRaw, auditRaw, aiKeysRaw] = await Promise.all([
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
    }),
    rtdbRequest(env, 'GET', '/ai_key_pool')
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

  const keyPoolSnap = buildKeyPoolSnapshot(aiKeysRaw, Date.now());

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
    audit_logs: auditList,
    ai_keys: keyPoolSnap.publicKeys,
    ai_keys_summary: keyPoolSnap.summary
  });
}

/* ==========================================================================
   GOOGLE AI STUDIO FREE KEY ROTATION POOL & QUOTA MATRIX (AES-256-GCM)
   - Mỗi key Free Tier mặc định 5 RPM (sliding 60s) & 20 RPD (reset 00:00 PT)
   - Dàn trải đều (Least RPD ratio -> Least RPM -> Oldest Last Used)
   - Mã hóa AES-256-GCM trên Worker trước khi lưu RTDB; KHÔNG BAO GIỜ trả plaintext ra UI
   ========================================================================== */

function getPacificDayKey(nowMs = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(nowMs));
  } catch {
    return new Date(nowMs - 8 * 3600_000).toISOString().slice(0, 10);
  }
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function getVaultAesKey(env) {
  const rootSecret = (env.KEY_ENCRYPTION_SECRET || env.ECOROVER_SECRET || '').trim();
  const saSeed = (env.FIREBASE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .trim()
    .slice(0, 128);
  if (!rootSecret) {
    throw new Error('Thiếu ECOROVER_SECRET hoặc KEY_ENCRYPTION_SECRET để mã hóa API Key.');
  }
  const combined = `ecorover-ai-key-vault-v1::${rootSecret}::${saSeed}`;
  const materialHash = await sha256Hex(combined);
  if (cachedAesVaultKey.cryptoKey && cachedAesVaultKey.materialHash === materialHash) {
    return cachedAesVaultKey.cryptoKey;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(combined));
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    digest,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  cachedAesVaultKey = { materialHash, cryptoKey };
  return cryptoKey;
}

async function encryptApiKey(rawKey, env) {
  const aesKey = await getVaultAesKey(env);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    new TextEncoder().encode(rawKey)
  );
  return {
    iv_b64: bytesToBase64(iv),
    cipher_b64: bytesToBase64(new Uint8Array(cipherBuf))
  };
}

async function decryptApiKey(record, env) {
  if (!record || !record.iv_b64 || !record.cipher_b64) {
    throw new Error('Bản ghi API Key thiếu dữ liệu mã hóa AES-GCM.');
  }
  const aesKey = await getVaultAesKey(env);
  const iv = base64ToBytes(record.iv_b64);
  const cipherBytes = base64ToBytes(record.cipher_b64);
  const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipherBytes);
  return new TextDecoder().decode(plainBuf);
}

function maskApiKey(rawKey) {
  const k = String(rawKey || '').trim();
  if (k.length <= 10) return '••••••';
  return `${k.slice(0, 6)}••••••${k.slice(-4)}`;
}

function normalizeAiKeyFormat(rawKey) {
  const cleaned = String(rawKey || '').trim();
  if (!cleaned || /\s/.test(cleaned)) return null;
  if (cleaned.length < 20 || cleaned.length > 240) return null;
  return cleaned;
}

function computeLiveKeyView(record, nowMs = Date.now(), ptDayKey = getPacificDayKey(nowMs)) {
  const rpmLimit = Math.max(1, Math.min(1000, Math.floor(Number(record.rpm_limit || AI_KEY_DEFAULT_RPM))));
  const rpdLimit = Math.max(1, Math.min(100000, Math.floor(Number(record.rpd_limit || AI_KEY_DEFAULT_RPD))));
  const enabled = record.enabled !== false;
  const storedStatus = String(record.status || 'ready');

  const isSameDay = record.rpd_day_key === ptDayKey;
  const rpdUsed = isSameDay ? Math.max(0, Number(record.rpd_used || 0)) : 0;
  const rpdRemaining = Math.max(0, rpdLimit - rpdUsed);

  const rawTs = Array.isArray(record.recent_ts) ? record.recent_ts : [];
  const activeTs = rawTs
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t > 0 && nowMs - t < AI_KEY_RPM_WINDOW_MS)
    .sort((a, b) => a - b);

  const rpmUsed = activeTs.length;
  const rpmRemaining = Math.max(0, rpmLimit - rpmUsed);
  const rpmResetInSec =
    rpmUsed >= rpmLimit && activeTs.length > 0
      ? Math.max(1, Math.ceil((activeTs[0] + AI_KEY_RPM_WINDOW_MS - nowMs) / 1000))
      : 0;

  const cooldownUntilMs = Number(record.cooldown_until_ms || 0);
  const cooldownRemainingSec = Math.max(0, Math.ceil((cooldownUntilMs - nowMs) / 1000));

  let effectiveStatus = 'ready';
  if (!enabled) {
    effectiveStatus = 'disabled';
  } else if (storedStatus === 'invalid') {
    effectiveStatus = 'invalid';
  } else if (rpdRemaining <= 0) {
    effectiveStatus = 'rpd_exhausted';
  } else if (cooldownRemainingSec > 0) {
    effectiveStatus = 'cooldown_429';
  } else if (rpmRemaining <= 0) {
    effectiveStatus = 'rpm_wait';
  }

  return {
    key_id: record.key_id,
    label: record.label || 'AI Studio Key',
    masked_key: record.masked_key || 'AIza••••••',
    fingerprint: record.fingerprint || '',
    rpm_limit: rpmLimit,
    rpd_limit: rpdLimit,
    rpm_used: rpmUsed,
    rpm_remaining: rpmRemaining,
    rpm_reset_in_sec: rpmResetInSec,
    active_ts: activeTs,
    rpd_day_key: ptDayKey,
    rpd_used: rpdUsed,
    rpd_remaining: rpdRemaining,
    total_calls: Number(record.total_calls || 0),
    error_count: Number(record.error_count || 0),
    cooldown_remaining_sec: cooldownRemainingSec,
    last_error: record.last_error || '',
    last_status_code: record.last_status_code || null,
    enabled,
    effective_status: effectiveStatus,
    available_now: effectiveStatus === 'ready',
    last_used_at: record.last_used_at || null,
    last_used_at_ms: Number(record.last_used_at_ms || 0),
    created_at: record.created_at || null,
    created_by: record.created_by || ''
  };
}

function buildKeyPoolSnapshot(rawMap, nowMs = Date.now()) {
  const ptDayKey = getPacificDayKey(nowMs);
  const rawList = rawMap
    ? Object.values(rawMap).filter((item) => item && typeof item === 'object' && item.key_id)
    : [];

  const keys = rawList
    .map((rec) => ({
      raw: rec,
      view: computeLiveKeyView(rec, nowMs, ptDayKey)
    }))
    .sort((a, b) => String(a.view.created_at || '').localeCompare(String(b.view.created_at || '')));

  const activeItems = keys.filter((k) => k.view.enabled && k.view.effective_status !== 'invalid');
  const readyItems = keys
    .filter((k) => k.view.available_now)
    .sort((a, b) => {
      const ratioA = a.view.rpd_used / Math.max(1, a.view.rpd_limit);
      const ratioB = b.view.rpd_used / Math.max(1, b.view.rpd_limit);
      if (Math.abs(ratioA - ratioB) > 1e-6) return ratioA - ratioB;
      if (a.view.rpd_used !== b.view.rpd_used) return a.view.rpd_used - b.view.rpd_used;
      if (a.view.rpm_used !== b.view.rpm_used) return a.view.rpm_used - b.view.rpm_used;
      if (a.view.last_used_at_ms !== b.view.last_used_at_ms) {
        return a.view.last_used_at_ms - b.view.last_used_at_ms;
      }
      return String(a.view.key_id).localeCompare(String(b.view.key_id));
    });

  let nextWaitSec = 0;
  if (readyItems.length === 0 && activeItems.length > 0) {
    const waitCandidates = activeItems
      .filter((k) => k.view.rpd_remaining > 0)
      .map((k) => Math.max(k.view.rpm_reset_in_sec, k.view.cooldown_remaining_sec))
      .filter((sec) => sec > 0);
    if (waitCandidates.length > 0) {
      nextWaitSec = Math.min(...waitCandidates);
    }
  }

  const totalRpmCapacity = activeItems.reduce((acc, k) => acc + k.view.rpm_limit, 0);
  const totalRpmUsed = activeItems.reduce((acc, k) => acc + k.view.rpm_used, 0);
  const totalRpmRemaining = activeItems.reduce((acc, k) => acc + k.view.rpm_remaining, 0);
  const totalRpdCapacity = activeItems.reduce((acc, k) => acc + k.view.rpd_limit, 0);
  const totalRpdUsed = activeItems.reduce((acc, k) => acc + k.view.rpd_used, 0);
  const totalRpdRemaining = activeItems.reduce((acc, k) => acc + k.view.rpd_remaining, 0);

  const nextSelected = readyItems[0] || null;

  const publicKeys = keys.map((k) => {
    const sharePct =
      totalRpdUsed > 0 ? Math.round((k.view.rpd_used / totalRpdUsed) * 100) : 0;
    const { active_ts, ...cleanView } = k.view;
    return {
      ...cleanView,
      share_pct: sharePct,
      is_next_in_queue: Boolean(nextSelected && nextSelected.view.key_id === k.view.key_id)
    };
  });

  return {
    ptDayKey,
    rawItems: keys,
    readyItems,
    nextSelected,
    publicKeys,
    summary: {
      total_keys: keys.length,
      active_keys: activeItems.length,
      ready_keys: readyItems.length,
      total_rpm_capacity: totalRpmCapacity,
      total_rpm_used: totalRpmUsed,
      total_rpm_remaining: totalRpmRemaining,
      total_rpd_capacity: totalRpdCapacity,
      total_rpd_used: totalRpdUsed,
      total_rpd_remaining: totalRpdRemaining,
      pt_day_key: ptDayKey,
      next_key_id: nextSelected ? nextSelected.view.key_id : null,
      next_key_label: nextSelected ? nextSelected.view.label : null,
      next_wait_sec: nextWaitSec,
      strategy: 'least_used_even_spread'
    }
  };
}

async function leaseRotatedAiKey(env, { excludeKeyIds = [] } = {}) {
  const nowMs = Date.now();
  const rawMap = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(rawMap, nowMs);
  const candidates = snap.readyItems.filter((item) => !excludeKeyIds.includes(item.view.key_id));

  if (candidates.length === 0) {
    return {
      ok: false,
      status: 429,
      error:
        snap.summary.active_keys === 0
          ? 'Bể API Key Google AI Studio đang trống hoặc tất cả key đã tạm dừng.'
          : snap.summary.total_rpd_remaining <= 0
            ? `Đã dùng hết toàn bộ Bể Quota Ngày (${snap.summary.total_rpd_used}/${snap.summary.total_rpd_capacity} RPD). Chờ reset 00:00 PT.`
            : `Tất cả key đang chạm giới hạn 5 RPM hoặc hồi chiêu. Thử lại sau ${snap.summary.next_wait_sec || 5}s.`,
      retry_after_sec: snap.summary.next_wait_sec || 10,
      pool_summary: snap.summary
    };
  }

  const chosen = candidates[0];
  const plainApiKey = await decryptApiKey(chosen.raw, env);
  const nextActiveTs = [...chosen.view.active_ts, nowMs];
  const nextRpdUsed = chosen.view.rpd_used + 1;
  const nowIso = new Date(nowMs).toISOString();

  await rtdbRequest(env, 'PATCH', `/ai_key_pool/${chosen.view.key_id}`, {
    body: {
      rpd_day_key: snap.ptDayKey,
      rpd_used: nextRpdUsed,
      recent_ts: nextActiveTs,
      total_calls: Number(chosen.raw.total_calls || 0) + 1,
      last_used_at: nowIso,
      last_used_at_ms: nowMs,
      updated_at: nowIso
    }
  });

  // Cập nhật nhanh summary sau khi cộng 1 lượt gọi
  const updatedSummary = {
    ...snap.summary,
    total_rpm_used: snap.summary.total_rpm_used + 1,
    total_rpm_remaining: Math.max(0, snap.summary.total_rpm_remaining - 1),
    total_rpd_used: snap.summary.total_rpd_used + 1,
    total_rpd_remaining: Math.max(0, snap.summary.total_rpd_remaining - 1)
  };

  return {
    ok: true,
    key_id: chosen.view.key_id,
    label: chosen.view.label,
    masked_key: chosen.view.masked_key,
    api_key: plainApiKey,
    rpm_used: nextActiveTs.length,
    rpm_limit: chosen.view.rpm_limit,
    rpd_used: nextRpdUsed,
    rpd_limit: chosen.view.rpd_limit,
    pool_summary: updatedSummary
  };
}

async function recordAiKeyOutcome(env, keyId, { ok = true, statusCode = 200, errorMsg = '' } = {}) {
  const existing = await rtdbRequest(env, 'GET', `/ai_key_pool/${keyId}`);
  if (!existing) return null;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const patch = {
    last_status_code: Number(statusCode || (ok ? 200 : 500)),
    updated_at: nowIso
  };

  if (ok) {
    patch.status = 'ready';
    patch.last_error = '';
    patch.cooldown_until_ms = 0;
  } else {
    patch.error_count = Number(existing.error_count || 0) + 1;
    patch.last_error = sanitizeText(errorMsg, 180, `HTTP ${statusCode}`);
    if (Number(statusCode) === 429) {
      patch.cooldown_until_ms = nowMs + AI_KEY_COOLDOWN_429_MS;
    } else if (Number(statusCode) === 400 || Number(statusCode) === 401 || Number(statusCode) === 403) {
      const low = String(errorMsg || '').toLowerCase();
      if (low.includes('invalid') || low.includes('expired') || low.includes('permission') || Number(statusCode) === 403) {
        patch.status = 'invalid';
      }
    }
  }

  await rtdbRequest(env, 'PATCH', `/ai_key_pool/${keyId}`, { body: patch });
  return { ...existing, ...patch };
}

async function handleAdminListAiKeys(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }
  const rawMap = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(rawMap, Date.now());
  return jsonResponse(request, 200, {
    ok: true,
    keys: snap.publicKeys,
    pool_summary: snap.summary
  });
}

async function handleAdminAddAiKeys(request, env) {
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

  const inputItems = Array.isArray(body.keys)
    ? body.keys
    : [{ api_key: body.api_key, label: body.label, rpm_limit: body.rpm_limit, rpd_limit: body.rpd_limit }];

  if (inputItems.length === 0 || inputItems.length > 50) {
    return jsonResponse(request, 400, { ok: false, error: 'Số lượng key thêm mỗi lần phải từ 1 đến 50.' });
  }

  const existingRaw = (await rtdbRequest(env, 'GET', '/ai_key_pool')) || {};
  const existingList = Object.values(existingRaw).filter((x) => x && typeof x === 'object');
  const existingHashes = new Set(existingList.map((x) => x.key_hash).filter(Boolean));
  let baseCount = existingList.length;

  const nowMs = Date.now();
  const ptDayKey = getPacificDayKey(nowMs);
  const patchBody = {};
  const added = [];
  const skipped = [];

  for (let idx = 0; idx < inputItems.length; idx++) {
    const item = inputItems[idx] || {};
    const cleanKey = normalizeAiKeyFormat(item.api_key);
    if (!cleanKey) {
      skipped.push({ index: idx + 1, reason: 'Định dạng key không hợp lệ (tối thiểu 20 ký tự, không khoảng trắng)' });
      continue;
    }

    const keyHash = await sha256Hex(cleanKey);
    if (existingHashes.has(keyHash)) {
      skipped.push({ index: idx + 1, masked_key: maskApiKey(cleanKey), reason: 'Key đã tồn tại trong bể' });
      continue;
    }
    existingHashes.add(keyHash);

    const encrypted = await encryptApiKey(cleanKey, env);
    baseCount += 1;
    const keyId = makeChronoId('aik', nowMs + idx);
    const nowIso = new Date(nowMs + idx).toISOString();
    const label = sanitizeText(item.label, 60, `AI Studio Key #${baseCount}`);
    const rpmLimit = Math.max(1, Math.min(1000, Math.floor(Number(item.rpm_limit || body.rpm_limit || AI_KEY_DEFAULT_RPM))));
    const rpdLimit = Math.max(1, Math.min(100000, Math.floor(Number(item.rpd_limit || body.rpd_limit || AI_KEY_DEFAULT_RPD))));
    const masked = maskApiKey(cleanKey);

    const doc = {
      key_id: keyId,
      label,
      masked_key: masked,
      fingerprint: keyHash.slice(0, 8),
      key_hash: keyHash,
      iv_b64: encrypted.iv_b64,
      cipher_b64: encrypted.cipher_b64,
      rpm_limit: rpmLimit,
      rpd_limit: rpdLimit,
      rpd_day_key: ptDayKey,
      rpd_used: 0,
      recent_ts: [],
      total_calls: 0,
      error_count: 0,
      cooldown_until_ms: 0,
      last_error: '',
      last_status_code: null,
      enabled: true,
      status: 'ready',
      created_by: auth.user.email || auth.user.uid,
      created_at: nowIso,
      last_used_at: null,
      last_used_at_ms: 0,
      updated_at: nowIso
    };

    patchBody[`ai_key_pool/${keyId}`] = doc;
    added.push({ key_id: keyId, label, masked_key: masked, rpm_limit: rpmLimit, rpd_limit: rpdLimit });
  }

  if (Object.keys(patchBody).length > 0) {
    await rtdbRequest(env, 'PATCH', '/', { body: patchBody });
    await appendAuditLog(env, {
      actorUid: auth.user.uid,
      actorEmail: auth.user.email,
      actorRole: auth.role,
      action: 'add_ai_keys',
      target: `${added.length} Google AI Studio key(s)`,
      detail: added.map((k) => `${k.label} (${k.masked_key})`).join(', ')
    });
  }

  const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(freshRaw, Date.now());

  return jsonResponse(request, added.length > 0 ? 201 : 400, {
    ok: added.length > 0,
    added,
    skipped,
    keys: snap.publicKeys,
    pool_summary: snap.summary,
    error: added.length === 0 && skipped[0] ? skipped[0].reason : undefined
  });
}

async function handleAdminUpdateAiKey(request, env) {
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

  const keyId = sanitizeText(body.key_id, 80, '');
  if (!keyId || !keyId.startsWith('aik_')) {
    return jsonResponse(request, 400, { ok: false, error: 'key_id không hợp lệ' });
  }

  const existing = await rtdbRequest(env, 'GET', `/ai_key_pool/${keyId}`);
  if (!existing) {
    return jsonResponse(request, 404, { ok: false, error: 'Không tìm thấy key trong bể' });
  }

  const nowIso = new Date().toISOString();
  const patch = { updated_at: nowIso };
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
  if (typeof body.label === 'string' && body.label.trim()) patch.label = sanitizeText(body.label, 60, existing.label);
  if (body.rpm_limit !== undefined) {
    patch.rpm_limit = Math.max(1, Math.min(1000, Math.floor(Number(body.rpm_limit) || AI_KEY_DEFAULT_RPM)));
  }
  if (body.rpd_limit !== undefined) {
    patch.rpd_limit = Math.max(1, Math.min(100000, Math.floor(Number(body.rpd_limit) || AI_KEY_DEFAULT_RPD)));
  }
  if (body.clear_cooldown) {
    patch.cooldown_until_ms = 0;
    patch.status = 'ready';
    patch.last_error = '';
  }
  if (body.reset_daily_quota) {
    patch.rpd_used = 0;
    patch.rpd_day_key = getPacificDayKey(Date.now());
    patch.recent_ts = [];
    patch.cooldown_until_ms = 0;
    patch.status = 'ready';
  }

  await rtdbRequest(env, 'PATCH', `/ai_key_pool/${keyId}`, { body: patch });

  const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(freshRaw, Date.now());
  return jsonResponse(request, 200, {
    ok: true,
    keys: snap.publicKeys,
    pool_summary: snap.summary
  });
}

async function handleAdminDeleteAiKey(request, env) {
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

  const keyId = sanitizeText(body.key_id, 80, '');
  if (!keyId || !keyId.startsWith('aik_')) {
    return jsonResponse(request, 400, { ok: false, error: 'key_id không hợp lệ' });
  }

  const existing = await rtdbRequest(env, 'GET', `/ai_key_pool/${keyId}`);
  if (!existing) {
    return jsonResponse(request, 404, { ok: false, error: 'Không tìm thấy key' });
  }

  await rtdbRequest(env, 'DELETE', `/ai_key_pool/${keyId}`);
  await appendAuditLog(env, {
    actorUid: auth.user.uid,
    actorEmail: auth.user.email,
    actorRole: auth.role,
    action: 'delete_ai_key',
    target: `${existing.label || keyId} (${existing.masked_key || ''})`,
    detail: 'Đã xóa API Key khỏi bể xoay vòng'
  });

  const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(freshRaw, Date.now());
  return jsonResponse(request, 200, {
    ok: true,
    deleted: keyId,
    keys: snap.publicKeys,
    pool_summary: snap.summary
  });
}

async function handleAdminTestAiKey(request, env) {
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

  const keyId = sanitizeText(body.key_id, 80, '');
  const existing = keyId ? await rtdbRequest(env, 'GET', `/ai_key_pool/${keyId}`) : null;
  if (!existing) {
    return jsonResponse(request, 404, { ok: false, error: 'Không tìm thấy key để kiểm tra' });
  }

  const plainKey = await decryptApiKey(existing, env);
  const checkRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models?pageSize=5&key=${encodeURIComponent(plainKey)}`
  );

  if (checkRes.ok) {
    await recordAiKeyOutcome(env, keyId, { ok: true, statusCode: 200 });
    const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
    const snap = buildKeyPoolSnapshot(freshRaw, Date.now());
    return jsonResponse(request, 200, {
      ok: true,
      key_id: keyId,
      status_code: checkRes.status,
      message: `Key ${existing.masked_key} hợp lệ (Google AI Studio v1beta HTTP 200, không tốn RPD).`,
      keys: snap.publicKeys,
      pool_summary: snap.summary
    });
  }

  const errTxt = await checkRes.text();
  await recordAiKeyOutcome(env, keyId, {
    ok: false,
    statusCode: checkRes.status,
    errorMsg: errTxt
  });
  const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(freshRaw, Date.now());

  return jsonResponse(request, 200, {
    ok: false,
    key_id: keyId,
    status_code: checkRes.status,
    error: `Google trả HTTP ${checkRes.status}: ${errTxt.slice(0, 140)}`,
    keys: snap.publicKeys,
    pool_summary: snap.summary
  });
}

async function handleAdminSimulateRotation(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    const raw = await request.text();
    if (raw.trim()) body = JSON.parse(raw);
  } catch {}

  const steps = Math.max(1, Math.min(25, Math.floor(Number(body.steps || 10))));
  const rawMap = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const simMap = rawMap ? JSON.parse(JSON.stringify(rawMap)) : {};

  const trace = [];
  let simNow = Date.now();
  for (let i = 0; i < steps; i++) {
    const snap = buildKeyPoolSnapshot(simMap, simNow);
    if (!snap.nextSelected) {
      trace.push({
        step: i + 1,
        status: 'exhausted',
        wait_sec: snap.summary.next_wait_sec,
        reason: snap.summary.total_rpd_remaining <= 0 ? 'Hết bể RPD' : 'Đang chạm trần 5 RPM'
      });
      break;
    }
    const chosen = snap.nextSelected;
    const rec = simMap[chosen.view.key_id];
    rec.rpd_day_key = snap.ptDayKey;
    rec.rpd_used = chosen.view.rpd_used + 1;
    rec.recent_ts = [...chosen.view.active_ts, simNow];
    rec.last_used_at_ms = simNow;
    simNow += 120;
    trace.push({
      step: i + 1,
      status: 'selected',
      key_id: chosen.view.key_id,
      label: chosen.view.label,
      masked_key: chosen.view.masked_key,
      rpd_after: `${rec.rpd_used}/${chosen.view.rpd_limit}`,
      rpm_after: `${rec.recent_ts.length}/${chosen.view.rpm_limit}`
    });
  }

  return jsonResponse(request, 200, {
    ok: true,
    steps_requested: steps,
    trace
  });
}

async function handleAiLeaseKey(request, env) {
  // Bảo mật tuyệt đối: chỉ hệ thống backend Python dùng x-ecorover-secret (hoặc Super Admin JWT) mới được cấp key
  const auth = await authenticateRequest(request, env, { requiredRole: 'super_admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    const raw = await request.text();
    if (raw.trim()) body = JSON.parse(raw);
  } catch {}

  const excludeIds = Array.isArray(body.exclude_key_ids) ? body.exclude_key_ids : [];
  const lease = await leaseRotatedAiKey(env, { excludeKeyIds: excludeIds });
  if (!lease.ok) {
    return jsonResponse(request, lease.status || 429, lease);
  }
  return jsonResponse(request, 200, lease);
}

async function handleAiReportKey(request, env) {
  const auth = await authenticateRequest(request, env, { requiredRole: 'super_admin' });
  if (!auth.ok) {
    return jsonResponse(request, auth.status, { ok: false, error: auth.error });
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON body' });
  }

  const keyId = sanitizeText(body.key_id, 80, '');
  if (!keyId) {
    return jsonResponse(request, 400, { ok: false, error: 'Thiếu key_id' });
  }

  await recordAiKeyOutcome(env, keyId, {
    ok: Boolean(body.ok),
    statusCode: Number(body.status_code || (body.ok ? 200 : 500)),
    errorMsg: String(body.error || '')
  });

  const freshRaw = await rtdbRequest(env, 'GET', '/ai_key_pool');
  const snap = buildKeyPoolSnapshot(freshRaw, Date.now());
  return jsonResponse(request, 200, {
    ok: true,
    pool_summary: snap.summary
  });
}

async function handleAiEr2SnapshotProxy(request, env) {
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

  const rawImg = String(body.image_base64 || '').trim();
  if (!rawImg) {
    return jsonResponse(request, 400, { ok: false, error: 'Thiếu image_base64 để phân tích.' });
  }
  const b64Clean = rawImg.includes(',') ? rawImg.split(',', 2)[1] : rawImg;
  const promptText = sanitizeText(
    body.prompt,
    600,
    'Phát hiện rác tái chế (plastic_bottle, plastic_cup, aluminum_can, paper, other) và trả về JSON.'
  );

  const triedIds = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const lease = await leaseRotatedAiKey(env, { excludeKeyIds: triedIds });
    if (!lease.ok) {
      return jsonResponse(request, lease.status || 429, lease);
    }
    triedIds.push(lease.key_id);

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-robotics-er-2-preview:generateContent?key=${encodeURIComponent(lease.api_key)}`;
    const gemRes = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { inline_data: { mime_type: 'image/jpeg', data: b64Clean } },
              { text: promptText }
            ]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    });

    if (gemRes.ok) {
      await recordAiKeyOutcome(env, lease.key_id, { ok: true, statusCode: 200 });
      const gemData = await gemRes.json();
      const textOut =
        gemData?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '{}';
      return jsonResponse(request, 200, {
        ok: true,
        key_used: {
          key_id: lease.key_id,
          label: lease.label,
          masked_key: lease.masked_key,
          rpd_used: lease.rpd_used,
          rpd_limit: lease.rpd_limit
        },
        pool_summary: lease.pool_summary,
        raw_text: textOut
      });
    }

    const errText = await gemRes.text();
    await recordAiKeyOutcome(env, lease.key_id, {
      ok: false,
      statusCode: gemRes.status,
      errorMsg: errText
    });

    if (![429, 400, 401, 403].includes(gemRes.status)) {
      return jsonResponse(request, 502, {
        ok: false,
        error: `Gemini upstream error (${gemRes.status}): ${errText.slice(0, 180)}`
      });
    }
  }

  return jsonResponse(request, 429, {
    ok: false,
    error: 'Các key thử xoay vòng đều chạm giới hạn hoặc lỗi tạm thời.'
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
          features: ['telemetry', 'google-auth-jwt', 'rbac-super-admin', 'ai-key-rotation-vault'],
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

      // Google AI Studio Key Rotation & Quota Pool endpoints
      if (request.method === 'GET' && pathname === '/api/admin/ai-keys') {
        return await handleAdminListAiKeys(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ai-keys') {
        return await handleAdminAddAiKeys(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ai-keys/update') {
        return await handleAdminUpdateAiKey(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ai-keys/delete') {
        return await handleAdminDeleteAiKey(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ai-keys/test') {
        return await handleAdminTestAiKey(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/admin/ai-keys/simulate') {
        return await handleAdminSimulateRotation(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/ai/keys/lease') {
        return await handleAiLeaseKey(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/ai/keys/report') {
        return await handleAiReportKey(request, env);
      }
      if (request.method === 'POST' && pathname === '/api/ai/er2-snapshot') {
        return await handleAiEr2SnapshotProxy(request, env);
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
        error: err && err.message ? err.message : 'Internal Server Error'
      });
    }
  }
};
