const app = document.getElementById("app");

const SPEED_CHOICES = [
  { label: "10-50", value: 30 },
  { label: "50-100", value: 75 },
  { label: "100-200", value: 150 },
  { label: "200-300", value: 250 },
  { label: "300-500", value: 400 }
];

const PING_CHOICES = [
  { label: "0-30", value: 20 },
  { label: "30-60", value: 45 },
  { label: "60-100", value: 80 },
  { label: "100-150", value: 125 },
  { label: "150+", value: 180 }
];

const ADS_CHOICES = [
  { label: "Да", value: "yes" },
  { label: "Нет", value: "no" }
];

const state = {
  me: null,
  page: "dashboard",
  config: { ratingOptions: [] },
  servers: [],
  users: [],
  audit: [],
  analytics: null,
  history: [],
  instruction: { content: "", updatedAt: null, updatedBy: null },
  cycleDate: new Date().toISOString().slice(0, 10),
  currentRatings: {},
  editingSessionId: null,
  ratingDetails: {
    rating: null,
    session: null,
    servers: [],
    loading: false,
    error: ""
  },
  mobileMenuOpen: false,
  cardFlow: {
    index: 0
  }
};

function esc(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function showToast(message, type = "ok") {
  const root = document.getElementById("toastRoot");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add("hide");
    setTimeout(() => el.remove(), 250);
  }, 2400);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Ошибка запроса");
  return data;
}

function ratingLabel(value) {
  return state.config.ratingOptions.find((x) => x.value === value)?.label || value;
}

function ratingColor(value) {
  if (value === "excellent") return "#67efbe";
  if (value === "good") return "#96d7ff";
  if (value === "medium") return "#ffd17a";
  if (value === "bad") return "#ff9c80";
  return "#ff8ca7";
}

function activeServers() {
  return state.servers.filter((s) => s.active);
}

function nearestChoice(value, choices) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  let best = choices[0];
  let dist = Math.abs(n - choices[0].value);
  for (const c of choices) {
    const d = Math.abs(n - c.value);
    if (d < dist) {
      best = c;
      dist = d;
    }
  }
  return String(best.value);
}

function normalizeRow(item = {}) {
  const dl = item.downloadSpeed ?? "";
  const ul = item.uploadSpeed ?? "";
  const ping = item.pingMs ?? "";
  return {
    rating: item.rating || "",
    note: item.note || "",
    downloadSpeed: dl === "" ? "" : nearestChoice(dl, SPEED_CHOICES),
    uploadSpeed: ul === "" ? "" : nearestChoice(ul, SPEED_CHOICES),
    pingMs: ping === "" ? "" : nearestChoice(ping, PING_CHOICES),
    adPresent: item.adPresent === "yes" || item.adPresent === "no" ? item.adPresent : ""
  };
}

function ensureCardRow(serverId) {
  if (!state.currentRatings[serverId]) {
    state.currentRatings[serverId] = normalizeRow();
  }
  return state.currentRatings[serverId];
}

function enhanceResponsiveTables() {
  document.querySelectorAll("table").forEach((table) => {
    table.classList.add("responsive-table");
    const headers = Array.from(table.querySelectorAll("thead th")).map((th) => th.textContent.trim());
    if (!headers.length) return;
    table.querySelectorAll("tbody tr").forEach((row) => {
      Array.from(row.children).forEach((cell, index) => {
        if (cell.tagName === "TD") cell.setAttribute("data-label", headers[index] || "Поле");
      });
    });
  });
}

async function boot() {
  try {
    state.config = await api("/api/config");
    state.me = await api("/api/me");
    await loadMainData();
    renderApp();
  } catch (_e) {
    renderAuth();
  }
}

async function loadMainData() {
  const tasks = [api("/api/config"), api("/api/servers"), api("/api/evaluations/history"), api("/api/instruction")];
  if (state.me.role === "admin") tasks.push(api("/api/users"), api("/api/audit"), api("/api/analytics/summary"));
  const data = await Promise.all(tasks);
  state.config = data[0];
  state.servers = data[1];
  state.history = data[2];
  state.instruction = data[3];
  if (state.me.role === "admin") {
    state.users = data[4];
    state.audit = data[5];
    state.analytics = data[6];
  }
  await loadCycle(state.cycleDate);
}

async function loadCycle(date) {
  state.cycleDate = date;
  state.editingSessionId = null;
  const result = await api(`/api/evaluations/${date}`);
  state.currentRatings = {};
  for (const item of result.items || []) state.currentRatings[item.serverId] = normalizeRow(item);
  state.cardFlow.index = 0;
}

async function openSessionForEdit(sessionId) {
  const data = await api(`/api/evaluations/session/${sessionId}`);
  state.editingSessionId = sessionId;
  state.cycleDate = data.session.cycleDate;
  state.currentRatings = {};
  for (const item of data.items || []) state.currentRatings[item.serverId] = normalizeRow(item);
  state.cardFlow.index = 0;
  state.page = "evaluations";
  showToast(`Цикл #${sessionId} открыт для редактирования`, "ok");
  renderApp();
}

async function deleteSession(sessionId) {
  await api(`/api/evaluations/session/${sessionId}`, { method: "DELETE" });
  if (state.editingSessionId === sessionId) {
    state.editingSessionId = null;
    state.cardFlow.index = 0;
  }
  await refreshAfterEvaluationSave();
}

async function loadRatingDetails(rating) {
  if (!state.analytics?.latestSessionId) return;
  state.ratingDetails = { rating, session: null, servers: [], loading: true, error: "" };
  renderApp();
  try {
    const data = await api(`/api/analytics/rating-details?rating=${encodeURIComponent(rating)}&sessionId=${state.analytics.latestSessionId}`);
    state.ratingDetails = { rating, session: data.session, servers: data.servers || [], loading: false, error: "" };
  } catch (e) {
    state.ratingDetails = { rating, session: null, servers: [], loading: false, error: e.message };
  }
  renderApp();
}

function renderFooter() {
  return `
    <footer class="madeby">
      Made with ❤️ <a href="https://github.com/iprenew" target="_blank" rel="noreferrer">iprenew</a> (Egor).
    </footer>
  `;
}

function renderAuth(error = "") {
  app.innerHTML = `
    <section class="auth-wrap">
      <div class="auth-backdrop"></div>
      <div class="card auth-card fade-up">
        <h1 class="title">Pulse</h1>
        <p class="subtitle">Оценка серверов, аналитика и контроль циклов в одном месте.</p>
        <form id="loginForm">
          <label>Логин</label>
          <input name="username" placeholder="admin" required />
          <label>Пароль</label>
          <input name="password" type="password" placeholder="••••••••" required />
          <button type="submit">Войти</button>
          <div class="error">${esc(error)}</div>
        </form>
      </div>
      ${renderFooter()}
    </section>
  `;
  document.getElementById("loginForm").addEventListener("submit", onLogin);
}

async function onLogin(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: fd.get("username"), password: fd.get("password") }) });
    state.me = await api("/api/me");
    await loadMainData();
    renderApp();
  } catch (err) {
    renderAuth(err.message);
  }
}

function menuItems() {
  const common = [
    ["dashboard", "Панель"],
    ["evaluations", "Оценка"],
    ["history", "История"],
    ["instruction", "Инструкция"]
  ];
  if (state.me.role === "admin") common.push(["users", "Пользователи"], ["servers", "Сервера"], ["audit", "Аудит"]);
  return common;
}

function renderApp() {
  const flowMode = state.me.role !== "admin" && state.page === "evaluations";
  app.innerHTML = `
    <div class="layout ${flowMode ? "layout-flow" : ""}">
      <aside class="card sidebar">
        <div class="brand">Pulse</div>
        <div class="user-chip">${esc(state.me.username)}<br/><span class="muted">${esc(state.me.role)}</span></div>
        <nav class="menu">
          ${menuItems().map(([key, label]) => `<button class="${state.page === key ? "active" : ""}" data-page="${key}">${label}</button>`).join("")}
          <button id="logoutBtn" class="ghost">Выйти</button>
        </nav>
      </aside>
      <section class="content card fade-up ${flowMode ? "content-flow" : ""}">
        <div class="mobile-top card">
          <div class="mobile-top-row">
            <div>
              <strong>${esc(state.me.username)}</strong>
              <div class="muted">${esc(state.me.role)}</div>
            </div>
            <button id="mobileMenuToggle" class="mobile-burger ${state.mobileMenuOpen ? "active" : ""}" aria-label="Открыть меню" type="button">
              <span></span><span></span><span></span>
            </button>
          </div>
          <nav class="mobile-menu ${state.mobileMenuOpen ? "open" : ""}">
            ${menuItems().map(([key, label]) => `<button class="small ${state.page === key ? "active" : ""}" data-page="${key}">${label}</button>`).join("")}
            <button id="logoutBtnMobile" class="small ghost">Выйти</button>
          </nav>
        </div>
        <div id="view">${renderPage()}</div>
        ${renderFooter()}
      </section>
    </div>
  `;

  document.querySelectorAll("[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.page = btn.getAttribute("data-page");
      state.mobileMenuOpen = false;
      renderApp();
    });
  });

  document.getElementById("mobileMenuToggle")?.addEventListener("click", () => {
    state.mobileMenuOpen = !state.mobileMenuOpen;
    renderApp();
  });

  const logout = async () => {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch (_e) {}
    state.me = null;
    renderAuth();
  };
  document.getElementById("logoutBtn")?.addEventListener("click", logout);
  document.getElementById("logoutBtnMobile")?.addEventListener("click", logout);

  enhanceResponsiveTables();
  bindPageHandlers();
}

function renderPage() {
  if (state.page === "dashboard") return renderDashboard();
  if (state.page === "evaluations") return renderEvaluations();
  if (state.page === "history") return renderHistory();
  if (state.page === "instruction") return renderInstruction();
  if (state.page === "users" && state.me.role === "admin") return renderUsers();
  if (state.page === "servers" && state.me.role === "admin") return renderServers();
  if (state.page === "audit" && state.me.role === "admin") return renderAudit();
  return "<p>Раздел недоступен</p>";
}

function renderDashboard() {
  if (state.me.role !== "admin") {
    return `<h2>Панель 👋</h2><div class="block card"><p>Оценка заполняется по одному серверу в полноэкранных карточках.</p></div>`;
  }
  const a = state.analytics || {};
  const dist = a.distribution || [];
  const trends = a.trends || [];
  const maxDist = Math.max(1, ...dist.map((d) => d.count));
  const detail = state.ratingDetails;
  return `
    <h2>Панель администратора 📊</h2>
    <div class="grid-3">
      <div class="card stat-card"><div class="stat-label">Пользователи</div><div class="stat-value">${a.totalUsers || 0}</div></div>
      <div class="card stat-card"><div class="stat-label">Активные сервера</div><div class="stat-value">${a.totalServers || 0}</div></div>
      <div class="card stat-card"><div class="stat-label">Циклы</div><div class="stat-value">${a.totalCycles || 0}</div></div>
    </div>
    <div class="block card"><h3>Последний цикл</h3><div>${esc(a.latestCycle || "нет данных")} ${a.latestSessionCreatedAt ? `<span class="muted">(${esc(a.latestSessionCreatedAt)})</span>` : ""}</div></div>
    <div class="block card">
      <h3>Распределение оценок</h3>
      ${
        dist.length
          ? `<div class="chart-list">${dist.map((row) => {
              const w = Math.max(8, Math.round((row.count / maxDist) * 100));
              return `<button class="chart-row" data-rating-pill="${row.rating}">
                <span>${esc(ratingLabel(row.rating))}</span>
                <span class="chart-track"><span class="chart-fill" style="width:${w}%;background:${ratingColor(row.rating)};"></span></span>
                <span class="chart-value">${row.count}</span>
              </button>`;
            }).join("")}</div>`
          : "<p class='muted'>Пока нет данных</p>"
      }
      ${
        detail.rating
          ? `<div class="detail-box"><strong>Сервера с оценкой: ${esc(ratingLabel(detail.rating))}</strong>
              ${
                detail.loading
                  ? "<p class='muted'>Загрузка...</p>"
                  : detail.error
                    ? `<p class="error">${esc(detail.error)}</p>`
                    : detail.servers.length
                      ? `<ul class="server-list">${detail.servers.map((s) => `<li><strong>${esc(s.name)}</strong>${s.note ? ` <span class="muted">— ${esc(s.note)}</span>` : ""}</li>`).join("")}</ul>`
                      : "<p class='muted'>Серверов нет</p>"
              }
            </div>`
          : ""
      }
    </div>
    <div class="block card">
      <h3>Тренд циклов</h3>
      ${
        trends.length
          ? `<div class="trend-wrap">${trends.map((t) => {
              const total = Number(t.excellent) + Number(t.good) + Number(t.medium) + Number(t.bad) + Number(t.terrible);
              const safe = Math.max(1, total);
              const w1 = Math.round((Number(t.excellent) / safe) * 100);
              const w2 = Math.round((Number(t.good) / safe) * 100);
              const w3 = Math.round((Number(t.medium) / safe) * 100);
              const w4 = Math.round((Number(t.bad) / safe) * 100);
              const w5 = Math.max(0, 100 - w1 - w2 - w3 - w4);
              return `<div class="trend-row"><div class="trend-date">${esc(t.cycle_date)}</div><div class="trend-bar">
                <span style="width:${w1}%;background:${ratingColor("excellent")}"></span>
                <span style="width:${w2}%;background:${ratingColor("good")}"></span>
                <span style="width:${w3}%;background:${ratingColor("medium")}"></span>
                <span style="width:${w4}%;background:${ratingColor("bad")}"></span>
                <span style="width:${w5}%;background:${ratingColor("terrible")}"></span>
              </div><div class="trend-total">${total}</div></div>`;
            }).join("")}</div>`
          : "<p class='muted'>Пока нет данных</p>"
      }
    </div>
  `;
}

function renderAdminEvaluations() {
  const servers = activeServers();
  return `
    <h2>Оценка серверов (admin) 🛠️</h2>
    <div class="toolbar">
      <input id="cycleDate" type="date" value="${esc(state.cycleDate)}" />
      <button id="loadCycleBtn" class="ghost">Загрузить дату</button>
      <button id="saveRatingsBtn">${state.editingSessionId ? "Сохранить правки цикла" : "Сохранить цикл"}</button>
      ${state.editingSessionId ? `<button id="cancelEditBtn" class="ghost">Отменить редактирование</button>` : ""}
    </div>
    <div class="block card" style="overflow:auto;">
      <table>
        <thead><tr><th>Сервер</th><th>Оценка</th><th>Входящая</th><th>Исходящая</th><th>Пинг</th><th>Реклама</th><th>Комментарий</th></tr></thead>
        <tbody>
          ${servers.map((s) => {
            const row = normalizeRow(state.currentRatings[s.id]);
            return `<tr>
              <td>${esc(s.name)}</td>
              <td><select class="glass-select" data-rating="${s.id}"><option value="">—</option>${state.config.ratingOptions.map((r) => `<option value="${r.value}" ${row.rating === r.value ? "selected" : ""}>${esc(r.label)}</option>`).join("")}</select></td>
              <td><input data-dl="${s.id}" type="number" min="0" step="0.1" value="${esc(row.downloadSpeed)}" /></td>
              <td><input data-ul="${s.id}" type="number" min="0" step="0.1" value="${esc(row.uploadSpeed)}" /></td>
              <td><input data-ping="${s.id}" type="number" min="0" step="1" value="${esc(row.pingMs)}" /></td>
              <td><select class="glass-select" data-ad="${s.id}"><option value="">—</option><option value="yes" ${row.adPresent === "yes" ? "selected" : ""}>Да</option><option value="no" ${row.adPresent === "no" ? "selected" : ""}>Нет</option></select></td>
              <td><textarea rows="2" data-note="${s.id}">${esc(row.note)}</textarea></td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>
    <div id="evalMessage" class="error"></div>
  `;
}

function choiceButtonsHtml(metric, selected, choices) {
  return choices
    .map(
      (c) =>
        `<button type="button" class="choice-btn ${String(selected) === String(c.value) ? "active-choice" : ""}" data-metric-pick="${metric}" data-choice-value="${c.value}">${c.label}</button>`
    )
    .join("");
}

function selectOptionsHtml(selected, choices) {
  return `
    <option value="">Выбрать…</option>
    ${choices.map((c) => `<option value="${c.value}" ${String(selected) === String(c.value) ? "selected" : ""}>${c.label}</option>`).join("")}
  `;
}

function renderUserCards() {
  const servers = activeServers();
  if (!servers.length) return "<h2>Оценка</h2><p class='muted'>Нет активных серверов.</p>";
  const idx = Math.min(state.cardFlow.index, servers.length - 1);
  const server = servers[idx];
  const row = normalizeRow(ensureCardRow(server.id));
  const progressPercent = Math.round(((idx + 1) / servers.length) * 100);

  return `
    <section class="flow-overlay">
      <div class="flow-screen">
        <div class="flow-top">
          <div class="flow-progress"><span style="width:${progressPercent}%;"></span></div>
          <div class="muted">Сервер ${idx + 1} из ${servers.length}</div>
        </div>
        <div class="card flow-card">
          <h2>🛰️ ${esc(server.name)}</h2>
          <p class="muted">Заполните обязательные поля и нажмите далее. Одна карточка = один сервер.</p>
          <label>⭐ Оценка *</label>
          <div class="choice-grid rating-grid">
            ${state.config.ratingOptions
              .map((r) => `<button type="button" class="choice-btn ${row.rating === r.value ? "active-choice" : ""}" data-metric-pick="rating" data-choice-value="${r.value}">${esc(r.label)}</button>`)
              .join("")}
          </div>
          <label>⬇️ Входящая скорость (Мбит/с) *</label>
          <div class="choice-grid">${choiceButtonsHtml("downloadSpeed", row.downloadSpeed, SPEED_CHOICES)}</div>
          <label>⬆️ Исходящая скорость (Мбит/с) *</label>
          <div class="choice-grid">${choiceButtonsHtml("uploadSpeed", row.uploadSpeed, SPEED_CHOICES)}</div>
          <label>📶 Пинг (мс) *</label>
          <div class="choice-grid">${choiceButtonsHtml("pingMs", row.pingMs, PING_CHOICES)}</div>
          <label>📢 Наличие рекламы *</label>
          <div class="choice-grid ads-grid">${choiceButtonsHtml("adPresent", row.adPresent, ADS_CHOICES)}</div>
          <label>💬 Комментарий</label>
          <textarea id="cardNote" rows="3">${esc(row.note)}</textarea>
          <div id="evalMessage" class="error"></div>
        </div>
        <div class="flow-actions">
          <input id="cycleDate" type="date" value="${esc(state.cycleDate)}" />
          ${idx > 0 ? `<button id="prevCardBtn" class="ghost">← Назад</button>` : ""}
          <button id="saveUserCardsBtn">${idx === servers.length - 1 ? (state.editingSessionId ? "Сохранить правки ✅" : "Сохранить цикл ✅") : "Далее →"}</button>
          ${state.editingSessionId ? `<button id="cancelEditBtn" class="ghost">Отменить редактирование</button>` : ""}
        </div>
      </div>
    </section>
  `;
}

function renderEvaluations() {
  return state.me.role === "admin" ? renderAdminEvaluations() : renderUserCards();
}

function renderHistory() {
  return `
    <h2>История циклов</h2>
    <div class="block card" style="overflow:auto;">
      <table>
        <thead><tr><th>ID</th><th>Дата цикла</th><th>Автор</th><th>Строк</th><th>Создано</th><th>Действие</th></tr></thead>
        <tbody>
          ${
            state.history.length
              ? state.history.map((h) => {
                  const canEdit = state.me.role === "admin" || h.createdBy === state.me.id;
                  return `<tr>
                    <td>${h.id}</td><td>${esc(h.cycle_date)}</td><td>${esc(h.author)}</td><td>${h.rowsCount}</td><td>${esc(h.created_at)}</td>
                    <td>${canEdit ? `<button class="small ghost" data-edit-session="${h.id}">Редактировать</button> <button class="small danger" data-delete-session="${h.id}">Удалить</button>` : "<span class='muted'>только автор/admin</span>"}</td>
                  </tr>`;
                }).join("")
              : "<tr><td colspan='6' class='muted'>Пока пусто</td></tr>"
          }
        </tbody>
      </table>
    </div>
  `;
}

function renderInstruction() {
  if (state.me.role === "admin") {
    return `
      <h2>Инструкция</h2>
      <div class="block card">
        <textarea id="instructionInput" rows="14">${esc(state.instruction.content || "")}</textarea>
        <div class="toolbar"><button id="saveInstructionBtn">Сохранить инструкцию</button></div>
        <div class="muted">Обновлено: ${esc(state.instruction.updatedAt || "-")} ${state.instruction.updatedBy ? `(${esc(state.instruction.updatedBy)})` : ""}</div>
      </div>
    `;
  }
  return `<h2>Инструкция</h2><div class="block card instruction-read">${esc(state.instruction.content || "Инструкция пока не заполнена.")}</div>`;
}

function renderUsers() {
  return `
    <h2>Пользователи</h2>
    <div class="block card">
      <h3>Создать пользователя</h3>
      <form id="createUserForm" class="toolbar">
        <input name="username" placeholder="Логин" required />
        <input name="password" placeholder="Пароль" required />
        <select class="glass-select" name="role"><option value="user">user</option><option value="admin">admin</option></select>
        <button type="submit">Добавить</button>
      </form>
      <div id="userMessage" class="error"></div>
    </div>
    <div class="block card" style="overflow:auto;">
      <table>
        <thead><tr><th>ID</th><th>Логин</th><th>Роль</th><th>Статус</th><th>Действия</th></tr></thead>
        <tbody>${state.users.map((u) => `<tr>
          <td>${u.id}</td><td>${esc(u.username)}</td><td>${esc(u.role)}</td><td>${u.active ? "active" : "disabled"}</td>
          <td><button class="small ghost" data-toggle-user="${u.id}" data-active="${u.active ? 1 : 0}">${u.active ? "Отключить" : "Включить"}</button></td>
        </tr>`).join("")}</tbody>
      </table>
    </div>
  `;
}

function renderServers() {
  return `
    <h2>Сервера и оценки</h2>
    <div class="block card">
      <h3>Добавить сервер</h3>
      <form id="createServerForm" class="toolbar">
        <input name="name" placeholder="Название сервера" required />
        <button type="submit">Добавить сервер</button>
      </form>
      <div id="serverMessage" class="error"></div>
    </div>
    <div class="block card" style="overflow:auto;">
      <h3>Переименование серверов (ID сохраняется)</h3>
      <table>
        <thead><tr><th>ID</th><th>Название</th><th>Статус</th><th>Действия</th></tr></thead>
        <tbody>
          ${state.servers.map((s) => `<tr>
            <td>${s.id}</td><td><input data-server-name="${s.id}" value="${esc(s.name)}" /></td><td>${s.active ? "active" : "disabled"}</td>
            <td><button class="small" data-rename-server="${s.id}">Сохранить имя</button><button class="small ghost" data-toggle-server="${s.id}" data-active="${s.active ? 1 : 0}">${s.active ? "Отключить" : "Включить"}</button></td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>
    <div class="block card">
      <h3>Тексты оценок</h3>
      <table>
        <thead><tr><th>Ключ</th><th>Текст</th><th>Действие</th></tr></thead>
        <tbody>${state.config.ratingOptions.map((r) => `<tr>
          <td>${esc(r.value)}</td><td><input data-rating-label="${esc(r.value)}" value="${esc(r.label)}" /></td>
          <td><button class="small" data-save-rating-label="${esc(r.value)}">Сохранить</button></td>
        </tr>`).join("")}</tbody>
      </table>
    </div>
  `;
}

function renderAudit() {
  return `
    <h2>Аудит логов</h2>
    <div class="block card" style="overflow:auto;">
      <table>
        <thead><tr><th>ID</th><th>Время</th><th>Пользователь</th><th>Событие</th><th>Детали</th><th>IP</th></tr></thead>
        <tbody>${state.audit.map((a) => `<tr><td>${a.id}</td><td>${esc(a.created_at)}</td><td>${esc(a.username || "-")}</td><td>${esc(a.action)}</td><td>${esc(a.details || "-")}</td><td>${esc(a.ip || "-")}</td></tr>`).join("")}</tbody>
      </table>
    </div>
  `;
}

function collectAdminRatings() {
  return activeServers()
    .map((s) => ({
      serverId: s.id,
      rating: document.querySelector(`[data-rating="${s.id}"]`)?.value || "",
      downloadSpeed: document.querySelector(`[data-dl="${s.id}"]`)?.value || "",
      uploadSpeed: document.querySelector(`[data-ul="${s.id}"]`)?.value || "",
      pingMs: document.querySelector(`[data-ping="${s.id}"]`)?.value || "",
      adPresent: document.querySelector(`[data-ad="${s.id}"]`)?.value || "",
      note: document.querySelector(`[data-note="${s.id}"]`)?.value || ""
    }))
    .filter((r) => !!r.rating);
}

function currentCardServer() {
  const list = activeServers();
  if (!list.length) return null;
  return list[Math.min(state.cardFlow.index, list.length - 1)];
}

function saveCardSnapshot() {
  const server = currentCardServer();
  if (!server) return null;
  const row = ensureCardRow(server.id);
  row.note = document.getElementById("cardNote")?.value || row.note || "";
  state.currentRatings[server.id] = normalizeRow(row);
  return state.currentRatings[server.id];
}

function validateCardRow(row) {
  if (!row?.rating) return "Выберите оценку";
  if (!row.downloadSpeed) return "Выберите входящую скорость";
  if (!row.uploadSpeed) return "Выберите исходящую скорость";
  if (!row.pingMs) return "Выберите пинг";
  if (!row.adPresent) return "Укажите наличие рекламы";
  return null;
}

async function submitCurrentEvaluation(ratings) {
  if (state.editingSessionId) {
    await api(`/api/evaluations/session/${state.editingSessionId}`, { method: "PUT", body: JSON.stringify({ ratings }) });
  } else {
    await api("/api/evaluations/save", { method: "POST", body: JSON.stringify({ cycleDate: state.cycleDate, ratings }) });
  }
}

async function refreshAfterEvaluationSave() {
  state.history = await api("/api/evaluations/history");
  if (state.me.role === "admin") {
    state.analytics = await api("/api/analytics/summary");
    state.ratingDetails = { rating: null, session: null, servers: [], loading: false, error: "" };
  }
}

function bindPageHandlers() {
  if (state.page === "dashboard" && state.me.role === "admin") {
    document.querySelectorAll("[data-rating-pill]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await loadRatingDetails(btn.getAttribute("data-rating-pill"));
      });
    });
  }

  if (state.page === "history") {
    document.querySelectorAll("[data-edit-session]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await openSessionForEdit(Number(btn.getAttribute("data-edit-session")));
      });
    });

    document.querySelectorAll("[data-delete-session]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-delete-session"));
        if (!Number.isFinite(id)) return;
        const ok = window.confirm(`Удалить цикл #${id}? Это действие нельзя отменить.`);
        if (!ok) return;
        try {
          await deleteSession(id);
          showToast(`Цикл #${id} удален`, "ok");
          renderApp();
        } catch (e) {
          showToast(e.message, "error");
        }
      });
    });
  }

  if (state.page === "instruction") {
    document.getElementById("saveInstructionBtn")?.addEventListener("click", async () => {
      const content = document.getElementById("instructionInput").value;
      try {
        await api("/api/instruction", { method: "PUT", body: JSON.stringify({ content }) });
        state.instruction = await api("/api/instruction");
        showToast("Инструкция обновлена", "ok");
        renderApp();
      } catch (e) {
        showToast(e.message, "error");
      }
    });
  }

  if (state.page === "evaluations") {
    document.getElementById("loadCycleBtn")?.addEventListener("click", async () => {
      const date = document.getElementById("cycleDate").value;
      if (!date) return;
      await loadCycle(date);
      showToast(`Загружен цикл ${date}`, "ok");
      renderApp();
    });

    document.getElementById("cancelEditBtn")?.addEventListener("click", async () => {
      state.editingSessionId = null;
      await loadCycle(state.cycleDate);
      showToast("Режим редактирования выключен", "ok");
      renderApp();
    });

    if (state.me.role === "admin") {
      document.getElementById("saveRatingsBtn")?.addEventListener("click", async () => {
        const saveBtn = document.getElementById("saveRatingsBtn");
        const cycleDate = document.getElementById("cycleDate").value;
        const messageEl = document.getElementById("evalMessage");
        if (!cycleDate) {
          messageEl.textContent = "Выберите дату цикла.";
          return;
        }
        const ratings = collectAdminRatings();
        if (!ratings.length) {
          messageEl.textContent = "Выберите хотя бы одну оценку.";
          return;
        }
        try {
          saveBtn.disabled = true;
          saveBtn.textContent = "Сохраняем...";
          state.cycleDate = cycleDate;
          await submitCurrentEvaluation(ratings);
          showToast(state.editingSessionId ? "Цикл обновлен" : "Цикл сохранен", "ok");
          state.editingSessionId = null;
          await loadCycle(cycleDate);
          await refreshAfterEvaluationSave();
          renderApp();
        } catch (e) {
          messageEl.textContent = e.message;
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = "Сохранить цикл";
        }
      });
    } else {
      document.querySelectorAll("[data-metric-pick]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          const server = currentCardServer();
          if (!server) return;
          const metric = btn.getAttribute("data-metric-pick");
          const value = btn.getAttribute("data-choice-value") || "";
          const row = ensureCardRow(server.id);
          row[metric] = value;
          state.currentRatings[server.id] = normalizeRow(row);
          renderApp();
        });
      });

      document.getElementById("cardNote")?.addEventListener("input", () => saveCardSnapshot());

      document.getElementById("prevCardBtn")?.addEventListener("click", () => {
        saveCardSnapshot();
        state.cardFlow.index = Math.max(0, state.cardFlow.index - 1);
        renderApp();
      });

      document.getElementById("saveUserCardsBtn")?.addEventListener("click", async () => {
        const messageEl = document.getElementById("evalMessage");
        messageEl.textContent = "";
        const cycleDate = document.getElementById("cycleDate").value;
        if (!cycleDate) {
          messageEl.textContent = "Выберите дату цикла";
          return;
        }
        state.cycleDate = cycleDate;
        const row = saveCardSnapshot();
        const err = validateCardRow(row);
        if (err) {
          messageEl.textContent = err;
          return;
        }

        const total = activeServers().length;
        if (state.cardFlow.index < total - 1) {
          state.cardFlow.index += 1;
          renderApp();
          return;
        }

        const ratings = activeServers().map((s) => ({ serverId: s.id, ...normalizeRow(state.currentRatings[s.id]) }));
        const missing = ratings.find((r) => validateCardRow(r));
        if (missing) {
          messageEl.textContent = "Заполните обязательные поля на каждой карточке.";
          return;
        }

        const btn = document.getElementById("saveUserCardsBtn");
        try {
          btn.disabled = true;
          btn.textContent = "Сохраняем...";
          await submitCurrentEvaluation(ratings);
          showToast(state.editingSessionId ? "Цикл обновлен" : "Цикл сохранен", "ok");
          state.editingSessionId = null;
          state.cardFlow.index = 0;
          await loadCycle(cycleDate);
          await refreshAfterEvaluationSave();
          renderApp();
        } catch (e) {
          messageEl.textContent = e.message;
        } finally {
          btn.disabled = false;
          btn.textContent = "Сохранить цикл";
        }
      });
    }
  }

  if (state.page === "users" && state.me.role === "admin") {
    document.getElementById("createUserForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api("/api/users", { method: "POST", body: JSON.stringify({ username: fd.get("username"), password: fd.get("password"), role: fd.get("role") }) });
        state.users = await api("/api/users");
        showToast("Пользователь добавлен", "ok");
        renderApp();
      } catch (err) {
        document.getElementById("userMessage").textContent = err.message;
      }
    });

    document.querySelectorAll("[data-toggle-user]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-toggle-user"));
        const active = btn.getAttribute("data-active") === "1";
        await api(`/api/users/${id}`, { method: "PATCH", body: JSON.stringify({ active: !active }) });
        state.users = await api("/api/users");
        renderApp();
      });
    });
  }

  if (state.page === "servers" && state.me.role === "admin") {
    document.getElementById("createServerForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await api("/api/servers", { method: "POST", body: JSON.stringify({ name: fd.get("name") }) });
        state.servers = await api("/api/servers");
        showToast("Сервер добавлен", "ok");
        renderApp();
      } catch (e2) {
        document.getElementById("serverMessage").textContent = e2.message;
      }
    });

    document.querySelectorAll("[data-rename-server]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-rename-server"));
        const name = document.querySelector(`[data-server-name="${id}"]`)?.value || "";
        await api(`/api/servers/${id}`, { method: "PATCH", body: JSON.stringify({ name }) });
        state.servers = await api("/api/servers");
        showToast("Имя сервера обновлено (ID сохранен)", "ok");
        renderApp();
      });
    });

    document.querySelectorAll("[data-toggle-server]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.getAttribute("data-toggle-server"));
        const active = btn.getAttribute("data-active") === "1";
        await api(`/api/servers/${id}`, { method: "PATCH", body: JSON.stringify({ active: !active }) });
        state.servers = await api("/api/servers");
        renderApp();
      });
    });

    document.querySelectorAll("[data-save-rating-label]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const value = btn.getAttribute("data-save-rating-label");
        const label = document.querySelector(`[data-rating-label="${value}"]`)?.value || "";
        await api(`/api/rating-options/${value}`, { method: "PATCH", body: JSON.stringify({ label }) });
        state.config = await api("/api/config");
        showToast("Текст оценки обновлен", "ok");
        renderApp();
      });
    });
  }
}

boot();
