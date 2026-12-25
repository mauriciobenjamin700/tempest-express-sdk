/**
 * Brazilian identity/contact helpers, mirroring `utils.regex`.
 *
 * Patterns, validators (format + check digits), normalizers, and ready-to-use
 * Zod field schemas for the fields that show up in almost every BR API: CPF,
 * CNPJ, CEP and phone. Validators accept masked or unmasked input; normalizers
 * strip masks to a canonical form (and throw on invalid input): digits only, or
 * digits and upper-case letters for a CNPJ, which has been alphanumeric since July 2026.
 */

import { z } from "@/schemas/base";

/** Match a CPF in masked (`000.000.000-00`) or raw form. */
export const CPF_PATTERN = /^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/;
/**
 * Match a CNPJ in masked (`00.000.000/0000-00`) or raw form.
 *
 * The first twelve characters are digits or letters in any case, and the two check
 * digits are always digits.
 */
export const CNPJ_PATTERN = /^[\dA-Z]{2}\.?[\dA-Z]{3}\.?[\dA-Z]{3}\/?[\dA-Z]{4}-?\d{2}$/i;
/** Match a BR phone with optional `+55`, DDD, mask or 9th digit. */
export const PHONE_BR_PATTERN = /^(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?9?\d{4}[-\s]?\d{4}$/;
/** Match a CEP in masked (`00000-000`) or raw form. */
export const CEP_PATTERN = /^\d{5}-?\d{3}$/;

/**
 * Strip every non-digit character from `value`.
 *
 * @param value - The raw input (masked CPF, phone, etc.).
 * @returns A string of only the digits in `value`.
 */
export function onlyDigits(value: string): string {
  return value.replace(/\D/g, "");
}

/** Strip the mask of a CPF or a CNPJ, in the upper case a CNPJ with letters is stored in. */
function stripMask(value: string): string {
  return value.replace(/[^\dA-Z]/gi, "").toUpperCase();
}

/** Validate the two CPF check digits over an 11-digit string. */
function cpfCheckDigits(digits: string): boolean {
  if (digits.length !== 11 || new Set(digits).size === 1) return false;
  for (const size of [9, 10]) {
    let total = 0;
    for (let i = 0; i < size; i++) total += Number(digits[i]) * (size + 1 - i);
    let check = (total * 10) % 11;
    if (check === 10) check = 0;
    if (check !== Number(digits[size])) return false;
  }
  return true;
}

/** The same digit in all 14 positions, or the same letter in the 12 that may hold one. */
const REPEATED_CNPJ = /^(?:(\d)\1{13}|([A-Z])\2{11}\d\d)$/;

/**
 * Validate the two check digits of a CNPJ without the mask.
 *
 * A character is worth its ASCII code minus 48, as the Receita Federal defined for the
 * alphanumeric CNPJ. A digit is therefore worth itself, and the numeric ones go on valid.
 */
function cnpjCheckDigits(cnpj: string): boolean {
  if (REPEATED_CNPJ.test(cnpj)) return false;
  const first = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const second = [6, ...first];
  for (const [size, weights] of [
    [12, first],
    [13, second],
  ] as const) {
    let total = 0;
    for (let i = 0; i < size; i++) total += (cnpj.charCodeAt(i) - 48) * (weights[i] ?? 0);
    const rest = total % 11;
    const check = rest < 2 ? 0 : 11 - rest;
    if (check !== Number(cnpj[size])) return false;
  }
  return true;
}

/** Whether `value` is a syntactically valid CPF (format + check digits). */
export function isValidCpf(value: string): boolean {
  return CPF_PATTERN.test(value) && cpfCheckDigits(onlyDigits(value));
}

/** Whether `value` is a valid CNPJ, numeric or alphanumeric (format + check digits). */
export function isValidCnpj(value: string): boolean {
  return CNPJ_PATTERN.test(value) && cnpjCheckDigits(stripMask(value));
}

/** Whether `value` is a valid CPF or CNPJ. */
export function isValidCpfCnpj(value: string): boolean {
  return isValidCpf(value) || isValidCnpj(value);
}

/** Whether `value` looks like a CEP (eight-digit shape; no check digits). */
export function isValidCep(value: string): boolean {
  return CEP_PATTERN.test(value);
}

/** Whether `value` looks like a BR phone (10 or 11 digits, optional `+55`). */
export function isValidPhoneBr(value: string): boolean {
  if (!PHONE_BR_PATTERN.test(value)) return false;
  let digits = onlyDigits(value);
  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) {
    digits = digits.slice(2);
  }
  return digits.length === 10 || digits.length === 11;
}

/** Normalize a CPF to 11 digits, throwing when invalid. */
export function normalizeCpf(value: string): string {
  if (!isValidCpf(value)) throw new Error("invalid CPF");
  return onlyDigits(value);
}

/** Normalize a CNPJ to its 14 characters in upper case, throwing when invalid. */
export function normalizeCnpj(value: string): string {
  if (!isValidCnpj(value)) throw new Error("invalid CNPJ");
  return stripMask(value);
}

/** Normalize a CPF/CNPJ to its characters without the mask, throwing when invalid. */
export function normalizeCpfCnpj(value: string): string {
  if (!isValidCpfCnpj(value)) throw new Error("invalid CPF/CNPJ");
  return stripMask(value);
}

/** Normalize a CEP to 8 digits, throwing when invalid. */
export function normalizeCep(value: string): string {
  if (!isValidCep(value)) throw new Error("invalid CEP");
  return onlyDigits(value);
}

/** Normalize a BR phone to digits only, throwing when invalid. */
export function normalizePhoneBr(value: string): string {
  if (!isValidPhoneBr(value)) throw new Error("invalid BR phone");
  return onlyDigits(value);
}

/** Zod field: validates a CPF and normalizes it to 11 digits. */
export const cpfField = z
  .string()
  .refine(isValidCpf, { message: "invalid CPF" })
  .transform(onlyDigits);
/** Zod field: validates a CNPJ and normalizes it to its 14 characters in upper case. */
export const cnpjField = z
  .string()
  .refine(isValidCnpj, { message: "invalid CNPJ" })
  .transform(stripMask);
/** Zod field: accepts either a CPF or a CNPJ, normalized without the mask. */
export const cpfOrCnpjField = z
  .string()
  .refine(isValidCpfCnpj, { message: "invalid CPF/CNPJ" })
  .transform(stripMask);
/** Zod field: validates a CEP and normalizes it to 8 digits. */
export const cepField = z
  .string()
  .refine(isValidCep, { message: "invalid CEP" })
  .transform(onlyDigits);
/** Zod field: validates a BR phone and normalizes it to digits. */
export const phoneBrField = z
  .string()
  .refine(isValidPhoneBr, { message: "invalid BR phone" })
  .transform(onlyDigits);
