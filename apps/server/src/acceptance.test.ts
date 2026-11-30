import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 受入基準の対応表(docs/acceptance.md。設計書 §13 T46)の検査。
// 要件定義書の全 FR が表にあり、全基準に、確かめるテストが書かれ、書かれたファイルと名前が実在することを、機械的に確かめる。
// テストの名前やファイルを変えて、表を直し忘れると、ここで失敗する。

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (relative: string) => readFileSync(path.join(ROOT, relative), 'utf8');

const requirements = read('docs/requirements.md');
const acceptance = read('docs/acceptance.md');

/** 要件定義書の FR(欠番は除く)。優先度の列が「-」のものが、欠番 */
function requirementIds(): string[] {
  const ids: string[] = [];
  for (const line of requirements.split('\n')) {
    const m = /^\| (FR-\d{3}) \|/.exec(line);
    if (m && !/\|\s*-\s*\|\s*$/.test(line)) ids.push(m[1]!);
  }
  return ids;
}

/** 要件定義書 §5 の区分(性能・セキュリティ(認証・Web)…) */
function nonFunctionalCategories(): string[] {
  const section = requirements.split(/^## 5\. 非機能要件$/m)[1]!.split(/^## 6\./m)[0]!;
  const names: string[] = [];
  for (const line of section.split('\n')) {
    const m = /^\| ([^|]+?) \|/.exec(line);
    if (m && m[1] !== '区分' && !/^-+$/.test(m[1]!)) names.push(m[1]!);
  }
  return names;
}

interface Row {
  section: string;
  criterion: string;
  cell: string;
}

/** 表の行(見出しごと)。「基準」の列と、「確かめるテスト・方法」の列 */
function rows(): Row[] {
  const result: Row[] = [];
  let section = '';
  for (const line of acceptance.split('\n')) {
    const heading = /^### (.+)$/.exec(line);
    if (heading) section = heading[1]!;
    if (!section || !line.startsWith('|')) continue;
    const cells = line
      .split(/\s\|\s/)
      .map((c) => c.replace(/^\|\s*|\s*\|$/g, '').trim())
      .filter((c) => c !== '');
    if (cells.length < 2) continue;
    if (cells[0] === '基準' || /^-+$/.test(cells[0]!)) continue;
    result.push({ section, criterion: cells[0]!, cell: cells.slice(1).join(' | ') });
  }
  return result;
}

interface Ref {
  file: string;
  name: string;
}

/** セルの中の参照(`ファイル`「名前の一部」。<br> で区切る)。形式の違うものは null */
function parseRefs(cell: string): Array<Ref | null> {
  return cell.split('<br>').map((segment) => {
    const m = /^`([^`]+)`「(.+)」/.exec(segment.trim());
    return m ? { file: m[1]!, name: m[2]! } : null;
  });
}

const allRows = rows();

describe('受入基準の対応表(docs/acceptance.md)', () => {
  it('要件定義書の全 FR(M と S。欠番を除く)が、表にある', () => {
    const ids = requirementIds();
    expect(ids.length).toBeGreaterThanOrEqual(28);
    const sections = new Set([...acceptance.matchAll(/^### (FR-\d{3}) /gm)].map((m) => m[1]!));
    expect(ids.filter((id) => !sections.has(id))).toEqual([]);
    // 表にあるのは、要件定義書にある FR だけ(古い FR が、残っていない)
    expect([...sections].filter((id) => !ids.includes(id))).toEqual([]);
  });

  it('要件定義書 §5 の非機能要件の全区分が、表にある', () => {
    const categories = nonFunctionalCategories();
    expect(categories.length).toBeGreaterThanOrEqual(7);
    const headings = [...acceptance.matchAll(/^### (.+)$/gm)].map((m) => m[1]!);
    const missing = categories.filter(
      // 「セキュリティ(認証・Web)」は、そのまま。「互換性」は、見出しに補足がつく
      (c) => !headings.some((h) => h === c || h.startsWith(`${c}(`)),
    );
    expect(missing).toEqual([]);
  });

  it('全 FR の節に、基準が 1 つ以上ある', () => {
    for (const id of requirementIds()) {
      const own = allRows.filter((r) => r.section.startsWith(`${id} `));
      expect(own.length, `${id} に、基準の行がない`).toBeGreaterThan(0);
    }
  });

  it('全基準に、確かめるテスト(または方法)が、1 つ以上、書かれている', () => {
    expect(allRows.length).toBeGreaterThan(80);
    for (const row of allRows) {
      const refs = parseRefs(row.cell);
      expect(refs.length, `[${row.section}] ${row.criterion}`).toBeGreaterThan(0);
      for (const ref of refs) {
        expect(
          ref,
          `[${row.section}] ${row.criterion}: 参照の形式が違う(${row.cell})`,
        ).not.toBeNull();
      }
    }
  });

  it('書かれたファイルが、実在し、書かれた名前(の一部)が、そのファイルにある', () => {
    const problems: string[] = [];
    for (const row of allRows) {
      for (const ref of parseRefs(row.cell)) {
        if (!ref) continue;
        const full = path.join(ROOT, ref.file);
        if (!existsSync(full)) {
          problems.push(`[${row.section}] ファイルがない: ${ref.file}`);
          continue;
        }
        if (!read(ref.file).includes(ref.name)) {
          problems.push(`[${row.section}] ${ref.file} に、名前がない: ${ref.name}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('テストを指す参照は、テストのファイル(*.test.* / *.spec.*)か、設定・スクリプトに限る', () => {
    const allowed = [
      /\.(test|spec)\.(ts|tsx)$/,
      /^playwright\.config\.ts$/,
      /^\.github\/workflows\/ci\.yml$/,
      /^scripts\/coverage-key-files\.mjs$/,
      /^README\.md$/,
    ];
    const bad: string[] = [];
    for (const row of allRows) {
      for (const ref of parseRefs(row.cell)) {
        if (ref && !allowed.some((re) => re.test(ref.file))) bad.push(ref.file);
      }
    }
    expect(bad).toEqual([]);
  });
});
