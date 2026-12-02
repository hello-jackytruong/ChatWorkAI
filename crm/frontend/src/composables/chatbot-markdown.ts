export interface FormattedLocator {
  title: string;
  badge?: string;
}

export interface FrontmatterEntry {
  key: string;
  label: string;
  values: string[];
}

export interface ParsedFrontmatter {
  metadata: FrontmatterEntry[];
  body: string;
}

const FRONTMATTER_LABELS: Record<string, string> = {
  type: 'Loại tài liệu',
  status: 'Trạng thái',
  updated: 'Cập nhật',
  title: 'Tiêu đề',
  source_package: 'Gói nguồn',
  source_files: 'Tệp nguồn',
  category: 'Danh mục',
  tags: 'Thẻ',
  language: 'Ngôn ngữ',
  author: 'Tác giả',
  version: 'Phiên bản',
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Formats chunk locators (JSON objects or plain strings) into human-readable
 * section headings and location badges.
 */
export function formatChunkLocator(locator: unknown): FormattedLocator {
  if (locator === null || locator === undefined || locator === '') {
    return { title: 'Đoạn nội dung' };
  }

  let value: unknown = locator;
  if (typeof locator === 'string') {
    const trimmed = locator.trim();
    if (!trimmed) return { title: 'Đoạn nội dung' };
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        value = JSON.parse(trimmed);
      } catch {
        return { title: trimmed };
      }
    } else {
      return { title: trimmed };
    }
  }

  if (typeof value !== 'object' || Array.isArray(value)) {
    return { title: String(value) };
  }

  const record = value as Record<string, unknown>;
  const rawHeading =
    record.heading ?? record.title ?? record.section ?? record.chunkTitle ?? record.name;
  const heading =
    rawHeading !== undefined && rawHeading !== null && String(rawHeading).trim()
      ? String(rawHeading).trim()
      : '';

  const parts: string[] = [];
  if (record.sheet !== undefined && record.sheet !== null && String(record.sheet).trim()) {
    const sheet = String(record.sheet).trim();
    if (record.row !== undefined && record.row !== null && String(record.row).trim()) {
      parts.push(`${sheet} · Hàng ${String(record.row).trim()}`);
    } else {
      parts.push(`Trang tính ${sheet}`);
    }
  } else if (record.row !== undefined && record.row !== null && String(record.row).trim()) {
    parts.push(`Hàng ${String(record.row).trim()}`);
  }

  if (record.page !== undefined && record.page !== null && String(record.page).trim()) {
    parts.push(`Trang ${String(record.page).trim()}`);
  }

  if (record.line !== undefined && record.line !== null && String(record.line).trim()) {
    parts.push(`Dòng ${String(record.line).trim()}`);
  } else if (record.startLine !== undefined && record.endLine !== undefined) {
    parts.push(`Dòng ${String(record.startLine)}–${String(record.endLine)}`);
  }

  if (record.paragraph !== undefined && record.paragraph !== null && String(record.paragraph).trim()) {
    parts.push(`Đoạn ${String(record.paragraph).trim()}`);
  }

  const handledKeys = new Set([
    'heading',
    'title',
    'section',
    'chunkTitle',
    'name',
    'sheet',
    'row',
    'page',
    'line',
    'startLine',
    'endLine',
    'paragraph',
  ]);
  for (const [k, v] of Object.entries(record)) {
    if (handledKeys.has(k) || v === undefined || v === null || v === '') continue;
    parts.push(`${k}: ${String(v)}`);
  }

  const badge = parts.length ? parts.join(' · ') : undefined;
  if (heading) {
    return badge ? { title: heading, badge } : { title: heading };
  }
  return { title: badge || 'Đoạn nội dung' };
}

/**
 * Extracts leading YAML frontmatter (`--- ... ---`) from a Markdown chunk.
 */
export function parseFrontmatterChunk(text: string): ParsedFrontmatter | null {
  const normalized = text.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n([\s\S]*))?$/);
  if (!match) return null;

  const yamlBlock = match[1];
  const body = (match[2] ?? '').trim();
  const metadata: FrontmatterEntry[] = [];
  let current: FrontmatterEntry | null = null;

  for (const line of yamlBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && current) {
      const item = unquoteYaml(listMatch[1]);
      if (item) current.values.push(item);
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      current = null;
      continue;
    }

    const key = kvMatch[1];
    const rawVal = kvMatch[2].trim();
    const label = FRONTMATTER_LABELS[key] || key.replace(/[_-]+/g, ' ');
    const entry: FrontmatterEntry = { key, label, values: [] };

    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      if (inner) {
        entry.values = inner
          .split(',')
          .map((item) => unquoteYaml(item))
          .filter(Boolean);
      }
    } else if (rawVal) {
      entry.values = [unquoteYaml(rawVal)];
    }

    metadata.push(entry);
    current = entry;
  }

  if (!metadata.length) return null;
  return { metadata, body };
}

function sanitizeSafeUrl(rawUrl: string): string | null {
  const unescaped = rawUrl.replace(/&amp;/g, '&').trim();
  if (!/^(https?:\/\/|mailto:)/i.test(unescaped)) return null;
  return escapeHtml(unescaped);
}

/**
 * Renders inline Markdown spans from plain text after HTML escaping.
 */
function renderInline(raw: string): string {
  const placeholders: string[] = [];
  const stash = (html: string) => {
    const token = `\u0000MD${placeholders.length}\u0000`;
    placeholders.push(html);
    return token;
  };

  let out = escapeHtml(raw);

  // 1. Protect inline code spans first so markers/URLs inside aren't re-formatted
  out = out.replace(/`([^`\n]+?)`/g, (_, code: string) =>
    stash(`<code class="cb-md-code">${code}</code>`),
  );

  // 2. Explicit Markdown links: [label](url)
  out = out.replace(/\[([^\]\n]+?)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
    const safeHref = sanitizeSafeUrl(url);
    if (!safeHref) return full;
    return stash(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  });

  // 3. Auto-link bare URLs while preserving trailing sentence punctuation
  out = out.replace(/(https?:\/\/[^\s<]+)/g, (match: string) => {
    let url = match;
    let suffix = '';
    while (url.length > 8 && /[.,;:!?)]$/.test(url)) {
      const last = url.slice(-1);
      // Keep closing paren if URL has balanced parens
      if (last === ')' && (url.match(/\(/g)?.length || 0) >= (url.match(/\)/g)?.length || 0)) {
        break;
      }
      suffix = last + suffix;
      url = url.slice(0, -1);
    }
    const safeHref = sanitizeSafeUrl(url);
    if (!safeHref) return match;
    return stash(`<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${url}</a>`) + suffix;
  });

  // 4. Auto-link email addresses cleanly
  out = out.replace(/\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g, (email: string) =>
    stash(`<a href="mailto:${email}">${email}</a>`),
  );

  // 5. Bold, strikethrough, and italic (avoid matching underscores inside identifiers)
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  out = out.replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  out = out.replace(/(^|[\s(])_([^_\s][^_\n]*?)_(?=$|[\s.,;:!?)])/g, '$1<em>$2</em>');

  // 6. Restore stashed inline code and links
  out = out.replace(/\u0000MD(\d+)\u0000/g, (_, idx: string) => placeholders[Number(idx)] ?? '');
  return out;
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?(?:\s*\|\s*:?-{2,}:?)*\s*\|?\s*$/.test(line);
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> {
  return splitTableCells(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

/**
 * Converts Markdown content to sanitized HTML suitable for document reading.
 * All input is HTML-escaped prior to formatting to prevent XSS.
 */
export function renderMarkdownHtml(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*```([A-Za-z0-9_-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      blocks.push(`<pre class="cb-md-pre"><code${cls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push('<hr class="cb-md-hr" />');
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length + 1, 5);
      blocks.push(`<h${level} class="cb-md-h${headingMatch[1].length}">${renderInline(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Pipe table (header + separator)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableCells(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(splitTableCells(lines[i]));
        i += 1;
      }
      const ths = headers
        .map((h, idx) => `<th style="text-align:${alignments[idx] || 'left'}">${renderInline(h)}</th>`)
        .join('');
      const trs = bodyRows
        .map(
          (row) =>
            '<tr>' +
            headers
              .map((_, idx) => `<td style="text-align:${alignments[idx] || 'left'}">${renderInline(row[idx] ?? '')}</td>`)
              .join('') +
            '</tr>',
        )
        .join('');
      blocks.push(
        `<div class="cb-md-table-wrap"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(`<blockquote class="cb-md-quote">${quoteLines.map(renderInline).join('<br />')}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i += 1;
      }
      blocks.push(`<ul class="cb-md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(`<li>${renderInline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`);
        i += 1;
      }
      blocks.push(`<ol class="cb-md-list">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (stop before another block construct)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(?:```|#{1,4}\s|>\s?|[-*+]\s|\d+[.)]\s|(?:---|\*\*\*|___)\s*$)/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(`<p>${paraLines.map(renderInline).join('<br />')}</p>`);
  }

  return blocks.join('');
}
