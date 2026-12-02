import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('private knowledge and lessons', () => {
  const f = catalogApp();
  it('publishes previewed text, fences by account, preserves exact citations after replace and blocks revoked evidence', async () => {
    const create = await f.call('POST', '/documents', {
      accountId: f.account(),
      title: 'Bảng giá',
      text: '# Học phí\nHSK3 học phí 1.800.000 đồng',
    });
    expect(create.statusCode).toBe(201);
    const { id, versionId } = create.json();
    const { searchDocuments, readDocument, readHistoricalDocument, listDocuments } =
      await import('../src/modules/chatbot/catalog/knowledge.js');
    const scope = { orgId: f.org(), accountId: f.account() };
    expect(await searchDocuments(scope, 'hoc phi HSK3')).toEqual([]);
    const preview = await f.call('GET', `/documents/versions/${versionId}/preview`);
    expect(preview.json().chunks[0].text).toContain('1.800.000');
    expect((await f.call('POST', `/documents/versions/${versionId}/publish`, {})).statusCode).toBe(200);
    const [hit] = await searchDocuments(scope, 'hoc phi HSK3');
    expect(hit).toMatchObject({ versionId, text: expect.stringContaining('1.800.000') });
    const other = { orgId: f.org(), accountId: f.account(2) };
    expect(await searchDocuments(other, 'học phí HSK3')).toEqual([]);
    expect(await listDocuments(other)).toEqual([]);
    expect(await readDocument(other, versionId, hit.chunkId)).toBeNull();
    expect(
      (await f.call('GET', `/documents/versions/${versionId}/original`, undefined, 'member')).statusCode,
    ).toBeGreaterThanOrEqual(403);
    const v2 = (
      await f.call('POST', `/documents/${id}/versions`, { text: 'HSK3 học phí 2.200.000 đồng' })
    ).json().versionId;
    await f.call('GET', `/documents/versions/${v2}/preview`);
    await f.call('POST', `/documents/versions/${v2}/publish`, {});
    expect((await searchDocuments(scope, 'học phí HSK3')).map((c) => c.versionId)).toEqual([v2]);
    expect(await readHistoricalDocument(scope, versionId, hit.chunkId)).toMatchObject({ text: hit.text });
    await f.call('POST', `/documents/versions/${versionId}/revoke`, {});
    expect(await readHistoricalDocument(scope, versionId, hit.chunkId)).toBeNull();
    expect((await f.call('GET', `/documents/versions/${versionId}/original`)).statusCode).toBe(404);
  });
  it('retains failed public imports for a retry on the same version and requires preview before publication', async () => {
    const { vi } = await import('vitest');
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Sign in', { status: 403 }))
      .mockResolvedValueOnce(
        new Response('Giá HSK4 2.500.000 đồng', { headers: { 'content-type': 'text/plain' } }),
      );
    try {
      const imported = await f.call('POST', '/documents', {
        title: 'Sheet export',
        url: 'https://docs.google.com/document/d/fixture/edit',
      });
      expect(imported.statusCode, imported.body).toBe(201);
      const { id, versionId, state } = imported.json();
      expect(state).toBe('error');
      expect((await f.call('POST', `/documents/versions/${versionId}/retry`, {})).json()).toMatchObject({
        versionId,
        state: 'ready',
      });
      expect((await f.call('GET', `/documents/${id}/versions`)).json().items).toHaveLength(1);
      expect((await f.call('POST', `/documents/versions/${versionId}/publish`, {})).statusCode).toBe(409);
      await f.call('GET', `/documents/versions/${versionId}/preview`);
      const published = await f.call('POST', `/documents/versions/${versionId}/publish`, {
        accountId: f.account(),
      });
      expect(published.statusCode, published.body).toBe(200);
      const { searchDocuments } = await import('../src/modules/chatbot/catalog/knowledge.js');
      expect(await searchDocuments({ orgId: f.org() }, 'hoc phi HSK4')).toEqual([]);
      const active = await searchDocuments({ orgId: f.org(), accountId: f.account() }, 'hoc phi HSK4');
      expect(active[0]?.text).toContain('2.500.000');
    } finally {
      fetcher.mockRestore();
    }
  });
  it('checks expiry and source identity on every read and leaves a covered old version historical', async () => {
    const v1 = (
      await f.call('POST', '/documents', { title: 'Lịch HSK8', text: 'Lịch thi HSK8 vào thứ Bảy.' })
    ).json();
    await f.call('GET', `/documents/versions/${v1.versionId}/preview`);
    await f.call('POST', `/documents/versions/${v1.versionId}/publish`, {});
    const { searchDocuments, listDocuments, readDocument } =
      await import('../src/modules/chatbot/catalog/knowledge.js');
    const scope = { orgId: f.org() };
    expect((await searchDocuments(scope, 'Lịch HSK8'))[0]?.versionId).toBe(v1.versionId);
    expect(await searchDocuments(scope, 'hoc phi HSK8')).toEqual([]);
    const next = (
      await f.call('POST', `/documents/${v1.id}/versions`, { text: 'Lịch thi HSK8 vào thứ Sáu.' })
    ).json();
    await f.call('GET', `/documents/versions/${next.versionId}/preview`);
    const pub = await Promise.all(
      [1, 2].map(() =>
        f.call('POST', `/documents/versions/${next.versionId}/publish`, {
          effectiveFrom: '2099-01-01T00:00:00Z',
        }),
      ),
    );
    expect(pub.map((s) => s.statusCode).sort()).toEqual([200, 409]);
    expect((await listDocuments(scope)).some((d) => d.versionId === v1.versionId)).toBe(true);
    const [hit] = await searchDocuments(scope, 'Lịch HSK8');
    expect(await readDocument({ orgId: 'a-different-tenant' }, v1.versionId, hit.chunkId)).toBeNull();
    expect(
      (await f.call('GET', `/documents/versions/${v1.versionId}/original`, undefined, 'foreign')).statusCode,
    ).toBe(404);
  });
  it('removes original file and preview access when a reader loses their nick grant', async () => {
    const source = (
      await f.call('POST', '/documents', { accountId: f.account(), text: 'Private HSK7 course file' })
    ).json();
    const routes = ['preview', 'original'].map(
      (kind) => '/documents/versions/' + source.versionId + '/' + kind,
    );
    const group = await f
      .pool()
      .query(
        "INSERT INTO permission_groups(id,org_id,name,grants,updated_at) VALUES(gen_random_uuid()::text,$1,'Reader',$2::jsonb,now()) RETURNING id",
        [f.org(), { conversation: { access: true }, chatbot_knowledge: { access: true } }],
      );
    const user = await f
      .pool()
      .query("UPDATE users SET permission_group_id=$1 WHERE org_id=$2 AND role='member' RETURNING id", [
        group.rows[0].id,
        f.org(),
      ]);
    const grant = await f
      .pool()
      .query(
        "INSERT INTO zalo_account_access(id,user_id,zalo_account_id,permission) VALUES(gen_random_uuid()::text,$1,$2,'read') RETURNING id",
        [user.rows[0].id, f.account()],
      );
    const get = () => Promise.all(routes.map((route) => f.call('GET', route, undefined, 'member')));
    expect((await get()).map((r) => r.statusCode)).toEqual([404, 404]);
    await f.call('GET', routes[0]);
    await f.call('POST', '/documents/versions/' + source.versionId + '/publish', {});
    expect((await get()).map((r) => r.statusCode)).toEqual([200, 200]);
    await f.pool().query('DELETE FROM zalo_account_access WHERE id=$1', [grant.rows[0].id]);
    expect((await get()).map((r) => r.statusCode)).toEqual([404, 404]);
  });
  it('removes deleted or virtual conversation sources from every access path', async () => {
    const conv = 'private-conversation';
    await f
      .pool()
      .query(
        "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,$2,$3,'private')",
        [conv, f.org(), f.account()],
      );
    const source = (
      await f.call('POST', '/documents', { threadId: conv, text: 'HSK9 private policy' })
    ).json();
    const preview = (await f.call('GET', `/documents/versions/${source.versionId}/preview`)).json();
    await f.call('POST', `/documents/versions/${source.versionId}/publish`, {});
    const { readDocument, searchDocuments } = await import('../src/modules/chatbot/catalog/knowledge.js');
    const scope = { orgId: f.org(), accountId: f.account(), threadId: conv };
    expect((await searchDocuments(scope, 'HSK9')).length).toBe(1);
    for (const field of ['deleted_at=now()', 'deleted_at=NULL,is_virtual=true']) {
      await f.pool().query('UPDATE conversations SET ' + field + ' WHERE id=$1', [conv]);
      expect(await searchDocuments(scope, 'HSK9')).toEqual([]);
      expect(await readDocument(scope, source.versionId, preview.chunks[0].chunkId)).toBeNull();
      expect((await f.call('GET', `/documents/versions/${source.versionId}/preview`)).statusCode).toBe(404);
      expect((await f.call('GET', `/documents/versions/${source.versionId}/original`)).statusCode).toBe(404);
      expect(
        (await f.call('POST', '/lessons', { threadId: conv, kind: 'method', text: 'A' })).statusCode,
      ).toBe(404);
    }
  });
  it('retrieves an approved scoped fact alongside an explicit selection and honors revocation', async () => {
    const conv = 'lesson-conversation';
    await f.pool().query(
      "INSERT INTO conversations(id,org_id,zalo_account_id,external_thread_id) VALUES($1,$2,$3,'lesson')",
      [conv, f.org(), f.account()],
    );
    const l = await f.call('POST', '/lessons', { kind: 'fact', text: 'Học phí HSK5: 900k. Học phí HSK6 miễn phí.', threadId: conv });
    expect(l.statusCode).toBe(201);
    const { id, revision } = l.json();
    const { searchDocuments, listDocuments, readDocument, readHistoricalDocument } = await import('../src/modules/chatbot/catalog/knowledge.js');
    const scope = { orgId: f.org(), accountId: f.account(), threadId: conv, documentIds: [] };
    expect(await searchDocuments(scope, 'HSK5')).toEqual([]);
    const published = await f.call('POST', `/lessons/${id}/publish`, { expectedRevision: revision });
    expect(published.statusCode, published.body).toBe(200);
    const [hit] = await searchDocuments(scope, 'HSK5');
    expect(hit.text).toContain('900k');
    expect((await searchDocuments(scope, 'học phí HSK5'))[0]?.documentId).toBe(hit.documentId);
    expect((await searchDocuments(scope, 'học phí HSK6'))[0]?.documentId).toBe(hit.documentId);
    expect(await listDocuments(scope)).toMatchObject([{ documentId: hit.documentId }]);
    expect(await readDocument(scope, hit.versionId, hit.chunkId)).toMatchObject({ documentId: hit.documentId });
    for (const other of [
      { ...scope, threadId: 'unrelated-thread' },
      { ...scope, accountId: f.account(2) },
      { ...scope, orgId: 'unrelated-org' },
    ]) {
      expect(await searchDocuments(other, 'HSK5')).toEqual([]);
      expect(await readDocument(other, hit.versionId, hit.chunkId)).toBeNull();
    }
    await f.call('POST', `/lessons/${id}/revoke`, { expectedRevision: published.json().revision });
    expect(await readDocument(scope, hit.versionId, hit.chunkId)).toBeNull();
    expect(await readHistoricalDocument(scope, hit.versionId, hit.chunkId)).toBeNull();
  });
});
describe('document parsing', () => {
  it('keeps Vietnamese table header labels and sheet/row locators', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('HSK');
    sheet.addRows([
      ['Khóa', 'Học phí'],
      ['HSK3', '1.800.000'],
    ]);
    const { parseDocument } = await import('../src/modules/chatbot/catalog/ingest.js');
    const [chunk] = await parseDocument('prices.xlsx', Buffer.from(await wb.xlsx.writeBuffer()));
    expect(chunk.text).toContain('Học phí: 1.800.000');
    expect(chunk.locator).toEqual({ sheet: 'HSK', row: 2 });
  });
});

describe('bounded document inputs', () => {
  function pdf(text: string) {
    const stream = text ? 'BT /F1 12 Tf 30 200 Td (' + text + ') Tj ET' : '';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    ];
    let str = '%PDF-1.4\n',
      offsets = [0];
    for (const [i, o] of objects.entries()) {
      offsets.push(str.length);
      str += i + 1 + ' 0 obj\n' + o + '\nendobj\n';
    }
    const start = str.length;
    str +=
      'xref\n0 6\n0000000000 65535 f \n' +
      offsets
        .slice(1)
        .map((x) => String(x).padStart(10, '0') + ' 00000 n \n')
        .join('');
    return Buffer.from(str + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF');
  }
  it('preserves PDF page attribution and leaves scans unpublished with an actionable error', async () => {
    const { parseDocument } = await import('../src/modules/chatbot/catalog/ingest.js');
    await expect(parseDocument('price.pdf', pdf('HSK3 registration'))).resolves.toEqual([
      { text: 'HSK3 registration', locator: { page: 1 } },
    ]);
    await expect(parseDocument('scan.pdf', pdf(''))).rejects.toThrow('lớp chữ');
  });
  it('only fetches export URLs and stops before a disallowed redirect', async () => {
    const { vi } = await import('vitest');
    const { importGoogle } = await import('../src/modules/chatbot/catalog/ingest.js');
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { Location: 'https://accounts.google.com/login' } }),
      );
    try {
      await expect(importGoogle('https://example.org/document/d/abc')).rejects.toThrow();
      expect(fetcher).not.toHaveBeenCalled();
      await expect(importGoogle('https://docs.google.com/document/d/abc/edit')).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0][0].toString()).toBe(
        'https://docs.google.com/document/d/abc/export?format=txt',
      );
    } finally {
      fetcher.mockRestore();
    }
  });
});
