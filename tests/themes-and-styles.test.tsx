import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { completeLocalSource, createLocalAuthoringLookup } from '../src/authoring';
import { localCompileOptionsKey } from '../src/assemblies/default-options';
import { createLocalCompileSession } from '../src/compiler/session';
import { createLocalExportPlan, defineLocalStandaloneBundle } from '../src/export';
import { compileLocal } from '../src/local/compilation/compiler';
import { parseLocal } from '../src/local/parsing/parser';
import { createLocalRuntime } from '../src/local/runtime/runtime';
import type { Diagnostic, LocalDocument, LocalNode } from '../src/local/types';
import { createReactHost, LocalReactiveDocument, LocalReactiveDocumentV2Lazy } from '../src/react';
import { LocalDocumentView } from '../src/react/rendering/document/LocalDocumentView';
import { renderLocalStaticMarkup } from '../src/react/static-server';
import { createLocalConfig, readLocalConfig } from '../src/sdk/config';
import { defineLocalFont } from '../src/sdk/font';
import {
  collectLocalThemeCss,
  composeLocalTheme,
  defineLocalTheme,
  type LocalThemePackage,
} from '../src/sdk/theme';
import { LOCAL_STYLE_LAYER_ORDER } from '../src/themes/contract';
import {
  DEFAULT_LOCAL_THEME,
  LOCAL_THEME_PROTOCOL,
  resolveLocalTheme,
  type LocalThemeDefinition,
} from '../src/themes/document-theme';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const FONT_SRC = 'data:font/woff2;base64,AA==';
const OTHER_FONT_SRC = 'data:font/woff2;base64,BB==';

const rootCss = [
  {
    id: 'tokens',
    css: '[data-rmd-theme="paper"] { --ink: #111111; }\n.card { color: var(--ink); }',
  },
  {
    id: 'dark',
    css: '@media (prefers-color-scheme: dark) { [data-rmd-theme="paper"] { --ink: #eeeeee; } .card { border-color: var(--ink); } }',
  },
];

function paperPackage(): LocalThemePackage {
  return defineLocalTheme({
    id: 'example/paper',
    name: 'paper',
    version: '1.0.0',
    css: rootCss,
  });
}

function themeManifest(
  name: string,
  colorSchemes: ('light' | 'dark')[] = ['light', 'dark'],
): LocalThemeDefinition {
  return { name, protocol: LOCAL_THEME_PROTOCOL, colorSchemes };
}

function compileOk(source: string) {
  const result = compileLocal(source);
  if (!result.ok) throw new Error(`Expected a successful compile: ${JSON.stringify(result.diagnostics)}`);
  return result;
}

function compileDocument(source: string): LocalDocument {
  return compileOk(source).document;
}

const flatNodes = (nodes: LocalNode[]): LocalNode[] => nodes.flatMap((node) => [node, ...flatNodes(node.children ?? [])]);

function fontFace(family: string, src = FONT_SRC): string {
  return `@font-face { font-family: ${family}; src: url("${src}") format("woff2"); font-weight: 400; }`;
}

function fontTheme(name: string, family = 'Inter'): LocalThemePackage {
  return defineLocalTheme({
    id: `example/${name}`,
    name,
    version: '1.0.0',
    css: [
      { id: 'faces', css: fontFace(`"${family}"`) },
      { id: 'usage', css: `.card { font-family: ${family}, sans-serif; }` },
    ],
  });
}

function uniqueFamilies(css: string): string[] {
  return [...new Set([...css.matchAll(/rmd-theme-[a-z][a-z0-9-]*-font-[0-9a-f]+/g)].map((match) => match[0]))];
}

function articleTags(html: string): string[] {
  return [...html.matchAll(/<article\b[^>]*>/g)].map((match) => match[0]);
}

function articleTag(html: string, index = 0): string {
  const tag = articleTags(html)[index];
  if (!tag) throw new Error('Missing article element');
  return tag;
}

describe('SDK theme definition, composition, and collection', () => {
  describe('defineLocalTheme', () => {
    it('freezes a package and scopes every selector to the theme root', () => {
      const theme = paperPackage();

      expect(theme.id).toBe('example/paper');
      expect(theme.name).toBe('paper');
      expect(theme.version).toBe('1.0.0');
      expect(theme.protocol).toBe(LOCAL_THEME_PROTOCOL);
      expect(theme.colorSchemes).toEqual(['light', 'dark']);
      expect(Object.isFrozen(theme)).toBe(true);
      expect(Object.isFrozen(theme.css)).toBe(true);
      expect(Object.isFrozen(theme.colorSchemes)).toBe(true);
      expect(Object.isFrozen(theme.css[0])).toBe(true);

      expect(theme.css[0].css).toContain('[data-rmd-theme="paper"] {');
      expect(theme.css[0].css).toContain('[data-rmd-theme="paper"] .card {');
      expect(theme.css[0].css).not.toContain('[data-rmd-theme="paper"] [data-rmd-theme="paper"]');
      expect(theme.css[1].css).toContain('@media (prefers-color-scheme: dark)');
      expect(theme.css[1].css).toContain('[data-rmd-theme="paper"] .card {');
    });

    it('keeps resource order and accepts inline data URLs', () => {
      const theme = defineLocalTheme({
        id: 'example/icons',
        name: 'icons',
        version: '2.1.0',
        colorSchemes: ['light', 'dark'],
        css: [
          { id: 'first', css: '.icon { background: url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); }' },
          { id: 'second', css: '.label { font-weight: 600; }' },
        ],
      });
      expect(collectLocalThemeCss(theme)).toBe(
        `${LOCAL_STYLE_LAYER_ORDER}\n@layer rmd.themes {\n[data-rmd-theme="icons"] .icon { background: url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); }\n}\n`
        + `${LOCAL_STYLE_LAYER_ORDER}\n@layer rmd.themes {\n[data-rmd-theme="icons"] .label { font-weight: 600; }\n}`,
      );
    });

    it('accepts dotted and namespaced resource ids used by host build outputs', () => {
      const theme = defineLocalTheme({
        id: 'example/files',
        name: 'files',
        version: '1.0.0',
        css: [
          { id: 'example/files.css', css: '.a { color: red; }' },
          { id: 'tokens.css', css: '.b { color: blue; }' },
        ],
      });
      expect(theme.css.map((resource) => resource.id)).toEqual(['example/files.css', 'tokens.css']);
      expect(collectLocalThemeCss(theme)).toContain('[data-rmd-theme="files"] .a');
    });

    it('rejects invalid identity, protocol, schemes and resource declarations', () => {
      const cases: Array<() => unknown> = [
        () => defineLocalTheme({ id: 'Example/Paper', name: 'paper', version: '1.0.0', css: [] }),
        () => defineLocalTheme({ id: 'example/paper', name: 'Paper', version: '1.0.0', css: [] }),
        () => defineLocalTheme({ id: 'example/paper', name: 'default', version: '1.0.0', css: [] }),
        () => defineLocalTheme({ id: 'example/paper', name: 'paper', version: 'v1', css: [] }),
        () => defineLocalTheme({
          id: 'example/paper', name: 'paper', version: '1.0.0',
          protocol: 'reactive-md-theme-2' as never, css: [],
        }),
        () => defineLocalTheme({
          id: 'example/paper', name: 'paper', version: '1.0.0',
          colorSchemes: ['light'], css: [],
        }),
        () => defineLocalTheme({
          id: 'example/paper', name: 'paper', version: '1.0.0',
          css: [{ id: 'a', css: '.a {}' }, { id: 'a', css: '.b {}' }],
        }),
        () => defineLocalTheme({
          id: 'example/paper', name: 'paper', version: '1.0.0',
          css: [{ id: 'Upper', css: '.a {}' }],
        }),
        () => defineLocalTheme({
          id: 'example/paper', name: 'paper', version: '1.0.0',
          css: ['not an object' as never],
        }),
      ];
      for (const call of cases) expect(call).toThrow(/Invalid local theme/);
    });

    it('rejects global selectors, @import, network URLs and style breakouts', () => {
      const invalid = [
        ':root { --ink: #000; }',
        'html .card { color: red; }',
        'body { background: black; }',
        '@import url("data:text/css,.a{}");',
        '.icon { background: url("https://example.com/icon.png"); }',
        '.icon { background: url(//cdn.example.com/icon.png); }',
        '.x::after { content: "</style>"; }',
        '.x { width: expression(document.body.clientWidth); }',
      ];
      for (const css of invalid) {
        expect(() => defineLocalTheme({
          id: 'example/unsafe',
          name: 'unsafe',
          version: '1.0.0',
          css: [{ id: 'main', css }],
        }), css).toThrow(/Invalid local theme/);
      }
    });

    it('rejects escaped tokens, image-set network strings, global at-rules and sibling escapes', () => {
      const invalid = [
        '.x { background: u\\72 l(https://example.com/x); }',
        '@\\69 mport "x.css";',
        '.x { background-image: image-set("https://example.com/x.png" 1x); }',
        '.x { background-image: -webkit-image-set("x.png" 1x); }',
        '[data-rmd-theme="paper"] + .host { color: red; }',
        '[data-rmd-theme="paper"] ~ .host { color: red; }',
        '[data-rmd-theme="paper"]:has(+ .host) { color: red; }',
        '+ .host { color: red; }',
        '@keyframes spin { from { opacity: 0; } to { opacity: 1; } }',
        '@-webkit-keyframes spin { from { opacity: 0; } }',
      ];
      for (const css of invalid) {
        expect(() => defineLocalTheme({
          id: 'example/hardened',
          name: 'hardened',
          version: '1.0.0',
          css: [{ id: 'main', css }],
        }), css).toThrow(/Invalid local theme/);
      }
    });

    it('keeps scoped child selectors, descendant :has() and data image-set entries', () => {
      const theme = defineLocalTheme({
        id: 'example/scoped',
        name: 'scoped',
        version: '1.0.0',
        css: [{
          id: 'main',
          css: [
            '[data-rmd-theme="scoped"] > .inside { color: red; }',
            '[data-rmd-theme="scoped"] .card:has(+ .other) { color: blue; }',
            '.icon { background-image: image-set("data:image/png;base64,AA==" 1x); }',
          ].join('\n'),
        }],
      });
      const css = collectLocalThemeCss(theme);
      expect(css).toContain('[data-rmd-theme="scoped"] > .inside');
      expect(css).toContain('.card:has(+ .other)');
      expect(css).toContain('image-set("data:image/png;base64,AA==" 1x)');
    });
  });

  describe('composeLocalTheme', () => {
    it('retargets base selectors and appends overrides under the composed name', () => {
      const composed = composeLocalTheme({
        id: 'example/paper-warm',
        name: 'warm-paper',
        version: '1.1.0',
        base: paperPackage(),
        overrides: [{ id: 'warm', css: '[data-rmd-theme="paper"] { --accent: #c2410c; }\n.badge { color: var(--accent); }' }],
      });

      expect(composed.name).toBe('warm-paper');
      expect(composed.id).toBe('example/paper-warm');
      expect(composed.protocol).toBe(LOCAL_THEME_PROTOCOL);
      expect(composed.colorSchemes).toEqual(['light', 'dark']);
      expect(composed.css.map((resource) => resource.id)).toEqual(['tokens', 'dark', 'warm']);

      const all = collectLocalThemeCss(composed);
      expect(all).not.toContain('[data-rmd-theme="paper"]');
      expect(all).toContain('[data-rmd-theme="warm-paper"] { --ink: #111111; }');
      expect(all).toContain('[data-rmd-theme="warm-paper"] .card {');
      expect(all).toContain('[data-rmd-theme="warm-paper"] { --accent: #c2410c; }');
      expect(all).toContain('[data-rmd-theme="warm-paper"] .badge {');
      expect(Object.isFrozen(composed)).toBe(true);
      expect(Object.isFrozen(composed.css)).toBe(true);
    });

    it('rejects duplicate resource ids and invalid bases', () => {
      expect(() => composeLocalTheme({
        id: 'example/paper-warm',
        name: 'warm-paper',
        version: '1.1.0',
        base: paperPackage(),
        overrides: [{ id: 'tokens', css: '.x {}' }],
      })).toThrow(/already declared/);

      expect(() => composeLocalTheme({
        id: 'example/paper-warm',
        name: 'warm-paper',
        version: '1.1.0',
        base: { ...paperPackage(), protocol: 'other' } as unknown as LocalThemePackage,
        overrides: [],
      })).toThrow(/protocol/);
    });
  });

  describe('collectLocalThemeCss', () => {
    it('returns scoped CSS and validates the package', () => {
      expect(collectLocalThemeCss(paperPackage())).toContain('[data-rmd-theme="paper"] .card {');
      expect(() => collectLocalThemeCss({ css: 'nope' } as unknown as LocalThemePackage))
        .toThrow(/Invalid local theme/);
    });
  });
});

describe('SDK theme font scoping, validation, and regressions', () => {
  describe('defineLocalTheme font scoping', () => {
    it('namespaces @font-face and every matching reference, including shorthand', () => {
      const theme = defineLocalTheme({
        id: 'example/typography',
        name: 'typography',
        version: '1.0.0',
        css: [
          { id: 'faces', css: fontFace('"Brand Sans"') },
          {
            id: 'usage',
            css: [
              '.heading { font-family: "Brand Sans", sans-serif; }',
              '.body { font: italic 700 16px/1.5 "Brand Sans", serif; }',
            ].join('\n'),
          },
        ],
      });
      const css = collectLocalThemeCss(theme);
      const family = uniqueFamilies(css);

      expect(family).toHaveLength(1);
      expect(family[0]).toMatch(/^rmd-theme-typography-font-[0-9a-f]+$/);
      expect(css.match(new RegExp(`"${family[0]}"`, 'g'))).toHaveLength(3);
      expect(css).not.toContain('font-family: "Brand Sans"');
      expect(css).toContain('@font-face {');
      expect(css).toContain(', sans-serif;');
      expect(css).toContain('font: italic 700 16px/1.5 "');
      expect(css).toContain(', serif;');
    });

    it('isolates themes that declare the same family name', () => {
      const first = collectLocalThemeCss(fontTheme('paper'));
      const second = collectLocalThemeCss(fontTheme('night'));

      const firstFamily = uniqueFamilies(first)[0];
      const secondFamily = uniqueFamilies(second)[0];
      expect(firstFamily).toMatch(/^rmd-theme-paper-font-/);
      expect(secondFamily).toMatch(/^rmd-theme-night-font-/);
      expect(firstFamily).not.toBe(secondFamily);

      expect(first).not.toContain(secondFamily);
      expect(second).not.toContain(firstFamily);
      expect(first).toContain('[data-rmd-theme="paper"] .card');
      expect(second).toContain('[data-rmd-theme="night"] .card');
    });

    it('resolves a reference declared in another resource and leaves comments and unrelated strings alone', () => {
      const theme = defineLocalTheme({
        id: 'example/cross',
        name: 'cross',
        version: '1.0.0',
        css: [
          { id: 'faces', css: fontFace('"Shared Face"') },
          {
            id: 'usage',
            css: [
              '/* keep "Shared Face" in the comment */',
              '.quote::after { content: "Shared Face"; }',
              '.label { font-family: "Shared Face"; }',
            ].join('\n'),
          },
        ],
      });
      const css = collectLocalThemeCss(theme);
      const family = uniqueFamilies(css);

      expect(family).toHaveLength(1);
      expect(css).toContain('/* keep "Shared Face" in the comment */');
      expect(css).toContain('content: "Shared Face";');
      expect(css).toContain(`.label { font-family: "${family[0]}"; }`);
    });

    it('matches family names case-insensitively and supports unquoted ident sequences', () => {
      const theme = defineLocalTheme({
        id: 'example/case',
        name: 'case',
        version: '1.0.0',
        css: [
          { id: 'faces', css: fontFace('My Display') },
          { id: 'usage', css: '.title { font-family: my display, sans-serif; }' },
        ],
      });
      const css = collectLocalThemeCss(theme);
      const family = uniqueFamilies(css);

      expect(family).toHaveLength(1);
      expect(css).toContain(`font-family: "${family[0]}", sans-serif;`);
    });

    it('is idempotent when an already defined package is validated again', () => {
      const first = fontTheme('repeat');
      const second = defineLocalTheme({
        id: first.id,
        name: first.name,
        version: first.version,
        css: first.css,
      });

      expect(collectLocalThemeCss(second)).toBe(collectLocalThemeCss(first));
      expect(Object.isFrozen(second.css[0])).toBe(true);
    });

    it('keeps non-font declarations and data URLs untouched', () => {
      const theme = defineLocalTheme({
        id: 'example/mixed',
        name: 'mixed',
        version: '1.0.0',
        css: [{
          id: 'main',
          css: [
            fontFace('"Mixed"'),
            '.icon { background: url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="); }',
            '.plain { color: red; font-weight: 600; }',
            '.system { font-family: var(--font-mono); }',
          ].join('\n'),
        }],
      });
      const css = collectLocalThemeCss(theme);

      expect(css).toContain('url("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")');
      expect(css).toContain('[data-rmd-theme="mixed"] .plain { color: red; font-weight: 600; }');
      expect(css).toContain('font-family: var(--font-mono);');
    });
  });

  describe('composeLocalTheme font redirection', () => {
    it('redirects base families to the composed theme and maps override references to them', () => {
      const base = fontTheme('paper', 'Inter');
      const composed = composeLocalTheme({
        id: 'example/warm-paper',
        name: 'warm-paper',
        version: '1.1.0',
        base,
        overrides: [
          { id: 'face-body', css: fontFace('"Body Face"', OTHER_FONT_SRC) },
          {
            id: 'override-usage',
            css: [
              '.sub { font-family: Inter; }',
              '.body { font: 14px "Body Face", sans-serif; }',
            ].join('\n'),
          },
        ],
      });
      const css = collectLocalThemeCss(composed);
      const families = uniqueFamilies(css);

      expect(css).not.toContain('rmd-theme-paper-font-');
      expect(families).toHaveLength(2);
      expect(families.every((family) => family.startsWith('rmd-theme-warm-paper-font-'))).toBe(true);

      const baseReference = /\.card \{ font-family: "([^"]+)"/.exec(css)?.[1];
      const overrideReference = /\.sub \{ font-family: "([^"]+)"/.exec(css)?.[1];
      expect(overrideReference).toBe(baseReference);

      const shorthandReference = /\.body \{ font: 14px "([^"]+)"/.exec(css)?.[1];
      expect(shorthandReference).not.toBe(baseReference);
    });
  });

  describe('defineLocalTheme font validation', () => {
    it('rejects remote font sources', () => {
      expect(() => defineLocalTheme({
        id: 'example/remote',
        name: 'remote',
        version: '1.0.0',
        css: [{
          id: 'main',
          css: '@font-face { font-family: "Remote"; src: url("https://example.com/remote.woff2"); }',
        }],
      })).toThrow(/Invalid local theme/);
    });

    it('requires exactly one valid font-family descriptor', () => {
      const invalid = [
        `@font-face { src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: "One"; font-family: "Two"; src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: One, Two; src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: serif; src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: inherit; src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: var(--family); src: url("${FONT_SRC}"); }`,
        `@font-face { font-family: ""; src: url("${FONT_SRC}"); }`,
      ];
      for (const css of invalid) {
        expect(() => defineLocalTheme({
          id: 'example/descriptor',
          name: 'descriptor',
          version: '1.0.0',
          css: [{ id: 'main', css }],
        }), css).toThrow(/font-family/);
      }
    });

    it('still rejects keyframes while accepting @font-face', () => {
      expect(() => defineLocalTheme({
        id: 'example/keyframes',
        name: 'keyframes',
        version: '1.0.0',
        css: [{ id: 'main', css: '@keyframes spin { from { opacity: 0; } to { opacity: 1; } }' }],
      })).toThrow(/keyframes/);

      expect(() => defineLocalTheme({
        id: 'example/font-face',
        name: 'font-face',
        version: '1.0.0',
        css: [{ id: 'main', css: fontFace('"Accepted"') }],
      })).not.toThrow();
    });
  });

  describe('theme font boundary regressions', () => {
    it('revalidates long author family names after namespace expansion', () => {
      const first = fontTheme('long-family', 'a'.repeat(130));
      expect(defineLocalTheme(first).css).toEqual(first.css);
    });

    it('rewrites public font tokens while preserving unrelated custom values', () => {
      const theme = defineLocalTheme({
        id: 'example/tokens',
        name: 'tokens',
        version: '1.0.0',
        css: [{
          id: 'main',
          css: `${fontFace('"Brand"')}.card { --font-sans: "Brand", sans-serif; --font-mono: Brand, monospace; --label: "Brand"; font-family: var(--font-sans); }`,
        }],
      });
      const css = collectLocalThemeCss(theme);
      const generated = uniqueFamilies(css)[0];
      expect(css).toContain(`--font-sans: "${generated}", sans-serif`);
      expect(css).toContain(`--font-mono: "${generated}", monospace`);
      expect(css).toContain('--label: "Brand"');
    });
  });

  describe('font reference syntax regressions', () => {
    function scoped(source: string): LocalThemePackage {
      return defineLocalTheme({
        id: 'example/references',
        name: 'references',
        version: '1.0.0',
        css: [{ id: 'main', css: fontFace('Brand') + source }],
      });
    }

    it.each(['clamp(1rem, 2vw, 2rem)', 'calc(1rem + 2px)', 'min(2rem, 4vw)', 'max(1rem, 2vw)'])(
      'rewrites font shorthand with %s and no line-height',
      (size) => {
        const theme = scoped(`.card { font: italic 700 ${size} Brand, sans-serif; }`);
        const css = collectLocalThemeCss(theme);
        expect(css).toContain(`font: italic 700 ${size} "${uniqueFamilies(css)[0]}", sans-serif;`);
        expect(defineLocalTheme(theme).css).toEqual(theme.css);
      },
    );

    it('rewrites recursive var() fallback lists and preserves variable names and trivia', () => {
      const theme = scoped('.card { font-family: var(--Brand, /* keep Brand */ var(--backup, Brand, serif)), sans-serif !important; }');
      const css = collectLocalThemeCss(theme);
      expect(css).toContain(`font-family: var(--Brand, /* keep Brand */ var(--backup, "${uniqueFamilies(css)[0]}", serif)), sans-serif !important;`);
      expect(defineLocalTheme(theme).css).toEqual(theme.css);
    });

    it('rewrites nested selectors, conditional rules and declarations after nested blocks', () => {
      const theme = scoped(`.card {
      &:hover { font-family: Brand; }
      @media (width > 400px) { font: clamp(1rem, 2vw, 2rem) Brand; .child:hover { font-family: var(--brand, Brand); } }
      font-family: Brand;
      --payload: { font-family: Brand; };
      content: 'font-family: Brand';
    }`);
      const css = collectLocalThemeCss(theme);
      const family = uniqueFamilies(css)[0];
      expect(css).toContain(`&:hover { font-family: "${family}"; }`);
      expect(css).toContain(`font: clamp(1rem, 2vw, 2rem) "${family}";`);
      expect(css).toContain(`.child:hover { font-family: var(--brand, "${family}"); }`);
      expect(css).toContain(`\n      font-family: "${family}";`);
      expect(css).toContain('--payload: { font-family: Brand; };');
      expect(css).toContain("content: 'font-family: Brand';");
      expect(defineLocalTheme(theme).css).toEqual(theme.css);
      const composed = composeLocalTheme({
        id: 'example/composed-references',
        name: 'composed-references',
        version: '1.0.0',
        base: theme,
        overrides: [],
      });
      expect(collectLocalThemeCss(composed)).not.toContain('rmd-theme-references-font-');
    });

    it('handles function sizes and line-heights after an oblique angle', () => {
      const theme = scoped('.card { font: oblique 12deg clamp(1rem, 2vw, 2rem) / calc(1 + .2) var(--brand, Brand), serif; }');
      const css = collectLocalThemeCss(theme);
      expect(css).toContain(`font: oblique 12deg clamp(1rem, 2vw, 2rem) / calc(1 + .2) var(--brand, "${uniqueFamilies(css)[0]}"), serif;`);
    });

    it('recognizes property-name trivia and keeps unrelated custom property case intact', () => {
      const css = collectLocalThemeCss(scoped('.card { font-family/**/: Brand; --Font-Sans: Brand; font: var(--all); }'));
      expect(css).toContain(`font-family/**/: "${uniqueFamilies(css)[0]}";`);
      expect(css).toContain('--Font-Sans: Brand;');
      expect(css).toContain('font: var(--all);');
    });

    it('reports excessive variable fallback and rule nesting explicitly', () => {
      expect(() => scoped(`.card { font-family: ${'var(--x,'.repeat(66)}Brand${')'.repeat(66)}; }`)).toThrow(/fallback nesting/);
      expect(() => scoped(`.card {${'&:hover {'.repeat(66)}font-family: Brand;${'}'.repeat(67)}`)).toThrow(/nested font declarations/);
    });

    it('rejects ambiguous shorthand and unsupported family functions instead of retaining renamed references', () => {
      expect(() => scoped('.card { font: var(--size) Brand; }')).toThrow(/font.*shorthand/i);
      expect(() => scoped('.card { font-family: attr(data-font, Brand); }')).toThrow(/font-family/);
    });
  });
});

describe('document theme metadata and resolution', () => {
  const paper = themeManifest('paper');

  describe('document theme metadata', () => {
    it('consumes a leading declaration while preserving CRLF source offsets', () => {
      const source = '<theme name="paper">\r\n\r\n# Title\r\n\r\n<counter bind="n" label="Count" initial="2">';
      const result = compileOk(source);

      expect(result.document.theme).toBe('paper');
      expect(result.document.themeRange).toEqual({ start: 0, end: '<theme name="paper">'.length });
      expect(result.document.nodes[0]).toMatchObject({
        type: 'heading',
        range: { start: source.indexOf('# Title') },
      });
      expect(result.document.initialState.n).toBe(2);
      expect(flatNodes(result.document.nodes).some((node) => node.name === 'theme')).toBe(false);
      expect(result.diagnostics).toEqual([]);
    });

    it('accepts a self-closing declaration after a BOM, whitespace and comments', () => {
      const bom = String.fromCharCode(0xfeff);
      const source = `${bom}  <!-- note -->\r\n  <theme name="paper" />\r\n\r\n<counter label="Count">`;
      const parsed = parseLocal(source);

      expect(parsed.theme).toBe('paper');
      expect(parsed.diagnostics).toEqual([]);
      const tagStart = source.indexOf('<theme');
      expect(parsed.themeRange).toEqual({ start: tagStart, end: tagStart + '<theme name="paper" />'.length });
      expect(flatNodes(parsed.nodes).find((node) => node.name === 'counter')?.range.start)
        .toBe(source.indexOf('<counter'));
    });

    it('defaults old documents and hand-built documents to the built-in theme', () => {
      const result = compileOk('# Existing document');
      expect(result.document.theme).toBe(DEFAULT_LOCAL_THEME.name);
      expect(result.document.themeRange).toBeUndefined();
      expect(result.diagnostics).toEqual([]);
    });

    it('keeps the first declaration only and keeps controls usable after invalid or repeated headers', () => {
      const source = '<theme name="{{ x }}">\n<theme name="paper">\n\n<counter label="Count">';
      const result = compileOk(source);
      const codes = result.diagnostics.map((diagnostic) => diagnostic.code);

      expect(codes).toContain('local.theme.expression');
      expect(codes).toContain('local.theme.duplicate');
      expect(result.diagnostics.every((diagnostic) => diagnostic.severity === 'warning')).toBe(true);
      expect(result.document.theme).toBe('default');
      expect(flatNodes(result.document.nodes).some((node) => node.name === 'counter')).toBe(true);
    });

    it('warns for malformed leading declarations without stopping the body', () => {
      for (const header of [
        '<theme>',
        '<theme name=paper>',
        '<theme name="Paper">',
        '<theme name="paper" tone="warm">',
        '<theme name="paper"> trailing text',
      ]) {
        const result = compileOk(`${header}\n\n<counter label="Count">`);
        expect(result.diagnostics.some((diagnostic) => diagnostic.code.startsWith('local.theme.'))).toBe(true);
        expect(result.diagnostics.every((diagnostic) => diagnostic.severity === 'warning')).toBe(true);
        expect(result.document.theme).toBe('default');
        expect(flatNodes(result.document.nodes).some((node) => node.name === 'counter')).toBe(true);
      }
    });

    it('preserves following controls when a theme declaration lacks its closing bracket', () => {
      const result = compileOk('<theme name="paper"\n<counter label="Count">');
      expect(result.document.theme).toBe('default');
      expect(result.document.nodes.some((node) => node.name === 'counter')).toBe(true);
      expect(result.diagnostics.some((item) => item.code === 'local.theme.malformed')).toBe(true);
    });

    it('leaves declarations in code, escapes and comments literal without diagnostics', () => {
      const source = '`<theme name="paper">`\n\n```md\n<theme name="paper">\n```\n\n\\<theme name="paper">\n\n<!-- <theme name="paper"> -->\n\n<counter label="Count">';
      const result = compileOk(source);

      expect(result.document.theme).toBe('default');
      expect(result.diagnostics.filter((diagnostic) => diagnostic.code.startsWith('local.theme.'))).toEqual([]);
      expect(flatNodes(result.document.nodes).some((node) => node.name === 'counter')).toBe(true);
    });

    it('keeps theme syntax and controls inside BOM-prefixed fenced code inert', () => {
      const source = '\uFEFF```md\n<theme name="paper">\n<counter bind="hidden" label="Hidden">\n```\n\n<counter bind="visible" label="Visible">';
      const result = compileOk(source);
      expect(result.diagnostics).toEqual([]);
      expect(result.document.theme).toBe('default');
      expect(result.document.initialState).toEqual({ visible: 0 });
      expect(result.document.nodes.find((node) => node.type === 'code')?.range.start).toBe(1);
    });

    it('does not merge metadata into the first prose paragraph without a blank line', () => {
      const source = '<theme name="paper">\nBody text';
      const result = compileOk(source);
      expect(result.document.nodes).toHaveLength(1);
      expect(result.document.nodes[0]).toMatchObject({
        type: 'paragraph',
        range: { start: source.indexOf('Body') },
        children: [{ type: 'text', value: 'Body text' }],
      });
    });

    it('treats late and nested declarations as inert warnings', () => {
      const late = compileOk('# Title\n\n<theme name="paper">\n\n<counter label="Late">');
      expect(late.document.theme).toBe('default');
      expect(late.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.theme.late');
      expect(flatNodes(late.document.nodes).some((node) => node.name === 'counter')).toBe(true);

      const nested = compileOk('<panel title="P">\n<theme name="paper">\n<counter label="Nested">\n</panel>');
      expect(nested.document.theme).toBe('default');
      expect(nested.diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.theme.nested');
      expect(flatNodes(nested.document.nodes).some((node) => node.name === 'counter')).toBe(true);
    });

    it('does not treat an unregistered name as a compilation error', () => {
      const result = compileOk('<theme name="ghost-theme">\n\n<counter label="Count">');
      expect(result.document.theme).toBe('ghost-theme');
      expect(result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    });
  });

  describe('resolveLocalTheme', () => {
    it('returns the selected registered theme without diagnostics', () => {
      expect(resolveLocalTheme('paper', [paper])).toEqual({ name: 'paper', diagnostics: [] });
      expect(resolveLocalTheme('paper', [paper], { start: 0, end: 20 }, '<theme name="paper">')).toEqual({
        name: 'paper',
        diagnostics: [],
      });
    });

    it('silently uses the built-in theme when nothing is selected', () => {
      expect(resolveLocalTheme()).toEqual({ name: 'default', diagnostics: [] });
      expect(resolveLocalTheme('', [])).toEqual({ name: 'default', diagnostics: [] });
      expect(resolveLocalTheme('default', [])).toEqual({ name: 'default', diagnostics: [] });
    });

    it('warns and falls back for missing, duplicate, invalid or unsupported manifests', () => {
      const cases: Array<{ result: ReturnType<typeof resolveLocalTheme>; code: string }> = [
        { result: resolveLocalTheme('missing', [paper]), code: 'local.theme.missing' },
        { result: resolveLocalTheme('paper', [paper, { ...paper }]), code: 'local.theme.duplicate' },
        {
          result: resolveLocalTheme('paper', [{ ...paper, protocol: 'other' } as unknown as LocalThemeDefinition]),
          code: 'local.theme.protocol',
        },
        {
          result: resolveLocalTheme('paper', [{ ...paper, colorSchemes: ['light'] } as unknown as LocalThemeDefinition]),
          code: 'local.theme.modes',
        },
        { result: resolveLocalTheme('paper', undefined), code: 'local.theme.missing' },
      ];

      for (const { result, code } of cases) {
        expect(result.name).toBe('default');
        expect(result.diagnostics).toHaveLength(1);
        expect(result.diagnostics[0]).toMatchObject({ code, severity: 'warning' });
      }
    });

    it('rejects malformed identifiers and never throws on malformed host input', () => {
      expect(resolveLocalTheme('Paper').diagnostics[0]?.code).toBe('local.theme.name');
      expect(resolveLocalTheme('a--b').diagnostics[0]?.code).toBe('local.theme.name');
      expect(resolveLocalTheme(5 as unknown as string).diagnostics[0]?.code).toBe('local.theme.name');
      expect(() => resolveLocalTheme('paper', [null, 3, 'x'] as unknown as LocalThemeDefinition[])).not.toThrow();
      expect(() => resolveLocalTheme('paper', { length: 1 } as unknown as LocalThemeDefinition[])).not.toThrow();
      expect(resolveLocalTheme('paper', [null, 3, 'x'] as unknown as LocalThemeDefinition[]).name).toBe('default');
    });

    it('points diagnostics at the document theme range when available', () => {
      const source = '\n<theme name="missing">\n\n# Title';
      const result = compileOk(source);
      const range = result.document.themeRange;
      expect(range).toBeDefined();

      const resolution = resolveLocalTheme(result.document.theme, [], range, source);
      expect(resolution.name).toBe('default');
      expect(resolution.diagnostics[0]).toMatchObject({
        code: 'local.theme.missing',
        range,
        line: 2,
        column: 1,
      });
    });
  });
});

describe('theme renderer attributes, wiring, and baseline', () => {
  interface ViewOptions {
    themes?: readonly LocalThemeDefinition[];
    colorScheme?: 'light' | 'dark' | 'auto';
    onDiagnostics?: (diagnostics: Diagnostic[]) => void;
  }

  function renderView(source: string, options: ViewOptions = {}): string {
    const document = compileDocument(source);
    const runtime = createLocalRuntime(document);
    try {
      return renderToStaticMarkup(
        <LocalDocumentView document={document} runtime={runtime} {...options} />,
      );
    } finally {
      runtime.dispose();
    }
  }

  describe('theme root attributes', () => {
    it('renders the built-in theme with a light server fallback', () => {
      const tag = articleTag(renderView('# Hello'));
      expect(tag).toContain('data-rmd-theme="default"');
      expect(tag).toContain('data-color-scheme="light"');
      expect(tag).toContain('color-scheme:light');
    });

    it('resolves a declared theme through the host manifest', () => {
      const html = renderView('<theme name="paper" />\n\n# Paper', {
        themes: [themeManifest('paper')],
      });
      expect(articleTag(html)).toContain('data-rmd-theme="paper"');
      expect(html).toContain('Paper');
    });

    it('falls back to the built-in theme when no manifest is supplied', () => {
      const html = renderView('<theme name="paper" />\n\n# Paper');
      expect(articleTag(html)).toContain('data-rmd-theme="default"');
    });

    it('does not throw on malformed host manifests', () => {
      const html = renderView('<theme name="paper" />\n\n# Paper', {
        themes: [{ name: 'paper', protocol: 'wrong', colorSchemes: [] } as unknown as LocalThemeDefinition],
      });
      expect(articleTag(html)).toContain('data-rmd-theme="default"');
    });

    it('applies an explicit dark mode during server rendering', () => {
      const tag = articleTag(renderView('# Dark', { colorScheme: 'dark' }));
      expect(tag).toContain('data-color-scheme="dark"');
      expect(tag).toContain('color-scheme:dark');
    });

    it('treats an unknown runtime mode as auto', () => {
      const html = renderView('# Auto', { colorScheme: 'sepia' as unknown as 'auto' });
      expect(articleTag(html)).toContain('data-color-scheme="light"');
    });

    it('resolves root attributes independently for each document', () => {
      const paper = compileDocument('<theme name="paper" />\n\n# Paper');
      const plain = compileDocument('# Plain');
      const paperRuntime = createLocalRuntime(paper);
      const plainRuntime = createLocalRuntime(plain);
      try {
        const html = renderToStaticMarkup(
          <>
            <LocalDocumentView
              document={paper}
              runtime={paperRuntime}
              themes={[themeManifest('paper')]}
              colorScheme="dark"
            />
            <LocalDocumentView document={plain} runtime={plainRuntime} colorScheme="light" />
          </>,
        );
        const tags = articleTags(html);
        expect(tags).toHaveLength(2);
        expect(tags[0]).toContain('data-rmd-theme="paper"');
        expect(tags[0]).toContain('data-color-scheme="dark"');
        expect(tags[1]).toContain('data-rmd-theme="default"');
        expect(tags[1]).toContain('data-color-scheme="light"');
      } finally {
        paperRuntime.dispose();
        plainRuntime.dispose();
      }
    });

    it('keeps author colors on controls alongside theme tokens', () => {
      const html = renderView('<slider bind="n" label="N" color="#123456">');
      expect(html).toContain('--local-accent:#123456');
      expect(articleTag(html)).toContain('data-rmd-theme="default"');
    });
  });

  describe('reactive theme wiring', () => {
    it('renders a themed reactive document from source', () => {
      const html = renderToStaticMarkup(
        <LocalReactiveDocument
          source={'<theme name="paper" />\n\n<counter label="Count">'}
          themes={[themeManifest('paper')]}
          colorScheme="dark"
        />,
      );
      const tag = articleTag(html);
      expect(tag).toContain('data-rmd-theme="paper"');
      expect(tag).toContain('data-color-scheme="dark"');
      expect(html).toContain('Count');
    });

    it('renders an inactive preview without a theme declaration', () => {
      const html = renderToStaticMarkup(
        <LocalReactiveDocument
          source={'<number bind="n" label="Value">\n\nTotal: {{ missing + 1 }}\n'}
        />,
      );
      expect(html).toContain('local-inactive');
    });
  });

  describe('shared theme baseline', () => {
    const emptyTheme = themeManifest('empty-theme');
    const content = `<slider label="Amount" initial="3" min="0" max="10">
<range-slider label="Interval" min="0" max="10">

<chart title="Shared chart">
| Category | Value |
| --- | ---: |
| A | 2 |
| B | 4 |
</chart>`;

    it.each(['interactive', 'static'] as const)(
      'preserves the complete %s view when only the registered theme changes',
      (mode) => {
        const source = `${content}
<date label="Day" initial="2026-01-01">
<select label="Choice">
<option value="a">A</option>
<option value="b">B</option>
</select>
<choices label="Size">
<option value="s">Small</option>
<option value="l">Large</option>
</choices>
<diagram label="Steps">
<node id="a" label="Start">Start</node>
<node id="b" label="End">End</node>
<edge from="a" to="b">
</diagram>`;
        const document = compileDocument(source);
        const runtime = createLocalRuntime(document);
        try {
          const base = renderToStaticMarkup(<LocalDocumentView document={document} runtime={runtime} mode={mode} />);
          const themed = renderToStaticMarkup(
            <LocalDocumentView
              document={{ ...document, theme: emptyTheme.name }}
              runtime={runtime}
              mode={mode}
              themes={[emptyTheme]}
            />,
          );
          expect(themed.replace('data-rmd-theme="empty-theme"', 'data-rmd-theme="default"')).toBe(base);
        } finally {
          runtime.dispose();
        }
      },
    );

    it('uses the same interactive implementations for a registered theme with no CSS', () => {
      const baseline = renderToStaticMarkup(<LocalReactiveDocument source={content} />);
      const themed = renderToStaticMarkup(
        <LocalReactiveDocument source={`<theme name="empty-theme">\n\n${content}`} themes={[emptyTheme]} />,
      );
      expect(baseline).toContain('class="rmd-chart-svg"');
      expect(themed).toContain('class="rmd-chart-svg"');
      expect((themed.match(/role="slider"/g) ?? []).length).toBe(3);
    });

    it('keeps the selected theme for static summaries and charts', () => {
      const html = renderToStaticMarkup(
        <LocalReactiveDocument source={`<theme name="empty-theme">\n\n${content}`} themes={[emptyTheme]} mode="static" />,
      );
      expect(html).toContain('data-rmd-theme="empty-theme"');
      expect(html).toContain('Shared chart');
      expect(html).not.toContain('role="slider"');
      expect(html).toContain('<svg');
    });
  });
});

describe('theme cascade boundary', () => {
  const defineLayered = (css: string) => defineLocalTheme({
    id: 'test/layer',
    name: 'paper',
    version: '1.0.0',
    css: [{ id: 'main', css }],
  });

  it('shares the same order between runtime resources and CSS module bootstrapping', () => {
    const bootstrap = readFileSync(new URL('../src/themes/layers.css', import.meta.url), 'utf8');
    expect(bootstrap).toContain(LOCAL_STYLE_LAYER_ORDER);
  });

  it('places legacy unlayered resources in the theme layer', () => {
    const theme = defineLayered('.card { color: red; }');
    expect(theme.css[0].css).toContain('@layer rmd.themes {');
    expect(theme.css[0].css).toMatch(/^@layer rmd\.reset, rmd\.defaults, rmd\.components, rmd\.themes, rmd\.overrides;/);
    expect(theme.css[0].css).toContain('[data-rmd-theme="paper"] .card');
  });

  it('normalizes an explicitly layered package without nesting the public layer', () => {
    const theme = defineLayered('@layer rmd.themes { .card { color: red; } }');
    expect(theme.css[0].css.match(/@layer rmd\.themes/g)).toHaveLength(1);
    expect(defineLocalTheme(theme).css).toEqual(theme.css);
  });

  it('retargets composed layers while keeping overrides after the base', () => {
    const base = defineLayered('.card { color: red; }');
    const composed = composeLocalTheme({
      id: 'test/derived',
      name: 'derived',
      version: '1.0.0',
      base,
      overrides: [{ id: 'override', css: '.card { color: blue; }' }],
    });
    expect(composed.css).toHaveLength(2);
    for (const resource of composed.css) {
      expect(resource.css).toContain('@layer rmd.themes {');
      expect(resource.css).toContain('[data-rmd-theme="derived"] .card');
      expect(resource.css).not.toContain('[data-rmd-theme="paper"]');
    }
    expect(composed.css[1].css).toContain('color: blue');
  });

  it('normalizes a serialized legacy package when collecting its CSS', () => {
    const legacy = {
      ...defineLayered('.card { color: red; }'),
      css: [{ id: 'main', css: '[data-rmd-theme="paper"] .card { color: red; }' }],
    };
    expect(collectLocalThemeCss(legacy)).toContain('@layer rmd.themes {');
  });

  it('preserves an identically named sublayer inside an authored layer', () => {
    const theme = defineLayered('@layer controls { .card { color: blue; } @layer rmd.themes { .card { color: red; } } }');
    expect(theme.css[0].css.match(/@layer rmd\.themes\s*\{/g)).toHaveLength(2);
    expect(defineLocalTheme(theme).css).toEqual(theme.css);
  });

  it('recognizes comments in the public layer declaration', () => {
    const theme = defineLayered('@layer /* shared */ rmd.themes { .card { color: red; } }');
    expect(theme.css[0].css).not.toContain('@layer /* shared */');
    expect(theme.css[0].css.match(/@layer rmd\.themes\s*\{/g)).toHaveLength(1);
  });

  it('keeps authored layer identifiers case-sensitive', () => {
    const theme = defineLayered('@LAYER RMD.THEMES { .card { color: red; } }');
    expect(theme.css[0].css).toContain('@LAYER RMD.THEMES {');
    expect(defineLocalTheme(theme).css).toEqual(theme.css);
  });

  it('preserves a public-named sublayer directly inside the public layer', () => {
    const theme = defineLayered('@layer rmd.themes { .card { color: blue; } @layer rmd.themes { .card { color: red; } } }');
    expect(theme.css[0].css.match(/@layer rmd\.themes\s*\{/g)).toHaveLength(2);
    expect(defineLocalTheme(theme).css).toEqual(theme.css);
  });

  it('rejects normalized output that would exceed a resource budget at define time', () => {
    const css = `/*${'x'.repeat(262_140)}*/`;
    expect(() => defineLayered(css)).toThrow(/scoped CSS.*262144/);
  });

  it('applies the total budget to normalized resources', () => {
    const css = [200_000, 200_000, 124_100].map((length, index) => ({
      id: `r${index}`,
      css: `/*${'x'.repeat(length - 4)}*/`,
    }));
    expect(() => defineLocalTheme({ id: 'test/budget', name: 'budget', version: '1.0.0', css })).toThrow(/scoped CSS.*524288/);
  });

  it('preserves serialization and collection for an accepted near-limit package', () => {
    const theme = defineLayered(`/*${'x'.repeat(261_880)}*/`);
    expect(collectLocalThemeCss(JSON.parse(JSON.stringify(theme)))).toBe(theme.css[0].css);
  });

  it('enforces the normalized resource budget during composition', () => {
    expect(() => composeLocalTheme({
      id: 'test/composed',
      name: 'composed',
      version: '1.0.0',
      base: defineLayered('.card {}'),
      overrides: [{ id: 'large', css: `/*${'x'.repeat(262_140)}*/` }],
    })).toThrow(/scoped CSS.*262144/);
  });
});

describe('split stylesheet entries', () => {
  function importsOf(relativePath: string): Array<{ specifier: string; layer?: string }> {
    const text = readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
    return [...text.matchAll(/@import\s+['"]([^'"]+)['"](?:\s+layer\(([^)]+)\))?;/g)].map((match) => ({
      specifier: match[1],
      layer: match[2],
    }));
  }

  it('keeps inherited line height and weight when setting the chart font', () => {
    const css = readFileSync(path.join(REPO_ROOT, 'src/components/chart/chart.css'), 'utf8');
    const rule = /\.md-document\s+\.rmd-chart\s*\{([^}]*)\}/.exec(css)?.[1];
    expect(rule).toContain('font-family: var(--font-sans)');
    expect(rule).toContain('font-size: var(--text-xs)');
    expect(rule).not.toMatch(/\bfont(?:-weight)?\s*:|\bline-height\s*:/);
  });

  it('partitions src/styles/index.css cleanly into core, math, and visuals without omissions', () => {
    const full = importsOf('src/styles/index.css');
    const core = importsOf('src/styles/core.css');
    const math = importsOf('src/styles/math.css');
    const visuals = importsOf('src/styles/visuals.css');

    for (const [name, list] of [['core', core], ['math', math], ['visuals', visuals]] as const) {
      expect(list[0]?.specifier, `${name}.css must bootstrap cascade layers first`).toBe('../themes/layers.css');
    }

    const coreSpecs = new Set(core.map((entry) => entry.specifier));
    expect(coreSpecs.has('katex/dist/katex.min.css')).toBe(false);
    expect(coreSpecs.has('mafs/core.css')).toBe(false);
    expect(coreSpecs.has('../components/gallery/gallery.css')).toBe(false);
    expect(coreSpecs.has('../components/shared/visuals.css')).toBe(false);
    expect(coreSpecs.has('../components/chart/chart.css')).toBe(false);
    expect(coreSpecs.has('../components/plot/mafs.css')).toBe(false);
    expect(coreSpecs.has('../components/diagram/diagram.css')).toBe(false);

    expect(math).toEqual([
      { specifier: '../themes/layers.css', layer: undefined },
      { specifier: 'katex/dist/katex.min.css', layer: 'rmd.reset' },
    ]);
    expect(visuals.some((entry) => entry.specifier === 'mafs/core.css' && entry.layer === 'rmd.reset')).toBe(true);

    const combined = new Set([...core, ...math, ...visuals].map((entry) => `${entry.specifier}|${entry.layer ?? ''}`));
    for (const entry of full) {
      expect(combined.has(`${entry.specifier}|${entry.layer ?? ''}`), `Missing ${entry.specifier} in split CSS`).toBe(true);
    }
  });

  it('keeps LocalReactiveDocumentV2Lazy SSR-safe with deferred syntax highlighting', () => {
    const source = [
      '# Deferred highlight',
      '',
      '```ts',
      'const total = 42;',
      '```',
      '',
      '<badge tone="success">Lazy</badge>',
    ].join('\n');
    const markup = renderToStaticMarkup(<LocalReactiveDocumentV2Lazy source={source} />);
    expect(markup).toContain('Deferred highlight');
    expect(markup).toContain('const total = 42;');
    expect(markup).toContain('data-rmd-component-load="loading"');
  });
});

describe('host and theme font aliases', () => {
  const face = '@font-face { font-family: "Paper Display"; src: url("data:font/woff2;base64,AA=="); }';
  const paperWithFonts = () => defineLocalTheme({
    id: 'test/paper',
    name: 'paper',
    version: '1.0.0',
    css: [{ id: 'test/paper.css', css: face }],
    fonts: { brand: 'Paper Display', 'paper-only': 'Paper Display' },
  });

  it('validates aliases in the active theme and completes values from that scope', () => {
    const config = readLocalConfig(JSON.parse(JSON.stringify(createLocalConfig({
      fonts: { brand: 'Host Body' },
      themes: [paperWithFonts()],
    }))));
    const options = { config };
    expect(compileLocal('<text font="brand">Host</text>', options).ok).toBe(true);
    expect(compileLocal('<text font="paper-only">Other theme</text>', options).ok).toBe(false);
    expect(compileLocal('<theme name="paper">\n\n<text font="paper-only">Paper</text>', options).ok).toBe(true);
    expect(compileLocal('<theme name="missing">\n\n<text font="paper-only">Missing theme</text>', options).ok).toBe(false);
    const prefix = '<theme name="paper">\n\n<text font="';
    expect(completeLocalSource(prefix, prefix.length, options).map((item) => item.label)).toEqual([
      'sans', 'serif', 'mono', 'brand', 'paper-only',
    ]);
    expect(createLocalAuthoringLookup(options, 'en', 'paper').attribute('text', 'font')?.values).toContain('paper-only');
    expect(createLocalAuthoringLookup(options, 'en').attribute('text', 'font')?.values).not.toContain('paper-only');
    expect(localCompileOptionsKey(options)).not.toBe(localCompileOptionsKey({ config: createLocalConfig() }));

    const session = createLocalCompileSession();
    expect(session.compile('<theme name="paper">\n\n<text font="paper-only">Paper</text>', options).ok).toBe(true);
    expect(session.compile('<theme name="default">\n\n<text font="paper-only">Paper</text>', options).ok).toBe(false);
  });

  it('preserves theme font scoping and prefers a theme family for the same alias', () => {
    const theme = paperWithFonts();
    const composed = composeLocalTheme({
      id: 'test/variant',
      name: 'variant',
      version: '1.0.0',
      base: theme,
      overrides: [],
    });
    expect(theme.fonts?.brand).toMatch(/^rmd-theme-paper-font-/);
    expect(composed.fonts?.brand).toMatch(/^rmd-theme-variant-font-/);
    expect(composed.css[0].css).toContain(composed.fonts?.brand);
    const resource = { id: 'test/host-font.css', css: face.replace('Paper Display', 'Host Body') };
    const host = createReactHost({ fonts: { brand: 'Host Body' }, themes: [theme], resources: [resource] });
    expect(host.resources).toContainEqual(resource);
    for (const [selected, family] of [['default', 'Host Body'], ['paper', theme.fonts?.brand]] as const) {
      const result = compileLocal(`<theme name="${selected}">\n\n<text font="brand" size="20">Sample</text>`, host.compileOptions);
      if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
      const staticResult = renderLocalStaticMarkup({ document: result.document, reactConfig: host.reactConfig });
      expect(staticResult).toMatchObject({ ok: true, markup: expect.stringContaining(`font-family:&quot;${family}&quot;`) });
      const runtime = createLocalRuntime(result.document);
      try {
        const html = renderToStaticMarkup(
          <LocalDocumentView document={result.document} runtime={runtime} reactConfig={host.reactConfig} />,
        );
        expect(html).toContain(`font-family:&quot;${family}&quot;`);
        expect(html).toContain('font-size:20px');
      } finally {
        runtime.dispose();
      }
    }
  });

  it('reserves built-in choices and rejects CSS syntax in registered families', () => {
    expect(() => createLocalConfig({ fonts: { serif: 'Replacement' } })).toThrow(/serif/);
    expect(() => createLocalConfig({ fonts: { brand: 'Brand; color: red' } })).toThrow(/brand/);
  });

  it('exports an inline font resource and checks the bundle font registry', () => {
    const font = defineLocalFont({ alias: 'brand', source: 'data:font/woff2;base64,AA==' });
    const host = createReactHost({ fonts: font.fonts, resources: [font.resource] });
    const compiled = compileLocal('<text font="brand">Example</text>', host.compileOptions);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    const bundle = defineLocalStandaloneBundle('void 0;', host.config);
    const plan = createLocalExportPlan({
      config: host.config,
      document: compiled.document,
      target: 'offline',
      resources: host.resources,
      bundle,
    });
    expect(plan.ok).toBe(true);
    expect(plan.css).toContain(font.fonts.brand);
    expect(plan.css).toContain('data:font/woff2;base64,AA==');
    expect(createLocalExportPlan({
      config: createLocalConfig({ fonts: { brand: 'Different font' } }),
      document: compiled.document,
      target: 'offline',
      bundle,
    }).diagnostics.map((diagnostic) => diagnostic.code)).toContain('local.extension.bundle-assembly');
    expect(() => defineLocalFont({ alias: 'remote', source: 'https://example.test/font.woff2' })).toThrow(/data URL/);
  });
});
