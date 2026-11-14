const statusCard = document.querySelector("[data-status-card]");
const statusText = document.querySelector("[data-status-text]");
const statusMeta = document.querySelector("[data-status-meta]");
const checkButton = document.querySelector("[data-check-button]");

async function checkReadiness() {
  checkButton.disabled = true;
  statusCard.dataset.state = "checking";
  statusText.textContent = "Проверяем готовность…";
  statusMeta.textContent = "Запрашиваем состояние локального сервиса";

  try {
    const response = await fetch("/health/ready", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || result.status !== "ready") throw new Error("not ready");

    statusCard.dataset.state = "ready";
    statusText.textContent = "Сервис готов";
    const checkedAt = new Date().toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
    const startedAt = new Date(result.startedAt).toLocaleString("ru-RU");
    statusMeta.textContent = `Проверено в ${checkedAt} · запущено ${startedAt} · среда ${result.environment}`;
  } catch {
    statusCard.dataset.state = "error";
    statusText.textContent = "Не удалось проверить готовность";
    statusMeta.textContent = "Проверьте, что локальный сервер запущен, и повторите попытку";
  } finally {
    checkButton.disabled = false;
  }
}

checkButton.addEventListener("click", checkReadiness);
checkReadiness();
