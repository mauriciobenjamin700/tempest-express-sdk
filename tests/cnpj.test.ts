import {
  cnpjField,
  cpfOrCnpjField,
  isValidCnpj,
  isValidCpfCnpj,
  normalizeCnpj,
  normalizeCpfCnpj,
} from "@/index";
import { describe, expect, it } from "vitest";

/** The example the Receita Federal publishes with the calculation of the check digits. */
const OFFICIAL = "12.ABC.345/01DE-35";

describe("alphanumeric CNPJ", () => {
  it.each([OFFICIAL, "12ABC34501DE35", "12.abc.345/01de-35", "12abc34501de35"])(
    "accepts %s and stores it in upper case, without the mask",
    (value) => {
      expect(isValidCnpj(value)).toBe(true);
      expect(isValidCpfCnpj(value)).toBe(true);
      expect(normalizeCnpj(value)).toBe("12ABC34501DE35");
      expect(normalizeCpfCnpj(value)).toBe("12ABC34501DE35");
      expect(cnpjField.parse(value)).toBe("12ABC34501DE35");
      expect(cpfOrCnpjField.parse(value)).toBe("12ABC34501DE35");
    },
  );

  it("does not take one with eleven digits for a CPF", () => {
    expect(cpfOrCnpjField.parse("A0.B00.C00/0001-47")).toBe("A0B00C00000147");
  });

  it.each([
    ["wrong check digits", "12.ABC.345/01DE-36"],
    ["one letter changed", "12.ABD.345/01DE-35"],
    ["letters in the check digits", "12.ABC.345/01DE-3F"],
    ["the same letter in every position", "AA.AAA.AAA/AAAA-45"],
    ["one character missing", "12.ABC.345/01D-35"],
    ["a letter outside A to Z", "12.ÁBC.345/01DE-35"],
    ["text around it", `CNPJ ${OFFICIAL}`],
  ])("refuses %s", (_reason, value) => {
    expect(isValidCnpj(value)).toBe(false);
    expect(isValidCpfCnpj(value)).toBe(false);
    expect(() => normalizeCnpj(value)).toThrow("invalid CNPJ");
    expect(cnpjField.safeParse(value).success).toBe(false);
  });

  it.each([
    ["11.222.333/0001-81", true],
    ["11222333000181", true],
    ["11.222.333/0001-80", false],
    ["00.000.000/0000-00", false],
    ["11.111.111/1111-11", false],
    ["00.000.000/0001-91", true],
  ])("keeps reading the numeric %s as before", (value, valid) => {
    expect(isValidCnpj(value)).toBe(valid);
    expect(cpfOrCnpjField.safeParse(value).success).toBe(valid);
  });

  it("keeps reading a CPF as before", () => {
    expect(cpfOrCnpjField.parse("529.982.247-25")).toBe("52998224725");
    expect(isValidCpfCnpj("111.111.111-11")).toBe(false);
  });
});
