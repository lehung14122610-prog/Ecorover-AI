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
    lastBackendUartTs: 0,
    lastAiEventId: 0,
    videoSource: 'mock', // 'mock' | 'webcam' | 'esp32' | 'backend_ai'
    espIp: '192.168.4.1',
    espConnected: false,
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
      secretInput: document.getElementById('secretInput'),
      toggleSecretBtn: document.getElementById('toggleSecretBtn'),
      sessionTitleInput: document.getElementById('sessionTitleInput'),
      newSessionBtn: document.getElementById('newSessionBtn'),
      activeSessionBadge: document.getElementById('activeSessionBadge'),
      statItemsVal: document.getElementById('statItemsVal'),
      statPlasticVal: document.getElementById('statPlasticVal'),
      statCo2Val: document.getElementById('statCo2Val'),
      wasteTypeSelect: document.getElementById('wasteTypeSelect'),
      captureLogBtn: document.getElementById('captureLogBtn'),
      capturePreviewBox: document.getElementById('capturePreviewBox'),
      cloudToast: document.getElementById('cloudToast'),
      resetDemoBtn: document.getElementById('resetDemoBtn')
    };
  }

  async function resolveApiEndpoint() {
    const isLocalHost =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    const candidates = isLocalHost
      ? [cfg.LOCAL_WORKER_URL || 'http://localhost:8787', cfg.WORKER_URL].filter(Boolean)
      : [cfg.WORKER_URL, cfg.LOCAL_WORKER_URL].filter(Boolean);

    for (const base of candidates) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        const res = await fetch(`${base.replace(/\/+$/, '')}/api/health`, { signal: ctrl.signal });
        clearTimeout(timer);
        if (res.ok) {
          state.apiBase = base.replace(/\/+$/, '');
          els.apiStatusPill.className = 'status-pill';
          const isLocal = state.apiBase.includes('localhost') || state.apiBase.includes('127.0.0.1');
          els.apiStatusText.removeAttribute('data-i18n');
          els.apiStatusText.textContent = isLocal
            ? i18n().t('apiOnlineLocal')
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

  function appendUartLog(cmd, note = '') {
    if (!els.uartLogBox) return;
    const now = new Date();
    const ts =
      now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0');
    const line = document.createElement('div');
    line.className = 'uart-line';
    const modeTag =
      state.videoSource === 'backend_ai'
        ? 'AI:8000'
        : state.videoSource === 'esp32' && state.espConnected
          ? 'ESP32'
          : 'SIM';
    line.innerHTML = `<span class="uart-time">${ts}</span><span class="uart-cmd">TX &rarr; ${cmd}\\n</span><span class="uart-meta">[${modeTag}${note ? ' • ' + note : ''}]</span>`;
    els.uartLogBox.prepend(line);
    while (els.uartLogBox.children.length > 80) {
      els.uartLogBox.removeChild(els.uartLogBox.lastChild);
    }
  }

  function updateDriveBadge(cmd) {
    const map = {
      S: 'stateIdle',
      F: 'stateFwd',
      B: 'stateBack',
      L: 'stateLeft',
      R: 'stateRight',
      G: 'stateGrip',
      D: 'stateDrop'
    };
    const key = map[cmd] || 'stateIdle';
    els.driveStateBadge.setAttribute('data-i18n', key);
    els.driveStateBadge.textContent = i18n().t(key);
    els.driveStateBadge.className =
      cmd === 'S' ? 'drive-state-badge stopped' : 'drive-state-badge';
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
      if (els.aiQuotaBadge) {
        els.aiQuotaBadge.textContent = `${quota.calls_used || 0}/${quota.max_calls || 40}`;
      }
      if (typeof quota.er2_cooldown_until === 'number') {
        state.er2CooldownUntil = quota.er2_cooldown_until;
      }
      renderEr2CooldownBadge(quota.calls_used || 0, quota.max_calls || 40);
    }
  }

  function renderEr2CooldownBadge(callsUsed, maxCalls) {
    if (!els.er2StreamPill) return;
    const rem = Math.max(0, Math.ceil(state.er2CooldownUntil - Date.now() / 1000));
    if (rem > 0) {
      els.er2StreamPill.className = 'stream-badge stream-er2 cooldown';
      els.er2StreamPill.textContent = `🟠 ${i18n().t('er2StreamCooldown')}: ${rem}s (429)`;
    } else {
      els.er2StreamPill.className = 'stream-badge stream-er2';
      const usedTxt = callsUsed !== undefined ? ` (${callsUsed}/${maxCalls || 40})` : '';
      els.er2StreamPill.textContent = `🔵 ${i18n().t('er2StreamReady')}${usedTxt}`;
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
      let er2Status = 'ER-2 sẵn sàng';
      if (quota && Number(quota.er2_429_cooldown_sec || 0) > 0) {
        er2Status = `ER-2 429 (${Math.ceil(quota.er2_429_cooldown_sec)}s)`;
      } else if (fsm && fsm.hybrid_er2_in_flight) {
        er2Status = 'ER-2 ĐANG GỌI...';
      } else if (fsm && fsm.active_engine === 'HYBRID') {
        const nextSec = Math.ceil(Number(fsm.hybrid_er2_next_in_sec || 0));
        er2Status = nextSec > 0 ? `ER-2 sau ${nextSec}s` : `ER-2 chu kỳ ${Math.round(fsm.hybrid_er2_interval_sec || 10)}s`;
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
    updateDualStreamBadges(localVision, quota);
    renderAiVisionTerminal(aiEvents, fsm, localVision, quota);

    if (robot) {
      if (typeof robot.cam_angle === 'number' && state.videoSource === 'backend_ai') {
        setCamAngleUI(robot.cam_angle, false);
      }
      if (typeof robot.distance_cm === 'number' && state.videoSource === 'backend_ai') {
        els.hudSonarVal.textContent = `${Math.round(robot.distance_cm)} cm`;
      }
      if (robot.last_ts && robot.last_ts > state.lastBackendUartTs) {
        state.lastBackendUartTs = robot.last_ts;
        appendUartLog(robot.last_cmd || 'S', robot.last_reply || '');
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

    if (els.toggleLiveSessionBtn) {
      const liveBtnKey = state.liveSessionActive ? 'btnLiveSessionOff' : 'btnLiveSessionOn';
      els.toggleLiveSessionBtn.setAttribute('data-i18n', liveBtnKey);
      els.toggleLiveSessionBtn.textContent = i18n().t(liveBtnKey);
      els.toggleLiveSessionBtn.className = state.liveSessionActive
        ? 'btn btn-danger-outline'
        : 'btn btn-violet';
    }

    if (els.liveSessionStatusPill && els.liveSessionStatsText) {
      const streaming = Boolean(liveSess.active && liveSess.status === 'STREAMING');
      const isErr = liveSess.status === 'ERROR';
      els.liveSessionStatusPill.className = streaming
        ? 'ai-live-pill streaming'
        : isErr
          ? 'ai-live-pill error'
          : 'ai-live-pill';
      if (liveSess.status && liveSess.status !== 'IDLE') {
        els.liveSessionStatusPill.removeAttribute('data-i18n');
        els.liveSessionStatusPill.textContent = `LIVE: ${liveSess.status}`;
      } else {
        els.liveSessionStatusPill.setAttribute('data-i18n', 'liveSessionIdle');
        els.liveSessionStatusPill.textContent = i18n().t('liveSessionIdle');
      }
      els.liveSessionStatsText.textContent =
        `${liveSess.frames_sent || 0} frames • ${liveSess.tool_calls_count || 0} tools`;
    }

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

    if (fsm.last_cloud_sync && fsm.last_cloud_sync.ok) {
      syncLiveSummaryInitial();
    }
  }

  function connectBackendAiWebSocket() {
    const isLocalHost =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!isLocalHost && state.aiWsUrl.includes('127.0.0.1')) {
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
          updateFsmUi(data.fsm, data.ai_quota, data.robot, data.local_vision, data.ai_events);
        } catch {}
      };
      aiWs.onclose = () => {
        setAiOnlineBadge(false);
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

  async function sendRobotCommand(rawCmd) {
    const cmd = String(rawCmd || '').trim();
    if (!cmd) return;

    if (cmd === 'S' && state.aiOnline) {
      fetch(`${state.aiBase}/api/emergency-stop`, { method: 'POST' }).catch(() => {});
    }

    if (['F', 'B', 'L', 'R', 'S'].includes(cmd)) {
      state.driveCmd = cmd;
      updateDriveBadge(cmd);
    } else if (cmd === 'G') {
      state.clawClosed = true;
      updateDriveBadge('G');
    } else if (cmd === 'D') {
      state.clawClosed = false;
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

    if (state.aiOnline && cmd !== 'S') {
      try {
        const res = await fetch(`${state.aiBase}/api/cmd`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cmd })
        });
        if (res.ok) {
          const data = await res.json();
          if (data.entry && data.entry.timestamp) {
            state.lastBackendUartTs = data.entry.timestamp;
          }
          appendUartLog(cmd, data.entry ? data.entry.reply : 'AI_OK');
          return;
        }
      } catch {}
    }

    let transportNote = '';
    if (state.videoSource === 'esp32' || state.espConnected) {
      const ip = (els.espIpInput.value || state.espIp).trim();
      if (ip) {
        try {
          const ctrl = new AbortController();
          const tId = setTimeout(() => ctrl.abort(), 1200);
          await fetch(`http://${ip}/cmd?c=${encodeURIComponent(cmd)}`, {
            method: 'GET',
            mode: 'no-cors',
            signal: ctrl.signal
          });
          clearTimeout(tId);
          transportNote = `HTTP ${ip}`;
        } catch {
          transportNote = 'ESP32 timeout';
        }
      }
    }

    appendUartLog(cmd, transportNote);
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
      clearTimeout(sliderTimer);
      sliderTimer = setTimeout(() => {
        sendRobotCommand(`P${clamped}`);
      }, 90);
    }
  }

  // Chuyển đổi 4 nguồn hình: Mock Canvas / Webcam / ESP32-CAM / Backend AI (:8000)
  async function switchVideoSource(source) {
    if (source !== 'webcam' && state.webcamStream) {
      state.webcamStream.getTracks().forEach((tr) => tr.stop());
      state.webcamStream = null;
    }

    if (source !== 'backend_ai' && els.aiStreamImg) {
      els.aiStreamImg.removeAttribute('src');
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
      const ip = (els.espIpInput.value || '192.168.4.1').trim();
      state.espIp = ip;
      state.espConnected = true;
      els.espStreamImg.src = `http://${ip}:81/stream`;
      state.videoSource = 'esp32';
    } else if (source === 'backend_ai') {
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
    els.toggleAutoHuntBtn.disabled = true;
    try {
      const nextEnable = !state.autoHuntRunning;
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
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.detail || 'Auto-hunt error');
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
      setToast('Không kết nối được Backend AI (:8000) — hãy bật start_ai.bat!', true);
    } finally {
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

      if (state.simTick % 12 === 0 && state.videoSource !== 'backend_ai') {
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

  function captureCompressedJpeg320x240() {
    const offCanvas = document.createElement('canvas');
    offCanvas.width = 320;
    offCanvas.height = 240;
    const ctx = offCanvas.getContext('2d');

    let drawn = false;
    try {
      if (state.videoSource === 'webcam' && !els.webcamVideo.hidden && els.webcamVideo.videoWidth) {
        ctx.drawImage(els.webcamVideo, 0, 0, 320, 240);
        drawn = true;
      } else if (
        state.videoSource === 'backend_ai' &&
        els.aiStreamImg &&
        !els.aiStreamImg.hidden &&
        els.aiStreamImg.naturalWidth
      ) {
        ctx.drawImage(els.aiStreamImg, 0, 0, 320, 240);
        offCanvas.toDataURL('image/jpeg', 0.7);
        drawn = true;
      } else if (
        state.videoSource === 'esp32' &&
        !els.espStreamImg.hidden &&
        els.espStreamImg.naturalWidth
      ) {
        ctx.drawImage(els.espStreamImg, 0, 0, 320, 240);
        offCanvas.toDataURL('image/jpeg', 0.7);
        drawn = true;
      }
    } catch {
      drawn = false;
    }

    if (!drawn) {
      ctx.drawImage(els.mockCanvas, 0, 0, 320, 240);
    }

    let quality = 0.74;
    let dataUrl = offCanvas.toDataURL('image/jpeg', quality);
    while (new TextEncoder().encode(dataUrl).byteLength > 145 * 1024 && quality > 0.3) {
      quality -= 0.12;
      dataUrl = offCanvas.toDataURL('image/jpeg', quality);
    }
    return dataUrl;
  }

  async function getWriteHeadersOrWarn() {
    const secret = (els.secretInput.value || '').trim();
    if (secret) {
      try {
        localStorage.setItem('ecorover_secret', secret);
      } catch {}
    }

    const authApi = window.ECOROVER_AUTH;
    const hasGoogleJwt =
      authApi &&
      authApi.hasRole('operator') &&
      (await authApi.getIdToken(false));

    if (!secret && !hasGoogleJwt) {
      setToast(i18n().t('msgNeedSecret'), true);
      els.secretInput.focus();
      return null;
    }

    const headers = { 'Content-Type': 'application/json' };
    if (secret) headers['x-ecorover-secret'] = secret;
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

  async function captureAndSendLog() {
    const headers = await getWriteHeadersOrWarn();
    if (!headers) return;

    els.captureLogBtn.disabled = true;
    try {
      const imageBase64 = captureCompressedJpeg320x240();
      const byteSize = new TextEncoder().encode(imageBase64).byteLength;
      const kbStr = (byteSize / 1024).toFixed(1);
      const wasteType = els.wasteTypeSelect.value || 'plastic_bottle';

      els.capturePreviewBox.innerHTML = `
        <img src="${imageBase64}" alt="Snapshot 320x240" class="capture-thumb" />
        <div class="capture-meta">
          <strong>320×240 JPEG</strong>
          <span>Size: ${kbStr} KB (&lt;150KB)</span>
          <span>Source: ${state.videoSource.toUpperCase()}</span>
        </div>
      `;

      const res = await fetch(`${state.apiBase}/api/logs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          session_id: state.sessionId || undefined,
          waste_type: wasteType,
          confidence: 0.96,
          source: state.videoSource,
          image_base64: imageBase64
        })
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      if (data.session) {
        state.sessionId = data.session.session_id;
        state.sessionTitle = data.session.title;
        state.stats = {
          items: Number(data.session.total_items || 0),
          plastic: Number(data.session.total_plastic_grams || 0),
          co2: Number(data.session.total_co2_grams || 0)
        };
        renderSessionBadge();
        renderStats();
      }
      setToast(`${i18n().t('msgLogSaved')} (${kbStr} KB)`);
    } catch (err) {
      setToast(err.message, true);
    } finally {
      els.captureLogBtn.disabled = false;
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

    els.connectEspBtn.addEventListener('click', () => {
      switchVideoSource('esp32');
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
      const tag = (e.target && e.target.tagName) || '';
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (isTyping) {
        if (e.key === 'Escape') e.target.blur();
        return;
      }
      if (e.repeat && e.code !== 'Space') return;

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

    els.toggleSecretBtn.addEventListener('click', () => {
      els.secretInput.type = els.secretInput.type === 'password' ? 'text' : 'password';
    });

    els.secretInput.addEventListener('change', () => {
      try {
        localStorage.setItem('ecorover_secret', els.secretInput.value.trim());
      } catch {}
    });

    els.newSessionBtn.addEventListener('click', createNewSession);
    els.captureLogBtn.addEventListener('click', captureAndSendLog);
    els.resetDemoBtn.addEventListener('click', resetDemoData);

    window.addEventListener('ecorover:langchange', () => {
      renderSessionBadge();
      updateDriveBadge(state.driveCmd);
      updateGoogleAuthBanner();
      setAiOnlineBadge(state.aiOnline);
    });

    window.addEventListener('ecorover:authchange', updateGoogleAuthBanner);
  }

  document.addEventListener('DOMContentLoaded', () => {
    cacheElements();
    try {
      const savedSecret = localStorage.getItem('ecorover_secret');
      if (savedSecret) els.secretInput.value = savedSecret;
    } catch {}
    bindEvents();
    updateGoogleAuthBanner();
    startMockSimulation();
    appendUartLog('S', 'Watchdog Ready 500ms');
    resolveApiEndpoint();
    connectBackendAiWebSocket();
    setInterval(() => {
      if (state.er2CooldownUntil > Date.now() / 1000) {
        renderEr2CooldownBadge();
      }
    }, 1000);
  });
})();
