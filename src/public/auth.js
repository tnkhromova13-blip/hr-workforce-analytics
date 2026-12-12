for (const button of document.querySelectorAll("[data-password-toggle]")) {
  button.addEventListener("click", () => {
    const input = button.parentElement.querySelector("input");
    const willShow = input.type === "password";
    input.type = willShow ? "text" : "password";
    button.textContent = willShow ? "Скрыть" : "Показать";
    button.setAttribute("aria-label", willShow ? "Скрыть пароль" : "Показать пароль");
  });
}

for (const form of document.querySelectorAll("[data-loading-form]")) {
  form.addEventListener("submit", () => {
    form.setAttribute("aria-busy", "true");
    const status = form.querySelector(".loading-status");
    if (status) status.hidden = false;
    for (const button of form.querySelectorAll("button")) button.disabled = true;
  });
}

for (const periodType of document.querySelectorAll('select[name="periodType"]')) {
  periodType.addEventListener("change", () => {
    const form = periodType.form;
    const comparison = form?.querySelector('select[name="compare"]');
    if (comparison) comparison.value = "";
  });
}

const sidebarToggle = document.querySelector("[data-sidebar-toggle]");
const appShell = sidebarToggle?.closest(".app-shell");
if (sidebarToggle && appShell) {
  const storageKey = "hr-analytics-sidebar-collapsed";
  const setSidebarCollapsed = (collapsed) => {
    appShell.classList.toggle("sidebar-collapsed", collapsed);
    sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
    sidebarToggle.setAttribute("aria-label", collapsed ? "Показать левую панель" : "Скрыть левую панель");
    sidebarToggle.setAttribute("title", collapsed ? "Показать левую панель" : "Скрыть левую панель");
    sidebarToggle.querySelector("span").textContent = collapsed ? "›" : "‹";
  };
  let collapsed = false;
  try { collapsed = localStorage.getItem(storageKey) === "true"; } catch {}
  setSidebarCollapsed(collapsed);
  sidebarToggle.addEventListener("click", () => {
    collapsed = !appShell.classList.contains("sidebar-collapsed");
    setSidebarCollapsed(collapsed);
    try { localStorage.setItem(storageKey, String(collapsed)); } catch {}
  });
}
