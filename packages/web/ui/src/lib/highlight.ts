/**
 * highlight.js with a curated language set. The full `highlight.js` entry
 * registers ~190 grammars, and vite-plugin-singlefile inlines dynamic
 * imports, so importing it shipped all of them in the dashboard bundle.
 * Add a grammar here only when agents routinely emit it.
 */
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import cssLang from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

/** Grammar name -> definition. Each grammar also brings its own aliases. */
export const HIGHLIGHT_LANGUAGES = {
  bash,
  css: cssLang,
  diff,
  go,
  javascript,
  json,
  markdown,
  plaintext,
  python,
  rust,
  shell,
  sql,
  typescript,
  xml,
  yaml,
} as const;

/** Extra fence labels models commonly use, beyond the grammars' own aliases. */
export const EXTRA_ALIASES: Record<string, keyof typeof HIGHLIGHT_LANGUAGES> = {
  json5: 'json',
  terminal: 'shell',
  powershell: 'shell',
  ps1: 'shell',
  node: 'javascript',
  py3: 'python',
  svelte: 'xml',
  vue: 'xml',
  scss: 'css',
  less: 'css',
  postgres: 'sql',
  postgresql: 'sql',
  mysql: 'sql',
  sqlite: 'sql',
  toml: 'yaml',
};

for (const [name, grammar] of Object.entries(HIGHLIGHT_LANGUAGES)) {
  hljs.registerLanguage(name, grammar);
}
for (const [alias, languageName] of Object.entries(EXTRA_ALIASES)) {
  hljs.registerAliases(alias, { languageName });
}

export default hljs;
