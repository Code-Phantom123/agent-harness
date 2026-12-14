const retrievedTexts: string[] = [];

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function registerRetrievedOfficialText(text: string): void {
  const normalized = normalize(text);
  if (!normalized) return;
  retrievedTexts.push(normalized);
  if (retrievedTexts.length > 30) retrievedTexts.shift();
}

export function isFromRetrievedOfficialText(value: string): boolean {
  const normalized = normalize(value);
  if (normalized.length < 20) return false;
  return retrievedTexts.some(
    (text) => text.includes(normalized) || normalized.includes(text.slice(0, 500)),
  );
}
