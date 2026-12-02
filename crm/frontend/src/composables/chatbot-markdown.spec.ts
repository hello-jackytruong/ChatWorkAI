import { describe, expect, it } from 'vitest';
import {
  formatChunkLocator,
  parseFrontmatterChunk,
  renderMarkdownHtml,
} from './chatbot-markdown';

describe('formatChunkLocator', () => {
  it('formats heading + line JSON objects into clean title and badge', () => {
    expect(
      formatChunkLocator({ line: 13, heading: 'The Dragon - trung tâm, địa chỉ và giờ mở cửa' }),
    ).toEqual({
      title: 'The Dragon - trung tâm, địa chỉ và giờ mở cửa',
      badge: 'Dòng 13',
    });
  });

  it('formats JSON string or line-only object without raw braces', () => {
    expect(formatChunkLocator({ line: 1 })).toEqual({ title: 'Dòng 1' });
    expect(formatChunkLocator('{"page": 4, "heading": "Học phí HSK"}')).toEqual({
      title: 'Học phí HSK',
      badge: 'Trang 4',
    });
  });

  it('preserves plain string locators verbatim', () => {
    expect(formatChunkLocator('Dòng 3')).toEqual({ title: 'Dòng 3' });
  });
});

describe('parseFrontmatterChunk', () => {
  it('extracts YAML frontmatter properties and lists cleanly', () => {
    const raw = `---
type: chatbot-knowledge
status: active
updated: '2026-11-12'
source_package: the-dragon-chatbot-dataset-20261110
source_files:
  - structured-facts/branches.json
  - sources/01-trung-tam-va-chi-nhanh.md trong brain
---`;
    const parsed = parseFrontmatterChunk(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.body).toBe('');
    expect(parsed?.metadata).toEqual([
      { key: 'type', label: 'Loại tài liệu', values: ['chatbot-knowledge'] },
      { key: 'status', label: 'Trạng thái', values: ['active'] },
      { key: 'updated', label: 'Cập nhật', values: ['2026-11-12'] },
      { key: 'source_package', label: 'Gói nguồn', values: ['the-dragon-chatbot-dataset-20261110'] },
      {
        key: 'source_files',
        label: 'Tệp nguồn',
        values: ['structured-facts/branches.json', 'sources/01-trung-tam-va-chi-nhanh.md trong brain'],
      },
    ]);
  });
});

describe('renderMarkdownHtml', () => {
  it('escapes HTML tags and blocks javascript links for XSS safety', () => {
    const html = renderMarkdownHtml(
      '<script>alert(1)</script> và [click](javascript:alert(2)) và **đậm** `code_x`',
    );
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<strong>đậm</strong>');
    expect(html).toContain('<code class="cb-md-code">code_x</code>');
  });

  it('renders headings, lists, links, emails, tables, and quotes cleanly', () => {
    const md = `## Chi nhánh\n- Địa chỉ: **139 Đường số 7**\nWebsite: https://thedragon.edu.vn/. Email: contact@thedragon.edu.vn.\n\n| Khóa | Học phí |\n| --- | ---: |\n| HSK3 | 3.000.000 |`;
    const html = renderMarkdownHtml(md);
    expect(html).toContain('<h3 class="cb-md-h2">Chi nhánh</h3>');
    expect(html).toContain('<ul class="cb-md-list"><li>Địa chỉ: <strong>139 Đường số 7</strong></li></ul>');
    expect(html).toContain('href="https://thedragon.edu.vn/"');
    expect(html).toContain('href="mailto:contact@thedragon.edu.vn"');
    expect(html).toContain('<table><thead><tr><th style="text-align:left">Khóa</th><th style="text-align:right">Học phí</th></tr></thead>');
    expect(html).toContain('<td style="text-align:right">3.000.000</td>');
  });
});
