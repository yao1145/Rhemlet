import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { LocalLocale } from '../contracts/runtime-types';
import { localize, type Localize } from '../contracts/localization';

export { defaultLocalize, localize, type Localize } from '../contracts/localization';
export type { LocalLocale } from '../contracts/runtime-types';

const LocalLocaleContext = createContext<LocalLocale>('en');

export const LocalLocaleProvider = ({ locale = 'en', children }: { locale?: LocalLocale; children: ReactNode }) => (
  <LocalLocaleContext.Provider value={locale}>{children}</LocalLocaleContext.Provider>
);

export const useLocalLocale = (): LocalLocale => useContext(LocalLocaleContext);

export function useLocalize(): Localize {
  const locale = useLocalLocale();
  return useMemo(() => (en: string, zh: string) => localize(locale, en, zh), [locale]);
}
