import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const HASH_LENGTH = 64;

export function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return {
    salt,
    hash: scryptSync(password, salt, HASH_LENGTH).toString("hex")
  };
}

export function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = scryptSync(password, salt, HASH_LENGTH);
  const expected = Buffer.from(expectedHash, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

export function validateNewPassword(password, currentPassword) {
  if (password.length < 10) return "Пароль должен содержать не менее 10 символов";
  if (!/\p{L}/u.test(password) || !/\d/u.test(password)) {
    return "Добавьте в пароль минимум одну букву и одну цифру";
  }
  if (password === currentPassword) return "Новый пароль должен отличаться от текущего";
  return null;
}
