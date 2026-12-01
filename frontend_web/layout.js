/**
 * EcoRover AI — Khung Giao Diện Chung (Fixed Liquid Glass Navbar, Slim Glass Footer, Google Auth, Toast)
 * - Thanh menu Liquid Glass ghim cố định trên đỉnh màn hình (position: fixed), cuộn trang không bị trôi
 * - Logo EcoRover AI ấn vào luôn quay về Trang chủ (/)
 * - Đăng nhập trực tiếp qua Google (không có chế độ Demo)
 * - Chân trang Footer kính trong suốt, mỏng gọn 50% với bản quyền chuẩn
 */
(function () {
  const i18n = () => window.ECOROVER_I18N;
  const auth = () => window.ECOROVER_AUTH;

  const GOOGLE_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
    <path fill="#EA4335" d="M12 5.04c1.62 0 3.07.56 4.21 1.65l3.15-3.15C17.45 1.77 14.96.8 12 .8 7.42.8 3.47 3.43 1.56 7.26l3.67 2.85C6.1 7.49 8.81 5.04 12 5.04z"/>
    <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58l3.69 2.86c2.16-1.99 3.73-4.92 3.73-8.68z"/>
    <path fill="#FBBC05" d="M5.23 14.89A7.13 7.13 0 0 1 4.86 12c0-1 .17-1.96.46-2.89L1.65 6.26A11.2 11.2 0 0 0 .8 12c0 1.81.43 3.52 1.2 5.04l3.23-2.15z"/>
    <path fill="#34A853" d="M12 23.2c3.24 0 5.95-1.08 7.93-2.91l-3.69-2.86c-1.08.72-2.45 1.16-4.24 1.16-3.19 0-5.9-2.15-6.86-5.05L1.91 15.7C3.81 19.57 7.6 23.2 12 23.2z"/>
  </svg>`;

  const LOGOUT_SVG = `<svg class="icon-slide-right" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
    <polyline points="16 17 21 12 16 7"/>
    <line x1="21" y1="12" x2="9" y2="12"/>
  </svg>`;

  const GEAR_SVG = `<svg class="icon-spin-hover" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="3"/>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.66 0-1.25.4-1.51 1z"/>
  </svg>`;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getActivePage() {
    const body = document.body;
    if (body.classList.contains('page-cockpit')) return 'cockpit';
    if (body.classList.contains('page-live')) return 'live';
    if (body.classList.contains('page-features')) return 'features';
    if (body.classList.contains('page-admin')) return 'admin';
    return 'home';
  }

  function makeInitialsAvatar(name) {
    const ch = (String(name || 'E').trim()[0] || 'E').toUpperCase();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="64" y2="64"><stop offset="0%" stop-color="#10b981"/><stop offset="100%" stop-color="#6366f1"/></linearGradient></defs><rect width="64" height="64" rx="32" fill="url(#g)"/><text x="32" y="42" text-anchor="middle" fill="#fff" font-family="Segoe UI,sans-serif" font-size="28" font-weight="800">${ch}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  function getRoleDisplayMeta(user) {
    if (!user) return { label: 'MEMBER', cssClass: 'role-user' };
    // Super Admin (Tier Ngầm) bên ngoài luôn hiển thị nhãn ADMIN bình thường
    if (user.role === 'super_admin' || user.role === 'admin') {
      return { label: i18n().t('roleAdmin'), cssClass: 'role-admin' };
    }
    if (user.role === 'operator') {
      return { label: i18n().t('roleOperator'), cssClass: 'role-operator' };
    }
    return { label: i18n().t('roleUser'), cssClass: 'role-user' };
  }

  let toastTimer = null;
  function showToast(msg, isError = false) {
    let el = document.getElementById('globalToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'globalToast';
      el.className = 'global-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = isError ? 'global-toast error show' : 'global-toast show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, 4200);
  }

  async function triggerGoogleSignIn(triggerBtn = null) {
    if (triggerBtn) triggerBtn.disabled = true;
    const res = await auth().signInWithGoogle();
    if (triggerBtn) triggerBtn.disabled = false;
    if (res.ok) {
      closeAuthModal();
      showToast(i18n().t('authSyncSuccess'));
    } else if (!res.cancelled) {
      showToast(res.error || 'Đăng nhập Google thất bại.', true);
    }
    return res;
  }

  function openAuthModal() {
    const modal = document.getElementById('globalAuthModal');
    const errEl = document.getElementById('authModalError');
    if (errEl) {
      errEl.hidden = true;
      errEl.textContent = '';
    }
    if (modal) modal.hidden = false;
  }

  function closeAuthModal() {
    const modal = document.getElementById('globalAuthModal');
    if (modal) modal.hidden = true;
  }

  function renderNavbar() {
    const mount = document.getElementById('appNavbar');
    if (!mount) return;

    const active = getActivePage();
    const user = auth() ? auth().getUser() : null;
    const isAdmin = user && (user.role === 'admin' || user.role === 'super_admin');
    const lang = i18n() ? i18n().getLang() : 'vi';
    const langHtml =
      lang === 'vi'
        ? '<span class="lang-active">VI</span><span class="lang-sep">/</span><span>EN</span>'
        : '<span>VI</span><span class="lang-sep">/</span><span class="lang-active">EN</span>';

    let authSectionHtml = '';
    if (user) {
      const roleMeta = getRoleDisplayMeta(user);
      const avatarSrc = user.photo_url || makeInitialsAvatar(user.display_name || user.email);
      authSectionHtml = `
        <div class="lg-user-pill" title="${escapeHtml(user.email || user.display_name)}">
          <img src="${escapeHtml(avatarSrc)}" alt="Avatar" class="lg-avatar" referrerpolicy="no-referrer" />
          <span class="lg-user-name">${escapeHtml(user.display_name || 'User')}</span>
          <span class="role-badge ${roleMeta.cssClass}">${escapeHtml(roleMeta.label)}</span>
        </div>
        <button type="button" id="navLogoutBtn" class="lg-pill-btn lg-pill-logout">
          ${LOGOUT_SVG}
          <span class="hide-xs" data-i18n="navLogout">${escapeHtml(i18n().t('navLogout'))}</span>
        </button>
        ${
          isAdmin
            ? `<a href="/admin" class="lg-pill-btn lg-pill-admin ${active === 'admin' ? 'active' : ''}">
                ${GEAR_SVG}
                <span data-i18n="navAdmin">${escapeHtml(i18n().t('navAdmin'))}</span>
              </a>`
            : ''
        }
      `;
    } else {
      authSectionHtml = `
        <button type="button" id="navLoginBtn" class="lg-pill-btn lg-pill-google">
          ${GOOGLE_SVG}
          <span data-i18n="navLoginGoogle">${escapeHtml(i18n().t('navLoginGoogle'))}</span>
        </button>
      `;
    }

    mount.innerHTML = `
      <div class="lg-nav-wrapper" id="fixedNavWrapper">
        <nav class="lg-navbar" aria-label="Primary Navigation">
          <!-- Clickable Logo -> Trang chủ (/) -->
          <a href="/" class="lg-brand" title="EcoRover AI — Trang chủ">
            <span class="lg-brand-icon-wrap">
              <img src="./favicon.svg" alt="EcoRover AI" class="lg-brand-icon" />
            </span>
            <span class="lg-brand-wordmark">
              <span class="lg-brand-primary">EcoRover</span>
              <span class="lg-brand-accent">AI</span>
            </span>
          </a>

          <!-- Center Links -->
          <div class="lg-nav-links">
            <a href="/" class="lg-nav-link ${active === 'home' ? 'active' : ''}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/></svg>
              <span data-i18n="navHome">${escapeHtml(i18n().t('navHome'))}</span>
            </a>
            <a href="/cockpit" class="lg-nav-link ${active === 'cockpit' ? 'active' : ''}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="4"/><path d="M6 12h4"/><path d="M8 10v4"/><circle cx="15.5" cy="11" r="1"/><circle cx="17.5" cy="13" r="1"/></svg>
              <span data-i18n="navCockpit">${escapeHtml(i18n().t('navCockpit'))}</span>
            </a>
            <a href="/live" class="lg-nav-link ${active === 'live' ? 'active' : ''}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/></svg>
              <span data-i18n="navLive">${escapeHtml(i18n().t('navLive'))}</span>
            </a>
            <a href="/features" class="lg-nav-link ${active === 'features' ? 'active' : ''}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
              <span data-i18n="navFeatures">${escapeHtml(i18n().t('navFeatures'))}</span>
            </a>
          </div>

          <!-- Right Actions -->
          <div class="lg-nav-right">
            ${authSectionHtml}
            <button type="button" class="lg-pill-btn lg-pill-lang" data-lang-toggle aria-label="Switch Language">
              ${langHtml}
            </button>
            <button type="button" id="lgMobileToggleBtn" class="lg-mobile-toggle" aria-label="Menu">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>
            </button>
          </div>
        </nav>

        <!-- Mobile Glass Drawer -->
        <div id="lgMobileDrawer" class="lg-mobile-drawer">
          <a href="/" class="lg-nav-link ${active === 'home' ? 'active' : ''}" data-i18n="navHome">${escapeHtml(i18n().t('navHome'))}</a>
          <a href="/cockpit" class="lg-nav-link ${active === 'cockpit' ? 'active' : ''}" data-i18n="navCockpit">${escapeHtml(i18n().t('navCockpit'))}</a>
          <a href="/live" class="lg-nav-link ${active === 'live' ? 'active' : ''}" data-i18n="navLive">${escapeHtml(i18n().t('navLive'))}</a>
          <a href="/features" class="lg-nav-link ${active === 'features' ? 'active' : ''}" data-i18n="navFeatures">${escapeHtml(i18n().t('navFeatures'))}</a>
          ${isAdmin ? `<a href="/admin" class="lg-nav-link ${active === 'admin' ? 'active' : ''}" data-i18n="navAdmin">${escapeHtml(i18n().t('navAdmin'))}</a>` : ''}
        </div>
      </div>
    `;

    const loginBtn = document.getElementById('navLoginBtn');
    if (loginBtn) {
      loginBtn.addEventListener('click', () => triggerGoogleSignIn(loginBtn));
    }

    const logoutBtn = document.getElementById('navLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        await auth().logout();
        showToast(i18n().t('authLogoutDone'));
      });
    }

    mount.querySelectorAll('[data-lang-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => i18n().toggleLang());
    });

    const mobileBtn = document.getElementById('lgMobileToggleBtn');
    const drawer = document.getElementById('lgMobileDrawer');
    if (mobileBtn && drawer) {
      mobileBtn.addEventListener('click', () => drawer.classList.toggle('open'));
    }
  }

  function renderFooter() {
    const mount = document.getElementById('appFooter');
    if (!mount) return;

    mount.innerHTML = `
      <footer class="site-footer">
        <div class="footer-inner">
          <div class="footer-columns">
            <!-- CỘT 1: LOGO + MÔ TẢ NGẮN -->
            <div class="footer-col-brand">
              <a href="/" class="lg-brand" style="padding: 1px 6px 1px 0;">
                <span class="lg-brand-icon-wrap" style="width: 30px; height: 30px; border-radius: 9px;">
                  <img src="./favicon.svg" alt="EcoRover AI" class="lg-brand-icon" />
                </span>
                <span class="lg-brand-wordmark" style="font-size: 15.5px;">
                  <span class="lg-brand-primary">EcoRover</span>
                  <span class="lg-brand-accent">AI</span>
                </span>
              </a>
              <p class="footer-brand-desc" data-i18n="footerDesc">${escapeHtml(i18n().t('footerDesc'))}</p>
            </div>

            <!-- CỘT 2: KHÁM PHÁ -->
            <div class="footer-col">
              <h4 class="footer-col-title" data-i18n="footerColExplore">${escapeHtml(i18n().t('footerColExplore'))}</h4>
              <ul class="footer-icon-list">
                <li><a href="/cockpit"><span class="f-ico">🎮</span><span data-i18n="footerLinkCockpit">${escapeHtml(i18n().t('footerLinkCockpit'))}</span></a></li>
                <li><a href="/live"><span class="f-ico">📡</span><span data-i18n="footerLinkLive">${escapeHtml(i18n().t('footerLinkLive'))}</span></a></li>
                <li><a href="/features"><span class="f-ico">✨</span><span data-i18n="navFeatures">${escapeHtml(i18n().t('navFeatures'))}</span></a></li>
              </ul>
            </div>

            <!-- CỘT 3: LIÊN HỆ -->
            <div class="footer-col">
              <h4 class="footer-col-title" data-i18n="footerColContact">${escapeHtml(i18n().t('footerColContact'))}</h4>
              <ul class="footer-icon-list">
                <li><a href="mailto:lehung14122610@gmail.com"><span class="f-ico">✉️</span><span>lehung14122610@gmail.com</span></a></li>
                <li><span class="f-static"><span class="f-ico">🏫</span><span data-i18n="schoolBadge">${escapeHtml(i18n().t('schoolBadge'))}</span></span></li>
                <li><span class="f-static"><span class="f-ico">🌐</span><span>Gemini Robotics-ER 2 • Edge Cloud</span></span></li>
              </ul>
            </div>
          </div>

          <div class="footer-bottom">
            <span class="footer-copy-text">
              <span data-i18n="footerCopyright">${escapeHtml(i18n().t('footerCopyright'))}</span>
              <a
                href="https://github.com/lehung14122610-prog/Ecorover-AI"
                target="_blank"
                rel="noopener noreferrer"
                class="footer-powered-link"
              >Powered by Lê Hưng</a>.
            </span>
            <button type="button" id="footerBackTopBtn" class="footer-back-top" data-i18n="footerBackTop">
              ${escapeHtml(i18n().t('footerBackTop'))}
            </button>
          </div>
        </div>
      </footer>
    `;

    const topBtn = document.getElementById('footerBackTopBtn');
    if (topBtn) {
      topBtn.addEventListener('click', () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
  }

  function initScrollAnimations() {
    const items = document.querySelectorAll('.scroll-reveal');
    if (items.length && 'IntersectionObserver' in window) {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add('is-visible');
              io.unobserve(entry.target);
            }
          });
        },
        { threshold: 0.14, rootMargin: '0px 0px -48px 0px' }
      );
      items.forEach((el) => io.observe(el));
    } else {
      items.forEach((el) => el.classList.add('is-visible'));
    }

    // Hiệu ứng ánh sáng spotlight theo con trỏ chuột trên các thẻ kính
    document.querySelectorAll('.glass-feature-card, .arch-card, .hero-glass-card').forEach((card) => {
      card.addEventListener('mousemove', (e) => {
        const rect = card.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * 100;
        const y = ((e.clientY - rect.top) / rect.height) * 100;
        card.style.setProperty('--mx', `${x.toFixed(1)}%`);
        card.style.setProperty('--my', `${y.toFixed(1)}%`);
      });
    });
  }

  function ensureAuthModal() {
    if (document.getElementById('globalAuthModal')) return;
    const wrap = document.createElement('div');
    wrap.id = 'globalAuthModal';
    wrap.className = 'modal-backdrop';
    wrap.hidden = true;
    wrap.innerHTML = `
      <div class="modal-box" role="dialog" aria-modal="true" aria-labelledby="authModalTitle">
        <div style="display:flex; justify-content:center;">
          <span class="lg-brand-icon-wrap" style="width: 54px; height: 54px; border-radius: 16px;">
            <img src="./favicon.svg" alt="EcoRover AI" class="lg-brand-icon" />
          </span>
        </div>
        <h3 id="authModalTitle" style="font-size: 20px; font-weight: 800;" data-i18n="authModalTitle"></h3>
        <p style="font-size: 13px; color: var(--text-secondary);" data-i18n="authModalDesc"></p>

        <div id="authModalError" class="toast-bar err" style="white-space: normal; text-align: left;" hidden></div>

        <button type="button" id="modalGoogleSignInBtn" class="google-oauth-btn">
          ${GOOGLE_SVG}
          <span data-i18n="btnGoogleSignIn"></span>
        </button>

        <button type="button" id="closeAuthModalBtn" class="btn" style="margin-top: 2px;" data-i18n="btnCloseModal"></button>
      </div>
    `;
    document.body.appendChild(wrap);

    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) closeAuthModal();
    });
    document.getElementById('closeAuthModalBtn').addEventListener('click', closeAuthModal);

    document.getElementById('modalGoogleSignInBtn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const errEl = document.getElementById('authModalError');
      errEl.hidden = true;
      const res = await triggerGoogleSignIn(btn);
      if (!res.ok && !res.cancelled) {
        errEl.textContent = res.error || 'Đăng nhập Google thất bại.';
        errEl.hidden = false;
      }
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAuthModal();
    });

    if (i18n()) i18n().applyI18n();
  }

  // Hiệu ứng kính đậm hơn nhẹ khi cuộn trang
  window.addEventListener(
    'scroll',
    () => {
      const nav = document.querySelector('.lg-navbar');
      if (nav) {
        nav.classList.toggle('scrolled', window.scrollY > 18);
      }
    },
    { passive: true }
  );

  window.ECOROVER_UI = {
    renderNavbar,
    renderFooter,
    openAuthModal,
    closeAuthModal,
    triggerGoogleSignIn,
    toast: showToast,
    makeInitialsAvatar
  };

  document.addEventListener('DOMContentLoaded', () => {
    ensureAuthModal();
    renderNavbar();
    renderFooter();
    initScrollAnimations();
    if (i18n()) i18n().applyI18n();
  });

  window.addEventListener('ecorover:authchange', () => {
    renderNavbar();
  });

  window.addEventListener('ecorover:langchange', () => {
    renderNavbar();
    renderFooter();
  });
})();
