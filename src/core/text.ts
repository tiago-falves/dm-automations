/** Lowercase, without accents or emoji, single-spaced: "Préço 🔥!" -> "preco !" */
export function normalise(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;

/** The one email address in a message, or null when there is none or more than one. */
export function findEmail(text: string): string | null {
  const found = new Set((text.match(EMAIL) ?? []).map((e) => e.toLowerCase()));
  return found.size === 1 ? [...found][0]! : null;
}
