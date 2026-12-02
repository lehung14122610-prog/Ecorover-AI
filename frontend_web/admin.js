/**
 * EcoRover AI — Trang Quản Trị Hệ Thống (/admin) & Super Admin (Tier Ngầm)
 * - Đồng bộ 100% thực với Cloudflare Worker + Firebase RTDB qua Google Auth JWT
 * - Duy nhất tài khoản Super Admin (lehung14122610@gmail.com) nắm toàn quyền cấp/gỡ Admin, Operator, Member
 */
(function () {
  const i18n = () => window.ECOROVER_I18N;
  const auth = () => window.ECOROVER_AUTH;
  const ui = () => window.ECOROVER_UI;

  const DEFAULT_PERMS = {
    user: { can_drive_cockpit: false, can_upload_logs: false, can_reset_demo: false, can_manage_users: false },
    operator: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: false, can_manage_users: false },
    admin: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: true, can_manage_users: true },
    super_admin: { can_drive_cockpit: true, can_upload_logs: true, can_reset_demo: true, can_manage_users: true }
  };

  const state = {
    activeTab: 'users',
    roleFilter: 'all',
    searchQuery: '',
    isSuperAdmin: false,
    users: [],
    preassigned: [],
    recentLogs: [],
    auditLogs: [],
    aiKeys: [],
    aiKeysSummary: null,
    summary: { total_items: 0 },
    editingUser: null
  };

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    try {
      return new Date(iso).toLocaleString(i18n().getLang() === 'en' ? 'en-US' : 'vi-VN', {
        hour12: false,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch {
      return iso;
    }
  }

  function getRoleBadgeHtml(role) {
    const map = {
      super_admin: { cls: 'role-admin', label: 'ADMIN' },
      admin: { cls: 'role-admin', label: 'ADMIN' },
      operator: { cls: 'role-operator', label: 'OPERATOR' },
      user: { cls: 'role-user', label: 'MEMBER' }
    };
    const meta = map[role] || map.user;
    return `<span class="role-badge ${meta.cls}">${meta.label}</span>`;
  }

  async function loadOverview() {
    const user = auth().getUser();
    const loginGate = document.getElementById('adminLoginGate');
    const deniedGate = document.getElementById('adminDeniedGate');
    const dashboard = document.getElementById('adminDashboard');

    if (!user) {
      loginGate.hidden = false;
      deniedGate.hidden = true;
      dashboard.hidden = true;
      return;
    }

    if (!auth().hasRole('admin')) {
      loginGate.hidden = true;
      deniedGate.hidden = false;
      dashboard.hidden = true;
      return;
    }

    loginGate.hidden = true;
    deniedGate.hidden = true;
    dashboard.hidden = false;

    state.isSuperAdmin = user.role === 'super_admin';

    const tabPreassign = document.getElementById('tabBtnPreassign');
    const modeBadge = document.getElementById('adminModeBadge');

    if (tabPreassign) tabPreassign.hidden = !state.isSuperAdmin;
    if (modeBadge) {
      modeBadge.className = 'status-pill';
      modeBadge.textContent = 'LIVE FIREBASE RTDB';
    }

    if (!auth().workerSupportsAuth()) {
      if (modeBadge) {
        modeBadge.className = 'status-pill warn';
        modeBadge.textContent = 'CẦN DEPLOY WORKER / BẬT :8787';
      }
      state.users = [user];
      renderAll();
      ui().toast('Đã đăng nhập Super Admin! Hãy bật Worker :8787 hoặc chạy wrangler deploy để đồng bộ danh sách user từ Firebase RTDB.', true);
      return;
    }

    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/admin/overview`, { headers });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      state.users = data.users || [];
      state.preassigned = data.preassigned_roles || [];
      state.summary = data.summary || { total_items: 0 };
      state.recentLogs = data.recent_logs || [];
      state.auditLogs = data.audit_logs || [];
      state.aiKeys = data.ai_keys || [];
      state.aiKeysSummary = data.ai_keys_summary || null;
      renderAll();
    } catch (err) {
      state.users = [user];
      renderAll();
      ui().toast(`Không thể kết nối Worker API (${err.message}). Hãy kiểm tra Worker :8787 hoặc deploy lại Cloudflare Worker.`, true);
    }
  }

  function renderStats() {
    document.getElementById('statAdminUsers').textContent = String(state.users.length);
    const privCount = state.users.filter((u) =>
      ['super_admin', 'admin', 'operator'].includes(u.role)
    ).length;
    document.getElementById('statAdminPrivileged').textContent = String(privCount);
    document.getElementById('statAdminItems').textContent = String(
      Number((state.summary && state.summary.total_items) || 0)
    );
    document.getElementById('statAdminAudits').textContent = String(state.auditLogs.length);
  }

  function renderUsersTable() {
    const tbody = document.getElementById('adminUsersTbody');
    if (!tbody) return;

    const q = state.searchQuery.trim().toLowerCase();
    const filtered = state.users.filter((u) => {
      if (state.roleFilter === 'banned') {
        if (u.status !== 'banned') return false;
      } else if (state.roleFilter === 'admin') {
        if (u.role !== 'admin' && u.role !== 'super_admin') return false;
      } else if (state.roleFilter !== 'all') {
        if (u.role !== state.roleFilter) return false;
      }
      if (q) {
        const hay = `${u.display_name || ''} ${u.email || ''} ${u.uid || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding: 26px; color: var(--text-muted);">Không có tài khoản nào khớp bộ lọc.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((u) => {
        const avatar = u.photo_url || ui().makeInitialsAvatar(u.display_name || u.email);
        const perms = u.permissions || DEFAULT_PERMS[u.role] || DEFAULT_PERMS.user;
        const isRootSuper = u.role === 'super_admin' || u.protected_tier;
        const canEdit =
          !isRootSuper && (state.isSuperAdmin || (u.role !== 'admin' && u.role !== 'super_admin'));

        const statusHtml =
          u.status === 'banned'
            ? `<span class="status-pill offline">${escapeHtml(i18n().t('adminStatusBanned'))}</span>`
            : `<span class="status-pill">${escapeHtml(i18n().t('adminStatusActive'))}</span>`;

        return `
          <tr>
            <td>
              <div class="user-cell">
                <img src="${escapeHtml(avatar)}" alt="Avatar" class="user-cell-avatar" referrerpolicy="no-referrer" />
                <div>
                  <div style="font-weight: 700; color: #fff;">${escapeHtml(u.display_name || 'User')}</div>
                  <div style="font-size: 11.5px; color: var(--text-muted); font-family: var(--font-mono);">${escapeHtml(u.email || u.uid)}</div>
                </div>
              </div>
            </td>
            <td>${getRoleBadgeHtml(u.role)}</td>
            <td>
              <div class="perm-chips">
                <span class="perm-chip ${perms.can_drive_cockpit ? '' : 'off'}">Cockpit</span>
                <span class="perm-chip ${perms.can_upload_logs ? '' : 'off'}">Cloud Log</span>
                <span class="perm-chip ${perms.can_reset_demo ? '' : 'off'}">Reset</span>
                <span class="perm-chip ${perms.can_manage_users ? '' : 'off'}">Admin</span>
              </div>
            </td>
            <td>${statusHtml}</td>
            <td style="font-family: var(--font-mono); font-size: 12px; color: var(--text-muted);">${escapeHtml(formatDateTime(u.last_login_at))}</td>
            <td>
              ${
                canEdit
                  ? `<button type="button" class="btn" data-edit-uid="${escapeHtml(u.uid)}" data-i18n="adminBtnEdit">${escapeHtml(i18n().t('adminBtnEdit'))}</button>`
                  : `<span style="font-size: 11.5px; color: var(--text-muted);">🔒 ${escapeHtml(i18n().t('adminBtnProtected'))}</span>`
              }
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('[data-edit-uid]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uid = btn.getAttribute('data-edit-uid');
        const target = state.users.find((x) => x.uid === uid);
        if (target) openEditRoleModal(target);
      });
    });
  }

  function renderPreassignTable() {
    const tbody = document.getElementById('preassignTbody');
    if (!tbody) return;

    if (!state.preassigned.length) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; padding: 22px; color: var(--text-muted);">${escapeHtml(i18n().t('adminPreassignEmpty'))}</td></tr>`;
      return;
    }

    tbody.innerHTML = state.preassigned
      .map(
        (p) => `
        <tr>
          <td style="font-family: var(--font-mono); color: #fff;">${escapeHtml(p.email)}</td>
          <td>${getRoleBadgeHtml(p.role)}</td>
          <td style="color: var(--text-secondary);">${escapeHtml(p.note || '—')}</td>
          <td>
            <button type="button" class="btn btn-danger-outline" data-remove-pre="${escapeHtml(p.email)}">
              ${escapeHtml(i18n().t('adminDeleteLogBtn'))}
            </button>
          </td>
        </tr>
      `
      )
      .join('');

    tbody.querySelectorAll('[data-remove-pre]').forEach((btn) => {
      btn.addEventListener('click', () => removePreassign(btn.getAttribute('data-remove-pre')));
    });
  }

  function renderLogsTable() {
    const tbody = document.getElementById('adminLogsTbody');
    if (!tbody) return;

    if (!state.recentLogs.length) {
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; padding: 24px; color: var(--text-muted);">${escapeHtml(i18n().t('adminLogsEmpty'))}</td></tr>`;
      return;
    }

    tbody.innerHTML = state.recentLogs
      .map((l) => {
        const img =
          l.image_base64 && l.image_base64.startsWith('data:image/') ? l.image_base64 : './favicon.svg';
        const label = i18n().getLang() === 'en' ? l.waste_label_en || l.waste_type : l.waste_label_vi || l.waste_type;
        return `
          <tr>
            <td><img src="${img}" alt="thumb" style="width: 56px; height: 42px; border-radius: 6px; object-fit: cover; border: 1px solid rgba(255,255,255,0.16);" /></td>
            <td style="font-weight: 700; color: var(--eco-mint);">${escapeHtml(label)}</td>
            <td style="font-family: var(--font-mono); font-size: 12px;">+${Number(l.plastic_grams || 0)}g / +${Number(l.co2_grams || 0)}g CO₂</td>
            <td style="font-family: var(--font-mono); font-size: 12px; color: var(--text-muted);">${escapeHtml(l.source || '—')}</td>
            <td style="font-family: var(--font-mono); font-size: 12px; color: var(--text-muted);">${escapeHtml(formatDateTime(l.created_at))}</td>
            <td>
              <button type="button" class="btn btn-danger-outline" data-delete-log="${escapeHtml(l.log_id)}">
                ${escapeHtml(i18n().t('adminDeleteLogBtn'))}
              </button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('[data-delete-log]').forEach((btn) => {
      btn.addEventListener('click', () => deleteEvidenceLog(btn.getAttribute('data-delete-log')));
    });
  }

  function renderAuditTable() {
    const tbody = document.getElementById('adminAuditTbody');
    if (!tbody) return;

    if (!state.auditLogs.length) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 24px; color: var(--text-muted);">${escapeHtml(i18n().t('adminAuditEmpty'))}</td></tr>`;
      return;
    }

    tbody.innerHTML = state.auditLogs
      .map(
        (a) => `
        <tr>
          <td style="font-family: var(--font-mono); font-size: 12px; color: var(--text-muted);">${escapeHtml(formatDateTime(a.created_at))}</td>
          <td style="font-family: var(--font-mono); font-size: 12px; color: #fff;">${escapeHtml(a.actor_email || a.actor_uid)}</td>
          <td><span class="tech-chip" style="font-family: var(--font-mono);">${escapeHtml(a.action)}</span></td>
          <td style="font-family: var(--font-mono); font-size: 12px; color: var(--eco-cyan);">${escapeHtml(a.target)}</td>
          <td style="color: var(--text-secondary);">${escapeHtml(a.detail)}</td>
        </tr>
      `
      )
      .join('');
  }

  function renderAll() {
    renderStats();
    renderUsersTable();
    renderPreassignTable();
    renderLogsTable();

    renderAuditTable();
  }

  function openEditRoleModal(target) {
    state.editingUser = target;
    document.getElementById('editTargetSummary').textContent = `${target.display_name || 'User'} • ${target.email || target.uid}`;

    const roleSel = document.getElementById('editRoleSelect');
    const options = [
      { val: 'user', label: 'MEMBER — Thành viên xem trực tiếp' },
      { val: 'operator', label: 'OPERATOR — Điều khiển Buồng lái & Ghi log' }
    ];
    if (state.isSuperAdmin) {
      options.push({ val: 'admin', label: 'ADMIN — Quản trị viên hệ thống' });
    }
    roleSel.innerHTML = options.map((o) => `<option value="${o.val}">${o.label}</option>`).join('');
    roleSel.value = target.role;

    document.getElementById('editStatusSelect').value = target.status === 'banned' ? 'banned' : 'active';

    const perms = target.permissions || DEFAULT_PERMS[target.role] || DEFAULT_PERMS.user;
    document.getElementById('permDriveChk').checked = Boolean(perms.can_drive_cockpit);
    document.getElementById('permUploadChk').checked = Boolean(perms.can_upload_logs);
    document.getElementById('permResetChk').checked = Boolean(perms.can_reset_demo);
    document.getElementById('permManageChk').checked = Boolean(perms.can_manage_users);

    document.getElementById('editRoleModal').hidden = false;
  }

  async function saveEditRole() {
    if (!state.editingUser) return;
    const role = document.getElementById('editRoleSelect').value;
    const status = document.getElementById('editStatusSelect').value;
    const permissions = {
      can_drive_cockpit: document.getElementById('permDriveChk').checked,
      can_upload_logs: document.getElementById('permUploadChk').checked,
      can_reset_demo: document.getElementById('permResetChk').checked,
      can_manage_users: document.getElementById('permManageChk').checked
    };

    const btn = document.getElementById('saveEditRoleBtn');
    btn.disabled = true;

    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/admin/users/role`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          uid: state.editingUser.uid,
          role,
          status,
          permissions
        })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      document.getElementById('editRoleModal').hidden = true;
      ui().toast('Đã lưu phân quyền lên Firebase RTDB!');
      loadOverview();
    } catch (err) {
      ui().toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function submitPreassign(e) {
    e.preventDefault();
    const emailEl = document.getElementById('preassignEmailInput');
    const roleEl = document.getElementById('preassignRoleSelect');
    const noteEl = document.getElementById('preassignNoteInput');
    const email = (emailEl.value || '').trim().toLowerCase();
    const role = roleEl.value;
    const note = (noteEl.value || '').trim();
    if (!email) return;

    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/admin/users/preassign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, role, note })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      emailEl.value = '';
      noteEl.value = '';
      ui().toast(`Đã cấp quyền trước (${role.toUpperCase()}) cho ${email}!`);
      loadOverview();
    } catch (err) {
      ui().toast(err.message, true);
    }
  }

  async function removePreassign(email) {
    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/admin/users/preassign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, action: 'remove' })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      ui().toast(`Đã xóa cấp quyền trước của ${email}`);
      loadOverview();
    } catch (err) {
      ui().toast(err.message, true);
    }
  }

  async function deleteEvidenceLog(logId) {
    if (!window.confirm(i18n().t('adminConfirmDeleteLog'))) return;
    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/admin/logs/delete`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ log_id: logId })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      ui().toast('Đã xóa bản ghi bằng chứng!');
      loadOverview();
    } catch (err) {
      ui().toast(err.message, true);
    }
  }

  async function resetDemoFromAdmin() {
    if (!window.confirm(i18n().t('confirmReset'))) return;
    try {
      const apiBase = await auth().resolveApiBase();
      const headers = await auth().getAuthHeaders();
      const res = await fetch(`${apiBase}/api/reset-demo`, {
        method: 'POST',
        headers
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      ui().toast(i18n().t('msgResetDone'));
      loadOverview();
    } catch (err) {
      ui().toast(err.message, true);
    }
  }

  function switchTab(tabKey) {
    state.activeTab = tabKey;
    document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-admin-tab') === tabKey);
    });
    document.getElementById('panelTabUsers').hidden = tabKey !== 'users';
    document.getElementById('panelTabPreassign').hidden = tabKey !== 'preassign';
    document.getElementById('panelTabData').hidden = tabKey !== 'data';
    document.getElementById('panelTabAiKeys').hidden = tabKey !== 'ai_keys';
    document.getElementById('panelTabAudit').hidden = tabKey !== 'audit';
  }

  function bindEvents() {
    const gateBtn = document.getElementById('gateGoogleSignInBtn');
    if (gateBtn) {
      gateBtn.addEventListener('click', () => ui().triggerGoogleSignIn(gateBtn));
    }

    document.getElementById('adminRefreshBtn').addEventListener('click', loadOverview);

    document.querySelectorAll('[data-admin-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-admin-tab')));
    });

    document.getElementById('userSearchInput').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderUsersTable();
    });

    document.querySelectorAll('[data-role-filter]').forEach((pill) => {
      pill.addEventListener('click', () => {
        state.roleFilter = pill.getAttribute('data-role-filter');
        document.querySelectorAll('[data-role-filter]').forEach((p) => {
          p.classList.toggle('active', p === pill);
        });
        renderUsersTable();
      });
    });

    document.getElementById('editRoleSelect').addEventListener('change', (e) => {
      const def = DEFAULT_PERMS[e.target.value] || DEFAULT_PERMS.user;
      document.getElementById('permDriveChk').checked = def.can_drive_cockpit;
      document.getElementById('permUploadChk').checked = def.can_upload_logs;
      document.getElementById('permResetChk').checked = def.can_reset_demo;
      document.getElementById('permManageChk').checked = def.can_manage_users;
    });

    document.getElementById('cancelEditRoleBtn').addEventListener('click', () => {
      document.getElementById('editRoleModal').hidden = true;
    });
    document.getElementById('editRoleModal').addEventListener('click', (e) => {
      if (e.target.id === 'editRoleModal') e.target.hidden = true;
    });
    document.getElementById('saveEditRoleBtn').addEventListener('click', saveEditRole);

    document.getElementById('preassignForm').addEventListener('submit', submitPreassign);
    document.getElementById('adminResetDemoBtn').addEventListener('click', resetDemoFromAdmin);

  }

  document.addEventListener('DOMContentLoaded', async () => {
    bindEvents();
    await auth().init();
    loadOverview();
  });

  window.addEventListener('ecorover:authchange', () => {
    loadOverview();
  });

  window.addEventListener('ecorover:langchange', () => {
    renderAll();
  });
})();
