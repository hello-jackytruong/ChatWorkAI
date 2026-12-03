import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { catalogApp } from './chatbot-assistant-fixture.js';

describe.runIf(process.env.CHATBOT_DB_TEST === '1')('assistant media publication', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp('/tmp/crm-media-catalog-');
    vi.stubEnv('STORAGE_DRIVER', 'local');
    vi.stubEnv('UPLOAD_DIR', dir);
  });
  const f = catalogApp();
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  async function fixture() {
    const response = await f.call('POST', '/assistants', { name: 'Tư vấn HSK' });
    expect(response.statusCode, response.body).toBe(201);
    const assistantId = response.json().id as string;
    return {
      path: '/assistants/' + assistantId + '/media-publications',
      scope: { orgId: f.org(), assistantId, accountId: f.account() },
    };
  }

  async function source(options: {
    orgId?: string; visibility?: string; privateNick?: boolean; missing?: boolean; filename?: string;
    sourceAccountId?: string; legacy?: boolean; image?: boolean; owner?: boolean; bytes?: Buffer;
  } = {}) {
    const assetId = randomUUID(), blobId = randomUUID();
    const orgId = options.orgId ?? f.org();
    const owner = options.owner ? (await f.pool().query("SELECT id FROM users WHERE org_id=$1 AND role='owner'", [orgId])).rows[0].id : null;
    const ext = options.image ? '.png' : '.pdf';
    const key = (options.legacy ? '2025-01-01' : 'media/' + orgId + '/' + (owner ? 'users/' + owner : 'shared') + '/2026/12') + '/' + blobId + ext;
    const bytes = options.bytes ?? (options.image
      ? Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(assetId)])
      : Buffer.from('%PDF-1.7\nFixture ' + assetId));
    const contentHash = createHash('sha256').update(bytes).digest('hex');
    if (!options.missing) {
      await mkdir(dirname(join(dir, key)), { recursive: true });
      await writeFile(join(dir, key), bytes);
    }
    await f.pool().query(`INSERT INTO media_assets(id,org_id,kind,name,visibility,source,source_zalo_account_id,source_is_private_nick,original_filename,owner_user_id,updated_at)
      VALUES($1,$2,$8,'Lịch HSK3',$3,$4,$5,$6,$7,$9,now())`,
      [assetId, orgId, options.visibility ?? 'public', options.sourceAccountId ? 'saved_from_chat' : 'upload', options.sourceAccountId ?? null,
        options.privateNick ?? false, options.filename ?? 'schedule' + ext, options.image ? 'image' : 'file', owner]);
    await f.pool().query(`INSERT INTO media_blobs(id,org_id,asset_id,content_hash,minio_key,public_url,mime_type,size_bytes)
      VALUES($1,$2,$3,$4,$5,'https://invalid.test/object',$7,$6)`,
      [blobId, orgId, assetId, contentHash, key, bytes.length, options.image ? 'image/png' : 'application/pdf']);
    return { assetId, blobId, contentHash, key, bytes };
  }

  const data = (assetId: string) => ({
    name: 'Lịch HSK3', description: 'Lịch khai giảng', situation: 'Khi hỏi lịch học',
    audience: 'Học viên mới', purpose: 'schedule', subject: 'HSK3',
    aliases: ['Hoa ngữ sơ cấp'], campus: 'An Lạc', term: 'Kỳ 1',
    source: 'Lịch đào tạo', sourceVersion: '2026.1', verified: true, items: [{ assetId }],
  });

  it('returns named readable accounts for the publisher and hides locked nicks', async () => {
    const { path, scope } = await fixture();
    const hidden = randomUUID();
    await f.pool().query("UPDATE zalo_accounts SET display_name='School inbox' WHERE id=$1", [scope.accountId]);
    await f.pool().query(`INSERT INTO zalo_accounts(id,org_id,owner_user_id,display_name,privacy_mode)
      SELECT $1,org_id,owner_user_id,'Locked inbox','main' FROM zalo_accounts WHERE id=$2`, [hidden, scope.accountId]);
    const endpoint = path.replace(/media-publications$/, 'media-accounts');
    try {
      const result = await f.call('GET', endpoint);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().accounts).toContainEqual({ id: scope.accountId, name: 'School inbox' });
      expect(result.json().accounts).not.toContainEqual({ id: hidden, name: 'Locked inbox' });
      for (const who of ['foreign', 'member'])
        expect((await f.call('GET', endpoint, undefined, who)).statusCode).toBeGreaterThanOrEqual(403);
    } finally {
      await f.pool().query('DELETE FROM zalo_accounts WHERE id=$1', [hidden]);
    }
  });

  it('extracts a short suggestion from an accessible PDF under the same source scope', async () => {
    const { path, scope } = await fixture();
    const stream = 'BT /F1 12 Tf 30 200 Td (HSK3 registration guide) Tj ET';
    const bytes = Buffer.from('%PDF-1.4\n' + [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    ].map((value, index) => `${index + 1} 0 obj\n${value}\nendobj\n`).join('') +
      'trailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF');
    const file = await source({ bytes, sourceAccountId: scope.accountId });
    const endpoint = path.replace('media-publications', 'media-sources') + '/' + file.assetId + '/description';
    expect((await f.call('GET', endpoint)).statusCode).toBe(404);
    const suggestion = await f.call('GET', endpoint + '?accountId=' + scope.accountId);
    expect(suggestion.statusCode, suggestion.body).toBe(200);
    expect(suggestion.json()).toEqual({ description: 'HSK3 registration guide' });
    expect((await f.call('GET', endpoint + '?accountId=' + scope.accountId, undefined, 'foreign')).statusCode).toBe(404);
  });

  it('publishes and previews by immutable pin, then removes revoked or expired media', async () => {
    const { path, scope } = await fixture();
    const { assetId, blobId, contentHash, bytes, key } = await source({ legacy: true });
    const route = await f.call('POST', path, {
      ...data(assetId), accountId: f.account(), effectiveFrom: '2026-12-02', effectiveTo: '2099-01-01',
    });
    expect(route.statusCode, route.body).toBe(201);
    const publication = route.json();
    const { searchMediaCandidates, resolvePublishedMedia } = await import('../src/modules/chatbot/catalog/media.js');
    expect(await searchMediaCandidates(scope, 'hoa ngu so cap', 8, new Date('2026-12-01T16:59:59Z'))).toEqual([]);
    expect(await searchMediaCandidates(scope, 'hoa ngu so cap', 8, new Date('2026-12-01T17:00:00Z')))
      .toMatchObject([{ id: publication.id, items: [{ assetId, blobId }] }]);
    expect(await searchMediaCandidates({ ...scope, accountId: f.account(2) }, 'lich HSK3')).toEqual([]);
    expect(await searchMediaCandidates(scope, 'lich HSK3', 8, new Date('2098-12-31T17:00:00Z'))).toEqual([]);
    const pin = { assetId, blobId, contentHash, revisionId: publication.revisionId };
    expect(await resolvePublishedMedia(scope, pin)).toMatchObject({ minioKey: key, contentHash });
    expect(await resolvePublishedMedia(scope, { ...pin, blobId: randomUUID() })).toBeNull();
    const preview = `${path}/${publication.id}/revisions/${publication.revisionId}/items/${assetId}/preview`;
    const fetched = await f.call('GET', preview);
    expect(fetched.statusCode, fetched.body).toBe(200);
    expect(fetched.rawPayload).toEqual(bytes);
    expect(fetched.headers['cache-control']).toBe('private, no-store');
    const movedKey = `media/${f.org()}/shared/2026/12/${contentHash}.pdf`;
    await mkdir(dirname(join(dir, movedKey)), { recursive: true });
    await writeFile(join(dir, movedKey), bytes);
    await f.pool().query('UPDATE media_blobs SET minio_key=$1 WHERE id=$2', [movedKey, blobId]);
    expect(await resolvePublishedMedia(scope, pin)).toMatchObject({ minioKey: movedKey, contentHash });
    const forbiddenKey = movedKey.replace(f.org(), randomUUID());
    await f.pool().query('UPDATE media_blobs SET minio_key=$1 WHERE id=$2', [forbiddenKey, blobId]);
    expect(await resolvePublishedMedia(scope, pin)).toBeNull();
    for (const who of ['foreign', 'member']) expect((await f.call('GET', preview, undefined, who)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await f.call('POST', path + '/' + publication.id + '/revoke', { expectedRevision: 1 })).statusCode).toBe(200);
    expect(await resolvePublishedMedia(scope, pin)).toBeNull();
    expect((await f.call('GET', preview)).statusCode).toBe(404);
  });

  it('rejects foreign, private, missing and mislabelled sources before publication', async () => {
    const { path } = await fixture();
    const foreign = (await f.pool().query("SELECT id FROM organizations WHERE name='Second'")).rows[0].id;
    for (const options of [{ orgId: foreign }, { visibility: 'private' }, { privateNick: true }, { missing: true }, { filename: 'schedule.zip' }]) {
      const { assetId } = await source(options);
      expect((await f.call('POST', path, data(assetId))).statusCode).toBeGreaterThanOrEqual(400);
    }
    const { assetId } = await source();
    expect((await f.call('POST', path, { ...data(assetId), campus: null })).statusCode).toBe(422);
    expect((await f.call('POST', path, { ...data(assetId), purpose: 'review' })).statusCode).toBe(422);
    expect((await f.call('POST', path, data(assetId), 'member')).statusCode).toBe(403);
  });

  it('preserves product album order, rejects changed variants, and hides required revoked items', async () => {
    const { path, scope } = await fixture();
    const [one, two, three] = await Promise.all([source({ image: true }), source({ image: true, owner: true }), source({ image: true })]);
    const owner = (await f.pool().query("SELECT id FROM users WHERE org_id=$1 AND role='owner'", [f.org()])).rows[0].id;
    const albumId = randomUUID();
    await f.pool().query(`INSERT INTO media_albums(id,org_id,name,visibility,created_by_id,updated_at)
      VALUES($1,$2,'Combo sen','public',$3,now())`, [albumId, f.org(), owner]);
    for (const [position, item] of [two, one, three].entries()) {
      await f.pool().query(`INSERT INTO media_album_items(id,album_id,media_asset_id,position,caption)
        VALUES($1,$2,$3,$4,$5)`, [randomUUID(), albumId, item.assetId, position, 'Ảnh ' + position]);
    }
    const input = {
      ...data(one.assetId), name: 'Combo sen', purpose: 'product', subject: 'SKU-SEN', variant: 'Hồng',
      albumId, items: [{ assetId: three.assetId, required: false, description: 'Không bắt buộc' }],
      audience: 'direct',
    };
    const response = await f.call('POST', path, input);
    expect(response.statusCode, response.body).toBe(201);
    const publication = response.json();
    const { searchMediaCandidates, resolvePublishedMedia } = await import('../src/modules/chatbot/catalog/media.js');
    const direct = { ...scope, group: false };
    expect(await searchMediaCandidates({ ...scope, group: true }, 'SKU SEN')).toEqual([]);
    const find = () => searchMediaCandidates(direct, 'SKU SEN');
    expect((await find())[0].items.map(i => i.assetId)).toEqual([two.assetId, one.assetId, three.assetId]);
    await f.pool().query('UPDATE media_album_items SET position=10-position WHERE album_id=$1', [albumId]);
    await f.pool().query("UPDATE media_assets SET name='New name', archived_at=CASE WHEN id=$2 THEN now() END WHERE id=ANY($1)", [[one.assetId, three.assetId], three.assetId]);
    expect((await find())[0].items.map(i => i.assetId)).toEqual([two.assetId, one.assetId]);
    const pin = { revisionId: publication.revisionId, assetId: one.assetId };
    expect(await resolvePublishedMedia(direct, pin)).toMatchObject({ assetId: one.assetId });
    await f.pool().query('UPDATE media_assets SET watermark_enabled=true WHERE id=$1', [two.assetId]);
    expect(await find()).toEqual([]);
    expect(await resolvePublishedMedia(direct, pin)).toBeNull();
    const media = await f.call('GET', path);
    expect(media.json().items[0]).toMatchObject({ id: publication.id, status: 'missing_source' });
    const replacement = await f.call('POST', path, {
      ...input, publicationId: publication.id, expectedRevision: 1, albumId: undefined, items: [{ assetId: one.assetId }],
    });
    expect(replacement.statusCode, replacement.body).toBe(201);
    expect(replacement.json()).toMatchObject({ id: publication.id, revision: 2 });
    expect(await resolvePublishedMedia(direct, pin)).toBeNull();
    expect((await find()).map(i => i.revision)).toEqual([2]);
  });

  it('filters candidate assets at selection and direct preview with current nick and sharing rights', async () => {
    const { path } = await fixture();
    const picker = path.replace('media-publications', 'media-sources');
    const permitted = await source({ sourceAccountId: f.account(), image: true });
    const personal = await source({ visibility: 'private', owner: true, image: true });
    const privateNick = await source({ sourceAccountId: f.account(), privateNick: true, image: true });
    const search = () => f.call('GET', picker + '?accountId=' + f.account());
    const preview = (assetId: string) => f.call('GET', picker + '/' + assetId + '/preview?accountId=' + f.account());
    expect((await search()).json().items.map((item: { id: string }) => item.id))
      .toEqual(expect.arrayContaining([permitted.assetId]));
    for (const { assetId } of [personal, privateNick]) {
      expect((await search()).json().items.map((item: { id: string }) => item.id)).not.toContain(assetId);
      expect((await preview(assetId)).statusCode).toBe(404);
    }
    expect((await preview(permitted.assetId)).statusCode).toBe(200);
    const approved = await f.call('POST', path, {
      ...data(permitted.assetId), purpose: 'review', sharingApproved: true, accountId: f.account(),
    });
    expect(approved.statusCode, approved.body).toBe(201);
    const revision = approved.json();
    const publishedPreview = `${path}/${revision.id}/revisions/${revision.revisionId}/items/${permitted.assetId}/preview`;
    expect((await f.call('GET', publishedPreview)).statusCode).toBe(200);
    await f.pool().query("UPDATE media_assets SET visibility='private' WHERE id=$1", [permitted.assetId]);
    expect((await preview(permitted.assetId)).statusCode).toBe(404);
    expect((await f.call('GET', publishedPreview)).statusCode).toBe(404);
  });

  it('applies tenant RLS to both catalog tables for a restricted database role', async () => {
    const { path } = await fixture();
    const { assetId } = await source();
    const publication = await f.call('POST', path, data(assetId));
    expect(publication.statusCode, publication.body).toBe(201);
    const client = await f.pool().connect();
    try {
      await client.query('BEGIN');
      await client.query('CREATE ROLE catalog_reader NOLOGIN');
      for (const table of ['chatbot_media_publications', 'chatbot_media_publication_items']) {
        await client.query('ALTER TABLE ' + table + ' ENABLE ROW LEVEL SECURITY');
        await client.query('ALTER TABLE ' + table + ' FORCE ROW LEVEL SECURITY');
        await client.query('GRANT SELECT ON ' + table + ' TO catalog_reader');
      }
      await client.query('SET LOCAL ROLE catalog_reader');
      for (const org of [randomUUID(), f.org()]) {
        await client.query("SELECT set_config('app.current_org',$1,true)", [org]);
        for (const table of ['chatbot_media_publications', 'chatbot_media_publication_items']) {
          const result = await client.query('SELECT revision_id FROM ' + table + ' WHERE revision_id=$1', [publication.json().revisionId]);
          expect(result.rowCount).toBe(org === f.org() ? 1 : 0);
        }
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
