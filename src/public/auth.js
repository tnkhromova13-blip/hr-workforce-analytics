for (const button of document.querySelectorAll("[data-password-toggle]")) {
  button.addEventListener("click", () => {
    const input = button.parentElement.querySelector("input");
    const willShow = input.type === "password";
    input.type = willShow ? "text" : "password";
    button.textContent = willShow ? "Скрыть" : "Показать";
    button.setAttribute("aria-label", willShow ? "Скрыть пароль" : "Показать пароль");
  });
}
