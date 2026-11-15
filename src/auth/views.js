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
      <p class="support-note"><strong>Забыли пароль?</strong> Обратитесь к HR. Запросы восстановления появятся в разделе «Пользователи» на этапе 4.</p>
    </section>
  </main>`;
  return documentShell({ title: "Вход", appName, body, pageClass: "auth-page" });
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

export function storagePage({ appName, session, summary }) {
  const versionRows = summary.versions.map((version) => `<tr>
    <td><strong>${escapeHtml(version.source_type)}</strong><span>${version.is_synthetic ? "Синтетический файл" : "Исходный файл"}</span></td>
    <td>${escapeHtml(version.periods.join(", ") || "Не указан")}</td>
    <td><code>${escapeHtml(version.id)}</code></td>
    <td>${escapeHtml(version.original_filename)}<span>${version.size_bytes} байт</span></td>
    <td><a class="button secondary" href="/uploads/versions/${encodeURIComponent(version.id)}/original">Скачать оригинал</a></td>
  </tr>`).join("");
  const unverified = [...new Set(summary.versions.flatMap((version) => version.unverifiedFields))];
  const body = `<div class="app-shell">
    <aside class="sidebar">${logo(appName)}<nav aria-label="Главное меню">${navItems(session, "/uploads")}</nav><div class="profile-card"><span class="avatar">${escapeHtml(session.first_name[0])}${escapeHtml(session.last_name[0])}</span><div><strong>${escapeHtml(session.first_name)} ${escapeHtml(session.last_name)}</strong><span>${escapeHtml(ROLE_LABELS[session.role])}</span></div></div></aside>
    <main class="workspace">
      <header class="workspace-header"><div><span class="section-label">Этап 3 · Бизнес-хранение</span><h1>Загрузка данных</h1><p class="muted">Локальная база, версии и оригиналы файлов</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>
      <div class="summary-grid"><article><span>Версии</span><strong>${summary.counts.upload_versions}</strong></article><article><span>Показатели</span><strong>${summary.counts.metric_values}</strong></article><article><span>Вакансии</span><strong>${summary.counts.vacancy_snapshots}</strong></article><article><span>Планы</span><strong>${summary.counts.plans}</strong></article></div>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Сохранённые версии</span><h2>Оригиналы и идентификаторы</h2></div><span class="status-pill">Целостность проверена</span></div><div class="table-scroll"><table><thead><tr><th>Источник</th><th>Период</th><th>Идентификатор версии</th><th>Файл</th><th></th></tr></thead><tbody>${versionRows}</tbody></table></div></section>
      <section class="notice"><strong>Поля требуют сверки с обезличенными Excel</strong><p>Используются синтетические файлы. Пока не подтверждены: ${escapeHtml(unverified.join(", "))}.</p><p>Выбор и разбор <code>.xlsx</code>, предпросмотр и публикация появятся на этапе 4.</p></section>
    </main>
  </div>`;
  return documentShell({ title: "Загрузка данных", appName, body, pageClass: "app-page" });
}

export function errorPage({ appName, statusCode, title, message, requestId, signedIn = false }) {
  const body = `<main class="error-layout">${logo(appName)}<section class="error-card"><span class="error-code">${statusCode}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p class="request-id">Идентификатор запроса: ${escapeHtml(requestId)}</p><a class="button primary" href="${signedIn ? "/" : "/login"}">${signedIn ? "Вернуться в доступный раздел" : "Перейти ко входу"}</a></section></main>`;
  return documentShell({ title, appName, body, pageClass: "auth-page" });
}

export function homePath(session) {
  if (session.role === "HR") return "/users";
  if (session.role === "DIRECTOR") return "/dashboard?scope=company";
  return `/dashboard?department=${encodeURIComponent(session.department_code)}`;
}
