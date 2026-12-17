function escapeHtml(value = "") {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");
}

export function passwordResetTemplate({ appName, firstName, resetUrl, lifetimeMinutes }) {
  const subject = `${appName}: восстановление доступа`;
  const text = `Здравствуйте, ${firstName}!\n\nДля установки нового пароля откройте одноразовую ссылку:\n${resetUrl}\n\nСсылка действует ${lifetimeMinutes} минут и может быть использована один раз. Если вы не запрашивали восстановление, проигнорируйте письмо и сообщите HR.`;
  const html = `<p>Здравствуйте, ${escapeHtml(firstName)}!</p><p>Для установки нового пароля откройте одноразовую ссылку:</p><p><a href="${escapeHtml(resetUrl)}">Установить новый пароль</a></p><p>Ссылка действует ${lifetimeMinutes} минут и может быть использована один раз.</p><p>Если вы не запрашивали восстановление, проигнорируйте письмо и сообщите HR.</p>`;
  return { subject, text, html };
}

export function hrRecoveryNoticeTemplate({ appName, firstName, lastName, login }) {
  const subject = `${appName}: запрос восстановления доступа`;
  const text = `Пользователь ${firstName} ${lastName} (${login}) запросил восстановление доступа. Одноразовая ссылка отправлена на рабочую почту пользователя. Секреты и пароль в этом уведомлении отсутствуют.`;
  const html = `<p>Пользователь <strong>${escapeHtml(firstName)} ${escapeHtml(lastName)}</strong> (${escapeHtml(login)}) запросил восстановление доступа.</p><p>Одноразовая ссылка отправлена на рабочую почту пользователя. Секреты и пароль в этом уведомлении отсутствуют.</p>`;
  return { subject, text, html };
}
