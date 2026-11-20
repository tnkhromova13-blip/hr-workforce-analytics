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
