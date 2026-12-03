import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { withTenant } from '../../../shared/tenant/tenant-context.js';
import { isSafeObjectKey } from '../../../shared/storage/types.js';
import { transaction, type Db } from '../store.js';
import { check, field, found, page, revision as assertRevision, rows, sql, stringList } from './db.js';
import { maxBytes as maxDocumentBytes, normalizeTerms, parseDocument } from './ingest.js';
import { access, readableAccount, verifyScope, type Viewer } from './scope.js';
import { readPublishedMediaObject, safeMediaFilename, verifyPublishedMediaObject } from './media-object.js';

export { readPublishedMediaObject } from './media-object.js';
const purposes = ['overview', 'product', 'schedule', 'price', 'program', 'review', 'file'] as const;
export type MediaPurpose = typeof purposes[number];
export type MediaScope = {
  orgId: string; assistantId: string; accountId?: string | null; threadId?: string | null; group?: boolean | null;
};
type Fields = Record<string, unknown>;
type Query = Pick<Db, '$queryRaw'>;
type Metadata = {
  name: string; description: string; situation: string; audience: string; aliases: string[];
  campus: string | null; term: string | null; variant: string | null;
  source: string | null; sourceVersion: string | null;
};
export type MediaCandidateItem = {
  assetId: string; blobId: string; originalHash: string; contentHash: string; position: number;
  required: boolean; description: string; kind: 'image' | 'file'; mimeType: string; sizeBytes: number; filename: string;
};
type Snapshot = Omit<MediaCandidateItem, 'assetId' | 'blobId' | 'position' | 'required'> & {
  ownerUserId: string | null; ownerFolder: string; sourceAccountId: string | null; source: string; variantType: string;
};
type ItemRow = { revisionId: string; assetId: string; blobId: string; position: number; required: boolean; snapshot: Snapshot };
type LiveSource = {
  orgId: string; assetId: string; blobId: string | null; originalHash: string | null; contentHash: string | null; variantType: string | null;
  kind: string; mimeType: string | null; sizeBytes: number | null; minioKey: string | null; ownerUserId: string | null;
  ownerFolder: string | null; sourceAccountId: string | null; source: string; name: string; originalFilename: string | null;
};
export type ResolvedMediaItem = MediaCandidateItem & { minioKey: string };
export type MediaCandidate = Metadata & {
  id: string; revisionId: string; revision: number; subject: string; purpose: MediaPurpose;
  accountId: string | null; items: MediaCandidateItem[];
};
type PublicationRow = Pick<MediaCandidate, 'id' | 'revisionId' | 'revision' | 'purpose' | 'subject' | 'accountId'> & {
  metadata: Metadata; state: 'published' | 'revoked' | 'replaced'; effectiveFrom: Date; effectiveTo: Date | null;
};
type PublicationStatus = 'active' | 'scheduled' | 'expired' | 'revoked' | 'replaced' | 'missing_source';
export type MediaPublication = MediaCandidate & {
  effectiveFrom: Date; effectiveTo: Date | null; status: PublicationStatus;
};
type Pin = { revisionId: string; assetId: string; blobId?: string; contentHash?: string };
const maxItems = 10;
const select = sql`SELECT d.id,d.revision_id "revisionId",d.revision,d.purpose,d.subject,d.account_id "accountId",
  d.state,d.metadata,d.effective_from "effectiveFrom",d.effective_to "effectiveTo"
  FROM chatbot_media_publications d`;

const scopeFilter = (s: MediaScope) => sql`d.org_id=${s.orgId} AND d.assistant_id=${s.assistantId}
  AND EXISTS (SELECT 1 FROM chatbot_assistants a WHERE a.org_id=d.org_id AND a.id=d.assistant_id AND NOT a.archived)
  AND (d.account_id IS NULL OR d.account_id=${s.accountId ?? null})
  AND (${!s.accountId} OR EXISTS (SELECT 1 FROM zalo_accounts a
    WHERE a.org_id=d.org_id AND a.id=${s.accountId ?? null} AND a.archived_at IS NULL))`;
const active = (now: Date) => sql`d.state='published' AND d.effective_from<=${now}
  AND (d.effective_to IS NULL OR d.effective_to>${now})`;
const audienceFilter = (s: MediaScope) => sql`(d.metadata->>'audience' NOT IN ('direct','group')
  OR (d.metadata->>'audience')=CASE COALESCE(${s.group ?? null}, (
    SELECT c."threadType"='group' FROM conversations c WHERE c.id=${s.threadId ?? null}
      AND c.org_id=d.org_id AND c.zalo_account_id=${s.accountId ?? null} AND c.deleted_at IS NULL AND NOT c.is_virtual
  )) WHEN true THEN 'group' WHEN false THEN 'direct' END)`;

async function readableScope(viewer: Viewer, scope: MediaScope, db: Query) {
  if (viewer.orgId !== scope.orgId || viewer.patNickScope !== undefined) return false;
  try {
    await verifyScope(viewer, { assistantId: scope.assistantId, accountId: scope.accountId, threadId: scope.threadId }, db);
    return true;
  } catch (error) {
    if (typeof error === 'object' && error && 'statusCode' in error && error.statusCode === 404) return false;
    throw error;
  }
}

const permittedAsset = sql`a.archived_at IS NULL AND a.visibility='public' AND NOT a.source_is_private_nick
  AND a.kind IN ('image','file')
  AND (a.owner_user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.org_id=a.org_id AND u.id=a.owner_user_id))
  AND ((a.source='upload' AND a.source_zalo_account_id IS NULL) OR
    (a.source='saved_from_chat' AND EXISTS (SELECT 1 FROM zalo_accounts n WHERE n.org_id=a.org_id
      AND n.id=a.source_zalo_account_id AND n.privacy_mode='sub' AND n.archived_at IS NULL)))`;

function sourceRows(orgId: string, assetIds: string[], db: Query, lock = false) {
  return rows<LiveSource>(sql`SELECT a.org_id "orgId",a.id "assetId",a.kind,a.name,a.original_filename "originalFilename",
    a.owner_user_id "ownerUserId",a.source,a.source_zalo_account_id "sourceAccountId",b.id "blobId",
    o.content_hash "originalHash",b.content_hash "contentHash",b.mime_type "mimeType",b.minio_key "minioKey",
    b.size_bytes "sizeBytes",b.owner_folder "ownerFolder",b.variant_type "variantType"
    FROM media_assets a
    LEFT JOIN LATERAL (SELECT content_hash FROM media_blobs
      WHERE org_id=a.org_id AND asset_id=a.id AND variant_type='original'
        AND owner_folder=COALESCE('users/'||a.owner_user_id,'shared')
      ORDER BY created_at DESC,id LIMIT 1) o ON true
    LEFT JOIN LATERAL (SELECT id,content_hash,mime_type,minio_key,size_bytes,owner_folder,variant_type FROM media_blobs
      WHERE org_id=a.org_id AND asset_id=a.id AND owner_folder=COALESCE('users/'||a.owner_user_id,'shared')
      AND variant_type=CASE WHEN a.kind='image' AND a.watermark_enabled THEN 'watermarked' ELSE 'original' END
      ORDER BY created_at DESC,id LIMIT 1) b ON true
    WHERE a.org_id=${orgId} AND a.id=ANY(${assetIds}::text[]) AND ${permittedAsset}
    ${lock ? sql`ORDER BY a.id FOR SHARE OF a` : Prisma.empty}`, db);
}

function sourceSnapshot(source: LiveSource, accountId: string | null, description: string): Snapshot | null {
  const { kind, blobId, contentHash, originalHash, mimeType, sizeBytes, minioKey, ownerFolder, variantType } = source;
  if ((kind !== 'image' && kind !== 'file') || !blobId || !contentHash || !originalHash ||
    !mimeType || !sizeBytes || !minioKey || !isSafeObjectKey(minioKey) || !ownerFolder || !variantType ||
    (source.sourceAccountId && source.sourceAccountId !== accountId)) return null;
  if (/^media\/[^/]+\//.test(minioKey) && !minioKey.startsWith(`media/${source.orgId}/${ownerFolder}/`)) return null;
  const filename = safeMediaFilename({ kind, mimeType, sizeBytes, contentHash }, source.name, source.originalFilename);
  if (!filename) return null;
  return {
    kind, description, originalHash, contentHash, mimeType, sizeBytes, filename, ownerFolder, variantType,
    ownerUserId: source.ownerUserId, source: source.source, sourceAccountId: source.sourceAccountId,
  };
}

function publicItem(item: ItemRow): MediaCandidateItem {
  const { ownerUserId: _owner, ownerFolder: _folder, sourceAccountId: _account, source: _source, variantType: _variant, ...snapshot } = item.snapshot;
  return { ...snapshot, assetId: item.assetId, blobId: item.blobId, position: item.position, required: item.required };
}

function matchItem(publication: PublicationRow, item: ItemRow, source: LiveSource | undefined): ResolvedMediaItem | null {
  if (!source || item.blobId !== source.blobId || !source.minioKey) return null;
  const previous = item.snapshot;
  const current = sourceSnapshot({ ...source, name: previous.filename }, publication.accountId, previous.description);
  if (!current || current.originalHash !== previous.originalHash || current.contentHash !== previous.contentHash ||
    current.mimeType !== previous.mimeType || current.sizeBytes !== previous.sizeBytes ||
    current.kind !== previous.kind || current.ownerUserId !== previous.ownerUserId || current.ownerFolder !== previous.ownerFolder ||
    current.sourceAccountId !== previous.sourceAccountId || current.source !== previous.source ||
    current.variantType !== previous.variantType) return null;
  return { ...publicItem(item), minioKey: source.minioKey };
}

async function loadItems(orgId: string, publications: PublicationRow[], db: Query, lock = false) {
  const byRevision = new Map<string, ItemRow[]>();
  const sources = new Map<string, LiveSource>();
  if (!publications.length) return { byRevision, sources };
  const items = await rows<ItemRow>(sql`SELECT revision_id "revisionId",asset_id "assetId",blob_id "blobId",position,required,snapshot
    FROM chatbot_media_publication_items WHERE org_id=${orgId}
    AND revision_id=ANY(${publications.map(p => p.revisionId)}::text[]) ORDER BY position`, db);
  for (const item of items) {
    const group = byRevision.get(item.revisionId) ?? [];
    group.push(item);
    byRevision.set(item.revisionId, group);
  }
  for (const source of await sourceRows(orgId, [...new Set(items.map(item => item.assetId))], db, lock)) {
    sources.set(source.assetId, source);
  }
  return { byRevision, sources };
}
function usableItems(publication: PublicationRow, items: ItemRow[], sources: Map<string, LiveSource>) {
  const result: ResolvedMediaItem[] = [];
  for (const item of items) {
    const matched = matchItem(publication, item, sources.get(item.assetId));
    if (matched) result.push(matched);
    else if (item.required) return [];
  }
  return result;
}
function candidate(p: PublicationRow, items: MediaCandidateItem[]): MediaCandidate {
  const { id, revisionId, revision, purpose, subject, accountId, metadata } = p;
  return { ...metadata, id, revisionId, revision, purpose, subject, accountId, items };
}
function omitKeys(items: ResolvedMediaItem[]) {
  return items.map(({ minioKey: _key, ...item }) => item);
}

export function searchMediaCandidates(scope: MediaScope, query: string, limit = 8, now = new Date()): Promise<MediaCandidate[]> {
  const terms = normalizeTerms(query).slice(0, 120);
  const cap = Math.min(32, Math.max(0, Number.isSafeInteger(limit) ? limit : 8));
  if (!terms.length || !cap) return Promise.resolve([]);
  return transaction(scope.orgId, async db => {
    const publications = await rows<PublicationRow>(sql`${select} WHERE ${scopeFilter(scope)} AND ${active(now)} AND ${audienceFilter(scope)}
      AND d.terms && ${terms}::text[]
      ORDER BY (SELECT count(*) FROM unnest(d.terms) term WHERE term=ANY(${terms}::text[])) DESC,
        d.effective_from DESC,d.revision_id LIMIT ${cap * 4}`, db);
    const { byRevision, sources } = await loadItems(scope.orgId, publications, db);
    const valid: MediaCandidate[] = [];
    for (const p of publications) {
      const items = usableItems(p, byRevision.get(p.revisionId) ?? [], sources);
      if (items.length) valid.push(candidate(p, omitKeys(items)));
      if (valid.length === cap) break;
    }
    return valid;
  });
}

export function readMediaCandidates(scope: MediaScope, revisionIds: string[], now = new Date()): Promise<MediaCandidate[]> {
  if (!revisionIds.length) return Promise.resolve([]);
  return transaction(scope.orgId, async db => {
    const publications = await rows<PublicationRow>(sql`${select} WHERE ${scopeFilter(scope)} AND ${active(now)} AND ${audienceFilter(scope)}
      AND d.revision_id=ANY(${revisionIds}::text[])`, db);
    const { byRevision, sources } = await loadItems(scope.orgId, publications, db);
    const candidates = new Map<string, MediaCandidate>();
    for (const p of publications) {
      const items = usableItems(p, byRevision.get(p.revisionId) ?? [], sources);
      if (items.length) candidates.set(p.revisionId, candidate(p, omitKeys(items)));
    }
    return [...new Set(revisionIds)].flatMap(id => candidates.get(id) ?? []);
  });
}

export async function resolvePublishedMedia(
  scope: MediaScope, pin: Pin, options: { now?: Date; viewer?: Viewer; db?: Query; lock?: boolean } = {},
): Promise<ResolvedMediaItem | null> {
  const run = async (db: Query) => {
    if (options.viewer && !await readableScope(options.viewer, scope, db)) return null;
    const [publication] = await rows<PublicationRow>(sql`${select} WHERE ${scopeFilter(scope)}
      AND d.revision_id=${pin.revisionId} AND ${active(options.now ?? new Date())} AND ${audienceFilter(scope)}
      ${options.lock ? sql`FOR SHARE OF d` : Prisma.empty}`, db);
    if (!publication) return null;
    return findPin(db, scope.orgId, publication, pin, options.lock);
  };
  return options.db ? run(options.db) : transaction(scope.orgId, run);
}
async function findPin(db: Query, orgId: string, publication: PublicationRow, pin: Pin, lock = false) {
  const { byRevision, sources } = await loadItems(orgId, [publication], db, lock);
  const items = usableItems(publication, byRevision.get(publication.revisionId) ?? [], sources);
  return items.find(item => item.assetId === pin.assetId && (!pin.blobId || item.blobId === pin.blobId) &&
    (!pin.contentHash || item.contentHash === pin.contentHash)) ?? null;
}

function parseMetadata(input: Fields) {
  const purpose = field(input.purpose, 30, true) as MediaPurpose;
  check(purposes.includes(purpose), 'Mục đích tư liệu không hợp lệ.');
  const subject = field(input.subject, 160, true);
  const metadata: Metadata = {
    name: field(input.name, 160, true), description: field(input.description, 1500, true),
    situation: field(input.situation, 500, true), audience: field(input.audience, 160, true),
    aliases: input.aliases == null ? [] : stringList(input.aliases, 30),
    campus: field(input.campus, 160) || null, term: field(input.term, 160) || null,
    variant: field(input.variant, 160) || null, source: field(input.source, 300) || null,
    sourceVersion: field(input.sourceVersion, 160) || null,
  };
  if (purpose === 'schedule' || purpose === 'price' || purpose === 'program')
    check(metadata.campus && metadata.term && metadata.source && metadata.sourceVersion,
      'Lịch, học phí và chương trình cần cơ sở, kỳ, nguồn và phiên bản.');
  if (purpose === 'product') check(metadata.variant, 'Cần mã hoặc tên biến thể sản phẩm.');
  if (purpose === 'review') check(input.sharingApproved === true, 'Cần xác nhận quyền chia sẻ đánh giá.');
  check(input.verified === true, 'Cần xác nhận nội dung tư liệu khớp với thông tin khai báo.');
  return { purpose, subject, metadata };
}

async function effectiveDate(input: unknown, timezone: string, db: Query) {
  const text = field(input, 40);
  if (!text) return null;
  const local = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?$/.test(text);
  const offset = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text);
  const date = new Date(text.slice(0, 10) + 'T00:00:00Z');
  check((local || offset) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text.slice(0, 10),
    'Ngày hiệu lực không hợp lệ.');
  const parsed = new Date(text + (local && text.includes('T') ? 'Z' : ''));
  check(Number.isFinite(parsed.getTime()), 'Thời điểm hiệu lực không hợp lệ.');
  if (offset) return parsed;
  const tz = /^[+-]\d{2}:\d{2}$/.test(timezone)
    ? 'UTC' + (timezone[0] === '+' ? '-' : '+') + timezone.slice(1)
    : timezone;
  const [result] = await rows<{ date: Date }>(sql`SELECT ${text}::timestamp AT TIME ZONE ${tz} AS date`, db);
  return result.date;
}

type RequestedItem = { assetId: string; description: string; required: boolean };
async function selectedItems(v: Viewer, input: Fields, db: Query): Promise<RequestedItem[]> {
  const albumId = field(input.albumId, 160);
  const items = input.items ?? [];
  check(Array.isArray(items) && items.length <= maxItems, 'Chọn tối đa 10 mục tư liệu.');
  const entries = items.map(item => {
    check(item && typeof item === 'object' && !Array.isArray(item), 'Mục tư liệu không hợp lệ.');
    check(item.required == null || typeof item.required === 'boolean', 'Thuộc tính bắt buộc không hợp lệ.');
    return { assetId: field(item.assetId, 160, true), required: item.required !== false, description: field(item.description, 500) };
  });
  const unique = new Map(entries.map(item => [item.assetId, item]));
  check(unique.size === entries.length, 'Một ảnh hoặc tệp chỉ xuất hiện một lần trong bộ.');
  if (!albumId) {
    check(entries.length > 0, 'Chọn ảnh hoặc tệp để xuất bản.');
    return entries;
  }
  found((await rows(sql`SELECT id FROM media_albums WHERE org_id=${v.orgId} AND id=${albumId} AND visibility='public'`, db))[0]);
  const members = await rows<{ assetId: string; caption: string | null }>(sql`
    SELECT media_asset_id "assetId",caption FROM media_album_items WHERE album_id=${albumId}
    ORDER BY position,created_at,id LIMIT ${maxItems + 1}`, db);
  check(members.length > 0 && members.length <= maxItems, 'Album cần có từ 1 đến 10 ảnh.');
  check(entries.every(item => members.some(member => member.assetId === item.assetId)), 'Mục không thuộc album đã chọn.');
  return members.map(({ assetId, caption }) => unique.get(assetId) ??
    { assetId, description: caption ?? '', required: true });
}

function status(p: PublicationRow, now: Date): PublicationStatus {
  if (p.state !== 'published') return p.state;
  if (p.effectiveFrom > now) return 'scheduled';
  if (p.effectiveTo && p.effectiveTo <= now) return 'expired';
  return 'active';
}
function publicationView(p: PublicationRow, items: MediaCandidateItem[], now: Date, available = true): MediaPublication {
  const state = status(p, now);
  return { ...candidate(p, items), effectiveFrom: p.effectiveFrom, effectiveTo: p.effectiveTo,
    status: state === 'active' && !available ? 'missing_source' : state };
}

export function listMediaPublications(v: Viewer, assistantId: string, query: Fields) {
  return transaction(v.orgId, async db => {
    check(v.patNickScope === undefined, 'Quản lý tư liệu trong CRM.', 403);
    await verifyScope(v, { assistantId }, db);
    const filter = field(query.publicationId, 160);
    const publications = await rows<PublicationRow>(sql`${select}
      WHERE ${access(v)} AND assistant_id=${assistantId}
      ${filter ? sql`AND id=${filter}` : Prisma.empty}
      ORDER BY published_at DESC,revision DESC,revision_id ${page(query)}`, db);
    const now = new Date();
    const { byRevision, sources } = await loadItems(v.orgId, publications, db);
    return { items: publications.map(p => {
      const items = byRevision.get(p.revisionId) ?? [];
      return publicationView(p, items.map(publicItem), now, usableItems(p, items, sources).length > 0);
    }) };
  });
}

export function listMediaAccounts(v: Viewer, assistantId: string) {
  return transaction(v.orgId, async db => {
    found(await readableScope(v, { orgId: v.orgId, assistantId }, db) || null);
    return { accounts: await rows<{ id: string; name: string }>(sql`
      SELECT a.id,COALESCE(NULLIF(trim(a.display_name),''),'Nick Zalo') name
      FROM zalo_accounts a WHERE ${readableAccount(v)} ORDER BY name,a.id`, db) };
  });
}

export function listMediaSources(v: Viewer, assistantId: string, query: Fields) {
  const accountId = field(query.accountId, 160) || null;
  const q = field(query.q, 160);
  const pattern = '%' + q.replace(/[\\%_]/g, char => '\\' + char) + '%';
  return transaction(v.orgId, async db => {
    found(await readableScope(v, { orgId: v.orgId, assistantId, accountId }, db) || null);
    const results = await rows<{ id: string }>(sql`SELECT a.id FROM media_assets a
      JOIN LATERAL (SELECT a.source_zalo_account_id id) source_nick ON true
      WHERE a.org_id=${v.orgId} AND ${permittedAsset} AND (source_nick.id IS NULL OR
        (${!accountId} AND EXISTS(SELECT 1 FROM zalo_accounts a WHERE a.id=source_nick.id AND ${readableAccount(v)}))
        OR source_nick.id=${accountId})
      ${q ? sql`AND a.name ILIKE ${pattern}` : Prisma.empty}
      ORDER BY a.created_at DESC,a.id ${page(query)}`, db);
    const sources = new Map((await sourceRows(v.orgId, results.map(result => result.id), db)).map(source => [source.assetId, source]));
    const albums = await rows<{ id: string; name: string; sourceAccountId: string | null }>(sql`
      SELECT f.id,f.name,scope.account "sourceAccountId" FROM media_albums f
      JOIN LATERAL (
        SELECT min(a.source_zalo_account_id) account
        FROM media_album_items i JOIN media_assets a ON a.id=i.media_asset_id
        WHERE i.album_id=f.id
        HAVING count(*) BETWEEN 1 AND ${maxItems}
          AND count(DISTINCT a.source_zalo_account_id)<=1
          AND bool_and(a.org_id=f.org_id AND (${permittedAsset}) IS TRUE)
      ) scope ON true
      WHERE f.org_id=${v.orgId} AND f.visibility='public' AND f.kind='folder'
        AND (scope.account IS NULL OR scope.account=${accountId} OR (${!accountId} AND EXISTS(
          SELECT 1 FROM zalo_accounts a WHERE a.id=scope.account AND ${readableAccount(v)})))
        ${q ? sql`AND f.name ILIKE ${pattern}` : Prisma.empty}
      ORDER BY f.name,f.id ${page(query)}`, db);
    return {
      items: results.flatMap(({ id }) => {
        const source = sources.get(id);
        const snapshot = source && sourceSnapshot(source, accountId ?? source.sourceAccountId, '');
        return snapshot ? [{ id, name: source.name, kind: snapshot.kind, mimeType: snapshot.mimeType,
          ...(source.sourceAccountId && { sourceAccountId: source.sourceAccountId }) }] : [];
      }),
      albums,
    };
  });
}

export function previewMediaSource(v: Viewer, assistantId: string, assetId: string, query: Fields) {
  const accountId = field(query.accountId, 160) || null;
  return transaction(v.orgId, async db => {
    found(await readableScope(v, { orgId: v.orgId, assistantId, accountId }, db) || null);
    const source = found((await sourceRows(v.orgId, [assetId], db))[0]);
    const item = found(sourceSnapshot(source, accountId, ''));
    return { ...item, minioKey: found(source.minioKey) };
  });
}

export async function describeMediaSource(v: Viewer, assistantId: string, assetId: string, query: Fields) {
  const source = await previewMediaSource(v, assistantId, assetId, query);
  if (source.mimeType !== 'application/pdf' || source.sizeBytes > maxDocumentBytes)
    return { description: null };
  const data = found(await readPublishedMediaObject(source));
  const chunks = await parseDocument(source.filename, data).catch(() => []);
  const description = chunks[0]?.text.replace(/\s+/g, ' ').trim().slice(0, 280) || null;
  return { description };
}

async function latest(db: Db, orgId: string, assistantId: string, id: string) {
  return (await rows<PublicationRow>(sql`${select} WHERE org_id=${orgId} AND assistant_id=${assistantId}
    AND id=${id} ORDER BY revision DESC LIMIT 1 FOR UPDATE OF d`, db))[0];
}
async function serializePublication(db: Db, orgId: string, id: string) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'chatbot-media/' + orgId + '/' + id},0))`;
}

export function publishMedia(v: Viewer, assistantId: string, input: Fields) {
  const { purpose, subject, metadata } = parseMetadata(input);
  const accountId = field(input.accountId, 160) || null;
  const replacement = field(input.publicationId, 160);
  const id = replacement || randomUUID();
  const revisionId = randomUUID();
  const scope = { orgId: v.orgId, assistantId, accountId };

  return withTenant(v.orgId, async () => {
    const prepared = await transaction(v.orgId, async db => {
      found(await readableScope(v, scope, db) || null);
      const [{ timezone }] = await rows<{ timezone: string }>(sql`SELECT timezone FROM organizations WHERE id=${v.orgId}`, db);
      const now = new Date();
      const effectiveFrom = await effectiveDate(input.effectiveFrom, timezone, db) ?? now;
      const effectiveTo = await effectiveDate(input.effectiveTo, timezone, db);
      check(!effectiveTo || effectiveTo > effectiveFrom, 'Ngày kết thúc phải sau ngày bắt đầu.');
      const selection = await selectedItems(v, input, db);
      const sources = await sourceRows(v.orgId, selection.map(i => i.assetId), db);
      const selected = selection.map(({ assetId, description, required }, position) => {
        const source = found(sources.find(s => s.assetId === assetId));
        const snapshot = sourceSnapshot(source, accountId, description);
        check(snapshot && source.minioKey && source.blobId, 'Tư liệu thiếu blob, sai định dạng hoặc nằm ngoài nick đã chọn.');
        check(input.albumId == null || snapshot.kind === 'image', 'Album chỉ chứa ảnh.');
        check(purpose !== 'review' || snapshot.kind === 'image', 'Tư liệu đánh giá cần là ảnh.');
        return { revisionId, assetId, blobId: source.blobId, position, required, snapshot, minioKey: source.minioKey };
      });
      return { effectiveFrom, effectiveTo, selected };
    });
    for (const item of prepared.selected) {
      check(await verifyPublishedMediaObject({ ...item.snapshot, minioKey: item.minioKey }),
        'Không đọc được tư liệu hoặc nội dung tệp không khớp định dạng đã khai báo.');
    }
    return transaction(v.orgId, async db => {
      await serializePublication(db, v.orgId, id);
      found(await readableScope(v, scope, db) || null);
      const previous = replacement ? found(await latest(db, v.orgId, assistantId, id)) : undefined;
      if (previous) {
        found(await readableScope(v, { ...scope, accountId: previous.accountId }, db) || null);
        assertRevision(input.expectedRevision, previous.revision);
      }
      const { effectiveFrom, effectiveTo, selected } = prepared;
      const p: PublicationRow = { id, revisionId, accountId, purpose, subject, metadata, effectiveFrom, effectiveTo,
        state: 'published', revision: (previous?.revision ?? 0) + 1 };
      const fresh = new Map((await sourceRows(v.orgId, selected.map(i => i.assetId), db, true)).map(source => [source.assetId, source]));
      check(selected.every(item => matchItem(p, item, fresh.get(item.assetId))?.minioKey === item.minioKey),
        'Tư liệu vừa thay đổi. Hãy kiểm tra rồi xuất bản lại.', 409);
      if (previous?.state === 'published') {
        await db.$executeRaw`UPDATE chatbot_media_publications SET state='replaced',retired_at=now()
          WHERE org_id=${v.orgId} AND revision_id=${previous.revisionId}`;
      }
      const terms = normalizeTerms([subject, purpose, ...Object.values(metadata).flat()].join(' '));
      await db.$executeRaw`INSERT INTO chatbot_media_publications
        (revision_id,org_id,id,assistant_id,account_id,revision,state,purpose,subject,terms,metadata,effective_from,effective_to,published_by)
        VALUES(${revisionId},${v.orgId},${id},${assistantId},${accountId},${p.revision},'published',${purpose},
          ${subject},${terms},${JSON.stringify(metadata)}::jsonb,${effectiveFrom},${effectiveTo},${v.userId})`;
      for (const item of selected) {
        await db.$executeRaw`INSERT INTO chatbot_media_publication_items(org_id,revision_id,asset_id,blob_id,position,required,snapshot)
          VALUES(${v.orgId},${revisionId},${item.assetId},${item.blobId},${item.position},${item.required},${JSON.stringify(item.snapshot)}::jsonb)`;
      }
      return publicationView(p, selected.map(publicItem), new Date());
    });
  });
}

export function revokeMedia(v: Viewer, assistantId: string, id: string, input: Fields) {
  return transaction(v.orgId, async db => {
    await serializePublication(db, v.orgId, id);
    const p = found(await latest(db, v.orgId, assistantId, id));
    found(await readableScope(v, { orgId: v.orgId, assistantId, accountId: p.accountId }, db) || null);
    assertRevision(input.expectedRevision, p.revision);
    await db.$executeRaw`UPDATE chatbot_media_publications SET state='revoked',retired_at=COALESCE(retired_at,now())
      WHERE org_id=${v.orgId} AND revision_id=${p.revisionId}`;
    const { byRevision } = await loadItems(v.orgId, [p], db);
    return publicationView({ ...p, state: 'revoked' }, (byRevision.get(p.revisionId) ?? []).map(publicItem), new Date());
  });
}

export async function adminMediaPreview(v: Viewer, assistantId: string, id: string, revisionId: string, assetId: string) {
  return transaction(v.orgId, async db => {
    const [publication] = await rows<PublicationRow>(sql`${select} WHERE ${access(v)} AND assistant_id=${assistantId}
      AND id=${id} AND revision_id=${revisionId} AND ${active(new Date())}`, db);
    const p = found(publication);
    found(await readableScope(v, { orgId: v.orgId, assistantId, accountId: p.accountId }, db) || null);
    return found(await findPin(db, v.orgId, p, { revisionId, assetId }));
  });
}
