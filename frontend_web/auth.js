/**
 * EcoRover AI — Hệ thống Xác thực Google (Firebase Auth v13) & Phân quyền RBAC
 * - Đăng nhập trực tiếp qua tài khoản Google (Firebase Auth Popup)
 * - Đồng bộ vai trò qua Cloudflare Worker (/api/auth/sync) xác thực JWT RS256
 * - Duy nhất email lehung14122610@gmail.com là Super Admin (Tier Ngầm) có toàn quyền
 * - Xử lý chịu lỗi mượt mà: không bao giờ vỡ đăng nhập khi Worker local/cloud chưa đồng bộ kịp
 */
(function () {
  const cfg = window.ECOROVER_CONFIG || {};
  const SOLE_SUPER_ADMIN_EMAIL = 'lehung14122610@gmail.com';
  const STEALTH_PREF_KEY = 'ecorover_stealth_badge_pref';

  const DEFAULT_PERMS = {
    user: { can_drive_cockpit: false, can_upload_logs: false, can_reset_demo: false, can_manage_users: false },
    operator: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: false, can_manage_users: false },
    admin: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: true, can_manage_users: true },
    super_admin: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: true, can_manage_users: true }
  };

  const authState = {
    initialized: false,
    apiBase: cfg.WORKER_URL || 'http://127.0.0.1:8787',
    workerSupportsAuth: false,
    firebaseApp: null,
    firebaseAuth: null,
    firebaseUser: null,
    user: null
  };

  let initPromise = null;
  let apiResolvePromise = null;

  function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
  }

  function isRootSuperEmail(email) {
    return normalizeEmail(email) === SOLE_SUPER_ADMIN_EMAIL;
  }

  function readLocalStealthPref() {
    try {
      const v = localStorage.getItem(STEALTH_PREF_KEY);
      if (v === 'false') return false;
      if (v === 'true') return true;
    } catch {}
    return true;
  }

  function emitChange() {
    window.dispatchEvent(
      new CustomEvent('ecorover:authchange', {
        detail: {
          user: authState.user,
          initialized: authState.initialized,
          workerSupportsAuth: authState.workerSupportsAuth
        }
      })
    );
  }

  async function resolveApiBase(force = false) {
    if (apiResolvePromise && !force) return apiResolvePromise;
    apiResolvePromise = (async () => {
      const isLocal =
        window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      const candidates = isLocal
        ? [
            cfg.LOCAL_WORKER_URL || 'http://localhost:8787',
            'http://127.0.0.1:8787',
            cfg.WORKER_URL
          ].filter(Boolean)
        : [cfg.WORKER_URL, cfg.LOCAL_WORKER_URL].filter(Boolean);

      const seen = new Set();
      let firstHealthy = null;

      for (const rawBase of candidates) {
        const base = rawBase.replace(/\/+$/, '');
        if (seen.has(base)) continue;
        seen.add(base);
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2000);
          const res = await fetch(`${base}/api/health`, { signal: ctrl.signal });
          clearTimeout(t);
          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (!firstHealthy) firstHealthy = base;
            const hasAuthFeature =
              Array.isArray(data.features) && data.features.includes('google-auth-jwt');
            if (hasAuthFeature) {
              authState.apiBase = base;
              authState.workerSupportsAuth = true;
              return base;
            }
          }
        } catch {}
      }

      if (firstHealthy) {
        authState.apiBase = firstHealthy;
        authState.workerSupportsAuth = false;
      }
      return authState.apiBase;
    })();
    return apiResolvePromise;
  }

  async function ensureFirebaseAuth() {
    if (authState.firebaseAuth) return authState.firebaseAuth;
    if (window.location.protocol === 'file:' || !cfg.FIREBASE_CONFIG) return null;

    const [appMod, authMod] = await Promise.all([
      import('https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js'),
      import('https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js')
    ]);

    const existingApps = appMod.getApps();
    authState.firebaseApp = existingApps.length
      ? existingApps[0]
      : appMod.initializeApp(cfg.FIREBASE_CONFIG);
    authState.firebaseAuth = authMod.getAuth(authState.firebaseApp);
    if (['localhost','127.0.0.1'].includes(location.hostname) && location.port==='5500') {
      authMod.onIdTokenChanged(authState.firebaseAuth, async user => {
        const token=user ? await user.getIdToken() : '';
        await fetch('http://127.0.0.1:8000/api/member-session',{
          method:'POST',headers:token ? {Authorization:'Bearer '+token} : {}
        }).catch(()=>{});
      });
    }
    authState._authMod = authMod;
    return authState.firebaseAuth;
  }

  function buildFallbackUserFromFirebase(fbUser) {
    const email = normalizeEmail(fbUser.email);
    const rootSuper = isRootSuperEmail(email);
    const role = rootSuper ? 'super_admin' : 'user';
    return {
      uid: fbUser.uid,
      email,
      display_name: fbUser.displayName || (email ? email.split('@')[0] : 'EcoRover User'),
      photo_url: fbUser.photoURL || '',
      role,
      permissions: { ...DEFAULT_PERMS[role] },
      status: 'active',
      stealth_badge: rootSuper ? readLocalStealthPref() : false,
      synced_with_worker: false
    };
  }

  async function syncWithWorker(fbUser) {
    const apiBase = await resolveApiBase(true);

    if (authState.workerSupportsAuth) {
      try {
        const idToken = await fbUser.getIdToken();
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetch(`${apiBase}/api/auth/sync`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`
          },
          body: JSON.stringify({
            display_name: fbUser.displayName || '',
            photo_url: fbUser.photoURL || ''
          }),
          signal: ctrl.signal
        });
        clearTimeout(t);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.ok && data.user) {
          return { ...data.user, synced_with_worker: true };
        }
        if (res.status === 403 && data.error) {
          throw new Error(data.error);
        }
      } catch (err) {
        if (err && err.message && err.message.includes('khóa')) {
          throw err;
        }
        // Fallback mượt mà nếu Worker chưa deploy bản Auth mới hoặc đang tắt cục bộ
      }
    }

    return buildFallbackUserFromFirebase(fbUser);
  }

  async function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        localStorage.removeItem('ecorover_demo_session_v1');
        localStorage.removeItem('ecorover_demo_admin_db_v1');
      } catch {}

      await resolveApiBase();

      try {
        const fbAuth = await ensureFirebaseAuth();
        if (fbAuth && authState._authMod) {
          await new Promise((resolve) => {
            let resolved = false;
            authState._authMod.onAuthStateChanged(fbAuth, async (fbUser) => {
              authState.firebaseUser = fbUser;
              if (fbUser) {
                try {
                  authState.user = await syncWithWorker(fbUser);
                } catch (err) {
                  authState.user = null;
                  if (window.ECOROVER_UI) window.ECOROVER_UI.toast(err.message, true);
                  try {
                    await authState._authMod.signOut(fbAuth);
                  } catch {}
                }
              } else {
                authState.user = null;
              }
              authState.initialized = true;
              emitChange();
              if (!resolved) {
                resolved = true;
                resolve();
              }
            });
          });
        } else {
          authState.initialized = true;
          emitChange();
        }
      } catch {
        authState.initialized = true;
        emitChange();
      }
      return authState.user;
    })();
    return initPromise;
  }

  async function signInWithGoogle() {
    const i18n = window.ECOROVER_I18N;
    try {
      const fbAuth = await ensureFirebaseAuth();
      if (!fbAuth || !authState._authMod) {
        throw new Error('Không thể khởi tạo Google Auth trên giao thức file://');
      }
      const provider = new authState._authMod.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });

      const result = await authState._authMod.signInWithPopup(fbAuth, provider);
      authState.firebaseUser = result.user;
      authState.user = await syncWithWorker(result.user);
      authState.initialized = true;
      emitChange();
      return { ok: true, user: authState.user };
    } catch (err) {
      const code = (err && err.code) || '';
      let msg = (err && err.message) || 'Đăng nhập Google thất bại';
      if (code === 'auth/popup-blocked') {
        msg = i18n ? i18n.t('authErrPopupBlocked') : msg;
      } else if (code === 'auth/operation-not-allowed' || code === 'auth/configuration-not-found') {
        msg = i18n ? i18n.t('authErrNotEnabled') : msg;
      } else if (code === 'auth/unauthorized-domain') {
        msg = i18n ? i18n.t('authErrUnauthorizedDomain') : msg;
      } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return { ok: false, cancelled: true };
      }
      return { ok: false, error: msg, code };
    }
  }

  async function logout() {
    authState.user = null;
    if (authState.firebaseAuth && authState._authMod) {
      try {
        await authState._authMod.signOut(authState.firebaseAuth);
      } catch {}
    }
    authState.firebaseUser = null;
    emitChange();
  }

  async function getIdToken(forceRefresh = false) {
    if (!authState.firebaseUser) return null;
    try {
      return await authState.firebaseUser.getIdToken(forceRefresh);
    } catch {
      return null;
    }
  }

  async function getAuthHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const token = await getIdToken(false);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  async function setStealthBadge(enabled) {
    if (!authState.user || authState.user.role !== 'super_admin') {
      return { ok: false, error: 'Chỉ Super Admin mới có quyền này.' };
    }
    try {
      localStorage.setItem(STEALTH_PREF_KEY, String(Boolean(enabled)));
    } catch {}

    if (authState.workerSupportsAuth) {
      try {
        const token = await getIdToken(false);
        const apiBase = await resolveApiBase();
        const res = await fetch(`${apiBase}/api/auth/stealth`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ stealth_badge: Boolean(enabled) })
        });
        const data = await res.json();
        if (res.ok && data.ok && data.user) {
          authState.user = { ...data.user, synced_with_worker: true };
          emitChange();
          return { ok: true, user: authState.user };
        }
      } catch {}
    }

    authState.user = { ...authState.user, stealth_badge: Boolean(enabled) };
    emitChange();
    return { ok: true, user: authState.user };
  }

  function hasRole(minRole) {
    const lv = { user: 1, operator: 2, admin: 3, super_admin: 4 };
    if (!authState.user || authState.user.status === 'banned') return false;
    return (lv[authState.user.role] || 0) >= (lv[minRole] || 99);
  }

  window.ECOROVER_AUTH = {
    init,
    resolveApiBase,
    getApiBase: () => authState.apiBase,
    workerSupportsAuth: () => authState.workerSupportsAuth,
    getUser: () => authState.user,
    isInitialized: () => authState.initialized,
    hasRole,
    signInWithGoogle,
    logout,
    getIdToken,
    getAuthHeaders,
    setStealthBadge
  };

  document.addEventListener('DOMContentLoaded', () => {
    init();
  });
})();
