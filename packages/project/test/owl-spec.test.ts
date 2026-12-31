/*
 * Enforces 100% compliance of `owl/**` and `README.md` with OWL `SPEC.md`
 * and Thoughtscape studio house rules:
 *   - `owl/product.md` exists and links to every other file in `owl/**` (0 orphans)
 *   - every markdown link inside `owl/**` resolves to an existing file (0 broken links)
 *   - all `owl/**` filenames are lowercase with hyphens
 *   - every file starts with `# <slug>` and one declarative summary sentence
 *   - section headings (`## ...`) are lowercase and strictly conform to SPEC.md:
 *       * product.md:    `components`, `behaviors`, `constraints`
 *       * components/*:  `state`, `capabilities`, `interfaces`, `invariants`
 *       * behaviors/*:   `flow`, `failure modes`
 *       * constraints:   any lowercase heading
 *   - only valid SPEC.md status tags (`[unclear: ...]`, `[not-implemented: ...]`,
 *     `[partial: ...]`, `[deprecated: ...]`) appear
 *   - Thoughtscape (`https://github.com/tjamescouch/thoughtscape`) umbrella naming
 *     is present in `owl/` and `README.md` with zero misheard variants
 *   - if any ```sel fenced block appears, a TeX display math block precedes it
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const OWL_DIR = join(REPO_ROOT, 'owl');

function collectMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdownFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

function extractRelativeMdLinks(content: string): string[] {
  const links: string[] = [];
  const re = /\[[^\]]+\]\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const target = m[1].split('#')[0].trim();
    if (!target || /^https?:\/\/|^mailto:/i.test(target)) continue;
    links.push(target);
  }
  return links;
}

describe('OWL specification & Thoughtscape house-rule compliance', () => {
  it('has 0 orphan files, 0 broken links, and lowercase hyphenated filenames across owl/**', () => {
    const productPath = join(OWL_DIR, 'product.md');
    expect(existsSync(productPath)).toBe(true);

    const allFiles = collectMarkdownFiles(OWL_DIR);
    expect(allFiles.length).toBeGreaterThanOrEqual(4);

    for (const file of allFiles) {
      const base = basename(file);
      expect(base).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/);

      const content = readFileSync(file, 'utf8');
      for (const relTarget of extractRelativeMdLinks(content)) {
        const resolved = resolve(dirname(file), relTarget);
        expect(
          existsSync(resolved),
          `broken link "${relTarget}" in ${relative(REPO_ROOT, file)}`,
        ).toBe(true);
      }
    }

    // `product.md` must link directly to every other file in `owl/**` (SPEC.md: "a file nothing links to is not part of the spec")
    const productLinks = new Set(
      extractRelativeMdLinks(readFileSync(productPath, 'utf8')).map((l) => resolve(OWL_DIR, l)),
    );
    const others = allFiles.filter((f) => f !== productPath);
    for (const other of others) {
      expect(
        productLinks.has(other),
        `orphan OWL file not linked from owl/product.md: ${relative(OWL_DIR, other)}`,
      ).toBe(true);
    }
  });

  it('enforces SPEC.md headings, allowed sections per file kind, and valid status tags', () => {
    const allowedProduct = new Set(['components', 'behaviors', 'constraints']);
    const allowedComponent = new Set(['state', 'capabilities', 'interfaces', 'invariants']);
    const allowedBehavior = new Set(['flow', 'failure modes']);
    const validTagPrefixes = ['unclear:', 'not-implemented:', 'partial:', 'deprecated:'];

    for (const file of collectMarkdownFiles(OWL_DIR)) {
      const rel = relative(OWL_DIR, file).replace(/\\/g, '/');
      const slug = basename(file, '.md');
      const lines = readFileSync(file, 'utf8').split('\n');

      // Starts with `# name` and one sentence saying what it is
      if (rel === 'product.md') {
        expect(lines[0]).toBe('# owaveform');
      } else {
        expect(lines[0]).toBe(`# ${slug}`);
      }
      expect(lines[1]).toBe('');
      expect(lines[2].trim().length).toBeGreaterThan(10);
      expect(lines[2].trim().endsWith('.')).toBe(true);

      const sections = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
      for (const sec of sections) {
        expect(sec).toBe(sec.toLowerCase());
        if (rel === 'product.md') {
          expect(allowedProduct.has(sec), `invalid section "## ${sec}" in product.md`).toBe(true);
        } else if (rel.startsWith('components/')) {
          expect(allowedComponent.has(sec), `invalid section "## ${sec}" in ${rel}`).toBe(true);
        } else if (rel.startsWith('behaviors/')) {
          expect(allowedBehavior.has(sec), `invalid section "## ${sec}" in ${rel}`).toBe(true);
        }
      }

      if (rel.startsWith('behaviors/')) {
        const flowIdx = lines.findIndex((l) => l.trim() === '## flow');
        if (flowIdx >= 0) {
          const hasNumberedStep = lines.slice(flowIdx + 1).some((l) => /^1\.\s+\S/.test(l.trim()));
          expect(hasNumberedStep, `${rel} ## flow must contain numbered steps`).toBe(true);
        }
      }

      // Check bracketed status tags outside markdown links and inline code spans
      for (const rawLine of lines) {
        const stripped = rawLine.replace(/`[^`]*`/g, '').replace(/\[[^\]]+\]\([^)]+\)/g, '');
        const tagRe = /\[([^\]]+)\]/g;
        let m: RegExpExecArray | null;
        while ((m = tagRe.exec(stripped)) !== null) {
          const body = m[1].trim();
          const ok = validTagPrefixes.some((p) => body.startsWith(p) && body.length > p.length + 1);
          expect(ok, `invalid OWL tag "[${body}]" in ${rel}`).toBe(true);
        }
      }
    }
  });

  it('enforces Thoughtscape umbrella naming and TeX-above-SEL house rule across owl/** and README.md', () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');
    const product = readFileSync(join(OWL_DIR, 'product.md'), 'utf8');
    const constraints = readFileSync(join(OWL_DIR, 'constraints.md'), 'utf8');

    expect(readme).toContain('https://github.com/tjamescouch/thoughtscape');
    expect(readme).toContain('Thoughtscape');
    expect(readme).toContain('owl/product.md');
    expect(product).toContain('https://github.com/tjamescouch/thoughtscape');
    expect(constraints).toContain('https://github.com/tjamescouch/thoughtscape');

    const docsToCheck = [join(REPO_ROOT, 'README.md'), ...collectMarkdownFiles(OWL_DIR)];
    for (const docPath of docsToCheck) {
      const text = readFileSync(docPath, 'utf8');
      expect(text).not.toMatch(/thought[\s-]?space|thought[\s-]?craft|omnicompile/i);

      // If any ```sel block exists, a $$ ... $$ display TeX equation must appear above it
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().startsWith('```sel')) {
          const prevWindow = lines.slice(Math.max(0, i - 12), i).join('\n');
          expect(
            prevWindow.includes('$$'),
            `missing TeX $$ block above \`\`\`sel in ${relative(REPO_ROOT, docPath)}:${i + 1}`,
          ).toBe(true);
        }
      }
    }
  });
});
