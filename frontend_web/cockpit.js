/**
 * EcoRover AI — Logic Buồng Lái Điều Khiển (/cockpit)
 * - 4 nguồn hình: Canvas mô phỏng hoạt ảnh 60fps / Webcam / ESP32-CAM / Backend AI (:8000/video_feed)
 * - Kết nối WS /ws/telemetry thời gian thực với Backend AI (Gemini ER2 + 5 Pha FSM + ArUco/YOLO)
 * - Phím tắt: W=F, S=B, A=L, D=R, Space=S (Phanh đỏ + Emergency Stop), G=G, E=D, Q=Q, 1/2/3=C0/C1/C2 + Slider P10..P170
 * - Chụp nén ảnh 320x240 JPEG Base64 (<150KB) gửi POST /api/logs, quản lý phiên & reset demo
 */
(function () {
  const cfg = window.ECOROVER_CONFIG || {};
  const i18n = () => window.ECOROVER_I18N;

  const state = {
    apiBase: cfg.WORKER_URL || 'http://localhost:8787',
    aiBase: (cfg.BACKEND_AI_URL || 'http://127.0.0.1:8000').replace(/\/+$/, ''),
    aiWsUrl: cfg.BACKEND_AI_WS || 'ws://127.0.0.1:8000/ws/telemetry',
    aiOnline: false,
    autoHuntRunning: false,
    showAmbientBoxes: false,
    er2CooldownUntil: 0,
    er2NextSlotUntil: 0,
    lastQuota: null,
    lastFsm: null,
    lastBackendUartTs: 0,
    lastAiEventId: 0,
    videoSource: 'mock', // 'mock' | 'webcam' | 'esp32' | 'backend_ai'
    espIp: '',
    robotMode: null,
    espConnected: false,
    cameraFresh: false,
    estopState: null, // null | 'sending' | 'ack_hardware' | 'simulator_only' | 'unconfirmed'
    estopMeta: null,
    driveCmd: 'S',
    clawClosed: false,
    camAngle: 90,
    sonarCm: 28,
    simTick: 0,
    worldOffsetZ: 0,
    worldYaw: 0,
    sessionId: null,
    sessionTitle: null,
    stats: { items: 0, plastic: 0, co2: 0 },
    webcamStream: null
  };

  let els = {};
  let sliderTimer = null;
  let aiWs = null;
  let aiReconnectTimer = null;
  let commandEpoch = 0;
  let estopAttemptId = 0;
  let estopInFlight = false;
  let lastSpaceRepeatTs = 0;
  const activeMotionCtrls = new Set();
  const BLANK_IMG_DATA_URI =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';

  function clearStreamImg(imgEl) {
    if (!imgEl) return;
    if (imgEl.getAttribute('src')) {
      imgEl.src = BLANK_IMG_DATA_URI;
    }
    imgEl.removeAttribute('src');
  }

  function releaseActiveMedia() {
    clearStreamImg(els.espStreamImg);
    clearStreamImg(els.aiStreamImg);
    if (state.webcamStream) {
      state.webcamStream.getTracks().forEach((tr) => tr.stop());
      state.webcamStream = null;
    }
  }

  function isLocalCockpit() {
    return window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  }

  function isTextEntryTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const tag = (target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag !== 'INPUT') return false;
    const type = String(target.type || 'text').toLowerCase();
    return !['range', 'button', 'submit', 'reset', 'checkbox', 'radio'].includes(type);
  }

  function cancelPendingUiCommands() {
    commandEpoch += 1;
    if (sliderTimer !== null) {
      clearTimeout(sliderTimer);
      sliderTimer = null;
    }
    activeMotionCtrls.forEach((ctrl) => {
      try {
        ctrl.abort();
      } catch {}
    });
    activeMotionCtrls.clear();
  }

  function cacheElements() {
    els = {
      apiStatusPill: document.getElementById('apiStatusPill'),
      apiStatusText: document.getElementById('apiStatusText'),
      aiBackendStatusPill: document.getElementById('aiBackendStatusPill'),
      aiBackendStatusText: document.getElementById('aiBackendStatusText'),
      hudModeBadge: document.getElementById('hudModeBadge'),
      hudOverlay: document.querySelector('.hud-overlay'),
      espIpInput: document.getElementById('espIpInput'),
      connectEspBtn: document.getElementById('connectEspBtn'),
      mockCanvas: document.getElementById('mockCanvas'),
      webcamVideo: document.getElementById('webcamVideo'),
      espStreamImg: document.getElementById('espStreamImg'),
      aiStreamImg: document.getElementById('aiStreamImg'),
      aiVisionTerminalWrap: document.getElementById('aiVisionTerminalWrap'),
      aiTermStatusBadge: document.getElementById('aiTermStatusBadge'),
      aiVisionTerminalBox: document.getElementById('aiVisionTerminalBox'),
      clearAiTermBtn: document.getElementById('clearAiTermBtn'),
      hudAngleVal: document.getElementById('hudAngleVal'),
      hudSonarVal: document.getElementById('hudSonarVal'),
      camAngleSlider: document.getElementById('camAngleSlider'),
      camAngleText: document.getElementById('camAngleText'),
      driveStateBadge: document.getElementById('driveStateBadge'),
      estopStatusBanner: document.getElementById('estopStatusBanner'),
      aiEngineSelect: document.getElementById('aiEngineSelect'),
      toggleAmbientBtn: document.getElementById('toggleAmbientBtn'),
      aiQuotaBadge: document.getElementById('aiQuotaBadge'),
      yoloStreamPill: document.getElementById('yoloStreamPill'),
      er2StreamPill: document.getElementById('er2StreamPill'),
      fsmStepper: document.getElementById('fsmStepper'),
      aiPromptInput: document.getElementById('aiPromptInput'),
      sendAiPromptBtn: document.getElementById('sendAiPromptBtn'),
      testSingleFrameBtn: document.getElementById('testSingleFrameBtn'),
      toggleLiveSessionBtn: document.getElementById('toggleLiveSessionBtn'),
      toggleAutoHuntBtn: document.getElementById('toggleAutoHuntBtn'),
      liveSessionStatusPill: document.getElementById('liveSessionStatusPill'),
      liveSessionStatsText: document.getElementById('liveSessionStatsText'),
      aiDetectionReadout: document.getElementById('aiDetectionReadout'),
      uartLogBox: document.getElementById('uartLogBox'),
      clearUartBtn: document.getElementById('clearUartBtn'),
      sessionTitleInput: document.getElementById('sessionTitleInput'),
      newSessionBtn: document.getElementById('newSessionBtn'),
      activeSessionBadge: document.getElementById('activeSessionBadge'),
      statItemsVal: document.getElementById('statItemsVal'),
      statPlasticVal: document.getElementById('statPlasticVal'),
      statCo2Val: document.getElementById('statCo2Val'),
      capturePreviewBox: document.getElementById('capturePreviewBox'),
      cloudToast: document.getElementById('cloudToast'),
      resetDemoBtn: document.getElementById('resetDemoBtn')
    };
  }

  async function resolveApiEndpoint() {
    const isLocalHost =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const candidates =
      cfg.PREFER_CONFIGURED_WORKER && cfg.WORKER_URL
        ? [cfg.WORKER_URL]
        : isLocalHost
          ? [cfg.LOCAL_WORKER_URL || 'http://localhost:8787', cfg.WORKER_URL].filter(Boolean)
          : [cfg.WORKER_URL, cfg.LOCAL_WORKER_URL].filter(Boolean);

    for (const base of candidates) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const res = await fetch(`${base.replace(/\/+$/, '')}/api/health`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) {
          const health = await res.json().catch(() => ({}));
          state.apiBase = base.replace(/\/+$/, '');
          state.workerEnv = health.environment || (state.apiBase.includes('staging') ? 'staging' : 'production');
          els.apiStatusPill.className = 'status-pill';
          const isLocal = state.apiBase.includes('localhost') || state.apiBase.includes('127.0.0.1');
          const isStaging = state.workerEnv === 'staging' || state.apiBase.includes('staging');
          els.apiStatusText.removeAttribute('data-i18n');
          els.apiStatusText.textContent = isLocal
            ? i18n().t('apiOnlineLocal')
            : isStaging
              ? i18n().t('apiOnlineStaging')
              : i18n().t('apiOnlineCloud');
          syncLiveSummaryInitial();
          return;
        }
      } catch {}
    }

    els.apiStatusPill.className = 'status-pill offline';
    els.apiStatusText.setAttribute('data-i18n', 'apiOffline');
    els.apiStatusText.textContent = i18n().t('apiOffline');
  }

  async function syncLiveSummaryInitial() {
    try {
      const res = await fetch(`${state.apiBase}/api/live`);
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.summary) {
        if (data.summary.active_session_id) {
          state.sessionId = data.summary.active_session_id;
          state.sessionTitle = data.summary.active_session_name || state.sessionId;
          renderSessionBadge();
        }
        const src = data.active_session || data.summary;
        const counts=src.by_type || {};
        for (const [id,key] of [['countBottles','plastic_bottle'],['countCans','aluminum_can'],['countPaper','paper']]) {
          document.getElementById(id).textContent=String(counts[key] || 0);
        }
        const latest=(data.recent_logs || []).find(e=>e.image_base64 && (!data.active_session || e.session_id===data.active_session.session_id));
        if (latest && state.lastEvidence!==latest.log_id && /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(latest.image_base64)) {
          const image=new Image();
          image.className='capture-thumb';
          image.alt=latest.waste_type;
          image.src=latest.image_base64;
          const caption=document.createElement('span');
          caption.textContent=[latest.source,latest.waste_type].filter(Boolean).join(' · ');
          els.capturePreviewBox.replaceChildren(image,caption);
          state.lastEvidence=latest.log_id;
        }
        state.stats = {
          items: Number(src.total_items || 0),
          plastic: Number(src.total_plastic_grams || 0),
          co2: Number(src.total_co2_grams || 0)
        };
        renderStats();
      }
    } catch {}
  }

  function setToast(msg, isError = false) {
    if (!els.cloudToast) return;
    els.cloudToast.textContent = msg;
    els.cloudToast.className = isError ? 'toast-bar err' : 'toast-bar';
  }

  function appendUartLog(cmd, note = '', explicitMode = null) {
    if (!els.uartLogBox) return;
    const now = new Date();
    const ts =
      now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const line = document.createElement('div');
    line.className = 'uart-line';
    const modeTag =
      explicitMode ||
      (state.videoSource === 'mock' ? 'SIMULATOR' : state.robotMode || 'UNKNOWN');
    line.textContent = `${ts}  ${cmd}  [${modeTag}] ${note}`;
    els.uartLogBox.prepend(line);
    while (els.uartLogBox.children.length > 80) {
      els.uartLogBox.removeChild(els.uartLogBox.lastChild);
    }
  }

  function formatEstopDetail(meta) {
    if (!meta) return '';
    const parts = [];
    if (meta.reasonKey) parts.push(i18n().t(meta.reasonKey));
    if (meta.detail) parts.push(String(meta.detail));
    return parts.join(' · ');
  }

  function getEstopCommandSummary() {
    if (!state.estopState) return null;
    const meta = state.estopMeta || {};
    if (state.estopState === 'sending') return 'S · sending';
    if (state.estopState === 'ack_hardware') return `S · ACK · ${meta.reply || 'OK:STOP'} (ESP32_HTTP)`;
    if (state.estopState === 'simulator_only') return `S · SIMULATOR · ${meta.reply || 'MOCK'}`;
    const detail = formatEstopDetail(meta);
    return `S · UNCONFIRMED${detail ? ' · ' + detail : ''}`;
  }

  function getEstopBannerMessage() {
    if (!state.estopState) return '';
    const meta = state.estopMeta || {};
    if (state.estopState === 'sending') return i18n().t('estopSendingMsg');
    if (state.estopState === 'ack_hardware') return i18n().t('estopAckMsg');
    if (state.estopState === 'simulator_only') {
      return meta.mockOnly ? i18n().t('estopMockOnlyMsg') : i18n().t('estopSimMsg');
    }
    if (meta.publicBlocked) return i18n().t('estopPublicBlocked');
    const detail = formatEstopDetail(meta);
    return detail
      ? `${i18n().t('estopUnconfirmedMsg')} (${detail})`
      : i18n().t('estopUnconfirmedMsg');
  }

  function renderEstopStatus() {
    if (!els.estopStatusBanner) return;
    if (!state.estopState) {
      els.estopStatusBanner.hidden = true;
      els.estopStatusBanner.removeAttribute('data-estop-state');
      els.estopStatusBanner.className = 'estop-status-banner';
      els.estopStatusBanner.textContent = '';
      return;
    }
    const clsMap = {
      sending: 'sending',
      ack_hardware: 'ack-hardware',
      simulator_only: 'simulator-only',
      unconfirmed: 'unconfirmed'
    };
    els.estopStatusBanner.hidden = false;
    els.estopStatusBanner.setAttribute('data-estop-state', state.estopState);
    els.estopStatusBanner.className = `estop-status-banner ${clsMap[state.estopState] || 'unconfirmed'}`;
    els.estopStatusBanner.textContent = getEstopBannerMessage();
  }

  function setEstopState(kind, meta = null) {
    state.estopState = kind;
    state.estopMeta = meta;
    renderEstopStatus();
    updateDriveBadge(state.driveCmd);
    const cmdEl = document.getElementById('commandState');
    const summary = getEstopCommandSummary();
    if (cmdEl && summary) cmdEl.textContent = summary;
    const msg = getEstopBannerMessage();
    if (msg) setToast(msg, kind === 'unconfirmed');
  }

  function clearEstopState() {
    if (!state.estopState) return;
    state.estopState = null;
    state.estopMeta = null;
    renderEstopStatus();
  }

  function updateDriveBadge(cmd) {
    state.lastDriveBadgeCmd = cmd;
    if (!els.driveStateBadge) return;
    if (state.estopState) {
      const estopBadgeMap = {
        sending: ['estopBadgeSending', 'drive-state-badge pending'],
        ack_hardware: ['estopBadgeAck', 'drive-state-badge stopped'],
        simulator_only: ['estopBadgeSim', 'drive-state-badge sim-stopped'],
        unconfirmed: ['estopBadgeUnconfirmed', 'drive-state-badge unconfirmed']
      };
      const spec = estopBadgeMap[state.estopState];
      if (spec) {
        els.driveStateBadge.setAttribute('data-i18n', spec[0]);
        els.driveStateBadge.textContent = i18n().t(spec[0]);
        els.driveStateBadge.className = spec[1];
        return;
      }
    }
    const map = {
      S: 'stateIdle',
      F: 'stateFwd',
      V: 'stateFwd',
      B: 'stateBack',
      L: 'stateLeft',
      R: 'stateRight',
      G: 'stateGrip',
      D: 'stateDrop',
      UNKNOWN: 'stateUnknown'
    };
    const key = map[cmd] || 'stateUnknown';
    els.driveStateBadge.setAttribute('data-i18n', key);
    els.driveStateBadge.textContent = i18n().t(key);
    els.driveStateBadge.className =
      key === 'stateUnknown'
        ? 'drive-state-badge unknown'
        : cmd === 'S'
          ? 'drive-state-badge stopped'
          : 'drive-state-badge';
  }

  function setAiOnlineBadge(online) {
    state.aiOnline = online;
    if (!els.aiBackendStatusPill || !els.aiBackendStatusText) return;
    els.aiBackendStatusPill.className = online ? 'status-pill' : 'status-pill warn';
    const key = online ? 'aiWsOnline' : 'aiWsOffline';
    els.aiBackendStatusText.setAttribute('data-i18n', key);
    els.aiBackendStatusText.textContent = i18n().t(key);
  }

  function updateDualStreamBadges(localVision, quota) {
    if (localVision && els.yoloStreamPill) {
      els.yoloStreamPill.removeAttribute('data-i18n');
      if (localVision.yolo_status === 'ERROR') {
        els.yoloStreamPill.className = 'stream-badge stream-yolo err';
        els.yoloStreamPill.textContent = `🔴 YOLO ERR: ${localVision.yolo_error || 'Load failed'}`;
      } else if (localVision.yolo_status === 'READY') {
        els.yoloStreamPill.className = 'stream-badge stream-yolo';
        const mdl = localVision.yolo_model_name || 'OpenVINO';
        els.yoloStreamPill.textContent =
          `🟢 ${mdl}: ${localVision.yolo_fps || 0} FPS (${localVision.device || 'CPU'})`;
      } else {
        els.yoloStreamPill.className = 'stream-badge stream-yolo';
        els.yoloStreamPill.textContent = `🟡 YOLO: ${localVision.yolo_status || 'LOADING'}`;
      }
      if (typeof localVision.show_ambient_boxes === 'boolean' && els.toggleAmbientBtn) {
        state.showAmbientBoxes = localVision.show_ambient_boxes;
        els.toggleAmbientBtn.classList.toggle('active-ambient', state.showAmbientBoxes);
      }
    }

    if (quota) {
      state.lastQuota = quota;
      const callsUsed = quota.calls_used ?? '—';
      const maxCalls = quota.max_calls ?? 200;
      if (els.aiQuotaBadge) {
        els.aiQuotaBadge.textContent = `${callsUsed}/${maxCalls}`;
        const rpmTxt =
          quota.project_rpm_used != null && quota.project_rpm_limit != null
            ? `RPM ${quota.project_rpm_used}/${quota.project_rpm_limit}`
            : 'RPM —';
        const rpdTxt =
          quota.project_rpd_used != null && quota.project_rpd_limit != null
            ? `RPD ${quota.project_rpd_used}/${quota.project_rpd_limit}`
            : 'RPD —';
        els.aiQuotaBadge.title = `Mission ${callsUsed}/${maxCalls} • ${rpmTxt} • ${rpdTxt}`;
      }
      if (typeof quota.er2_cooldown_until === 'number') {
        state.er2CooldownUntil = quota.er2_cooldown_until;
      }
      const slotSec = Number(quota.next_slot_in_sec || 0);
      state.er2NextSlotUntil = slotSec > 0 ? Date.now() / 1000 + slotSec : 0;
      renderEr2CooldownBadge(quota, state.lastFsm);
    }
  }

  function renderEr2CooldownBadge(quota = state.lastQuota, fsm = state.lastFsm) {
    if (!els.er2StreamPill) return;
    const q = quota || {};
    const callsUsed = q.calls_used ?? '—';
    const maxCalls = q.max_calls ?? 200;
    const rem = Math.max(0, Math.ceil(state.er2CooldownUntil - Date.now() / 1000));
    const slotRem = Math.max(0, Math.ceil(state.er2NextSlotUntil - Date.now() / 1000));
    const hasProj = q.project_rpm_limit != null && q.project_rpd_limit != null;
    const recoverTag = fsm?.hybrid_auto_recover_pending ? ' → HYBRID' : '';

    if (q.status === 'LIMIT_REACHED') {
      els.er2StreamPill.className = 'stream-badge stream-er2 cooldown';
      els.er2StreamPill.textContent = `🔴 ER-2 ${callsUsed}/${maxCalls}`;
    } else if (q.status === 'RPD_LIMIT_REACHED') {
      els.er2StreamPill.className = 'stream-badge stream-er2 cooldown';
      const rpdPair = `${q.project_rpd_used ?? '—'}/${q.project_rpd_limit ?? 20}`;
      els.er2StreamPill.textContent = `🟠 ${i18n().t('er2RpdFull')}: ${rpdPair}`;
    } else if (rem > 0) {
      els.er2StreamPill.className = 'stream-badge stream-er2 cooldown';
      els.er2StreamPill.textContent = `🟠 ${i18n().t('er2StreamCooldown')}: ${rem}s${recoverTag}`;
    } else if (slotRem > 0) {
      els.er2StreamPill.className = 'stream-badge stream-er2 cooldown';
      const rpmPair = hasProj ? ` (${q.project_rpm_used}/${q.project_rpm_limit} RPM)` : '';
      els.er2StreamPill.textContent = `⏳ ${i18n().t('er2Pacing')}: ${slotRem}s${rpmPair}`;
    } else {
      els.er2StreamPill.className = 'stream-badge stream-er2';
      if (callsUsed === '—') {
        els.er2StreamPill.textContent = 'ER-2 —';
      } else if (hasProj) {
        els.er2StreamPill.textContent = `ER-2 (${callsUsed}/${maxCalls} · ${q.project_rpm_used}/${q.project_rpm_limit} RPM · ${q.project_rpd_used}/${q.project_rpd_limit} RPD)`;
      } else {
        els.er2StreamPill.textContent = `ER-2 (${callsUsed}/${maxCalls})`;
      }
    }
  }

  function escapeTermHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderAiVisionTerminal(events, fsm, localVision, quota) {
    if (els.aiTermStatusBadge) {
      const ovFps = localVision ? `${Math.round(Number(localVision.yolo_fps || 0))} FPS` : '-- FPS';
      const ovDev = localVision && localVision.device_code && localVision.device_code !== 'cpu' ? 'iGPU' : 'CPU';
      let er2Status = fsm?.active_engine || '—';
      const cdSec = Number(quota?.cooldown_remaining_sec || quota?.er2_429_cooldown_sec || 0);
      const slotSec = Number(quota?.next_slot_in_sec || 0);
      if (quota && quota.status === 'LIMIT_REACHED') {
        er2Status = `ER-2 ${quota.calls_used}/${quota.max_calls}`;
      } else if (quota && quota.status === 'RPD_LIMIT_REACHED') {
        er2Status = `ER-2 RPD ${quota.project_rpd_used}/${quota.project_rpd_limit}`;
      } else if (cdSec > 0) {
        er2Status = fsm?.hybrid_auto_recover_pending
          ? `OFFLINE → HYBRID (${Math.ceil(cdSec)}s)`
          : `ER-2 Cooldown (${Math.ceil(cdSec)}s)`;
      } else if (slotSec > 0) {
        er2Status = `ER-2 chờ slot (${Math.ceil(slotSec)}s)`;
      } else if (fsm && fsm.hybrid_er2_in_flight) {
        er2Status = 'ER-2 ĐANG GỌI...';
      } else if (fsm && fsm.active_engine === 'HYBRID') {
        const nextSec = Math.ceil(Number(fsm.hybrid_er2_next_in_sec || 0));
        const baseSec = Math.round(Number(fsm.hybrid_er2_interval_sec || 10));
        const effSec = Number(fsm.hybrid_er2_effective_interval_sec || baseSec);
        const cycleLabel = effSec > baseSec ? `${baseSec}s/${effSec}s` : `${baseSec}s`;
        er2Status = nextSec > 0 ? `ER-2 ${cycleLabel} (sau ${nextSec}s)` : `ER-2 chu kỳ ${cycleLabel}`;
      }
      els.aiTermStatusBadge.textContent = `OV-${ovDev} ${ovFps} • ${er2Status}`;
      els.aiTermStatusBadge.classList.toggle('scanning', Boolean(fsm && fsm.hybrid_er2_in_flight));
    }

    if (!els.aiVisionTerminalBox || !Array.isArray(events)) return;
    if (events.length === 0) {
      els.aiVisionTerminalBox.innerHTML = `<div class="vision-term-empty">${escapeTermHtml(i18n().t('visionTermWaiting'))}</div>`;
      state.lastAiEventId = 0;
      return;
    }

    const latestId = Number(events[events.length - 1].id || 0);
    if (latestId < state.lastAiEventId) {
      els.aiVisionTerminalBox.innerHTML = '';
      state.lastAiEventId = 0;
    }

    const freshEvents = events.filter((ev) => Number(ev.id || 0) > state.lastAiEventId);
    if (freshEvents.length === 0) return;

    const emptyNode = els.aiVisionTerminalBox.querySelector('.vision-term-empty');
    if (emptyNode) emptyNode.remove();

    freshEvents.forEach((ev) => {
      const src = String(ev.source || 'HYBRID').toUpperCase();
      const lvl = String(ev.level || 'info').toLowerCase();
      const tagClass =
        src === 'OPENVINO'
          ? 'ov'
          : src === 'ER2'
            ? 'er2'
            : src === 'TRACKER'
              ? 'tracker'
              : 'hybrid';
      const line = document.createElement('div');
      line.className = `vision-term-line lvl-${lvl}`;
      line.innerHTML = `<span class="vt-time">${escapeTermHtml(ev.time || '')}</span><span class="vt-tag ${tagClass}">[${escapeTermHtml(src)}]</span><span class="vt-msg">${escapeTermHtml(ev.message || '')}</span>`;
      els.aiVisionTerminalBox.prepend(line);
      state.lastAiEventId = Math.max(state.lastAiEventId, Number(ev.id || 0));
    });

    while (els.aiVisionTerminalBox.children.length > 60) {
      els.aiVisionTerminalBox.removeChild(els.aiVisionTerminalBox.lastChild);
    }
  }

  function updateFsmUi(fsm, quota, robot, localVision, aiEvents) {
    if (fsm) state.lastFsm = fsm;
    updateDualStreamBadges(localVision, quota);
    renderAiVisionTerminal(aiEvents, fsm, localVision, quota);

    if (robot) {
      state.robotMode = robot.mode;
      state.espConnected = robot.connected === true;
      state.espIp = robot.esp32_ip;
      if (document.activeElement !== els.espIpInput && !els.espIpInput.value) els.espIpInput.value = robot.esp32_ip;
      if (!estopInFlight && state.videoSource !== 'mock') updateDriveBadge(robot.drive_state);
      if (typeof robot.cam_angle === 'number' && state.videoSource === 'backend_ai') {
        setCamAngleUI(robot.cam_angle, false);
      }
      if (state.videoSource !== 'mock') {
        els.hudSonarVal.textContent = robot.distance_cm == null ? robot.distance_status : `${Math.round(robot.distance_cm)} cm`;
      }
      if (robot.last_ts && robot.last_ts > state.lastBackendUartTs) {
        state.lastBackendUartTs = robot.last_ts;
        appendUartLog(robot.last_cmd || 'S', robot.last_reply || '', robot.mode || null);
      }
    }

    if (!fsm) return;
    state.autoHuntRunning = Boolean(fsm.running);
    const liveSess = fsm.live_session || {};
    state.liveSessionActive = Boolean(liveSess.active);

    if (els.toggleAutoHuntBtn) {
      const btnKey = state.autoHuntRunning ? 'btnAutoHuntOff' : 'btnAutoHuntOn';
      els.toggleAutoHuntBtn.setAttribute('data-i18n', btnKey);
      els.toggleAutoHuntBtn.textContent = i18n().t(btnKey);
      els.toggleAutoHuntBtn.className = state.autoHuntRunning
        ? 'btn btn-danger-outline'
        : 'btn btn-primary';
    }

    els.toggleLiveSessionBtn.disabled=true;
    els.liveSessionStatusPill.textContent=i18n().t('liveDisabled');
    els.liveSessionStatusPill.setAttribute('data-i18n','liveDisabled');
    els.liveSessionStatsText.textContent='';
    if (fsm.active_engine && els.aiEngineSelect && document.activeElement !== els.aiEngineSelect) {
      els.aiEngineSelect.value = fsm.active_engine;
    }

    const phasesOrder = [
      'PAN_SCAN_TRASH',
      'ALIGN_BODY_TO_CAM',
      'APPROACH_AND_GRAB',
      'PAN_FIND_ZONE',
      'RETURN_AND_DROP'
    ];
    const activeIdx = phasesOrder.indexOf(fsm.phase);
    if (els.fsmStepper) {
      els.fsmStepper.querySelectorAll('.fsm-step').forEach((stepEl, idx) => {
        stepEl.classList.toggle('active', idx === activeIdx);
        stepEl.classList.toggle('done', activeIdx > idx);
      });
    }

    const det = fsm.last_detection;
    if (els.aiDetectionReadout) {
      if (liveSess.status === 'ERROR' && liveSess.last_error) {
        els.aiDetectionReadout.removeAttribute('data-i18n');
        els.aiDetectionReadout.textContent = `[ER2_LIVE ERROR] ${liveSess.last_error}`;
      } else if (liveSess.active && liveSess.last_model_text) {
        els.aiDetectionReadout.removeAttribute('data-i18n');
        els.aiDetectionReadout.textContent = `[ER2_LIVE • ${fsm.phase}] ${liveSess.last_model_text}`;
      } else if (det) {
        els.aiDetectionReadout.removeAttribute('data-i18n');
        const conf = Math.round(Number(det.confidence || 0) * 100);
        const boxStr = Array.isArray(det.box_2d) ? `[${det.box_2d.join(',')}]` : '[]';
        els.aiDetectionReadout.textContent =
          `[${fsm.phase}] found=${det.found} | ${det.target_type} (${conf}%) | box=${boxStr} -> ${det.suggested_action} | ${det.reason || fsm.last_action_note || ''}`;
      } else if (fsm.last_action_note && fsm.phase !== 'IDLE') {
        els.aiDetectionReadout.removeAttribute('data-i18n');
        els.aiDetectionReadout.textContent = `[${fsm.phase}] ${fsm.last_action_note}`;
      }
    }

    if (fsm.last_cloud_sync?.status === "delivered" && state.lastCloudEvent !== fsm.last_cloud_sync.event_id) {
      state.lastCloudEvent=fsm.last_cloud_sync.event_id;
      syncLiveSummaryInitial();
    }
  }

  function renderTelemetry(data) {
    const set = (id,text) => { const el = document.getElementById(id); if (el) el.textContent=text; };
    const r=data?.robot, f=data?.fsm;
    if (!r || !f) {
      for (const id of ['roverLink','frameSource','commandState','lineState','sonarState','sortingState','observedMarker','cloudModel','quotaState','syncQueue']) set(id,'—');
      const estopSummary = getEstopCommandSummary();
      if (estopSummary) set('commandState', estopSummary);
      return;
    }
    const active=r.pending && !['Q','T','H'].includes(r.pending.cmd) ? r.pending : null;
    const command=active || (r.safety_blocked && r.last_fault) || r.last_actuation;
    set('roverLink',[r.mode,r.network,r.esp32_ip,r.mode==='ESP32_HTTP' && !r.connected ? i18n().t('linkOffline') : '',r.safety_blocked ? i18n().t('safetyBlocked') : ''].filter(Boolean).join(' · '));
    const camStateLabel =
      r.mode === 'ESP32_HTTP'
        ? data.camera?.fresh
          ? 'LIVE'
          : i18n().t('linkOffline')
        : data.camera?.using_synthetic
          ? 'SIMULATOR'
          : data.camera?.fresh
            ? 'LIVE'
            : '—';
    set('frameSource', [data.camera?.source, camStateLabel].filter(Boolean).join(' · '));
    const wasCameraFresh = state.cameraFresh;
    state.cameraFresh = Boolean(data.camera?.fresh);
    if (r.mode === 'ESP32_HTTP' && !state.cameraFresh) {
      if (state.videoSource === 'esp32' && els.espStreamImg && els.espStreamImg.getAttribute('src')) {
        clearStreamImg(els.espStreamImg);
      }
      if (state.videoSource === 'backend_ai' && els.aiStreamImg && els.aiStreamImg.getAttribute('src')) {
        clearStreamImg(els.aiStreamImg);
      }
      if (wasCameraFresh && (state.videoSource === 'esp32' || state.videoSource === 'backend_ai')) {
        setToast(i18n().t('cameraLostWarn'), true);
      }
    }
    set('lineState',r.line ? [...r.line].map(bit=>bit==='1'?'●':'○').join(' ') : '—');
    document.getElementById('lineState').setAttribute('aria-label',r.line || '—');
    set('sonarState',r.distance_cm == null ? r.distance_status : r.distance_cm+' cm');
    const estopSummary = getEstopCommandSummary();
    const keepEstopSummary =
      Boolean(estopSummary) &&
      (estopInFlight ||
        (state.estopState === 'unconfirmed' &&
          (r.drive_state === 'UNKNOWN' || r.last_fault?.cmd === 'S' || !r.last_actuation?.ok)) ||
        ((state.estopState === 'ack_hardware' || state.estopState === 'simulator_only') &&
          command?.cmd === 'S' &&
          command?.ok));
    set(
      'commandState',
      keepEstopSummary
        ? estopSummary
        : command
          ? [command.cmd, command.status, command.reply].filter(Boolean).join(' · ')
          : '—'
    );
    set('sortingState',(f.carried_type || '—')+' / '+(f.target_zone_id ?? '—'));
    set('observedMarker',[(f.detected_ids || []).join(', ') || '—', f.last_drop ? f.last_drop.reply+' #'+f.last_drop.marker_id : '—'].join(' / '));
    const backendWorker = (data.worker_url || '').replace(/\/+$/, '');
    const envMismatch = Boolean(backendWorker && state.apiBase && backendWorker !== state.apiBase);
    set(
      'cloudModel',
      [
        f.active_engine,
        data.ai_quota?.provider,
        data.ai_quota?.model,
        data.local_vision?.device,
        envMismatch ? 'ENV MISMATCH' : null
      ]
        .filter(Boolean)
        .join(' · ')
    );
    const q = data.ai_quota;
    if (!q || q.calls_used == null) {
      set('quotaState', '—');
    } else {
      const parts = [
        `${q.calls_used}/${q.max_calls ?? 200}`,
        q.project_rpm_limit != null ? `RPM ${q.project_rpm_used ?? 0}/${q.project_rpm_limit}` : null,
        q.project_rpd_limit != null ? `RPD ${q.project_rpd_used ?? 0}/${q.project_rpd_limit}` : null,
        f.hybrid_er2_effective_interval_sec ? `${f.hybrid_er2_effective_interval_sec}s` : null,
        Number(q.cooldown_remaining_sec || 0) > 0
          ? `Retry ${Math.ceil(q.cooldown_remaining_sec)}s${f.hybrid_auto_recover_pending ? ' → HYBRID' : ''}`
          : Number(q.next_slot_in_sec || 0) > 0
            ? `Slot ${Math.ceil(q.next_slot_in_sec)}s`
            : q.status,
      ].filter(Boolean);
      set('quotaState', parts.join(' · '));
    }
    set('syncQueue',String(data.sync_queue ?? '—'));
  }

  function connectBackendAiWebSocket() {
    if (!isLocalCockpit()) {
      return;
    }

    if (aiWs && (aiWs.readyState === WebSocket.OPEN || aiWs.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      aiWs = new WebSocket(state.aiWsUrl);
      aiWs.onopen = () => {
        setAiOnlineBadge(true);
      };
      aiWs.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          renderTelemetry(data);
          updateFsmUi(data.fsm, data.ai_quota, data.robot, data.local_vision, data.ai_events);
        } catch {}
      };
      aiWs.onclose = () => {
        state.espConnected = false;
        state.cameraFresh = false;
        renderTelemetry(null);
        setAiOnlineBadge(false);
        if (!state.estopState && state.videoSource !== 'mock') {
          updateDriveBadge('UNKNOWN');
        }
        clearTimeout(aiReconnectTimer);
        aiReconnectTimer = setTimeout(connectBackendAiWebSocket, 4000);
      };
      aiWs.onerror = () => {
        try {
          aiWs.close();
        } catch {}
      };
    } catch {
      setAiOnlineBadge(false);
    }
  }

  function classifyEmergencyStopResponse(res, data) {
    if (!res || !res.ok) {
      return {
        kind: 'unconfirmed',
        detail: res ? `HTTP ${res.status}` : '',
        reasonKey: res ? '' : 'estopReasonNetwork',
        mode: state.robotMode || 'UNKNOWN'
      };
    }
    if (!data || typeof data !== 'object') {
      return {
        kind: 'unconfirmed',
        reasonKey: 'estopReasonInvalidReply',
        mode: state.robotMode || 'UNKNOWN'
      };
    }
    const entry = data.entry && typeof data.entry === 'object' ? data.entry : null;
    const robotObj = data.robot && typeof data.robot === 'object' ? data.robot : null;
    const reply = String(entry?.reply ?? data.robot_reply ?? '').trim();
    const rawMode = entry?.mode || data.mode || robotObj?.mode || '';
    const normalizedMode =
      rawMode === 'ESP32_HTTP' || rawMode === 'SIMULATOR' ? rawMode : null;
    const entryOk =
      !entry ||
      (String(entry.cmd || '').toUpperCase() === 'S' &&
        entry.ok === true &&
        entry.status === 'completed');
    const driveConsistent =
      !robotObj || !robotObj.drive_state || robotObj.drive_state === 'S';

    if (data.ok !== true || reply !== 'OK:STOP' || !entryOk || !driveConsistent) {
      return {
        kind: 'unconfirmed',
        reasonKey: reply ? '' : 'estopReasonInvalidReply',
        detail:
          reply ||
          (robotObj?.drive_state && robotObj.drive_state !== 'S'
            ? `drive=${robotObj.drive_state}`
            : ''),
        reply,
        mode: normalizedMode || state.robotMode || 'UNKNOWN'
      };
    }
    if (normalizedMode === 'ESP32_HTTP') {
      return { kind: 'ack_hardware', mode: 'ESP32_HTTP', reply };
    }
    if (normalizedMode === 'SIMULATOR') {
      return { kind: 'simulator_only', mode: 'SIMULATOR', reply };
    }
    return {
      kind: 'unconfirmed',
      reasonKey: 'estopReasonUnknownSource',
      detail: reply,
      reply,
      mode: 'UNKNOWN'
    };
  }

  async function triggerEmergencyStop() {
    cancelPendingUiCommands();
    state.driveCmd = 'S';

    if (!isLocalCockpit()) {
      if (state.videoSource === 'mock') {
        setEstopState('simulator_only', { mockOnly: true, reply: 'MOCK', mode: 'SIMULATOR' });
        appendUartLog('S', 'SIMULATOR', 'SIMULATOR');
      } else {
        setEstopState('unconfirmed', { publicBlocked: true, mode: 'UNKNOWN' });
        appendUartLog('S', i18n().t('estopPublicBlocked'), 'BLOCKED');
      }
      return;
    }

    const attemptId = ++estopAttemptId;
    estopInFlight = true;
    const initialMode = state.robotMode || 'UNKNOWN';
    setEstopState('sending', { attemptId, mode: initialMode });
    appendUartLog('S', 'pending', initialMode);

    const ctrl = new AbortController();
    const timeoutMs = Math.max(100, Number(cfg.ESTOP_TIMEOUT_MS) || 3000);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);

    try {
      const res = await fetch(`${state.aiBase}/api/emergency-stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: 'S' }),
        cache: 'no-store',
        signal: ctrl.signal
      });
      clearTimeout(timer);
      let data = null;
      let parseFailed = false;
      try {
        data = await res.json();
      } catch {
        parseFailed = true;
      }
      if (attemptId !== estopAttemptId) return;
      estopInFlight = false;

      const outcome =
        parseFailed && res.ok
          ? {
              kind: 'unconfirmed',
              reasonKey: 'estopReasonInvalidReply',
              mode: state.robotMode || 'UNKNOWN'
            }
          : classifyEmergencyStopResponse(res, data);

      if (outcome.mode === 'ESP32_HTTP' || outcome.mode === 'SIMULATOR') {
        state.robotMode = outcome.mode;
      }
      if (data && typeof data === 'object') {
        if (data.running === false) {
          state.autoHuntRunning = false;
          if (els.toggleAutoHuntBtn) {
            els.toggleAutoHuntBtn.setAttribute('data-i18n', 'btnAutoHuntOn');
            els.toggleAutoHuntBtn.textContent = i18n().t('btnAutoHuntOn');
            els.toggleAutoHuntBtn.className = 'btn btn-primary';
          }
        }
        if (data.robot && typeof data.robot === 'object') {
          state.espConnected = data.robot.connected === true;
          if (data.robot.mode) state.robotMode = data.robot.mode;
          if (data.robot.last_ts) {
            state.lastBackendUartTs = Math.max(state.lastBackendUartTs, data.robot.last_ts);
          }
        }
      }

      setEstopState(outcome.kind, outcome);
      if (outcome.kind === 'ack_hardware') {
        appendUartLog('S', `${outcome.reply} (ACK)`, 'ESP32_HTTP');
      } else if (outcome.kind === 'simulator_only') {
        appendUartLog('S', `${outcome.reply} (SIMULATOR)`, 'SIMULATOR');
      } else {
        const detail = formatEstopDetail(outcome);
        appendUartLog('S', `UNCONFIRMED${detail ? ': ' + detail : ''}`, outcome.mode || 'UNKNOWN');
      }
    } catch {
      clearTimeout(timer);
      if (attemptId !== estopAttemptId) return;
      estopInFlight = false;
      const outcome = {
        kind: 'unconfirmed',
        reasonKey: timedOut ? 'estopReasonTimeout' : 'estopReasonNetwork',
        mode: state.robotMode || 'UNKNOWN'
      };
      setEstopState('unconfirmed', outcome);
      appendUartLog('S', `UNCONFIRMED: ${formatEstopDetail(outcome)}`, outcome.mode || 'UNKNOWN');
    }
  }

  async function sendRobotCommand(rawCmd) {
    const cmd = String(rawCmd || '').trim().toUpperCase();
    if (!cmd) return;

    if (cmd === 'S') {
      return triggerEmergencyStop();
    }

    if (state.videoSource !== 'mock') {
      if (!isLocalCockpit()) {
        setToast(i18n().t('estopPublicBlocked'), true);
        return appendUartLog(cmd, i18n().t('estopPublicBlocked'), 'BLOCKED');
      }
      if (!state.aiOnline) return appendUartLog(cmd, 'Backend offline', state.robotMode || 'UNKNOWN');
      if (sliderTimer !== null) {
        clearTimeout(sliderTimer);
        sliderTimer = null;
      }
      const reqEpoch = commandEpoch;
      const ctrl = new AbortController();
      activeMotionCtrls.add(ctrl);
      appendUartLog(cmd, 'pending', state.robotMode || 'UNKNOWN');
      try {
        const res = await fetch(`${state.aiBase}/api/cmd`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cmd }),
          signal: ctrl.signal
        });
        const data = await res.json().catch(() => ({}));
        if (reqEpoch !== commandEpoch) return;
        if (!res.ok) {
          appendUartLog(cmd, data.detail || `HTTP ${res.status}`, state.robotMode || 'UNKNOWN');
          return;
        }
        appendUartLog(
          cmd,
          data.entry?.reply || data.robot_reply || 'failed',
          data.entry?.mode || data.robot?.mode || state.robotMode || 'UNKNOWN'
        );
        if (data.ok && data.robot) {
          if (state.estopState && state.estopState !== 'unconfirmed') clearEstopState();
          updateFsmUi(null, null, data.robot, null, []);
        }
      } catch {
        if (reqEpoch !== commandEpoch) return;
        appendUartLog(cmd, 'failed', state.robotMode || 'UNKNOWN');
      } finally {
        activeMotionCtrls.delete(ctrl);
      }
      return;
    }

    if (['F', 'B', 'L', 'R'].includes(cmd)) {
      state.driveCmd = cmd;
      if (state.estopState === 'simulator_only') clearEstopState();
      updateDriveBadge(cmd);
    } else if (cmd === 'G') {
      state.clawClosed = true;
      if (state.estopState === 'simulator_only') clearEstopState();
      updateDriveBadge('G');
    } else if (cmd === 'D') {
      state.clawClosed = false;
      if (state.estopState === 'simulator_only') clearEstopState();
      updateDriveBadge('D');
    } else if (cmd === 'C0') {
      setCamAngleUI(20, false);
    } else if (cmd === 'C1') {
      setCamAngleUI(90, false);
    } else if (cmd === 'C2') {
      setCamAngleUI(160, false);
    } else if (cmd.startsWith('P')) {
      const deg = Math.max(10, Math.min(170, parseInt(cmd.slice(1), 10) || 90));
      setCamAngleUI(deg, false);
    } else if (cmd === 'Q') {
      state.sonarCm = Math.max(12, Math.min(85, Math.round(18 + Math.random() * 40)));
      els.hudSonarVal.textContent = `${state.sonarCm} cm`;
    }

    appendUartLog(cmd, 'SIMULATOR', 'SIMULATOR');
  }

  function setCamAngleUI(deg, emitCommand = true) {
    const clamped = Math.max(10, Math.min(170, Math.round(Number(deg) || 90)));
    state.camAngle = clamped;
    els.camAngleSlider.value = String(clamped);
    els.camAngleText.textContent = `P${clamped}°`;
    els.hudAngleVal.textContent = `${clamped}°`;

    document.querySelectorAll('[data-cam-preset]').forEach((btn) => {
      const presetDeg = Number(btn.getAttribute('data-angle'));
      btn.classList.toggle('btn-primary', presetDeg === clamped);
    });

    if (emitCommand) {
      if (sliderTimer !== null) clearTimeout(sliderTimer);
      const scheduledEpoch = commandEpoch;
      sliderTimer = setTimeout(() => {
        sliderTimer = null;
        if (scheduledEpoch !== commandEpoch) return;
        sendRobotCommand(`P${clamped}`);
      }, 90);
    }
  }

  // Chuyển đổi 4 nguồn hình: Mock Canvas / Webcam / ESP32-CAM / Backend AI (:8000)
  async function switchVideoSource(source) {
    if ((source === 'esp32' || source === 'backend_ai') && !isLocalCockpit()) {
      setToast(i18n().t('cameraPublicBlocked'), true);
      return;
    }

    if (source !== 'webcam' && state.webcamStream) {
      state.webcamStream.getTracks().forEach((tr) => tr.stop());
      state.webcamStream = null;
    }

    if (source !== 'esp32') {
      clearStreamImg(els.espStreamImg);
    }

    if (source !== 'backend_ai') {
      clearStreamImg(els.aiStreamImg);
    }

    if (source === 'webcam') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false
        });
        state.webcamStream = stream;
        els.webcamVideo.srcObject = stream;
        state.videoSource = 'webcam';
      } catch {
        setToast(i18n().t('msgWebcamErr'), true);
        source = 'mock';
        state.videoSource = 'mock';
      }
    } else if (source === 'esp32') {
      if (!state.espConnected || !state.cameraFresh) {
        clearStreamImg(els.espStreamImg);
        setToast(i18n().t('cameraOfflineWarn'), true);
        return;
      }
      clearStreamImg(els.espStreamImg);
      els.espStreamImg.src = `${state.aiBase}/api/camera/raw?t=${Date.now()}`;
      state.videoSource = 'esp32';
    } else if (source === 'backend_ai') {
      clearStreamImg(els.aiStreamImg);
      els.aiStreamImg.src = `${state.aiBase}/video_feed?t=${Date.now()}`;
      state.videoSource = 'backend_ai';
      connectBackendAiWebSocket();
    } else {
      state.videoSource = 'mock';
    }

    els.mockCanvas.hidden = state.videoSource !== 'mock';
    els.webcamVideo.hidden = state.videoSource !== 'webcam';
    els.espStreamImg.hidden = state.videoSource !== 'esp32';
    if (els.aiStreamImg) els.aiStreamImg.hidden = state.videoSource !== 'backend_ai';
    if (els.hudOverlay) els.hudOverlay.hidden = state.videoSource === 'backend_ai';
    if (els.aiVisionTerminalWrap) {
      els.aiVisionTerminalWrap.hidden = state.videoSource !== 'backend_ai';
      if (state.videoSource === 'backend_ai' && els.aiVisionTerminalBox && els.aiVisionTerminalBox.children.length === 0) {
        els.aiVisionTerminalBox.innerHTML = `<div class="vision-term-empty">${escapeTermHtml(i18n().t('visionTermWaiting'))}</div>`;
      }
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-source') === state.videoSource);
    });

    const modeKey =
      state.videoSource === 'webcam'
        ? 'hudModeWebcam'
        : state.videoSource === 'esp32'
          ? 'hudModeEsp32'
          : state.videoSource === 'backend_ai'
            ? 'hudModeBackendAi'
            : 'hudModeMock';
    els.hudModeBadge.setAttribute('data-i18n', modeKey);
    els.hudModeBadge.textContent = i18n().t(modeKey);
  }

  async function sendAiPrompt() {
    const prompt = (els.aiPromptInput.value || '').trim();
    try {
      const res = await fetch(`${state.aiBase}/api/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.detail || 'Backend AI error');
      setToast(`AI Prompt: "${data.prompt || 'Default'}"`);
    } catch {
      setToast('Backend AI (:8000) chưa chạy — hãy mở start_ai.bat!', true);
    }
  }

  async function toggleAmbientBoxes() {
    const nextVal = !state.showAmbientBoxes;
    try {
      const res = await fetch(`${state.aiBase}/api/vision-options`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ show_ambient_boxes: nextVal })
      });
      const data = await res.json();
      if (data.local_vision) {
        updateDualStreamBadges(data.local_vision, null);
      }
    } catch {
      setToast('Backend AI (:8000) chưa kết nối.', true);
    }
  }

  async function changeAiEngine() {
    const engine = els.aiEngineSelect.value;
    try {
      const res = await fetch(`${state.aiBase}/api/engine`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine })
      });
      const data = await res.json();
      updateDualStreamBadges(data.local_vision, data.ai_quota);
      if (data.notice) {
        setToast(data.notice, !data.ok);
      }
      if (data.active_engine) {
        els.aiEngineSelect.value = data.active_engine;
      }
    } catch {
      setToast('Backend AI (:8000) chưa kết nối.', true);
    }
  }

  async function testSingleFrameAi() {
    els.testSingleFrameBtn.disabled = true;
    try {
      const engine = els.aiEngineSelect.value;
      const prompt = (els.aiPromptInput.value || '').trim();
      const res = await fetch(`${state.aiBase}/api/test-single-frame`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine, prompt: prompt || undefined })
      });
      const data = await res.json();
      if (data.live_notice) {
        setToast(data.live_notice, true);
      }
      if (data.detection && els.aiDetectionReadout) {
        const d = data.detection;
        const conf = Math.round(Number(d.confidence || 0) * 100);
        els.aiDetectionReadout.removeAttribute('data-i18n');
        els.aiDetectionReadout.textContent =
          `[${data.engine_used}] found=${d.found} | ${d.target_type} (${conf}%) | box=[${(d.box_2d || []).join(',')}] -> ${d.suggested_action} | ${d.reason || ''}`;
      }
      if (data.preview_base64 && els.capturePreviewBox) {
        els.capturePreviewBox.innerHTML = `
          <img src="${data.preview_base64}" alt="AI Test Preview" class="capture-thumb" />
          <div class="capture-meta">
            <strong>${data.engine_used}</strong>
            <span>Found: ${data.detection ? data.detection.target_type : 'none'}</span>
            <span>Action: ${data.detection ? data.detection.suggested_action : '-'}</span>
          </div>
        `;
      }
      updateDualStreamBadges(data.local_vision, data.ai_quota);
      if (!data.live_notice) {
        setToast(
          data.ok
            ? `AI (${data.engine_used}) -> ${data.detection.target_type} (${data.detection.suggested_action})`
            : data.detection.reason || 'Lỗi gọi AI',
          !data.ok
        );
      }
    } catch {
      setToast('Không gọi được Backend AI (:8000) — hãy chạy start_ai.bat!', true);
    } finally {
      els.testSingleFrameBtn.disabled = false;
    }
  }

  async function toggleLiveSession() {
    if (!els.toggleLiveSessionBtn) return;
    els.toggleLiveSessionBtn.disabled = true;
    try {
      const stopNow = Boolean(state.liveSessionActive);
      const endpoint = stopNow ? '/api/live-session/stop' : '/api/live-session/start';
      const prompt = (els.aiPromptInput.value || '').trim();
      const res = await fetch(`${state.aiBase}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enable: !stopNow,
          engine: 'ER2_LIVE',
          prompt: prompt || undefined,
          session_id: state.sessionId || undefined
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.detail || 'Live Session error');
      if (!stopNow && state.videoSource === 'mock') {
        switchVideoSource('backend_ai');
      }
      updateFsmUi(data.fsm, null, null);
      setToast(stopNow ? 'Đã đóng Gemini Live Session.' : 'Đã mở Gemini ER2 Live Session!');
    } catch (err) {
      setToast(err.message || 'Không kết nối được Backend AI (:8000) — hãy bật start_ai.bat!', true);
    } finally {
      els.toggleLiveSessionBtn.disabled = false;
    }
  }

  async function toggleAutoHunt() {
    if (!isLocalCockpit()) {
      setToast(i18n().t('estopPublicBlocked'), true);
      return;
    }
    els.toggleAutoHuntBtn.disabled = true;
    const reqEpoch = commandEpoch;
    const ctrl = new AbortController();
    activeMotionCtrls.add(ctrl);
    try {
      const nextEnable = !state.autoHuntRunning;
      if (nextEnable && state.robotMode === 'ESP32_HTTP' && !['backend_ai', 'esp32'].includes(state.videoSource)) {
        return setToast(i18n().t('needRoverView'), true);
      }
      const engine = els.aiEngineSelect.value;
      const prompt = (els.aiPromptInput.value || '').trim();
      const res = await fetch(`${state.aiBase}/api/auto-hunt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enable: nextEnable,
          engine,
          prompt: prompt || undefined,
          session_id: state.sessionId || undefined
        }),
        signal: ctrl.signal
      });
      const data = await res.json();
      if (reqEpoch !== commandEpoch) return;
      if (!res.ok || !data.ok) throw new Error(data.detail || 'Auto-hunt error');
      if (nextEnable && state.estopState && state.estopState !== 'unconfirmed') clearEstopState();
      if (nextEnable && state.videoSource === 'mock') {
        switchVideoSource('backend_ai');
      }
      updateFsmUi(data.fsm, null, null);
      if (data.engine_notice) {
        setToast(data.engine_notice, true);
      } else {
        setToast(nextEnable ? 'Đã bật Tự hành 5 pha!' : 'Đã dừng Tự hành 5 pha.');
      }
    } catch {
      if (reqEpoch !== commandEpoch) return;
      setToast('Không kết nối được Backend AI (:8000) — hãy bật start_ai.bat!', true);
    } finally {
      activeMotionCtrls.delete(ctrl);
      els.toggleAutoHuntBtn.disabled = false;
    }
  }

  // Hoạt ảnh Canvas Mô phỏng Sân Thi Đấu STEM 60fps
  function startMockSimulation() {
    const ctx = els.mockCanvas.getContext('2d');
    const W = els.mockCanvas.width;
    const H = els.mockCanvas.height;

    function drawFrame() {
      state.simTick += 1;
      if (state.driveCmd === 'F') {
        state.worldOffsetZ = (state.worldOffsetZ + 3.2) % 48;
        state.sonarCm = Math.max(11, state.sonarCm - 0.08);
      } else if (state.driveCmd === 'B') {
        state.worldOffsetZ = (state.worldOffsetZ - 3.2 + 48) % 48;
        state.sonarCm = Math.min(85, state.sonarCm + 0.08);
      } else if (state.driveCmd === 'L') {
        state.worldYaw -= 2.2;
      } else if (state.driveCmd === 'R') {
        state.worldYaw += 2.2;
      }

      if (state.simTick % 12 === 0 && state.videoSource === 'mock') {
        els.hudSonarVal.textContent = `${Math.round(state.sonarCm)} cm`;
      }

      const skyGrad = ctx.createLinearGradient(0, 0, 0, H * 0.44);
      skyGrad.addColorStop(0, '#041a20');
      skyGrad.addColorStop(1, '#082f38');
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, W, H * 0.44);

      const floorGrad = ctx.createLinearGradient(0, H * 0.44, 0, H);
      floorGrad.addColorStop(0, '#052229');
      floorGrad.addColorStop(1, '#020f13');
      ctx.fillStyle = floorGrad;
      ctx.fillRect(0, H * 0.44, W, H * 0.56);

      const panShift = (90 - state.camAngle) * 2.4 - (state.worldYaw % 360) * 1.4;
      const horizonY = H * 0.44;

      ctx.strokeStyle = 'rgba(45, 212, 191, 0.22)';
      ctx.lineWidth = 1;
      for (let i = -8; i <= 8; i++) {
        const topX = W / 2 + i * 26 + (panShift % 52);
        const botX = W / 2 + i * 95 + (panShift % 190) * 1.8;
        ctx.beginPath();
        ctx.moveTo(topX, horizonY);
        ctx.lineTo(botX, H);
        ctx.stroke();
      }
      for (let r = 0; r < 7; r++) {
        const norm = ((r * 48 + state.worldOffsetZ) % 336) / 336;
        const y = horizonY + Math.pow(norm, 1.55) * (H - horizonY);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(W, y);
        ctx.stroke();
      }

      const binX = W * 0.76 + panShift * 0.45;
      const binY = horizonY + 26;
      ctx.fillStyle = '#064e3b';
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 2;
      ctx.fillRect(binX - 30, binY - 38, 60, 56);
      ctx.strokeRect(binX - 30, binY - 38, 60, 56);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(binX - 14, binY - 24, 28, 28);
      ctx.fillStyle = '#000000';
      ctx.fillRect(binX - 10, binY - 20, 8, 8);
      ctx.fillRect(binX + 2, binY - 12, 8, 12);
      ctx.fillRect(binX - 10, binY - 6, 8, 6);
      ctx.fillStyle = '#6ee7b7';
      ctx.font = 'bold 10px Consolas, monospace';
      ctx.fillText('ArUco ID:0', binX - 28, binY - 43);

      const sway = Math.sin(state.simTick * 0.03) * 28;
      const targetX = W * 0.5 + sway + panShift * 0.65;
      const targetY = H * 0.66 + Math.cos(state.simTick * 0.025) * 8;

      ctx.save();
      ctx.translate(targetX, targetY);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.35)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(-18, -36, 36, 68, 9);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.65)';
      ctx.fillRect(-17, -10, 34, 18);
      ctx.fillStyle = '#0284c7';
      ctx.fillRect(-8, -46, 16, 10);

      const inCorridor = targetX >= W * 0.35 && targetX <= W * 0.65;
      ctx.strokeStyle = inCorridor ? '#34d399' : '#f59e0b';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(-28, -54, 56, 94);
      ctx.setLineDash([]);
      ctx.fillStyle = inCorridor ? '#10b981' : '#d97706';
      ctx.fillRect(-28, -72, 112, 17);
      ctx.fillStyle = '#021318';
      ctx.font = 'bold 11px Consolas, monospace';
      ctx.fillText('PET Bottle 97%', -24, -60);
      ctx.restore();

      const jawGap = state.clawClosed ? 22 : 66;
      ctx.strokeStyle = state.clawClosed ? '#34d399' : '#2dd4bf';
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(W * 0.5 - 88, H + 4);
      ctx.quadraticCurveTo(W * 0.5 - jawGap - 22, H - 52, W * 0.5 - jawGap, H - 78);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(W * 0.5 + 88, H + 4);
      ctx.quadraticCurveTo(W * 0.5 + jawGap + 22, H - 52, W * 0.5 + jawGap, H - 78);
      ctx.stroke();

      ctx.fillStyle = 'rgba(2, 12, 16, 0.76)';
      ctx.fillRect(8, H - 28, 224, 20);
      ctx.fillStyle = '#99f6e4';
      ctx.font = '11px Consolas, monospace';
      ctx.fillText(
        `ECOROVER SIM | CMD:${state.driveCmd} | ${new Date().toLocaleTimeString('vi-VN')}`,
        14,
        H - 14
      );

      requestAnimationFrame(drawFrame);
    }

    requestAnimationFrame(drawFrame);
  }

  async function getWriteHeadersOrWarn() {
    const authApi = window.ECOROVER_AUTH;
    const hasGoogleJwt =
      authApi &&
      authApi.hasRole('operator') &&
      (await authApi.getIdToken(false));

    if (!hasGoogleJwt) {
      setToast(i18n().t('msgNeedSecret'), true);

      return null;
    }

    const headers = { 'Content-Type': 'application/json' };

    if (hasGoogleJwt) headers.Authorization = `Bearer ${hasGoogleJwt}`;
    return headers;
  }

  function updateGoogleAuthBanner() {
    const banner = document.getElementById('cockpitGoogleAuthBanner');
    const roleText = document.getElementById('cockpitAuthRoleText');
    const authApi = window.ECOROVER_AUTH;
    if (!banner || !roleText || !authApi) return;
    const u = authApi.getUser();
    if (u && authApi.hasRole('operator')) {
      banner.hidden = false;
      roleText.textContent = `${i18n().t('cockpitAuthAuto')}: ${u.display_name || u.email}`;
    } else {
      banner.hidden = true;
    }
  }

  function renderSessionBadge() {
    if (!state.sessionId) {
      els.activeSessionBadge.setAttribute('data-i18n', 'activeSessionNone');
      els.activeSessionBadge.textContent = i18n().t('activeSessionNone');
    } else {
      els.activeSessionBadge.removeAttribute('data-i18n');
      els.activeSessionBadge.textContent = `${state.sessionTitle || 'Session'} (${state.sessionId})`;
    }
  }

  function renderStats() {
    els.statItemsVal.textContent = String(state.stats.items);
    els.statPlasticVal.textContent = String(state.stats.plastic);
    els.statCo2Val.textContent = String(state.stats.co2);
  }

  async function createNewSession() {
    const headers = await getWriteHeadersOrWarn();
    if (!headers) return;

    els.newSessionBtn.disabled = true;
    try {
      const title = (els.sessionTitleInput.value || '').trim();
      const res = await fetch(`${state.apiBase}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: title || undefined,
          mode: state.videoSource
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      state.sessionId = data.session.session_id;
      state.sessionTitle = data.session.title;
      state.stats = { items: 0, plastic: 0, co2: 0 };
      renderSessionBadge();
      renderStats();
      setToast(`${i18n().t('msgSessionCreated')} ${data.session.title}`);
    } catch (err) {
      setToast(err.message, true);
    } finally {
      els.newSessionBtn.disabled = false;
    }
  }

  async function resetDemoData() {
    const headers = await getWriteHeadersOrWarn();
    if (!headers) return;
    if (!window.confirm(i18n().t('confirmReset'))) return;

    els.resetDemoBtn.disabled = true;
    try {
      const res = await fetch(`${state.apiBase}/api/reset-demo`, {
        method: 'POST',
        headers
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      state.sessionId = null;
      state.sessionTitle = null;
      state.stats = { items: 0, plastic: 0, co2: 0 };
      renderSessionBadge();
      renderStats();
      setToast(i18n().t('msgResetDone'));
    } catch (err) {
      setToast(err.message, true);
    } finally {
      els.resetDemoBtn.disabled = false;
    }
  }

  function bindEvents() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchVideoSource(btn.getAttribute('data-source'));
      });
    });

    els.connectEspBtn.addEventListener('click', async () => {
      if (!isLocalCockpit()) {
        setToast(i18n().t('estopPublicBlocked'), true);
        return;
      }
      const reqEpoch = commandEpoch;
      const ctrl = new AbortController();
      activeMotionCtrls.add(ctrl);
      try {
        const res = await fetch(state.aiBase + '/api/robot/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ esp32_ip: els.espIpInput.value || null }),
          signal: ctrl.signal
        });
        const data = await res.json();
        if (reqEpoch !== commandEpoch) return;
        if (!res.ok || !data.ok) throw Error(data.detail || 'Connection failed');
        state.espIp = data.robot.esp32_ip;
        state.espConnected = data.robot.connected === true;
        if (data.robot.mode) state.robotMode = data.robot.mode;
        if (state.espConnected) {
          state.cameraFresh = true;
          clearEstopState();
          switchVideoSource('esp32');
        }
      } catch (err) {
        if (reqEpoch !== commandEpoch) return;
        state.espConnected = false;
        state.cameraFresh = false;
        if (state.videoSource === 'esp32') clearStreamImg(els.espStreamImg);
        setToast(err.message, true);
      } finally {
        activeMotionCtrls.delete(ctrl);
      }
    });

    document.querySelectorAll('.key-btn[data-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        btn.classList.add('active-press');
        setTimeout(() => btn.classList.remove('active-press'), 150);
        sendRobotCommand(btn.getAttribute('data-cmd'));
      });
    });

    document.querySelectorAll('[data-cam-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.getAttribute('data-cam-preset');
        sendRobotCommand(preset);
      });
    });

    els.camAngleSlider.addEventListener('input', (e) => {
      setCamAngleUI(e.target.value, true);
    });

    if (els.sendAiPromptBtn) {
      els.sendAiPromptBtn.addEventListener('click', sendAiPrompt);
    }
    if (els.aiPromptInput) {
      els.aiPromptInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendAiPrompt();
        }
      });
    }
    if (els.aiEngineSelect) {
      els.aiEngineSelect.addEventListener('change', changeAiEngine);
    }
    if (els.toggleAmbientBtn) {
      els.toggleAmbientBtn.addEventListener('click', toggleAmbientBoxes);
    }
    if (els.testSingleFrameBtn) {
      els.testSingleFrameBtn.addEventListener('click', testSingleFrameAi);
    }
    if (els.toggleLiveSessionBtn) {
      els.toggleLiveSessionBtn.addEventListener('click', toggleLiveSession);
    }
    if (els.toggleAutoHuntBtn) {
      els.toggleAutoHuntBtn.addEventListener('click', toggleAutoHunt);
    }

    window.addEventListener('keydown', (e) => {
      if (isTextEntryTarget(e.target)) {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      if (e.code === 'Space' && e.repeat) {
        e.preventDefault();
        const nowMs = Date.now();
        if (estopInFlight || nowMs - lastSpaceRepeatTs < 250) return;
        lastSpaceRepeatTs = nowMs;
      } else if (e.repeat) {
        return;
      }

      const codeMap = {
        KeyW: 'F',
        KeyS: 'B',
        KeyA: 'L',
        KeyD: 'R',
        Space: 'S',
        KeyG: 'G',
        KeyE: 'D',
        KeyQ: 'Q',
        Digit1: 'C0',
        Numpad1: 'C0',
        Digit2: 'C1',
        Numpad2: 'C1',
        Digit3: 'C2',
        Numpad3: 'C2'
      };

      const cmd = codeMap[e.code];
      if (!cmd) return;
      e.preventDefault();

      const btn = document.querySelector(`.key-btn[data-key="${e.code}"]`);
      if (btn) {
        btn.classList.add('active-press');
        setTimeout(() => btn.classList.remove('active-press'), 160);
      }
      sendRobotCommand(cmd);
    });

    els.clearUartBtn.addEventListener('click', () => {
      els.uartLogBox.innerHTML = '';
    });

    if (els.clearAiTermBtn) {
      els.clearAiTermBtn.addEventListener('click', () => {
        if (els.aiVisionTerminalBox) els.aiVisionTerminalBox.innerHTML = '';
        state.lastAiEventId = 0;
        fetch(`${state.aiBase}/api/ai-events/clear`, { method: 'POST' }).catch(() => {});
      });
    }

    els.newSessionBtn.addEventListener('click', createNewSession);

    els.resetDemoBtn.addEventListener('click', resetDemoData);

    window.addEventListener('ecorover:langchange', () => {
      renderSessionBadge();
      renderEstopStatus();
      updateDriveBadge(state.lastDriveBadgeCmd || state.driveCmd);
      const summary = getEstopCommandSummary();
      const cmdEl = document.getElementById('commandState');
      if (
        summary &&
        cmdEl &&
        (state.estopState === 'sending' || state.estopState === 'unconfirmed' || !state.aiOnline)
      ) {
        cmdEl.textContent = summary;
      }
      updateGoogleAuthBanner();
      setAiOnlineBadge(state.aiOnline);
    });

    window.addEventListener('ecorover:authchange', updateGoogleAuthBanner);
    window.addEventListener('pagehide', releaseActiveMedia);
    window.addEventListener('beforeunload', releaseActiveMedia);
    if (els.espStreamImg) {
      els.espStreamImg.addEventListener('error', () => {
        if (state.videoSource === 'esp32' && els.espStreamImg.getAttribute('src')) {
          clearStreamImg(els.espStreamImg);
          setToast(i18n().t('cameraOfflineWarn'), true);
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    cacheElements();
    try {
      localStorage.removeItem('ecorover_secret');
    } catch {}
    bindEvents();
    updateGoogleAuthBanner();
    startMockSimulation();
    appendUartLog('—', 'SIMULATOR');
    resolveApiEndpoint();
    connectBackendAiWebSocket();
    setInterval(() => {
      const nowSec = Date.now() / 1000;
      if (state.er2CooldownUntil > nowSec || state.er2NextSlotUntil > nowSec) {
        renderEr2CooldownBadge(state.lastQuota, state.lastFsm);
      }
    }, 1000);
  });
})();
