import { createAdminService } from "./admin.js";

export class BootstrapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BootstrapError";
    this.code = code;
  }
}

export function createInitialAdmin(database, input, options = {}) {
  const existingUsers = database.prepare("SELECT COUNT(*) AS count FROM users").get().count;
  if (existingUsers !== 0) {
    throw new BootstrapError("USERS_EXIST", "Первого администратора можно создать только в пустой базе пользователей");
  }

  const admin = createAdminService(database, options);
  return admin.createUser("system-bootstrap", {
    firstName: input.firstName,
    lastName: input.lastName,
    email: input.email,
    login: input.login,
    role: "HR",
    departmentCodes: ["COMPANY"]
  });
}
