// Reads numbers the way Myanmar merchants type them:
// "25000", "25,000", "25,000 Ks", "၂၅၀၀၀" (Burmese digits), "25k".

const BURMESE_DIGITS = "၀၁၂၃၄၅၆၇၈၉";

export function parseNumber(input: string): number | null {
  let s = input.trim().toLowerCase();
  s = s.replace(/[၀-၉]/g, (d) => String(BURMESE_DIGITS.indexOf(d)));
  s = s.replace(/ks|kyat|ကျပ်|,|\s/g, "");
  let multiplier = 1;
  if (s.endsWith("k")) {
    multiplier = 1000;
    s = s.slice(0, -1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const value = Math.round(Number(s) * multiplier);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
