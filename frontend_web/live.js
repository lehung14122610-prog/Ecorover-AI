/**
 * EcoRover AI — Trang Theo Dõi Tác Động Trực Tiếp (/live)
 * - Lắng nghe thời gian thực qua Firebase JS SDK v13 (onValue)
 * - Tự động chuyển sang dự phòng GET /api/live nếu kết nối RTDB lỗi hoặc bị chặn
 * - Hiển thị 3 thẻ số liệu + ghi chú mô phỏng giáo dục, biểu đồ phân loại, 20 ảnh bằng chứng & hộp thoại QR
 */
(function () {
  const cfg = window.ECOROVER_CONFIG || {};
  const i18n = () => window.ECOROVER_I18N;

  const CATEGORY_META = [
    { key: 'plastic_bottle', i18nKey: 'catPlasticBottle', color: '#10b981' },
    { key: 'plastic_cup', i18nKey: 'catPlasticCup', color: '#14b8a6' },
    { key: 'aluminum_can', i18nKey: 'catAluminumCan', color: '#38bdf8' },
    { key: 'paper', i18nKey: 'catPaper', color: '#f59e0b' },
    { key: 'other', i18nKey: 'catOther', color: '#a78bfa' }
  ];

  const liveState = {
    apiBase: cfg.WORKER_URL || 'http://localhost:8787',
    connMode: 'init', // 'rtdb' | 'fallback' | 'init'
    summary: {
      active_session_id: null,
      active_session_name: null,
      total_items: 0,
      total_plastic_grams: 0,
      total_co2_grams: 0,
      by_type: {
        plastic_bottle: 0,
        plastic_cup: 0,
        aluminum_can: 0,
        paper: 0,
        other: 0
      }
    },
    logs: [],
    fallbackTimer: null
  };

  let els = {};

  function cacheElements() {
    els = {
      rtdbConnPill: document.getElementById('rtdbConnPill'),
      rtdbConnText: document.getElementById('rtdbConnText'),
      liveSessionName: document.getElementById('liveSessionName'),
      manualRefreshBtn: document.getElementById('manualRefreshBtn'),
      liveTotalItems: document.getElementById('liveTotalItems'),
      liveTotalPlastic: document.getElementById('liveTotalPlastic'),
      liveTotalCo2: document.getElementById('liveTotalCo2'),
      classificationChart: document.getElementById('classificationChart'),
      galleryCountBadge: document.getElementById('galleryCountBadge'),
      evidenceGrid: document.getElementById('evidenceGrid'),
      openQrBtn: document.getElementById('openQrBtn'),
      qrModal: document.getElementById('qrModal'),
      qrCodeFrame: document.getElementById('qrCodeFrame'),
      qrUrlText: document.getElementById('qrUrlText'),
      copyQrUrlBtn: document.getElementById('copyQrUrlBtn'),
      closeQrModalBtn: document.getElementById('closeQrModalBtn'),
      photoModal: document.getElementById('photoModal'),
      photoModalImg: document.getElementById('photoModalImg'),
      photoModalCaption: document.getElementById('photoModalCaption'),
      closePhotoModalBtn: document.getElementById('closePhotoModalBtn')
    };
  }

  async function resolveApiBase() {
    const isLocal =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const candidates = isLocal
      ? [cfg.LOCAL_WORKER_URL || 'http://localhost:8787', cfg.WORKER_URL].filter(Boolean)
      : [cfg.WORKER_URL, cfg.LOCAL_WORKER_URL].filter(Boolean);

    for (const base of candidates) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2200);
        const res = await fetch(`${base.replace(/\/+$/, '')}/api/health`, { signal: ctrl.signal });
        clearTimeout(t);
        if (res.ok) {
          liveState.apiBase = base.replace(/\/+$/, '');
          return;
        }
      } catch {}
    }
  }

  function updateConnBadge(mode) {
    liveState.connMode = mode;
    if (mode === 'rtdb') {
      els.rtdbConnPill.className = 'status-pill';
      els.rtdbConnText.setAttribute('data-i18n', 'liveConnRtdb');
      els.rtdbConnText.textContent = i18n().t('liveConnRtdb');
    } else if (mode === 'fallback') {
      els.rtdbConnPill.className = 'status-pill warn';
      els.rtdbConnText.setAttribute('data-i18n', 'liveConnFallback');
      els.rtdbConnText.textContent = i18n().t('liveConnFallback');
    } else {
      els.rtdbConnPill.className = 'status-pill warn';
      els.rtdbConnText.setAttribute('data-i18n', 'liveConnInit');
      els.rtdbConnText.textContent = i18n().t('liveConnInit');
    }
  }

  function formatGrams(val) {
    const n = Number(val || 0);
    if (n >= 1000) {
      return `${(n / 1000).toFixed(2)} kg`;
    }
    const rounded = Math.round(n * 10) / 10;
    return `${rounded}g`;
  }

  function getCategoryLabel(wasteType) {
    const found = CATEGORY_META.find((c) => c.key === wasteType) || CATEGORY_META[0];
    return i18n().t(found.i18nKey);
  }

  function renderAll() {
    const sum = liveState.summary || {};

    if (sum.active_session_name || sum.active_session_id) {
      els.liveSessionName.removeAttribute('data-i18n');
      els.liveSessionName.textContent = sum.active_session_name || sum.active_session_id;
    } else {
      els.liveSessionName.setAttribute('data-i18n', 'noActiveSession');
      els.liveSessionName.textContent = i18n().t('noActiveSession');
    }

    els.liveTotalItems.textContent = String(Number(sum.total_items || 0));
    els.liveTotalPlastic.textContent = formatGrams(sum.total_plastic_grams);
    els.liveTotalCo2.textContent = formatGrams(sum.total_co2_grams);

    renderChart(sum.by_type || {}, Number(sum.total_items || 0));
    renderGallery(liveState.logs || []);
  }

  function renderChart(byType, totalItems) {
    const safeTotal = totalItems > 0 ? totalItems : 0;
    els.classificationChart.innerHTML = CATEGORY_META.map((cat) => {
      const count = Number(byType[cat.key] || 0);
      const pct = safeTotal > 0 ? Math.round((count / safeTotal) * 100) : 0;
      return `
        <div class="chart-row">
          <div class="chart-row-top">
            <span>${i18n().t(cat.i18nKey)}</span>
            <span style="font-family: var(--font-mono); color: var(--text-secondary);">
              ${count} (${pct}%)
            </span>
          </div>
          <div class="chart-track">
            <div class="chart-fill" style="width: ${pct}%; background: ${cat.color};"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderGallery(logs) {
    const list = logs.slice(0, 20);
    els.galleryCountBadge.textContent = `${list.length} / 20`;

    if (list.length === 0) {
      els.evidenceGrid.innerHTML = `
        <div class="empty-state">${escapeHtml(i18n().t('galleryEmpty'))}</div>
      `;
      return;
    }

    const isEn = i18n().getLang() === 'en';
    const formatItemImpact = (item) => {
      const co2 = Math.round(Number(item.co2_grams ?? (item.waste_type === 'paper' ? 7.5 : 27)) * 10) / 10;
      if (item.waste_type === 'paper') {
        const pg = Math.round(Number(item.paper_grams || item.weight_grams || 5) * 10) / 10;
        return `+${pg}g ${isEn ? 'paper' : 'giấy'} • +${co2}g CO₂`;
      }
      if (item.waste_type === 'aluminum_can') {
        const ag = Math.round(Number(item.weight_grams || 15) * 10) / 10;
        return `+${ag}g ${isEn ? 'aluminum' : 'nhôm'} • +${co2}g CO₂`;
      }
      const plg = Math.round(Number(item.plastic_grams || 0) * 10) / 10;
      return `+${plg}g ${isEn ? 'plastic' : 'nhựa'} • +${co2}g CO₂`;
    };

    els.evidenceGrid.innerHTML = list
      .map((item, idx) => {
        const label = getCategoryLabel(item.waste_type);
        const timeStr = item.created_at
          ? new Date(item.created_at).toLocaleTimeString(isEn ? 'en-US' : 'vi-VN')
          : '--:--';
        const confPct = Math.round(Number(item.confidence || 0.95) * 100);
        const imgSrc =
          item.image_base64 && item.image_base64.startsWith('data:image/')
            ? item.image_base64
            : './favicon.svg';
        const noteHtml = item.note
          ? `<div class="evidence-time" style="color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(item.note)}">${escapeHtml(item.note)}</div>`
          : '';

        return `
          <article class="evidence-item" data-idx="${idx}">
            <img src="${imgSrc}" alt="${escapeHtml(label)}" class="evidence-img" loading="lazy" />
            <div class="evidence-body">
              <div class="evidence-type">${escapeHtml(label)} • ${confPct}%</div>
              <div class="evidence-impact">${escapeHtml(formatItemImpact(item))}</div>
              ${noteHtml}
              <div class="evidence-time">${escapeHtml(timeStr)}</div>
            </div>
          </article>
        `;
      })
      .join('');

    els.evidenceGrid.querySelectorAll('.evidence-item').forEach((card) => {
      card.addEventListener('click', () => {
        const idx = Number(card.getAttribute('data-idx'));
        const item = list[idx];
        if (!item) return;
        els.photoModalImg.src = item.image_base64 || './favicon.svg';
        const noteSuffix = item.note ? ` • ${item.note}` : '';
        els.photoModalCaption.textContent = `${getCategoryLabel(item.waste_type)} (${formatItemImpact(item)}) — ${new Date(item.created_at || Date.now()).toLocaleString()}${noteSuffix}`;
        els.photoModal.hidden = false;
      });
    });
  }

  // Dự phòng: Gọi GET /api/live từ Cloudflare Worker
  async function fetchLiveFromWorker() {
    try {
      const res = await fetch(`${liveState.apiBase}/api/live`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.ok) {
        liveState.summary = data.summary || liveState.summary;
        liveState.logs = Array.isArray(data.recent_logs) ? data.recent_logs.slice(0, 20) : [];
        renderAll();
      }
    } catch {}
  }

  function activateRestFallback() {
    if (liveState.fallbackTimer) return;
    updateConnBadge('fallback');
    fetchLiveFromWorker();
    liveState.fallbackTimer = setInterval(fetchLiveFromWorker, 4000);
  }

  // Chính: Nghe Realtime qua Firebase JS SDK v13 (onValue)
  async function startFirebaseV13Realtime() {
    if (window.location.protocol === 'file:' || !cfg.FIREBASE_CONFIG) {
      activateRestFallback();
      return;
    }

    let gotFirstSnapshot = false;
    const fallbackWatchdog = setTimeout(() => {
      if (!gotFirstSnapshot) {
        activateRestFallback();
      }
    }, 4500);

    try {
      const [{ initializeApp, getApps }, { getDatabase, ref, query, orderByKey, limitToLast, onValue }] =
        await Promise.all([
          import('https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js'),
          import('https://www.gstatic.com/firebasejs/13.4.0/firebase-database.js')
        ]);

      const apps = getApps();
      const app = apps.length ? apps[0] : initializeApp(cfg.FIREBASE_CONFIG);
      const db = getDatabase(app);

      const summaryRef = ref(db, 'live_summary');
      const logsQuery = query(ref(db, 'collection_logs'), orderByKey(), limitToLast(20));

      onValue(
        summaryRef,
        (snapshot) => {
          gotFirstSnapshot = true;
          clearTimeout(fallbackWatchdog);
          if (liveState.fallbackTimer) {
            clearInterval(liveState.fallbackTimer);
            liveState.fallbackTimer = null;
          }
          updateConnBadge('rtdb');
          const val = snapshot.val();
          liveState.summary = val || {
            active_session_id: null,
            active_session_name: null,
            total_items: 0,
            total_plastic_grams: 0,
            total_co2_grams: 0,
            by_type: {}
          };
          renderAll();
        },
        () => {
          activateRestFallback();
        }
      );

      onValue(
        logsQuery,
        (snapshot) => {
          gotFirstSnapshot = true;
          const val = snapshot.val();
          if (!val) {
            liveState.logs = [];
          } else {
            liveState.logs = Object.values(val)
              .filter((x) => x && typeof x === 'object')
              .sort((a, b) => Number(b.timestamp_ms || 0) - Number(a.timestamp_ms || 0))
              .slice(0, 20);
          }
          renderAll();
        },
        () => {
          activateRestFallback();
        }
      );
    } catch {
      clearTimeout(fallbackWatchdog);
      activateRestFallback();
    }
  }

  // Tạo Mã QR trực tiếp trên trình duyệt
  function openQrModal() {
    const liveUrl = window.location.href;
    els.qrUrlText.textContent = liveUrl;

    if (typeof window.qrcode === 'function') {
      const qr = window.qrcode(0, 'M');
      qr.addData(liveUrl);
      qr.make();
      els.qrCodeFrame.innerHTML = qr.createSvgTag({ cellSize: 5, margin: 1, scalable: true });
    } else {
      els.qrCodeFrame.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(liveUrl)}" alt="QR Code" />`;
    }
    els.qrModal.hidden = false;
  }

  function bindEvents() {
    els.manualRefreshBtn.addEventListener('click', fetchLiveFromWorker);
    els.openQrBtn.addEventListener('click', openQrModal);
    els.closeQrModalBtn.addEventListener('click', () => {
      els.qrModal.hidden = true;
    });
    els.qrModal.addEventListener('click', (e) => {
      if (e.target === els.qrModal) els.qrModal.hidden = true;
    });

    els.copyQrUrlBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(window.location.href);
        els.copyQrUrlBtn.textContent = i18n().t('btnCopied');
        setTimeout(() => {
          els.copyQrUrlBtn.textContent = i18n().t('btnCopyUrl');
        }, 1600);
      } catch {}
    });

    els.closePhotoModalBtn.addEventListener('click', () => {
      els.photoModal.hidden = true;
    });
    els.photoModal.addEventListener('click', (e) => {
      if (e.target === els.photoModal) els.photoModal.hidden = true;
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        els.qrModal.hidden = true;
        els.photoModal.hidden = true;
      }
    });

    window.addEventListener('ecorover:langchange', () => {
      updateConnBadge(liveState.connMode);
      renderAll();
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    cacheElements();
    bindEvents();
    renderAll();
    await resolveApiBase();
    startFirebaseV13Realtime();
  });
})();
