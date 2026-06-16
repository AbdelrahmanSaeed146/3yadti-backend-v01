const arabicIndicDigits: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
};

export function normalizeDigits(rawText: string) {
  return Array.from(rawText, (character) => arabicIndicDigits[character] ?? character).join("");
}

export function normalizeOtpCode(rawCode: string) {
  const normalizedCode = normalizeDigits(rawCode).trim();
  return /^\d{6}$/.test(normalizedCode) ? normalizedCode : undefined;
}

export function normalizePhoneToE164(rawPhone: string) {
  const compactPhone = normalizeDigits(rawPhone).replace(/[\s().-]/g, "");

  if (/^\+?[1-9]\d{7,14}$/.test(compactPhone)) {
    return compactPhone.startsWith("+") ? compactPhone : `+${compactPhone}`;
  }

  if (/^00[1-9]\d{7,14}$/.test(compactPhone)) {
    return `+${compactPhone.slice(2)}`;
  }

  if (/^01\d{9}$/.test(compactPhone)) {
    return `+20${compactPhone.slice(1)}`;
  }

  return undefined;
}
