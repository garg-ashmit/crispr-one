import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Renders the design's own templates (design/templates, produced by tools/import-design.py from design export).
// Supported syntax is exactly what the design uses: {{value}}, {{{raw}}}, <sc-if value="{{x}}">, <sc-for list="{{xs}}" as="x">.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'design');

export const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const templates = new Map<string, string>();
for (const f of readdirSync(path.join(ROOT, 'templates'))) templates.set(f.replace(/\.html$/, ''), readFileSync(path.join(ROOT, 'templates', f), 'utf8'));

for (const f of readdirSync(path.join(ROOT, 'partials'))) templates.set(f.replace(/\.html$/, ''), readFileSync(path.join(ROOT, 'partials', f), 'utf8'));

/** Inner SVG markup per icon key (taken from the design). Unknown keys get the generic app icon. */
const icons = JSON.parse(readFileSync(path.join(ROOT, 'icons.json'), 'utf8')) as Record<string, string>;
const GENERIC = '<rect x="4" y="4" width="7" height="7"></rect><rect x="13" y="4" width="7" height="7"></rect><rect x="4" y="13" width="7" height="7"></rect><circle cx="17" cy="17" r="1.8" fill="#1FAE98" stroke="none"></circle>';
/** The names of our icon set (an admin picks one for a new app button). */
export const ICON_NAMES: readonly string[] = Object.keys(icons);
export const icon = (key: string, size: number): string =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#4A4A4A" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icons[key] ?? GENERIC}</svg>`;

export const assets = new Map<string, { type: string; data: Buffer }>();
for (const f of readdirSync(path.join(ROOT, 'assets'))) {
  assets.set(f, { type: f.endsWith('.woff2') ? 'font/woff2' : f.endsWith('.css') ? 'text/css; charset=utf-8' : f.endsWith('.txt') ? 'text/plain' : f.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'image/png', data: readFileSync(path.join(ROOT, 'assets', f)) });
}

type Scope = Record<string, unknown>;

function lookup(scope: Scope, expr: string): unknown {
  if (expr === 'true') return true;
  if (expr === 'false') return false;
  let v: unknown = scope;
  for (const k of expr.split('.')) v = v == null ? undefined : (v as Scope)[k];
  return v;
}

function holes(text: string, scope: Scope): string {
  return text
    .replace(/\{\{\{\s*([\w.]+)\s*\}\}\}/g, (_m, k: string) => String(lookup(scope, k) ?? ''))
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k: string) => esc(lookup(scope, k)));
}

/** Matching close tag for the sc-* element whose open tag ends at `from`, counting nesting. */
function closeOf(src: string, from: number): { start: number; end: number } {
  const re = /<(\/?)sc-(?:if|for)\b[^>]*>/g;
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return { start: m.index, end: m.index + m[0].length };
  }
  throw new Error('unbalanced sc-* element in template');
}

function expand(src: string, scope: Scope): string {
  let out = '';
  let i = 0;
  const open = /<sc-(if|for)\b([^>]*)>/g;
  for (;;) {
    open.lastIndex = i;
    const m = open.exec(src);
    if (!m) break;
    out += holes(src.slice(i, m.index), scope);
    const close = closeOf(src, m.index + m[0].length);
    const inner = src.slice(m.index + m[0].length, close.start);
    if (m[1] === 'if') {
      const expr = /value="\{\{\s*([\w.]+)\s*\}\}"/.exec(m[2]!)?.[1];
      if (expr && lookup(scope, expr)) out += expand(inner, scope);
    } else {
      const expr = /list="\{\{\s*([\w.]+)\s*\}\}"/.exec(m[2]!)?.[1];
      const as = /\bas="(\w+)"/.exec(m[2]!)?.[1] ?? 'item';
      const list = (expr ? lookup(scope, expr) : []) as unknown[];
      for (const item of list ?? []) out += expand(inner, { ...scope, [as]: item });
    }
    i = close.end;
  }
  return out + holes(src.slice(i), scope);
}

export function render(name: string, data: Scope): string {
  const t = templates.get(name);
  if (!t) throw new Error(`no template ${name}`);
  return versioned(expand(t, data));
}

/**
 * Style sheets and scripts are linked with a short fingerprint of their content (/assets/app.css?v=...). A new release is a new address, so a phone that
 * kept an older copy of the style sheet can never mix it with the new page.
 */
const fingerprints = new Map<string, string>();
const versioned = (html: string): string =>
  html.replace(/\b(href|src)="\/assets\/([\w.-]+\.(?:css|js))"/g, (m, attr: string, file: string) => {
    const a = assets.get(file);
    if (!a) return m;
    let v = fingerprints.get(file);
    if (!v) fingerprints.set(file, (v = createHash('sha256').update(a.data).digest('hex').slice(0, 10)));
    return `${attr}="/assets/${file}?v=${v}"`;
  });
