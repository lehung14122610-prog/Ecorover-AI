/**
 * EcoRover AI — Trang Chủ (/)
 * - Đồng bộ nhanh chỉ số thu gom trực tiếp từ Cloudflare Worker (/api/live)
 * - Hiển thị nút truy cập Trang Quản Trị khi tài khoản là Admin / Super Admin
 */
(function () {
  const i18n = () => window.ECOROVER_I18N;
  const auth = () => window.ECOROVER_AUTH;

  function formatGrams(val) {
    const n = Number(val || 0);
    return n >= 1000 ? `${(n / 1000).toFixed(2)} kg` : `${n}g`;
  }

  function updateAdminCta() {
    const btn = document.getElementById('homeAdminCta');
    if (!btn || !auth()) return;
    btn.hidden = !auth().hasRole('admin');
  }

  async function loadHomeTelemetry() {
    const pill = document.getElementById('homeApiPill');
    const text = document.getElementById('homeApiText');
    const itemsEl = document.getElementById('homeTotalItems');
    const plasticEl = document.getElementById('homeTotalPlastic');
    const co2El = document.getElementById('homeTotalCo2');
    const sessEl = document.getElementById('homeTotalSessions');
    const activeSessEl = document.getElementById('homeActiveSession');

    if (!auth()) return;
    const base = await auth().resolveApiBase();

    try {
      const res = await fetch(`${base}/api/live`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      if (pill && text) {
        pill.className = 'status-pill';
        const isLocal = base.includes('localhost') || base.includes('127.0.0.1');
        const isStaging = base.includes('staging');
        text.removeAttribute('data-i18n');
        text.textContent = isLocal
          ? i18n().t('apiOnlineLocal')
          : isStaging
            ? i18n().t('apiOnlineStaging')
            : i18n().t('apiOnlineCloud');
      }

      if (data && data.summary) {
        const s = data.summary;
        if (itemsEl) itemsEl.textContent = String(Number(s.total_items || 0));
        if (plasticEl) plasticEl.textContent = formatGrams(s.total_plastic_grams);
        if (co2El) co2El.textContent = formatGrams(s.total_co2_grams);
        if (sessEl) sessEl.textContent = String(Number(s.total_sessions || 0));
        if (activeSessEl) {
          if (s.active_session_name || s.active_session_id) {
            activeSessEl.removeAttribute('data-i18n');
            activeSessEl.textContent = s.active_session_name || s.active_session_id;
          } else {
            activeSessEl.setAttribute('data-i18n', 'noActiveSession');
            activeSessEl.textContent = i18n().t('noActiveSession');
          }
        }
      }
    } catch {
      if (pill && text) {
        pill.className = 'status-pill offline';
        text.setAttribute('data-i18n', 'apiOffline');
        text.textContent = i18n().t('apiOffline');
      }
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    updateAdminCta();
    loadHomeTelemetry();
  });

  window.addEventListener('ecorover:authchange', updateAdminCta);
  window.addEventListener('ecorover:langchange', loadHomeTelemetry);
})();
