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

function logo(appName, sidebar = false) {
  return `<div class="brand"><img class="brand-logo" src="/brand-logo" alt="Логотип ${escapeHtml(appName)}"${sidebar ? ` style="width:198px;max-width:100%;height:72px;flex:0 1 198px"` : ""}></div>`;
}

function sidebarToggle() {
  return `<button class="sidebar-toggle" type="button" data-sidebar-toggle aria-label="Скрыть левую панель" aria-expanded="true" title="Скрыть левую панель"><span aria-hidden="true">‹</span></button>`;
}

function profileCard(session) {
  return `<div class="profile-card"><div><strong>${escapeHtml(session.last_name)} ${escapeHtml(session.first_name)}</strong></div></div>`;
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
  const body = `<main class="auth-layout compact"><section class="auth-intro">${logo(appName)}<div class="auth-copy"><span class="eyebrow">Восстановление доступа</span><h1>Новый пароль по защищённой ссылке</h1><p>Если активная запись найдена, одноразовая ссылка придёт на рабочую почту, а HR получит уведомление без секретов.</p></div></section><section class="auth-panel"><h2>Забыли пароль?</h2>${sent ? `<div class="alert alert-success" role="status">Если учётная запись найдена, письмо отправлено на рабочую почту.</div>` : `<form method="post" action="/forgot-password"><label class="field"><span>Логин или рабочая почта</span><input name="identifier" required></label><button class="button primary" type="submit">Получить ссылку</button></form>`}<a class="button ghost" href="/login">Вернуться ко входу</a></section></main>`;
  return documentShell({ title: "Восстановление доступа", appName, body, pageClass: "auth-page" });
}

export function resetPasswordPage({ appName, valid = false, errors = {}, success = false }) {
  const content = success
    ? `<div class="alert alert-success" role="status">Новый пароль сохранён. Все прежние сеансы завершены.</div><a class="button primary" href="/login">Перейти ко входу</a>`
    : valid
      ? `<form method="post" action="/reset-password" novalidate><label class="field"><span>Новый пароль</span><span class="password-control"><input type="password" name="newPassword" autocomplete="new-password" aria-invalid="${errors.newPassword ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.newPassword)}</label><label class="field"><span>Повторите новый пароль</span><span class="password-control"><input type="password" name="repeatedPassword" autocomplete="new-password" aria-invalid="${errors.repeatedPassword ? "true" : "false"}"><button class="password-toggle" type="button" data-password-toggle aria-label="Показать пароль">Показать</button></span>${fieldError(errors.repeatedPassword)}</label>${errors.form ? `<div class="alert alert-error" role="alert">${escapeHtml(errors.form)}</div>` : ""}<button class="button primary" type="submit">Сохранить новый пароль</button></form>`
      : `<div class="alert alert-error" role="alert">Ссылка недействительна или срок её действия истёк.</div><a class="button primary" href="/forgot-password">Запросить новую ссылку</a>`;
  const body = `<main class="auth-layout compact"><section class="auth-intro">${logo(appName)}<div class="auth-copy"><span class="eyebrow">Безопасность</span><h1>Установите новый пароль</h1><p>Не менее 10 символов, минимум одна буква и одна цифра. Ссылка работает только один раз.</p></div></section><section class="auth-panel"><h2>Восстановление доступа</h2>${content}</section></main>`;
  return documentShell({ title: "Новый пароль", appName, body, pageClass: "auth-page" });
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
    ["/dashboard", "Дашборд персонала", ["HR", "MANAGER", "DIRECTOR"]],
    ["/uploads", "Загрузка данных", ["HR"]],
    ["/users", "Пользователи", ["HR"]],
    ["/branding", "Логотип", ["HR"]]
  ];
  return items
    .filter(([, , roles]) => roles.includes(session.role))
    .map(([path, label]) => `<a class="nav-link ${path === activePath ? "active" : ""}" href="${path}">${escapeHtml(label)}</a>`)
    .join("");
}

export function workspacePage({ appName, session, path, title, description, flash = "" }) {
  const scope = session.role === "MANAGER" ? `Подразделение ${session.department_code}` : "Вся компания";
  const body = `<div class="app-shell">
    ${sidebarToggle()}
    <aside class="sidebar">
      ${logo(appName)}
      <nav aria-label="Главное меню">${navItems(session, path)}</nav>
      ${profileCard(session)}
    </aside>
    <main class="workspace">
      <header class="workspace-header"><div><span class="section-label">${escapeHtml(scope)}</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(description)}</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>
      ${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}
      <section class="stage-card"><span class="stage-icon" aria-hidden="true">✓</span><div><span class="section-label">Этап 2 · Авторизация</span><h2>Доступ подтверждён</h2><p>Сеанс и права проверены на сервере. Содержимое этого раздела будет подключено на следующих этапах Roadmap.</p></div><dl><div><dt>Роль</dt><dd>${escapeHtml(ROLE_LABELS[session.role])}</dd></div><div><dt>Область доступа</dt><dd>${escapeHtml(scope)}</dd></div><div><dt>Сеанс</dt><dd>Активен</dd></div></dl></section>
    </main>
  </div>`;
  return documentShell({ title, appName, body, pageClass: "app-page" });
}

export function storagePage({ appName, session, summary, flash = "", error = "" }) {
  const versionRows = summary.versions.map((version) => `<tr>
    <td><strong>${escapeHtml(version.source_type)}</strong><span>${version.is_synthetic ? "Синтетический файл" : "Исходный файл"}</span></td>
    <td>${escapeHtml(version.periods.join(", ") || "Не указан")}</td>
    <td><code>${escapeHtml(version.id)}</code><span>Загрузка ${escapeHtml(version.upload_id)} · версия ${version.version_number}</span></td>
    <td>${escapeHtml(version.original_filename)}<span>${version.size_bytes} байт</span></td>
    <td><a class="button secondary" href="/uploads/versions/${encodeURIComponent(version.id)}/original">Скачать оригинал</a></td>
  </tr>`).join("");
  const terminationRows = summary.terminationImports.map((item) => `<tr>
    <td><strong>Причины увольнений</strong><span>Год ${escapeHtml(item.reporting_year)}</span></td>
    <td><code>${escapeHtml(item.id)}</code><span>${item.row_count} строк</span></td>
    <td>${escapeHtml(item.original_filename)}<span>${item.size_bytes ? `${item.size_bytes} байт` : "Размер не сохранён"}</span></td>
    <td>${item.original_available ? `<a class="button secondary" href="/uploads/termination/${encodeURIComponent(item.id)}/original">Скачать оригинал</a>` : `<span class="muted">Оригинал старой загрузки недоступен</span>`}</td>
  </tr>`).join("");
  const auditLabels = {
    DATA_PUBLISHED: "Опубликованы показатели",
    TERMINATION_DATA_PUBLISHED: "Опубликованы причины увольнений",
    ORIGINAL_DOWNLOADED: "Скачан исходный Excel",
    TERMINATION_ORIGINAL_DOWNLOADED: "Скачан Excel причин увольнений",
    RETENTION_SETTING_UPDATED: "Изменён срок хранения",
    PUBLISHED_DATA_DELETED: "Удалены опубликованные данные",
    USER_ANONYMIZED: "Архивный пользователь обезличен",
    AUDIT_ROTATED: "Очищен старый аудит"
  };
  const auditRows = summary.audit.map((item) => `<tr>
    <td>${escapeHtml(auditLabels[item.action] || item.action)}<span>${escapeHtml(item.created_at)}</span></td>
    <td><code>${escapeHtml(item.actor_id)}</code></td>
    <td>${escapeHtml(item.target_type || "—")}<span>${escapeHtml(item.target_id || "—")}</span></td>
  </tr>`).join("");
  const retentionRows = summary.retention.candidates.map((item) => `<tr>
    <td><strong>${escapeHtml(item.originalFilename)}</strong><span>${escapeHtml(item.sourceType)}</span>${item.kind === "UPLOAD" ? `<details><summary>Все версии (${item.versions.length})</summary><ul>${item.versions.map((version) => `<li>Версия ${version.versionNumber}: ${escapeHtml(version.originalFilename)} · ${escapeHtml(version.createdAt)}</li>`).join("")}</ul></details>` : ""}</td>
    <td>${escapeHtml(item.periods.join(", "))}</td>
    <td>${item.metricCount} показателей · ${item.vacancyCount} вакансий · ${item.rowCount} строк всего</td>
    <td><form method="post" action="/uploads/retention/delete" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="kind" value="${escapeHtml(item.kind)}"><input type="hidden" name="id" value="${escapeHtml(item.id)}"><label><input type="checkbox" name="confirmation" value="DELETE" required> ${item.kind === "UPLOAD" ? "Подтверждаю удаление набора и всех его версий" : "Подтверждаю удаление файла и данных"}</label><button class="button ghost" type="submit">${item.kind === "UPLOAD" ? "Удалить весь набор данных и все его версии" : "Удалить выбранное"}</button></form></td>
  </tr>`).join("");
  const unverified = [...new Set(summary.versions.flatMap((version) => version.unverifiedFields))];
  const body = `<div class="app-shell">
    ${sidebarToggle()}
    <aside class="sidebar">${logo(appName, true)}<nav aria-label="Главное меню">${navItems(session, "/uploads")}</nav>${profileCard(session)}</aside>
    <main class="workspace">
      <header class="workspace-header"><div><span class="section-label">Этап 4 · Инструменты администратора</span><h1>Загрузка данных</h1><p class="muted">Проверка Excel, публикация и история версий</p></div><div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>
      ${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}
      ${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Новая загрузка</span><h2>Загрузить данные для дашборда</h2><p class="muted">Загрузите по очереди книгу «движение сотрудников» и книгу «Причины увольнения ГГГГ». Годовые листы 2026, 2027 и последующие определяются автоматически.</p></div></div>
      <form method="post" action="/uploads/preview" enctype="multipart/form-data" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Excel до 10 МиБ</span><input name="file" type="file" accept=".xlsx" required></label><button class="button primary" type="submit">Проверить файл</button></form></section>
      <div class="summary-grid"><article><span>Версии</span><strong>${summary.counts.upload_versions}</strong></article><article><span>Показатели</span><strong>${summary.counts.metric_values}</strong></article><article><span>Вакансии</span><strong>${summary.counts.vacancy_snapshots}</strong></article><article><span>Планы</span><strong>${summary.counts.plans}</strong></article></div>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Сохранённые версии</span><h2>Оригиналы и идентификаторы</h2></div><span class="status-pill">Целостность проверена</span></div><div class="table-scroll"><table><thead><tr><th>Источник</th><th>Период</th><th>Идентификатор версии</th><th>Файл</th><th></th></tr></thead><tbody>${versionRows}</tbody></table></div></section>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Причины увольнений</span><h2>Исходные файлы</h2></div></div><div class="table-scroll"><table><thead><tr><th>Источник</th><th>Идентификатор</th><th>Файл</th><th></th></tr></thead><tbody>${terminationRows || `<tr><td colspan="4">Загрузок пока нет</td></tr>`}</tbody></table></div></section>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Защищённый журнал</span><h2>Публикации и скачивания</h2><p class="muted">Хранится 36 месяцев. Содержимое Excel и персональные данные в журнал не записываются.</p></div></div><div class="table-scroll"><table><thead><tr><th>Действие</th><th>Кто</th><th>Объект</th></tr></thead><tbody>${auditRows || `<tr><td colspan="3">Действий пока нет</td></tr>`}</tbody></table></div></section>
      <section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Управляемая очистка</span><h2>Опубликованные данные</h2><p class="muted">Автоматически ничего не удаляется. Срок только формирует список кандидатов; текущий и последний опубликованный период защищены.</p></div></div><form method="post" action="/uploads/retention/settings" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Срок хранения опубликованных данных, месяцев</span><input name="months" type="number" min="12" max="120" value="${summary.retention.months}" required></label><button class="button secondary" type="submit">Обновить список кандидатов</button></form><p class="muted">Сейчас: ${summary.retention.months} месяцев. В список попадают только данные, период которых полностью старше ${escapeHtml(summary.retention.cutoff.slice(0, 10))}.</p><div class="table-scroll"><table><thead><tr><th>Файл</th><th>Периоды</th><th>Что исчезнет</th><th>Отдельное подтверждение</th></tr></thead><tbody>${retentionRows || `<tr><td colspan="4">Кандидатов на удаление нет</td></tr>`}</tbody></table></div></section>
      <section class="notice"><strong>Поля требуют сверки с обезличенными Excel</strong><p>Используются синтетические файлы. Пока не подтверждены: ${escapeHtml(unverified.join(", "))}.</p></section>
    </main>
  </div>`;
  return documentShell({ title: "Загрузка данных", appName, body, pageClass: "app-page" });
}

function appFrame({ appName, session, activePath, title, subtitle, content, stageLabel = "Этап 4 · Инструменты администратора", sidebarLogo = true, headerIntro = true }) {
  return documentShell({ title, appName, pageClass: "app-page", body: `<div class="app-shell">${sidebarToggle()}<aside class="sidebar">${sidebarLogo ? logo(appName, true) : ""}<nav aria-label="Главное меню">${navItems(session, activePath)}</nav>${profileCard(session)}</aside><main class="workspace"><header class="workspace-header ${headerIntro ? "" : "actions-only"}">${headerIntro ? `<div><span class="section-label">${escapeHtml(stageLabel)}</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(subtitle)}</p></div>` : ""}<div class="profile-actions"><a class="button secondary" href="/security">Безопасность</a><form method="post" action="/logout"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Выйти</button></form></div></header>${content}</main></div>` });
}

export function importPreviewPage({ appName, session, preview, error = "", rowErrors = [] }) {
  const rows = preview?.sample?.map((metric) => `<tr><td>${escapeHtml(metric.scopeName || metric.scopeCode)}</td><td>${escapeHtml(metric.periodId)}</td><td>${escapeHtml(metric.metricCode)}</td><td>${escapeHtml(metric.value)}</td><td>${escapeHtml(metric.unit)}</td></tr>`).join("") || "";
  const mapping = preview ? Object.entries(preview.mapping).map(([source, target]) => `${escapeHtml(source)} → ${escapeHtml(target)}`).join(" · ") : "";
  const periods = preview?.periods?.join(", ") || preview?.period || "";
  const content = `${error ? `<div class="alert alert-error" role="alert"><strong>Файл не прошёл проверку</strong><span>${escapeHtml(error)}</span>${rowErrors.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div><a class="button secondary" href="/uploads">Вернуться к загрузке</a>` : `<div class="alert alert-success" role="status"><strong>Файл проверен</strong><span>${preview.rows} строк, ${preview.metrics} значений${preview.vacancies !== undefined ? `, вакансий: ${preview.vacancies}` : ""}. Проверка: ${escapeHtml(new Date(preview.createdAt).toLocaleString("ru-RU"))}</span></div><div class="summary-grid"><article><span>Добавлено значений</span><strong>${preview.totals.added}</strong></article><article><span>Обновлено значений</span><strong>${preview.totals.updated}</strong></article><article><span>Пропущено без изменений</span><strong>${preview.totals.skipped}</strong></article><article><span>Ошибок</span><strong>0</strong></article></div><section class="notice"><strong>Источники в книге</strong><p>${mapping}</p></section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Предпросмотр</span><h2>${escapeHtml(preview.filename)}</h2></div><span class="status-pill">${escapeHtml(periods)}</span></div><div class="table-scroll"><table><thead><tr><th>Подразделение</th><th>Период</th><th>Показатель</th><th>Значение</th><th>Единица</th></tr></thead><tbody>${rows}</tbody></table></div><form method="post" action="/uploads/publish" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="previewId" value="${escapeHtml(preview.id)}"><label class="field"><span>ID загрузки для исправления</span><input name="uploadId" value="${escapeHtml(preview.suggestedUploadId || "")}" ${preview.totals.updated ? "required" : ""}></label><label class="field"><span>Причина исправления${preview.totals.updated ? " (обязательно)" : ""}</span><input name="correctionReason" ${preview.totals.updated ? "required" : ""}></label><button class="button primary" type="submit">${preview.totals.added === 0 && preview.totals.updated === 0 ? "Завершить без новой версии" : "Опубликовать"}</button><a class="button secondary" href="/uploads">Проверить ещё раз</a></form></section>`}`;
  return appFrame({ appName, session, activePath: "/uploads", title: "Предпросмотр импорта", subtitle: "Публикация доступна только после успешной проверки", content });
}

export function importQueuePage({ appName, session, job }) {
  const waiting = job.status === "QUEUED";
  const content = `<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Шаг 1 из 3</span><h2>${waiting ? "Ожидает проверки" : "Проверяем Excel"}</h2><p class="muted">${waiting ? `Позиция в очереди: ${job.position || 1}.` : "Файл обрабатывается в изолированном worker-процессе."} Страница обновится автоматически.</p></div><span class="status-pill">${escapeHtml(job.filename)}</span></div><div class="alert alert-warning" role="status"><strong>${waiting ? "Ожидает проверки" : "Проверка выполняется"}</strong><span>Не закрывайте страницу. Опубликованные данные пока не меняются.</span></div><a class="button secondary" href="/uploads/jobs/${encodeURIComponent(job.id)}">Обновить состояние</a></section>`;
  return appFrame({ appName, session, activePath: "/uploads", title: "Проверка Excel", subtitle: "Ограниченная очередь импорта", content });
}

export function importMappingPage({ appName, session, draft }) {
  const options = ["", ...draft.fields].map((field) => `<option value="${escapeHtml(field)}">${escapeHtml(field || "Не сопоставлено")}</option>`).join("");
  const fields = draft.headers.map((header, index) => `<label class="field"><span>${escapeHtml(header)} · пример: ${escapeHtml(draft.examples[header])}</span><select name="map_${index}">${options.replace(`value="${escapeHtml(draft.suggestions[header] || "")}"`, `value="${escapeHtml(draft.suggestions[header] || "")}" selected`)}</select><input type="hidden" name="header_${index}" value="${escapeHtml(header)}"></label>`).join("");
  const content = `<section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Шаг 2 из 3</span><h2>Сопоставьте столбцы</h2><p class="muted">Предложены эталонные, ранее сохранённые и известные названия. Проверьте каждый пример.</p></div><span class="status-pill">${escapeHtml(draft.filename)}</span></div><form method="post" action="/uploads/mapping" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><input type="hidden" name="draftId" value="${escapeHtml(draft.id)}"><input type="hidden" name="headerCount" value="${draft.headers.length}">${fields}<button class="button primary" type="submit">Проверить данные</button><a class="button secondary" href="/uploads">Заменить файл</a></form></section>`;
  return appFrame({ appName, session, activePath: "/uploads", title: "Сопоставление столбцов", subtitle: `Движение сотрудников · ${draft.period} · лист «${draft.sheetName}»`, content });
}

export function usersPage({ appName, session, users, notifications, audit, mailDeliveries = [], flash = "", error = "", temporaryPassword = "", idleMinutes = 30 }) {
  const rows = users.map((user) => `<tr><td><strong>${escapeHtml(user.first_name)} ${escapeHtml(user.last_name)}</strong><span>${escapeHtml(user.login)} · ${escapeHtml(user.email)}</span></td><td>${escapeHtml(ROLE_LABELS[user.role])}${user.department_codes?.length ? `<span>${escapeHtml(user.department_codes.join(", "))}</span>` : ""}</td><td><span class="status-pill">${user.status === "ACTIVE" ? "Активен" : user.anonymized_at ? "Архив обезличен" : "Архив"}</span>${user.archived_at ? `<span>Архивирован: ${escapeHtml(user.archived_at)}</span>` : ""}</td><td><div class="row-actions">${user.anonymized_at ? `<span class="muted">История сохранена, восстановление невозможно</span>` : `<a class="button secondary" href="/users/${encodeURIComponent(user.id)}">Изменить</a><form method="post" action="/users/${encodeURIComponent(user.id)}/${user.status === "ACTIVE" ? "archive" : "restore"}"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">${user.status === "ACTIVE" ? "В архив" : "Восстановить"}</button></form>${user.status === "ACTIVE" ? `<form method="post" action="/users/${encodeURIComponent(user.id)}/reset"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><button class="button ghost" type="submit">Сбросить пароль</button></form>` : ""}`}</div></td></tr>`).join("");
  const recoveryRows = notifications.requests.map((item) => `${escapeHtml(item.created_at)} — ${escapeHtml(item.first_name)} ${escapeHtml(item.last_name)} (${escapeHtml(item.login)})`).join("<br>") || "Открытых запросов нет";
  const mailStatusLabels = { SENT: "Отправлено", FAILED: "Ошибка", SKIPPED: "Отключено" };
  const mailTemplateLabels = { PASSWORD_RESET_LINK: "Ссылка восстановления", HR_RECOVERY_NOTICE: "Уведомление HR" };
  const deliveryRows = mailDeliveries.map((item) => `<tr><td>${escapeHtml(item.created_at)}</td><td>${escapeHtml(mailTemplateLabels[item.template] || item.template)}</td><td>${escapeHtml(item.recipient)}</td><td><span class="status-pill">${escapeHtml(mailStatusLabels[item.status] || item.status)}</span>${item.error_code ? `<span>${escapeHtml(item.error_code)}</span>` : ""}</td></tr>`).join("") || `<tr><td colspan="4">Письма ещё не отправлялись</td></tr>`;
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}${temporaryPassword ? `<div class="alert alert-warning" role="alert"><strong>Временный пароль показан один раз</strong><code>${escapeHtml(temporaryPassword)}</code><span>Передайте его пользователю безопасным способом. Срок — 72 часа.</span></div>` : ""}<div class="summary-grid"><article><span>Пользователи</span><strong>${users.length}</strong></article><article><span>Запросы восстановления</span><strong>${notifications.requests.length}</strong></article><article><span>Временные пароли</span><strong>${notifications.expiring.length}</strong></article><article><span>Записи аудита</span><strong>${audit.length}</strong></article></div><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Учётные записи</span><h2>Пользователи и доступ</h2></div><a class="button primary" href="/users/new">Добавить пользователя</a></div><div class="table-scroll"><table><thead><tr><th>Пользователь</th><th>Роль</th><th>Статус</th><th>Действия</th></tr></thead><tbody>${rows}</tbody></table></div></section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Безопасность</span><h2>Сеансы и запросы</h2></div></div><p>${recoveryRows}</p><form method="post" action="/users/settings" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Завершать неактивный сеанс через, минут</span><input type="number" min="5" max="1440" name="idleMinutes" value="${escapeHtml(idleMinutes)}"></label><button class="button secondary" type="submit">Сохранить настройку</button></form></section><section class="storage-panel"><div class="panel-heading"><div><span class="section-label">Почта</span><h2>Журнал отправки писем</h2></div></div><div class="table-scroll"><table><thead><tr><th>Время</th><th>Шаблон</th><th>Получатель</th><th>Результат</th></tr></thead><tbody>${deliveryRows}</tbody></table></div></section><section class="notice"><strong>Последние действия</strong><p>${audit.slice(0, 5).map((item) => `${escapeHtml(item.created_at)} — ${escapeHtml(item.action)}`).join("<br>") || "Действий пока нет"}</p></section>`;
  return appFrame({ appName, session, activePath: "/users", title: "Пользователи", subtitle: "Учётные записи, восстановление и аудит", content });
}

export function userFormPage({ appName, session, user = {}, errors = {}, message = "", departments = [] }) {
  const edit = Boolean(user.id);
  const input = (name, label, value = "", type = "text") => `<label class="field"><span>${label}</span><input name="${name}" type="${type}" value="${escapeHtml(value)}" aria-invalid="${errors[name] ? "true" : "false"}" required>${fieldError(errors[name])}</label>`;
  const selectedDepartments = new Set(user.department_codes?.length ? user.department_codes : [user.department_code || "COMPANY"]);
  const departmentChecks = departments.map((department) => `<label class="department-check"><input type="checkbox" name="departmentCodes" value="${escapeHtml(department.code)}" ${selectedDepartments.has(department.code) ? "checked" : ""}><span>${escapeHtml(department.name)}</span></label>`).join("");
  const content = `${message ? `<div class="alert alert-error" role="alert">${escapeHtml(message)}</div>` : ""}<section class="storage-panel"><form method="post" action="${edit ? `/users/${encodeURIComponent(user.id)}` : "/users/new"}" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}">${input("firstName", "Имя", user.first_name)}${input("lastName", "Фамилия", user.last_name)}${input("email", "Рабочая почта", user.email, "email")}${input("login", "Логин", user.login)}<label class="field"><span>Роль</span><select name="role"><option value="HR" ${user.role === "HR" ? "selected" : ""}>HR-администратор</option><option value="DIRECTOR" ${user.role === "DIRECTOR" ? "selected" : ""}>ИД</option><option value="MANAGER" ${user.role === "MANAGER" ? "selected" : ""}>Руководитель подразделения</option></select>${fieldError(errors.role)}</label><fieldset class="department-access" aria-invalid="${errors.departmentCodes ? "true" : "false"}"><legend>Доступ к данным</legend><div class="department-checks">${departmentChecks}</div><small>Можно выбрать несколько подразделений. «Компания» открывает все подразделения.</small>${fieldError(errors.departmentCodes)}</fieldset><button class="button primary" type="submit">${edit ? "Сохранить" : "Создать пользователя"}</button><a class="button secondary" href="/users">Отмена</a></form></section>`;
  return appFrame({ appName, session, activePath: "/users", title: edit ? "Изменить пользователя" : "Новый пользователь", subtitle: "Права начинают действовать сразу после сохранения", content });
}

export function brandingPage({ appName, session, custom = false, flash = "", error = "" }) {
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert">${escapeHtml(error)}</div>` : ""}<section class="storage-panel branding-panel"><div class="panel-heading"><div><span class="section-label">Оформление</span><h2>Логотип сервиса</h2><p class="muted">Логотип отображается в левом верхнем углу. Поддерживаются PNG, JPEG и WebP до 2 МиБ.</p></div></div><div class="branding-preview"><img src="/brand-logo" alt="Текущий логотип"><span>${custom ? "Загружен пользовательский логотип" : "Используется стандартный логотип"}</span></div><form method="post" action="/branding/logo" enctype="multipart/form-data" class="admin-form"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf_token)}"><label class="field"><span>Файл логотипа</span><input type="file" name="file" accept=".png,.jpg,.jpeg,.webp" required></label><button class="button primary" type="submit">Сохранить логотип</button></form></section>`;
  return appFrame({ appName, session, activePath: "/branding", title: "Логотип", subtitle: "Оформление сервиса", content });
}

function formatMetric(metric) {
  if (metric.value === null) return "Нет данных";
  const value = Number.isInteger(metric.value) ? metric.value : Number(metric.value.toFixed(2));
  return `${value} ${metric.displayUnit}`;
}

function metricValueMarkup(value, displayUnit, { digits = null } = {}) {
  if (value === null || value === undefined) return `<span class="metric-empty">Нет данных</span>`;
  const formatted = digits === null
    ? (Number.isInteger(value) ? value : Number(value.toFixed(2)))
    : new Intl.NumberFormat("ru-RU", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
  return `<span class="metric-number">${escapeHtml(formatted)}</span><span class="metric-unit">${escapeHtml(displayUnit)}</span>`;
}

function formatComparison(metric, compareId) {
  if (!compareId) return "Сравнение не выбрано";
  if (metric.value === null || metric.compareValue === null || metric.delta === null) return "Нет данных";
  return `${metric.delta > 0 ? "+" : ""}${Number(metric.delta.toFixed(2))} ${metric.code === "turnover" || metric.code === "staffing" ? "п. п." : metric.displayUnit}`;
}

function formatDateTime(value) {
  if (!value) return "Нет данных";
  return new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Moscow" }).format(new Date(value));
}

const MONTH_LABELS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const MONTH_SHORT = ["Янв", "Фев", "Мар", "Апр", "Май", "Июн", "Июл", "Авг", "Сен", "Окт", "Ноя", "Дек"];

function displayedNumber(value) {
  if (value === null || value === undefined) return "Нет данных";
  return Number.isInteger(value) ? value : Number(value.toFixed(2));
}

export function vacancyStatusClass(status) {
  const normalized = String(status || "").trim().toLocaleLowerCase("ru-RU");
  if (normalized === "оффер") return "vacancy-status-offer";
  if (normalized === "сб") return "vacancy-status-security";
  if (normalized === "поиск") return "vacancy-status-search";
  return "vacancy-status-other";
}

function headcountChart(metric, periodId) {
  const trend = (metric?.trend || []).filter((point) => point.period_id.startsWith(periodId.slice(0, 4)) && point.period_id <= periodId);
  if (!trend.length) return `<div class="chart-empty">Нет данных для графика</div>`;
  const values = trend.map((point) => Number(point.value));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  const points = trend.map((point, index) => ({
    ...point,
    x: trend.length === 1 ? 50 : 5 + (index / (trend.length - 1)) * 90,
    y: 82 - ((Number(point.value) - minimum) / range) * 62
  }));
  const line = points.map((point) => `${point.x},${point.y}`).join(" ");
  const markers = points.map((point) => `<span class="dashboard-line-point" style="--point-x:${point.x}%;--point-y:${point.y}%"><strong>${escapeHtml(displayedNumber(point.value))}</strong></span>`).join("");
  const months = points.map((point) => `<small class="dashboard-line-month" style="--point-x:${point.x}%">${escapeHtml(MONTH_SHORT[Number(point.period_id.slice(5)) - 1])}</small>`).join("");
  return `<div class="dashboard-line-chart" role="img" aria-label="Численность персонала по месяцам"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="${line}"></polyline></svg>${markers}${months}</div>`;
}

function movementChart(hiresMetric, dismissalsMetric, periodId) {
  const year = periodId.slice(0, 4);
  const limit = Number(periodId.slice(5));
  const hires = new Map((hiresMetric?.trend || []).filter((point) => point.period_id.startsWith(year)).map((point) => [point.period_id, Number(point.value)]));
  const dismissals = new Map((dismissalsMetric?.trend || []).filter((point) => point.period_id.startsWith(year)).map((point) => [point.period_id, Number(point.value)]));
  const rows = Array.from({ length: limit }, (_, index) => {
    const id = `${year}-${String(index + 1).padStart(2, "0")}`;
    return { id, month: MONTH_SHORT[index], hires: hires.get(id) ?? null, dismissals: dismissals.get(id) ?? null };
  }).filter((item) => item.hires !== null || item.dismissals !== null);
  if (!rows.length) return `<div class="chart-empty">Нет данных для графика</div>`;
  const maximum = Math.max(1, ...rows.flatMap((item) => [item.hires || 0, item.dismissals || 0]));
  return `<div class="movement-chart" role="img" aria-label="Приёмы и увольнения по месяцам">${rows.map((item) => `<div class="movement-month"><div class="movement-bars"><span class="movement-bar hires" style="--bar-height:${((item.hires || 0) / maximum) * 100}%"><strong>${escapeHtml(item.hires ?? "—")}</strong></span><span class="movement-bar dismissals" style="--bar-height:${((item.dismissals || 0) / maximum) * 100}%"><strong>${escapeHtml(item.dismissals ?? "—")}</strong></span></div><small>${escapeHtml(item.month)}</small></div>`).join("")}</div>`;
}

function terminationReasonsSection(summary, periodId) {
  const total = summary?.total || 0;
  const heading = `<div class="panel-heading"><div><span class="section-label">Увольнения</span><h2>Причины увольнений</h2></div><span class="muted">Январь — ${escapeHtml(MONTH_LABELS[Number(periodId.slice(5)) - 1].toLocaleLowerCase("ru-RU"))}: ${escapeHtml(total)} чел.</span></div>`;
  if (!total) return `<section class="dashboard-panel termination-reasons">${heading}<p class="muted">За выбранный период данных о причинах увольнений нет.</p></section>`;
  const maximum = Math.max(1, ...summary.reasons.map((item) => item.total));
  const tenure = `<aside class="termination-tenure"><h3>Группы стажа</h3>${summary.tenureGroups.map((item, index) => `<div><span class="tenure-swatch tenure-${index % 5}"></span><span>${escapeHtml(item.name)}</span><strong>${escapeHtml(item.count)}</strong></div>`).join("")}</aside>`;
  const chart = `<div class="termination-chart" role="img" aria-label="Количество увольнений по причинам и группам стажа">${summary.reasons.map((item) => `<div class="termination-reason-row"><span class="termination-reason-label">${escapeHtml(item.reason)}</span><div class="termination-reason-value"><div class="termination-reason-track">${item.groups.map((group, index) => group.count ? `<span class="termination-segment tenure-${index % 5}" style="--segment-width:${(group.count / maximum) * 100}%" title="${escapeHtml(group.name)}: ${escapeHtml(group.count)}"></span>` : "").join("")}</div><strong>${escapeHtml(item.total)}</strong></div></div>`).join("")}</div>`;
  return `<section class="dashboard-panel termination-reasons">${heading}<div class="termination-layout">${tenure}${chart}</div></section>`;
}

function periodName(periodType, periodId) {
  if (periodType === "YEAR") return `${periodId} год`;
  const month = Number(periodId.slice(5));
  return `${MONTH_LABELS[month - 1] || periodId} ${periodId.slice(0, 4)}`;
}

function annualTrendChart(metric) {
  const trend = metric?.trend || [];
  if (!trend.length) return `<div class="chart-empty">Нет данных для графика</div>`;
  const values = trend.map((point) => Number(point.value));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  const points = trend.map((point, index) => ({
    ...point,
    x: trend.length === 1 ? 50 : 5 + (index / (trend.length - 1)) * 90,
    y: 82 - ((Number(point.value) - minimum) / range) * 62
  }));
  const line = points.map((point) => `${point.x},${point.y}`).join(" ");
  const markers = points.map((point) => `<span class="dashboard-line-point" style="--point-x:${point.x}%;--point-y:${point.y}%"><strong>${escapeHtml(displayedNumber(point.value))}</strong></span>`).join("");
  const labels = points.map((point) => `<small class="dashboard-line-month" style="--point-x:${point.x}%">${escapeHtml(point.period_id)}</small>`).join("");
  return `<div class="dashboard-line-chart annual-trend" role="img" aria-label="Динамика показателя по годам"><svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="${line}"></polyline></svg>${markers}${labels}</div>`;
}

function comparisonSection(dashboard) {
  if (!dashboard.compareId) return "";
  const excludedMetrics = new Set(["vacancies", "staffing_plan", "headcount_plan"]);
  const rows = dashboard.metrics.filter((metric) => !excludedMetrics.has(metric.code) && (metric.value !== null || metric.compareValue !== null)).map((metric) => `<tr>
    <td>${escapeHtml(metric.label)}</td>
    <td class="comparison-value"><strong>${metricValueMarkup(metric.value, metric.displayUnit)}</strong></td>
    <td class="comparison-value"><strong>${metricValueMarkup(metric.compareValue, metric.displayUnit)}</strong></td>
    <td class="comparison-value"><strong>${escapeHtml(formatComparison(metric, dashboard.compareId))}</strong></td>
  </tr>`).join("");
  return `<section class="dashboard-panel dashboard-comparison"><div class="panel-heading"><div><span class="section-label">Сравнение</span><h2>${escapeHtml(periodName(dashboard.periodType, dashboard.periodId))} и ${escapeHtml(periodName(dashboard.periodType, dashboard.compareId))}</h2></div></div><div class="table-scroll"><table><thead><tr><th>Показатель</th><th>Выбранный период</th><th>Период сравнения</th><th>Изменение</th></tr></thead><tbody>${rows || `<tr><td colspan="4">Нет данных для сравнения</td></tr>`}</tbody></table></div></section>`;
}

function directorOverviewSection(overview) {
  if (!overview) return "";
  const rows = overview.departments.map((department) => {
    const metrics = new Map(department.dashboard.metrics.map((metric) => [metric.code, metric]));
    return `<tr><td><strong>${escapeHtml(department.name)}</strong></td><td><strong class="director-value">${metricValueMarkup(metrics.get("headcount")?.value, "чел.")}</strong></td><td><strong class="director-value">${metricValueMarkup(metrics.get("hires")?.value, "чел.")}</strong></td><td><strong class="director-value">${metricValueMarkup(metrics.get("dismissals")?.value, "чел.")}</strong></td><td><strong class="director-value">${metricValueMarkup(metrics.get("turnover")?.value, "%", { digits: 1 })}</strong></td><td><strong class="director-value">${metricValueMarkup(metrics.get("staffing")?.value, "%", { digits: 1 })}</strong></td></tr>`;
  }).join("");
  return `<section class="dashboard-panel director-overview"><div class="panel-heading"><div><h2>Сводка по подразделениям</h2></div></div>${overview.hasCompanySummary ? "" : `<div class="alert alert-warning" role="status">Готовая строка «Компания» не опубликована; проверьте исходный Excel.</div>`}<div class="table-scroll"><table><thead><tr><th>Подразделение</th><th>Численность</th><th>Принято</th><th>Уволено</th><th>Текучесть</th><th>Укомплектованность</th></tr></thead><tbody>${rows || `<tr><td colspan="6">Нет данных по подразделениям</td></tr>`}</tbody></table></div></section>`;
}

export function dashboardPage({ appName, session, dashboard, departments, directorOverview = null, error = "", flash = "" }) {
  const metricMap = new Map(dashboard.metrics.map((metric) => [metric.code, metric]));
  const yearToDateMap = new Map((dashboard.yearToDateMetrics || []).map((metric) => [metric.code, metric]));
  const vacancyMetric = metricMap.get("vacancies");
  const vacancyFallback = vacancyMetric?.value === null ? dashboard.vacancySnapshot : null;
  const vacancyValue = vacancyFallback?.count ?? vacancyMetric?.value ?? null;
  const headcount = metricMap.get("headcount");
  const growth = metricMap.get("growth");
  const hires = metricMap.get("hires");
  const dismissals = metricMap.get("dismissals");
  const turnover = metricMap.get("turnover");
  const turnoverPlan = metricMap.get("turnover_plan");
  const staffing = metricMap.get("staffing");
  const staffingPlan = metricMap.get("staffing_plan");
  const probation = metricMap.get("probation");
  const ytdHires = yearToDateMap.get("hires");
  const ytdDismissals = yearToDateMap.get("dismissals");
  const ytdTurnover = yearToDateMap.get("turnover");
  const scopeOptions = departments.map((department) => `<option value="${escapeHtml(department.code)}" ${department.code === dashboard.scopeCode ? "selected" : ""}>${escapeHtml(department.name)}</option>`).join("");
  const isYearMode = dashboard.periodType === "YEAR";
  const selectedMonth = isYearMode ? null : Number(dashboard.periodId.slice(5));
  const selectedYear = dashboard.periodId.slice(0, 4);
  const years = [...new Set([selectedYear, ...(dashboard.availableYears || []), ...dashboard.metrics.flatMap((metric) => (metric.trend || []).map((point) => point.period_id.slice(0, 4)))])].filter((year) => /^\d{4}$/u.test(year)).sort().reverse();
  const availablePeriods = [...new Set([...(dashboard.availablePeriods || []), dashboard.compareId, ...dashboard.metrics.flatMap((metric) => (metric.trend || []).map((point) => point.period_id))])]
    .filter((period) => isYearMode ? /^\d{4}$/u.test(period) : /^\d{4}-(0[1-9]|1[0-2])$/u.test(period))
    .sort().reverse();
  const comparisonYears = new Set([selectedYear, String(Number(selectedYear) - 1)]);
  const compareOptions = availablePeriods.filter((period) => period !== dashboard.periodId && (isYearMode || comparisonYears.has(period.slice(0, 4)))).map((period) => `<option value="${escapeHtml(period)}" ${period === dashboard.compareId ? "selected" : ""}>${escapeHtml(periodName(dashboard.periodType, period))}</option>`).join("");
  const sessionDepartmentCodes = session.department_codes?.length ? session.department_codes : [session.department_code || "COMPANY"];
  const restrictedScope = !sessionDepartmentCodes.includes("COMPANY") && sessionDepartmentCodes.length === 1;
  const filters = `<div class="dashboard-filter-logo">${logo(appName, true)}</div><form method="get" action="/dashboard" class="dashboard-filter-form" data-loading-form><h2>Период</h2><label class="field"><span>Месяц</span><select name="month">${MONTH_LABELS.map((month, index) => `<option value="${String(index + 1).padStart(2, "0")}" ${index + 1 === selectedMonth ? "selected" : ""}>${escapeHtml(month)}</option>`).join("")}</select></label><label class="field"><span>Год</span><select name="year">${years.map((year) => `<option value="${escapeHtml(year)}" ${year === selectedYear ? "selected" : ""}>${escapeHtml(year)}</option>`).join("")}</select></label><label class="field"><span>Сравнить с</span><select name="compare"><option value="">Не сравнивать</option>${compareOptions}</select></label><div class="dashboard-filter-divider"></div><h2>Подразделение</h2>${restrictedScope ? `<input type="hidden" name="department" value="${escapeHtml(sessionDepartmentCodes[0])}"><div class="filter-static">${escapeHtml(departments.find((item) => item.code === sessionDepartmentCodes[0])?.name || sessionDepartmentCodes[0])}</div>` : `<label class="field"><span>Разрез</span><select name="department">${scopeOptions}</select></label>`}<button class="button primary" type="submit">Показать</button><span class="loading-status" role="status" hidden>Загружаем данные…</span></form>`;
  const vacancySnapshot = dashboard.vacancySnapshot;
  const hasValues = dashboard.metrics.some((metric) => metric.value !== null);
  const groups = new Map();
  for (const vacancy of vacancySnapshot?.vacancies || []) {
    const department = vacancy.department_name || vacancy.department_code;
    if (!groups.has(department)) groups.set(department, []);
    groups.get(department).push(vacancy);
  }
  const vacancyGroups = [...groups.entries()].map(([department, vacancies]) => `<section class="vacancy-group"><h3>${escapeHtml(department)}</h3><div class="table-scroll vacancy-table"><table><thead><tr><th>Вакансия</th><th>Статус</th><th>Дата открытия</th><th>План закрытия</th></tr></thead><tbody>${vacancies.map((vacancy) => `<tr class="${vacancyStatusClass(vacancy.status)}"><td><strong>${escapeHtml(vacancy.title || "Название не указано")}</strong></td><td>${escapeHtml(vacancy.status)}</td><td>${escapeHtml(vacancy.opened_on)}</td><td>${escapeHtml(vacancy.planned_close_on)}</td></tr>`).join("")}</tbody></table></div></section>`).join("");
  const balance = hires?.value !== null && dismissals?.value !== null ? hires.value - dismissals.value : null;
  const formatTurnoverPlan = (value) => value === null || value === undefined ? "Нет данных" : `${escapeHtml(new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(value))}%`;
  const benchmarkCards = (value, fact, { higherIsBetter = false } = {}) => { const available = value !== null && value !== undefined && fact !== null && fact !== undefined; const delta = available ? Number(fact) - Number(value) : null; const favorable = delta !== null && (higherIsBetter ? delta >= 0 : delta <= 0); const deltaText = delta === null ? "Нет данных" : `${delta > 0 ? "+" : ""}${new Intl.NumberFormat("ru-RU", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(delta)}`; return `<div class="turnover-benchmarks"><aside class="turnover-plan"><small>План</small><strong>${formatTurnoverPlan(value)}</strong></aside><aside class="turnover-deviation ${delta === null ? "neutral" : favorable ? "favorable" : "unfavorable"}"><small>Откл.</small><strong>${escapeHtml(deltaText)}</strong></aside></div>`; };
  const kpis = `<section class="dashboard-kpis"><article class="dashboard-kpi headcount-kpi blue"><span>Численность на конец месяца</span><div class="headcount-value">${metricValueMarkup(headcount?.value, "чел.")}<aside class="${growth?.value < 0 ? "negative" : ""}"><small>Прирост с начала года</small><div class="growth-value"><strong>${growth?.value > 0 ? "+" : ""}${escapeHtml(displayedNumber(growth?.value))}</strong><small>чел.</small></div></aside></div></article><article class="dashboard-kpi green"><span>Принято с начала года</span><strong>${metricValueMarkup(ytdHires?.value, "чел.")}</strong></article><article class="dashboard-kpi gray"><span>Уволено с начала года</span><strong>${metricValueMarkup(ytdDismissals?.value, "чел.")}</strong></article><article class="dashboard-kpi gray turnover-kpi"><span>Текучесть за месяц</span><div class="turnover-value"><strong class="turnover-current">${metricValueMarkup(turnover?.value, "%", { digits: 1 })}</strong>${benchmarkCards(turnoverPlan?.value, turnover?.value)}</div></article><article class="dashboard-kpi gray turnover-kpi"><span>Текучесть с начала года</span><div class="turnover-value"><strong class="turnover-current">${metricValueMarkup(ytdTurnover?.value, "%", { digits: 1 })}</strong>${benchmarkCards(dashboard.turnoverPlanYtd, ytdTurnover?.value)}</div></article></section>`;
  const movementSummary = `<article class="dashboard-total movement-summary"><h2>${escapeHtml(MONTH_LABELS[selectedMonth - 1])}: движение персонала</h2><div><span class="green"><strong>${escapeHtml(displayedNumber(hires?.value))}</strong><small>Принято</small></span><span class="gray"><strong>${escapeHtml(displayedNumber(dismissals?.value))}</strong><small>Уволено</small></span><span class="${balance < 0 ? "negative" : "blue"}"><strong>${balance > 0 ? "+" : ""}${escapeHtml(displayedNumber(balance))}</strong><small>Баланс</small></span></div></article>`;
  const totals = `<section class="dashboard-totals">${movementSummary}<article class="dashboard-total blue staffing-total"><span>Укомплектованность</span><div class="staffing-values"><strong>${metricValueMarkup(staffing?.value, "%", { digits: 1 })}</strong>${benchmarkCards(staffingPlan?.value, staffing?.value, { higherIsBetter: true })}</div></article><article class="dashboard-total gray metric-total"><span>Количество вакансий</span><strong>${metricValueMarkup(vacancyValue, "шт.")}</strong></article><article class="dashboard-total yellow metric-total"><span>Количество сотрудников на ИС</span><strong>${metricValueMarkup(probation?.value, "чел.")}</strong></article></section>`;
  const analysis = `<section class="dashboard-analysis"><article class="dashboard-panel headcount-panel"><h2>Численность персонала по месяцам, чел.</h2>${headcountChart(headcount, dashboard.periodId)}</article><article class="dashboard-panel movement-panel"><h2>Приёмы и увольнения по месяцам, чел.</h2><div class="chart-legend"><span class="hires">Приёмы</span><span class="dismissals">Увольнения</span></div>${movementChart(hires, dismissals, dashboard.periodId)}</article></section>`;
  const vacancies = `<section class="dashboard-panel vacancy-register"><div class="panel-heading"><div><span class="section-label">Вакансии</span><h2>Список по подразделениям</h2></div><span class="muted">${vacancySnapshot ? `Снимок за ${escapeHtml(vacancySnapshot.periodId)}` : "Снимок не опубликован"}</span></div>${!vacancySnapshot ? `<p class="muted">Снимок вакансий ещё не опубликован.</p>` : vacancyGroups || `<p class="muted">Открытых вакансий нет.</p>`}</section>`;
  const terminationReasons = isYearMode ? "" : terminationReasonsSection(dashboard.terminationReasons, dashboard.periodId);
  const scopeLabel = dashboard.scopeCode === "COMPANY" ? "Компания" : departments.find((item) => item.code === dashboard.scopeCode)?.name || dashboard.scopeCode;
  const periodLabel = isYearMode ? `Период: ${selectedYear} год · ${scopeLabel}` : `Период: январь — ${MONTH_LABELS[selectedMonth - 1].toLocaleLowerCase("ru-RU")} ${selectedYear} · ${scopeLabel}`;
  const dashboardHeading = `<header class="dashboard-heading"><h1>HR аналитика</h1><p>${escapeHtml(periodLabel)}</p></header>`;
  const annualKpis = `<section class="dashboard-kpis annual-kpis"><article class="dashboard-kpi headcount-kpi blue"><span>Численность на конец года</span><strong>${metricValueMarkup(headcount?.value, "чел.")}</strong></article><article class="dashboard-kpi green"><span>Принято за год</span><strong>${metricValueMarkup(hires?.value, "чел.")}</strong></article><article class="dashboard-kpi gray"><span>Уволено за год</span><strong>${metricValueMarkup(dismissals?.value, "чел.")}</strong></article><article class="dashboard-kpi gray"><span>Текучесть за год</span><strong>${metricValueMarkup(turnover?.value, "%", { digits: 1 })}</strong></article><article class="dashboard-kpi yellow"><span>Прирост за год</span><strong>${metricValueMarkup(growth?.value, "чел.")}</strong></article></section>`;
  const annualTotals = `<section class="dashboard-totals annual-totals"><article class="dashboard-total blue metric-total"><span>Укомплектованность</span><strong>${metricValueMarkup(staffing?.value, "%", { digits: 1 })}</strong></article><article class="dashboard-total gray metric-total"><span>Количество вакансий</span><strong>${metricValueMarkup(vacancyMetric?.value, "шт.")}</strong></article><article class="dashboard-total yellow metric-total"><span>Сотрудники на испытательном сроке</span><strong>${metricValueMarkup(probation?.value, "чел.")}</strong></article></section>`;
  const annualAnalysis = `<section class="dashboard-analysis"><article class="dashboard-panel headcount-panel"><h2>Численность персонала по годам, чел.</h2>${annualTrendChart(headcount)}</article><article class="dashboard-panel"><h2>Что входит в годовой режим</h2><p class="muted">Показаны только годовые значения из опубликованного Excel. Месячные строки, реестр вакансий и причины увольнений остаются в режиме «Месяц».</p><p class="muted">Последнее обновление: ${escapeHtml(formatDateTime(dashboard.updatedAt))}</p></article></section>`;
  const comparison = comparisonSection(dashboard);
  const directorSummary = directorOverviewSection(directorOverview);
  const populatedMain = isYearMode
    ? `${dashboardHeading}${annualKpis}${annualTotals}${annualAnalysis}${comparison}${directorSummary}`
    : `${dashboardHeading}${kpis}${totals}${analysis}${comparison}${directorSummary}${terminationReasons}${vacancies}`;
  const emptyMain = `${dashboardHeading}<section class="empty-state"><h2>Нет данных за выбранный период</h2><p>Выберите другой период или дождитесь публикации HR.</p></section>${comparison}${directorSummary}${terminationReasons}${isYearMode ? "" : vacancies}`;
  const main = hasValues ? populatedMain : emptyMain;
  const content = `${flash ? `<div class="alert alert-success" role="status">${escapeHtml(flash)}</div>` : ""}${error ? `<div class="alert alert-error" role="alert"><strong>Не удалось обновить данные</strong><span>${escapeHtml(error)}</span><a href="/dashboard" class="button secondary">Повторить</a></div>` : ""}<div class="dashboard-layout"><aside class="dashboard-filter-panel">${filters}</aside><div class="dashboard-content">${main}</div></div>`;
  return appFrame({ appName, session, activePath: "/dashboard", title: "HR аналитика", subtitle: periodLabel, content, sidebarLogo: false, headerIntro: false });
}

export function errorPage({ appName, statusCode, title, message, requestId, signedIn = false, actionHref = "", actionLabel = "" }) {
  const destination = actionHref || (signedIn ? "/" : "/login");
  const label = actionLabel || (signedIn ? "Вернуться в доступный раздел" : "Перейти ко входу");
  const body = `<main class="error-layout">${logo(appName)}<section class="error-card"><span class="error-code">${statusCode}</span><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p class="request-id">Идентификатор запроса: ${escapeHtml(requestId)}</p><a class="button primary" href="${escapeHtml(destination)}">${escapeHtml(label)}</a></section></main>`;
  return documentShell({ title, appName, body, pageClass: "auth-page" });
}

export function homePath(session) {
  if (session.role === "HR") return "/users";
  const departmentCodes = session.department_codes?.length ? session.department_codes : [session.department_code || "COMPANY"];
  if (departmentCodes.includes("COMPANY")) return "/dashboard?department=COMPANY";
  return `/dashboard?department=${encodeURIComponent(departmentCodes[0])}`;
}
