const ROLE_LABELS = {
  HR: "HR-администратор",
  DIRECTOR: "ИД",
  MANAGER: "Руководитель подразделения"
};

export function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function documentShell({ title, appName, body, pageClass = "" }) {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="${escapeHtml(appName)}">
  <title>${escapeHtml(title)} — ${escapeHtml(appName)}</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body class="${escapeHtml(pageClass)}">
${body}
<script src="/auth.js" defer></script>
</body>
</html>`;
}

function logo(appName) {
  return `<div class="brand"><span class="brand-mark" aria-hidden="true">✓</span><span>${escapeHtml(appName)}</span></div>`;
}

function fieldError(message) {
  return message ? `<span class="field-error" role="alert">${escapeHtml(message)}</span>` : "";
}

export function loginPage({ appName, login = "", errors = {}, message = "", blockedSeconds = 0 }) {
  const alert = message
    ? `<div class="alert alert-error" role="alert"><strong>Не удалось войти</strong><span>${escapeHtml(message)}</span>${blockedSeconds ? `<span>Повторите через ${Math.ceil(blockedSeconds / 60)} мин.</span>` : ""}</div>`
    : "";
  const body = `<main class="auth-layout">
    <section class="auth-intro">
      ${logo(appName)}
      <div class="auth-copy"><span class="eyebrow">Защищённый локальный контур</span><h1>Данные для кадровых решений</h1><p>Войдите под своей учётной записью. Доступ к разделам определяется ролью и подразделением.</p></div>
    </section>
    <section class="auth-panel" aria-labelledby="login-title">
      <div><span class="section-label">Вход в сервис</span><h2 id="login-title">С возвращением</h2><p class="muted">Введите логин и пароль</p></div>
      ${alert}
      <form method="post" action="/login" novalidate>
        <label class="field"><span>Логин</span><input name="login" autocomplete="username" value="${escapeHtml(login)}" aria-invalid="${errors.login ? "true" : "false"}" autofocus>${fieldError(errors.login)}</label>
        <label class="field"><span>Пароль</span><span class="password-control"><input type="password" name="password" autocomplete="current-password" aria-invalid="${errors.password ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.password)}</label>
        <button class="button primary" type="submit">Войти</button>
      </form>
      <p class="support-note"><a href="/forgot-password"><strong>Забыли пароль?</strong></a> Отправьте запрос HR без раскрытия существования учётной записи.</p>
    </section>
  </main>`;
  return documentShell({ title: "Вход", appName, body, pageClass: "auth-page" });
}

export function recoveryPage({ appName, sent = false }) {
  const body = `<main class="auth-layout compact"><section class="auth-intro">${logo(appName)}<div class="auth-copy"><span class="eyebrow">Восстановление доступа</span><h1>Запрос для HR</h1><p>Если активная запись найдена, HR увидит запрос и безопасно передаст новый временный пароль.</p></div></section><section class="auth-panel"><h2>Забыли пароль?</h2>${sent ? `<div class="alert alert-success" role="status">Если учётная запись найдена, запрос передан HR.</div>` : `<form method="post" action="/forgot-password"><label class="field"><span>Логин или рабочая почта</span><input name="identifier" required></label><button class="button primary" type="submit">Отправить запрос</button></form>`}<a class="button ghost" href="/login">Вернуться ко входу</a></section></main>`;
  return documentShell({ title: "Восстановление доступа", appName, body, pageClass: "auth-page" });
}

export function passwordPage({ appName, session, required = false, errors = {}, success = false }) {
  const body = `<main class="auth-layout compact">
    <section class="auth-intro">
      ${logo(appName)}
      <div class="auth-copy"><span class="eyebrow">Безопасность</span><h1>${required ? "Создайте новый пароль" : "Смените пароль"}</h1><p>${required ? "Временный пароль действует один раз. После смены откроется интерфейс вашей роли." : "После сохранения остальные ваши сеансы завершатся."}</p></div>
    </section>
    <section class="auth-panel" aria-labelledby="password-title">
      <div><span class="section-label">${escapeHtml(ROLE_LABELS[session.role])}</span><h2 id="password-title">${required ? "Новый постоянный пароль" : "Безопасность профиля"}</h2><p class="muted">Не менее 10 символов, минимум одна буква и одна цифра</p></div>
      ${success ? `<div class="alert alert-success" role="status">Пароль успешно изменён</div>` : ""}
      <form method="post" action="${required ? "/change-password" : "/security"}" novalidate>
        <input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}">
        <label class="field"><span>${required ? "Временный пароль" : "Текущий пароль"}</span><span class="password-control"><input type="password" name="currentPassword" autocomplete="current-password" aria-invalid="${errors.currentPassword || errors.temporaryPassword ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.currentPassword || errors.temporaryPassword)}</label>
        <label class="field"><span>Новый пароль</span><span class="password-control"><input type="password" name="newPassword" autocomplete="new-password" aria-invalid="${errors.newPassword ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.newPassword)}</label>
        <label class="field"><span>Повторите новый пароль</span><span class="password-control"><input type="password" name="repeatedPassword" autocomplete="new-password" aria-invalid="${errors.repeatedPassword ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.repeatedPassword)}</label>
        <button class="button primary" type="submit">Сохранить новый пароль</button>
      </form>
      <form method="post" action="/logout" class="logout-inline"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form>
    </section>
  </main>`;
  return documentShell({ title: required ? "Создайте новый пароль" : "Безопасность", appName, body, pageClass: "auth-page" });
}

function navItems(session, activePath) {
  const items = [
    ["/dashboard", "Дашборд персонала", ["HR", "DIRECTOR", "MANAGER"]],
    ["/planning", "Планирование персонала", ["HR", "DIRECTOR", "MANAGER"]],
    ["/uploads", "Загрузка данных", ["HR"]],
    ["/users", "Пользователи", ["HR"]]
  ];
  return items
    .filter(([, , roles]) => roles.includes(session.role))
    .map(([path, label]) => `<a class="nav-link ${path === activePath ? "active" : ""}" href="${path}">${escapeHtml(label)}</a>`)
    .join("");
}

export function workspacePage({ appName, session, path, title, description, flash = "" }) {
  const scope = session.role === "MANAGER" ? `Подразделение ${session.department_code}` : "Вся компания";
  const body = `<div class="app-shell">
    <aside class="sidebar">
      ${logo(appName)}
      <nav aria-label="Главное меню">${navItems(session, path)}</nav>
      <div class="profile-card"><span class="avatar">${escapeHtml(session.first_name[0])}${escapeHtml(session.last_name[0])}</span><div><strong>${escapeHtml(session.first_name)} ${escapeHtml(session.last_name)}</strong><span>${escapeHtml(ROLE_LABELS[session.role])}</span></div></div>
    </aside>
    <main class="workspace">
      <header class="workspace-header"><div><span class="section-label">${escapeHtml(scope)}</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(description)}</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>
      ${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}
      <section class="stage-card"><span class="stage-icon" aria-hidden="true">✓</span><div><span class="section-label">Этап 2 · Авторизация</span><h2>Доступ подтверждён</h2><p>Сеанс и права проверены на сервере. Содержимое этого раздела будет подключено на следующих этапах Roadmap.</p></div><dl><div><dt>Роль</dt><dd>${escapeHtml(ROLE_LABELS[session.role])}</dd></div><div><dt>Область доступа</dt><dd>${escapeHtml(scope)}</dd></div><div><dt>Сеанс</dt><dd>Активен</dd></div></dl></section>
    </main>
  </div>`;
  return documentShell({ title, appName, body, pageClass: "app-page" });
}

export function storagePage({ appName, session, summary, flash = "" }) {
  const versionRows = summary.versions.map((version) => `<tr>
    <td><strong>${escapeHtml(version.source_type)}</strong><span>${version.is_synthetic ? "Синтетический файл" : "Исходный файл"}</span></td>
    <td>${escapeHtml(version.periods.join(", ") || "Не указан")}</td>
    <td><code>${escapeHtml(version.id)}</code><span>Загрузка ${escapeHtml(version.upload_id)} · версия ${version.version_number}</span></td>
    <td>${escapeHtml(version.original_filename)}<span>${version.size_bytes} байт</span></td>
    <td><a class="button secondary" href="/uploads/versions/${encodeURIComponent(version.id)}/original">Скачать оригинал</a></td>
  </tr>`).join("");
  const unverified = [...new Set(summary.versions.flatMap((version) => version.unverifiedFields))];
  const body = `<div class="app-shell">
    <aside class="sidebar">${logo(appName)}<nav aria-label="Главное меню">${navItems(session, "/uploads")}</nav><div class="profile-card"><span class="avatar">${escapeHtml(session.first_name[0])}${escapeHtml(session.last_name[0])}</span><div><strong>${escapeHtml(session.first_name)} ${escapeHtml(session.last_name)}</strong><span>${escapeHtml(ROLE_LABELS[session.role])}</span></div></div></aside>
    <main class="workspace">
      <header class="workspace-header"><div><span class="section-label">Этап 4 · Инструменты администратора</span><h1>Загрузка данных</h1><p class="muted">Проверка Excel, публикация и история версий</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>
      ${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Новая загрузка</span><h2>Проверить файл движения персонала</h2></div><a class="button secondary" href="/uploads/template">Скачать шаблон</a></div>
      <form method="post" action="/uploads/preview" enctype="multipart/form-data" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Период</span><input name="period" type="month" required></label><label class="field"><span>Excel до 10 МиБ</span><input name="file" type="file" accept=".xlsx" required></label><button class="button primary" type="submit">Проверить файл</button></form></section>
      <div class="summary-grid"><article><span>Версии</span><strong>${summary.counts.upload_versions}</strong></article><article><span>Показатели</span><strong>${summary.counts.metric_values}</strong></article><article><span>Вакансии</span><strong>${summary.counts.vacancy_snapshots}</strong></article><article><span>Планы</span><strong>${summary.counts.plans}</strong></article></div>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Сохранённые версии</span><h2>Оригиналы и идентификаторы</h2></div><span class="status-pill">Целостность проверена</span></div><div class="table-scroll"><table><thead><tr><th>Источник</th><th>Период</th><th>Идентификатор версии</th><th>Файл</th><th></th></tr></thead><tbody>${versionRows}</tbody></table></div></section>
      <section class="notice"><strong>Поля требуют сверки с обезличенными Excel</strong><p>Используются синтетические файлы. Пока не подтверждены: ${escapeHtml(unverified.join(", "))}.</p></section>
    </main>
  </div>`;
  return documentShell({ title: "Загрузка данных", appName, body, pageClass: "app-page" });
}

function appFrame({ appName, session, activePath, title, subtitle, content, stageLabel = "Этап 4 · Инструменты администратора" }) {
  return documentShell({ title, appName, pageClass: "app-page", body: `<div class="app-shell"><aside class="sidebar">${logo(appName)}<nav aria-label="Главное меню">${navItems(session, activePath)}</nav><div class="profile-card"><span class="avatar">${escapeHtml(session.first_name[0])}${escapeHtml(session.last_name[0])}</span><div><strong>${escapeHtml(session.first_name)} ${escapeHtml(session.last_name)}</strong><span>${escapeHtml(ROLE_LABELS[session.role])}</span></div></div></aside><main class="workspace"><header class="workspace-header"><div><span class="section-label">${escapeHtml(stageLabel)}</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(subtitle)}</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>${content}</main></div>` });
}

export function importPreviewPage({ appName, session, preview, error = "", rowErrors = [] }) {
  const rows = preview?.sample?.map((metric) => `<tr><td>${escapeHtml(metric.scopeCode)}</td><td>${escapeHtml(metric.periodId)}</td><td>${escapeHtml(metric.metricCode)}</td><td>${escapeHtml(metric.value)}</td><td>${escapeHtml(metric.unit)}</td></tr>`).join("") || "";
  const mapping = preview ? Object.entries(preview.mapping).map(([source, target]) => `${escapeHtml(source)} → ${escapeHtml(target)}`).join(" · ") : "";
  const content = `${error ? `<div class="alert alert-error" role="alert"><strong>Файл не прошёл проверку</strong><span>${escapeHtml(error)}</span>${rowErrors.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div><a class="button secondary" href="/uploads">Вернуться к загрузке</a>` : `<div class="alert alert-success" role="status"><strong>Файл проверен</strong><span>${preview.rows} строк, ${preview.metrics} значений. Проверка: ${escapeHtml(new Date(preview.createdAt).toLocaleString("ru-RU"))}</span></div><div class="summary-grid"><article><span>Добавлено значений</span><strong>${preview.totals.added}</strong></article><article><span>Обновлено значений</span><strong>${preview.totals.updated}</strong></article><article><span>Пропущено без изменений</span><strong>${preview.totals.skipped}</strong></article><article><span>Ошибок</span><strong>0</strong></article></div><section class="notice"><strong>Сопоставление столбцов</strong><p>${mapping}</p></section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Предпросмотр</span><h2>${escapeHtml(preview.filename)}</h2></div><span class="status-pill">${escapeHtml(preview.period)}</span></div><div class="table-scroll"><table><thead><tr><th>Подразделение</th><th>Период</th><th>Показатель</th><th>Значение</th><th>Единица</th></tr></thead><tbody>${rows}</tbody></table></div><form method="post" action="/uploads/publish" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="previewId" value="${escapeHtml(preview.id)}"><label class="field"><span>ID загрузки для исправления</span><input name="uploadId" value="${escapeHtml(preview.suggestedUploadId || "")}" ${preview.totals.updated ? "required" : ""}></label><label class="field"><span>Причина исправления${preview.totals.updated ? " (обязательно)" : ""}</span><input name="correctionReason" ${preview.totals.updated ? "required" : ""}></label><button class="button primary" type="submit">${preview.totals.added === 0 && preview.totals.updated === 0 ? "Завершить без новой версии" : "Опубликовать"}</button><a class="button secondary" href="/uploads">Проверить ещё раз</a></form></section>`}`;
  return appFrame({ appName, session, activePath: "/uploads", title: "Предпросмотр импорта", subtitle: "Публикация доступна только после успешной проверки", content });
}

export function importMappingPage({ appName, session, draft }) {
  const options = ["", ...draft.fields].map((field) => `<option value="${escapeHtml(field)}">${escapeHtml(field || "Не сопоставлено")}</option>`).join("");
  const fields = draft.headers.map((header, index) => `<label class="field"><span>${escapeHtml(header)} · пример: ${escapeHtml(draft.examples[header])}</span><select name="map_${index}">${options.replace(`value="${escapeHtml(draft.suggestions[header] || "")}"`, `value="${escapeHtml(draft.suggestions[header] || "")}" selected`)}</select><input type="hidden" name="header_${index}" value="${escapeHtml(header)}"></label>`).join("");
  const content = `<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Шаг 2 из 3</span><h2>Сопоставьте столбцы</h2><p class="muted">Предложены эталонные, ранее сохранённые и известные названия. Проверьте каждый пример.</p></div><span class="status-pill">${escapeHtml(draft.filename)}</span></div><form method="post" action="/uploads/mapping" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="draftId" value="${escapeHtml(draft.id)}"><input type="hidden" name="headerCount" value="${draft.headers.length}">${fields}<button class="button primary" type="submit">Проверить данные</button><a class="button secondary" href="/uploads">Заменить файл</a></form></section>`;
  return appFrame({ appName, session, activePath: "/uploads", title: "Сопоставление столбцов", subtitle: `Движение сотрудников · ${draft.period} · лист «${draft.sheetName}»`, content });
}

export function usersPage({ appName, session, users, notifications, audit, flash = "", error = "", temporaryPassword = "", idleMinutes = 30 }) {
  const rows = users.map((user) => `<tr><td><strong>${escapeHtml(user.first_name)} ${escapeHtml(user.last_name)}</strong><span>${escapeHtml(user.login)} · ${escapeHtml(user.email)}</span></td><td>${escapeHtml(ROLE_LABELS[user.role])}${user.department_code ? `<span>${escapeHtml(user.department_code)}</span>` : ""}</td><td><span class="status-pill">${user.status === "ACTIVE" ? "Активен" : "Архив"}</span></td><td><div class="row-actions"><a class="button secondary" href="/users/${encodeURIComponent(user.id)}">Изменить</a><form method="post" action="/users/${encodeURIComponent(user.id)}/${user.status === "ACTIVE" ? "archive" : "restore"}"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">${user.status === "ACTIVE" ? "В архив" : "Восстановить"}</button></form>${user.status === "ACTIVE" ? `<form method="post" action="/users/${encodeURIComponent(user.id)}/reset"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Сбросить пароль</button></form>` : ""}</div></td></tr>`).join("");
  const recoveryRows = notifications.requests.map((item) => `${escapeHtml(item.created_at)} — ${escapeHtml(item.first_name)} ${escapeHtml(item.last_name)} (${escapeHtml(item.login)})`).join("<br>") || "Открытых запросов нет";
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}${temporaryPassword ? `<div class="alert alert-warning" role="alert"><strong>Временный пароль показан один раз</strong><code>${escapeHtml(temporaryPassword)}</code><span>Передайте его пользователю безопасным способом. Срок — 72 часа.</span></div>` : ""}<div class="summary-grid"><article><span>Пользователи</span><strong>${users.length}</strong></article><article><span>Запросы восстановления</span><strong>${notifications.requests.length}</strong></article><article><span>Временные пароли</span><strong>${notifications.expiring.length}</strong></article><article><span>Записи аудита</span><strong>${audit.length}</strong></article></div><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Учётные записи</span><h2>Пользователи и доступ</h2></div><a class="button primary" href="/users/new">Добавить пользователя</a></div><div class="table-scroll"><table><thead><tr><th>Пользователь</th><th>Роль</th><th>Статус</th><th>Действия</th></tr></thead><tbody>${rows}</tbody></table></div></section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Безопасность</span><h2>Сеансы и запросы</h2></div></div><p>${recoveryRows}</p><form method="post" action="/users/settings" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Завершать неактивный сеанс через, минут</span><input type="number" min="5" max="1440" name="idleMinutes" value="${escapeHtml(idleMinutes)}"></label><button class="button secondary" type="submit">Сохранить настройку</button></form></section><section class="notice"><strong>Последние действия</strong><p>${audit.slice(0, 5).map((item) => `${escapeHtml(item.created_at)} — ${escapeHtml(item.action)}`).join("<br>") || "Действий пока нет"}</p></section>`;
  return appFrame({ appName, session, activePath: "/users", title: "Пользователи", subtitle: "Учётные записи, восстановление и аудит", content });
}

export function userFormPage({ appName, session, user = {}, errors = {}, message = "" }) {
  const edit = Boolean(user.id);
  const input = (name, label, value = "", type = "text") => `<label class="field"><span>${label}</span><input name="${name}" type="${type}" value="${escapeHtml(value)}" aria-invalid="${errors[name] ? "true" : "false"}" required>${fieldError(errors[name])}</label>`;
  const content = `${message ? `<div class="alert alert-error" role="alert">${escapeHtml(message)}</div>` : ""}<section class="storage-panel"><form method="post" action="${edit ? `/users/${encodeURIComponent(user.id)}` : "/users/new"}" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}">${input("firstName", "Имя", user.first_name)}${input("lastName", "Фамилия", user.last_name)}${input("email", "Рабочая почта", user.email, "email")}${input("login", "Логин", user.login)}<label class="field"><span>Роль</span><select name="role"><option value="HR" ${user.role === "HR" ? "selected" : ""}>HR-администратор</option><option value="DIRECTOR" ${user.role === "DIRECTOR" ? "selected" : ""}>ИД</option><option value="MANAGER" ${user.role === "MANAGER" ? "selected" : ""}>Руководитель подразделения</option></select>${fieldError(errors.role)}</label>${input("departmentCode", "Подразделение (для руководителя)", user.department_code)}<button class="button primary" type="submit">${edit ? "Сохранить" : "Создать пользователя"}</button><a class="button secondary" href="/users">Отмена</a></form></section>`;
  return appFrame({ appName, session, activePath: "/users", title: edit ? "Изменить пользователя" : "Новый пользователь", subtitle: "Права начинают действовать сразу после сохранения", content });
}

function formatMetric(metric) {
  if (metric.value === null) return "Нет данных";
  const value = Number.isInteger(metric.value) ? metric.value : Number(metric.value.toFixed(2));
  return `${value} ${metric.displayUnit}`;
}

function formatComparison(metric, compareId) {
  if (!compareId) return "Сравнение не выбрано";
  if (metric.compareValue === null) return "Нет данных";
  return `${metric.delta > 0 ? "+" : ""}${Number(metric.delta.toFixed(2))} ${metric.code === "turnover" || metric.code === "staffing" ? "п. п." : metric.displayUnit}`;
}

function formatDateTime(value) {
  if (!value) return "Нет данных";
  return new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Moscow" }).format(new Date(value));
}

function trendChart(metric) {
  if (!metric.trend?.length) return `<p class="muted">Нет данных для динамики.</p>`;
  const values = metric.trend.map((point) => Number(point.value));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  const coordinates = metric.trend.map((point, index) => {
    const x = metric.trend.length === 1 ? 50 : 4 + (index / (metric.trend.length - 1)) * 92;
    const y = 88 - ((Number(point.value) - minimum) / range) * 72;
    return { ...point, x, y };
  });
  const line = coordinates.map((point) => `${point.x},${point.y}`).join(" ");
  const points = coordinates.map((point) => `<button class="chart-point" type="button" style="--point-x:${point.x}%;--point-y:${point.y}%" aria-label="${escapeHtml(`${point.period_id}: ${point.value} ${metric.displayUnit}`)}"><span>${escapeHtml(point.period_id)} · ${escapeHtml(point.value)} ${escapeHtml(metric.displayUnit)}</span></button>`).join("");
  return `<div class="trend-chart" role="img" aria-label="Динамика показателя ${escapeHtml(metric.label)}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="${line}"></polyline></svg>${points}</div>`;
}

export function dashboardPage({ appName, session, dashboard, departments, directorOverview = null, error = "", flash = "" }) {
  const cards = dashboard.metrics.map((metric) => `<article class="metric-card"><span>${escapeHtml(metric.label)}</span><strong>${escapeHtml(formatMetric(metric))}</strong><small>${escapeHtml(formatComparison(metric, dashboard.compareId))}</small><small>Обновлено: ${escapeHtml(formatDateTime(metric.publishedAt))}</small></article>`).join("");
  const scopeOptions = departments.map((department) => `<option value="${escapeHtml(department.code)}" ${department.code === dashboard.scopeCode ? "selected" : ""}>${escapeHtml(department.name)}</option>`).join("");
  const filters = `<form method="get" action="/dashboard" class="filter-form" data-loading-form>${session.role === "MANAGER" ? `<input type="hidden" name="department" value="${escapeHtml(session.department_code)}">` : `<label class="field"><span>Разрез</span><select name="department">${scopeOptions}</select></label>`}<label class="field"><span>Тип периода</span><select name="periodType"><option value="MONTH" ${dashboard.periodType === "MONTH" ? "selected" : ""}>Месяц</option><option value="YEAR" ${dashboard.periodType === "YEAR" ? "selected" : ""}>Год</option></select></label><label class="field"><span>Период</span><input name="period" value="${escapeHtml(dashboard.periodId)}" inputmode="numeric" required></label><label class="field"><span>Сравнить с</span><input name="compare" value="${escapeHtml(dashboard.compareId)}" inputmode="numeric"></label><button class="button primary" type="submit">Показать</button><span class="loading-status" role="status" hidden>Загружаем данные…</span></form>`;
  const vacancyRows = dashboard.vacancies.map((vacancy) => `<tr><td>${escapeHtml(vacancy.vacancy_id)}</td><td>${escapeHtml(vacancy.status)}</td><td>${escapeHtml(vacancy.opened_on)}</td><td>${escapeHtml(vacancy.planned_close_on)}</td><td>${escapeHtml(vacancy.actual_close_on || "—")}</td></tr>`).join("");
  const charts = dashboard.metrics.map((metric) => `<article class="analytics-card"><div><span class="section-label">${escapeHtml(metric.label)}</span><h3>${escapeHtml(metric.displayUnit)}</h3></div>${trendChart(metric)}</article>`).join("");
  const hasValues = dashboard.metrics.some((metric) => metric.value !== null);
  const planningLink = dashboard.periodType === "MONTH" ? `<a class="button secondary" href="/planning?month=${encodeURIComponent(dashboard.periodId)}">Перейти к планированию</a>` : "";
  const directorSection = directorOverview ? (() => {
    const metricHeaders = directorOverview.company.metrics.map((metric) => `<th>${escapeHtml(metric.label)}</th>`).join("");
    const rows = directorOverview.departments.map((department) => `<tr><td><a href="/dashboard?department=${encodeURIComponent(department.code)}&periodType=${encodeURIComponent(dashboard.periodType)}&period=${encodeURIComponent(dashboard.periodId)}&compare=${encodeURIComponent(dashboard.compareId)}"><strong>${escapeHtml(department.name)}</strong><span>${escapeHtml(department.code)}</span></a></td>${department.dashboard.metrics.map((metric) => `<td>${escapeHtml(formatMetric(metric))}<span>${escapeHtml(formatComparison(metric, dashboard.compareId))}</span></td>`).join("")}</tr>`).join("");
    const missing = directorOverview.hasCompanySummary ? "" : `<div class="alert alert-warning" role="status"><strong>Нет готовой сводки компании</strong><span>Подразделения показаны отдельно. Итог компании не рассчитывается из их значений.</span></div>`;
    return `${missing}<section class="storage-panel director-overview"><div class="panel-heading"><div><span class="section-label">Разрез компании</span><h2>Подразделения за выбранный период</h2><p class="muted">Сводка компании поступает готовой и не складывается из строк подразделений.</p></div><a class="button secondary" href="/planning">Состояние планов</a></div><div class="table-scroll"><table><thead><tr><th>Подразделение</th>${metricHeaders}</tr></thead><tbody>${rows}</tbody></table></div></section>`;
  })() : "";
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert"><strong>Не удалось обновить данные</strong><span>${escapeHtml(error)}</span><a href="/dashboard" class="button secondary">Повторить</a></div>` : ""}<section class="storage-panel">${filters}</section>${hasValues ? `<section class="metrics-grid">${cards}</section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Динамика</span><h2>История опубликованных значений</h2></div><span class="muted">Данные на ${escapeHtml(formatDateTime(dashboard.updatedAt))}</span></div><div class="analytics-grid">${charts}</div></section>` : `<section class="empty-state"><h2>Нет данных за выбранный период</h2><p>Выберите другой период или дождитесь публикации HR.</p></section>`}${directorSection}<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Вакансии</span><h2>Снимок за выбранный месяц</h2></div>${planningLink}</div>${dashboard.periodType !== "MONTH" ? `<p class="muted">Реестр доступен только для месяца.</p>` : vacancyRows ? `<div class="table-scroll vacancy-table"><table><thead><tr><th>ID</th><th>Статус</th><th>Дата открытия</th><th>План закрытия</th><th>Факт закрытия</th></tr></thead><tbody>${vacancyRows}</tbody></table></div>` : `<p class="muted">Нет данных за выбранный месяц. Готовое количество вакансий остаётся в карточке выше.</p>`}</section>`;
  const scopeLabel = dashboard.scopeCode === "COMPANY" ? "Вся компания" : departments.find((item) => item.code === dashboard.scopeCode)?.name || dashboard.scopeCode;
  return appFrame({ appName, session, activePath: "/dashboard", title: "Дашборд персонала", subtitle: `${scopeLabel} · ${dashboard.periodId}`, content, stageLabel: session.role === "MANAGER" ? "Этап 6 · Рабочее место руководителя" : session.role === "DIRECTOR" ? "Этап 7 · Сводка исполнительного директора" : "Этап 5 · Сквозной сценарий" });
}

export function planningPage({ appName, session, plans, flash = "", error = "", nextMonth, draft = {} }) {
  const stateLabels = { DRAFT: "Черновик", PENDING_CONFIRMATION: "Ожидает подтверждения", CONFIRMED: "Подтверждён" };
  const rows = plans.map((plan) => {
    const canEdit = session.role === "MANAGER" && plan.department_code === session.department_code && plan.month > new Date().toISOString().slice(0, 7);
    const attempted = draft.month === plan.month && draft.departmentCode === plan.department_code ? draft.plannedHeadcount : plan.planned_headcount;
    const actions = canEdit ? `<div class="row-actions"><details class="edit-plan" ${draft.month === plan.month ? "open" : ""}><summary class="button secondary">Изменить план</summary><form method="post" action="/planning/save" data-loading-form><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="departmentCode" value="${escapeHtml(plan.department_code)}"><input type="hidden" name="month" value="${escapeHtml(plan.month)}"><input type="hidden" name="expectedVersion" value="${plan.version}"><label class="field"><span>Плановая численность</span><input class="compact-input" name="plannedHeadcount" type="number" min="0" value="${escapeHtml(attempted)}" required></label><button class="button secondary" type="submit">Сохранить</button></form></details>${plan.state !== "CONFIRMED" ? `<form method="post" action="/planning/${encodeURIComponent(plan.id)}/confirm" data-loading-form><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="expectedVersion" value="${plan.version}"><button class="button primary" type="submit">Подтвердить</button></form>` : ""}</div>` : "Только просмотр";
    return `<tr><td><strong>${escapeHtml(plan.department_code)}</strong><span>${escapeHtml(plan.month)}</span></td><td><a href="/dashboard?department=${encodeURIComponent(plan.department_code)}&period=${encodeURIComponent(plan.month)}">${plan.actual_headcount === null ? "Нет данных" : escapeHtml(plan.actual_headcount)}</a></td><td>${escapeHtml(plan.planned_headcount)}</td><td>${plan.actual_headcount === null ? "Нет данных" : escapeHtml(plan.actual_headcount - plan.planned_headcount)}</td><td>${plan.vacancies === null ? "Нет данных" : escapeHtml(plan.vacancies)}</td><td>${plan.staffing === null ? "Нет данных" : `${escapeHtml(plan.staffing)} %`}</td><td>${plan.dismissals === null ? "Нет данных" : escapeHtml(plan.dismissals)}</td><td><span class="status-pill">${escapeHtml(stateLabels[plan.state] || plan.state)}</span>${plan.confirmed_at ? `<span>${escapeHtml(formatDateTime(plan.confirmed_at))}</span>` : ""}</td><td>${actions}</td></tr>`;
  }).join("");
  const hasNextPlan = plans.some((plan) => plan.department_code === session.department_code && plan.month === nextMonth);
  const newPlan = session.role === "MANAGER" && !hasNextPlan ? `<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Следующий месяц</span><h2>План ещё не задан</h2></div></div><p class="muted">Введите плановую численность подразделения.</p><form method="post" action="/planning/save" class="admin-form" data-loading-form><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="departmentCode" value="${escapeHtml(session.department_code)}"><input type="hidden" name="expectedVersion" value="0"><label class="field"><span>Месяц</span><input name="month" type="month" value="${escapeHtml(draft.month || nextMonth)}" required></label><label class="field"><span>Плановая численность</span><input name="plannedHeadcount" type="number" min="0" value="${escapeHtml(draft.plannedHeadcount || "")}" required></label><button class="button primary" type="submit">Сохранить план</button></form></section>` : "";
  const directorSummary = session.role === "DIRECTOR" ? `<section class="summary-grid plan-summary"><article><span>Всего планов</span><strong>${plans.length}</strong></article><article><span>Подтверждены</span><strong>${plans.filter((plan) => plan.state === "CONFIRMED").length}</strong></article><article><span>Ожидают подтверждения</span><strong>${plans.filter((plan) => plan.state === "PENDING_CONFIRMATION").length}</strong></article><article><span>Режим</span><strong class="summary-word">Только просмотр</strong></article></section>` : "";
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert"><strong>План не сохранён</strong><span>${escapeHtml(error)}</span><span>Последнее сохранённое значение осталось без изменений.</span></div>` : ""}${directorSummary}${newPlan}<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Планы подразделений</span><h2>План, факт и подтверждение</h2></div></div>${rows ? `<div class="table-scroll planning-table"><table><thead><tr><th>Подразделение и месяц</th><th>Факт</th><th>План</th><th>Отклонение</th><th>Вакансии</th><th>Укомплектованность</th><th>Увольнения</th><th>Состояние</th><th>Действия</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="empty-state"><h3>План ещё не задан</h3><p>Данные появятся после сохранения первого будущего плана.</p></div>`}</section>`;
  return appFrame({ appName, session, activePath: "/planning", title: "Планирование персонала", subtitle: session.role === "MANAGER" ? `Подразделение ${session.department_code}` : "Состояние планов подразделений", content, stageLabel: session.role === "MANAGER" ? "Этап 6 · Рабочее место руководителя" : session.role === "DIRECTOR" ? "Этап 7 · Сводка исполнительного директора" : "Этап 5 · Сквозной сценарий" });
}

export function errorPage({ appName, statusCode, title, message, requestId, signedIn = false, actionHref = "", actionLabel = "" }) {
  const destination = actionHref || (signedIn ? "/" : "/login");
  const label = actionLabel || (signedIn ? "Вернуться в доступный раздел" : "Перейти ко входу");
  const body = `<main class="error-layout">${logo(appName)}<section class="error-card"><span class="error-code">${statusCode}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p class="request-id">Идентификатор запроса: ${escapeHtml(requestId)}</p><a class="button primary" href="${escapeHtml(destination)}">${escapeHtml(label)}</a></section></main>`;
  return documentShell({ title, appName, body, pageClass: "auth-page" });
}

export function homePath(session) {
  if (session.role === "HR") return "/users";
  if (session.role === "DIRECTOR") return "/dashboard?scope=company";
  return `/dashboard?department=${encodeURIComponent(session.department_code)}`;
}
