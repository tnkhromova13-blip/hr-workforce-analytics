import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { createInitialAdmin } from "../src/auth/bootstrap.js";
import { openAuthDatabase } from "../src/auth/database.js";
import { loadConfig } from "../src/config.js";

function envPathFrom(argv) {
  const index = argv.indexOf("--env");
  if (index === -1) return ".env";
  if (!argv[index + 1] || argv[index + 1].startsWith("--")) {
    throw new Error("После --env укажите путь к файлу конфигурации");
  }
  return argv[index + 1];
}

async function askUser(terminal) {
  return {
    firstName: (await terminal.question("Имя: ")).trim(),
    lastName: (await terminal.question("Фамилия: ")).trim(),
    email: (await terminal.question("Рабочая почта: ")).trim(),
    login: (await terminal.question("Логин: ")).trim()
  };
}

export async function main({ argv = process.argv.slice(2), input = stdin, output = stdout } = {}) {
  const config = loadConfig({ envPath: envPathFrom(argv) });
  if (config.appEnv !== "production") {
    throw new Error("Команда первого администратора разрешена только при APP_ENV=production");
  }
  if (config.seedTestUsers) {
    throw new Error("Отключите SEED_TEST_USERS перед созданием первого администратора");
  }

  const terminal = createInterface({ input, output });
  let database;
  try {
    const userInput = await askUser(terminal);
    database = openAuthDatabase(config.databasePath, { seedTestUsers: false });
    const result = createInitialAdmin(database, userInput);
    output.write("\nПервый HR-администратор создан. Доступ к данным: Компания.\n");
    output.write(`Логин: ${result.user.login}\n`);
    output.write(`Временный пароль (показывается один раз): ${result.temporaryPassword}\n`);
    output.write("Срок временного пароля — 72 часа. При первом входе его потребуется заменить.\n");
    return result;
  } finally {
    terminal.close();
    database?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Не удалось создать первого администратора: ${error.message}`);
    process.exitCode = error.code === "USERS_EXIST" ? 3 : 1;
  });
}
