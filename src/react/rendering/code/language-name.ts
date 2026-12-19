export function normalizeLanguage(language: string | undefined): string | null {
  if (language === undefined) return null;
  let name = language.trim().toLowerCase();
  if (name.startsWith('language-')) name = name.slice('language-'.length);
  return name === '' ? null : name;
}
