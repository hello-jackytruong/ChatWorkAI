import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { tenantTransaction } from '../../../shared/database/prisma-client.js';
import { check, field, found, page, rows, sql, type Tx } from './db.js';
import { format, importGoogle, maxBytes, normalizeTerms, parseDocument, type Chunk } from './ingest.js';
import { documentAccess, manage, verifyScope, type Viewer } from './scope.js';

type Input = Record<string, unknown>;
type DocumentRow = {
  id: string;
  title: string;
  assistantId: string | null;
  accountId: string | null;
  threadId: string | null;
  versionId: string;
  revision: number;
  state: string;
  error: string | null;
  effectiveFrom: Date | null;
  effectiveUntil: Date | null;
  publishedBy: string | null;
  previewedBy: string | null;
  filename: string;
  mime: string;
};
const cols = sql`d.id,d.title,d.assistant_id AS "assistantId",d.account_id AS "accountId",d.thread_id AS "threadId",v.id AS "versionId",
  v.revision,v.state,v.error,v.effective_from AS "effectiveFrom",v.effective_until AS "effectiveUntil",v.published_by AS "publishedBy",v.previewed_by AS "previewedBy",v.filename,v.mime`;
const join = sql`FROM chatbot_documents d JOIN chatbot_document_versions v ON v.org_id=d.org_id AND v.document_id=d.id`;
const notLesson = sql`NOT EXISTS(SELECT 1 FROM chatbot_lessons l WHERE l.org_id=d.org_id AND l.document_id=d.id)`;
async function version(v: Viewer, id: string, tx?: Tx, lock = false) {
  return found(
    (
      await rows<DocumentRow>(
        sql`SELECT ${cols} ${join} WHERE ${documentAccess(v)} AND v.id=${id} ${lock ? sql`FOR UPDATE OF d,v` : Prisma.empty}`,
        tx,
      )
    )[0],
  );
}
async function editable(v: Viewer, doc: string, tx: Tx) {
  manage(v);
  return found(
    (
      await rows<{ id: string }>(
        sql`SELECT d.id FROM chatbot_documents d WHERE ${documentAccess(v)} AND d.id=${doc} AND ${notLesson} FOR UPDATE OF d`,
        tx,
      )
    )[0],
  );
}
export async function documentList(v: Viewer, p: Input, id?: string) {
  const assistant = field(p.assistantId, 160),
    account = field(p.accountId, 160),
    thread = field(p.threadId, 160),
    search = field(p.search, 160);
  const data = await rows<DocumentRow>(sql`SELECT ${cols} ${join} WHERE ${documentAccess(v)} AND ${notLesson}
    AND (${v.manager} OR (v.state='published' AND v.effective_from<=now() AND (v.effective_until IS NULL OR v.effective_until>now())
      AND NOT EXISTS (SELECT 1 FROM chatbot_document_versions newer WHERE newer.org_id=d.org_id AND newer.document_id=d.id
        AND newer.revision>v.revision AND newer.effective_from<=now() AND newer.state IN ('published','revoked'))))
    AND ${id ? sql`d.id=${id}` : sql`v.revision=(SELECT max(v2.revision) FROM chatbot_document_versions v2
      WHERE v2.org_id=d.org_id AND v2.document_id=d.id AND (${v.manager} OR (v2.effective_from<=now() AND v2.state IN ('published','revoked'))))`}
    AND (${!assistant} OR d.assistant_id=${assistant} OR d.assistant_id IS NULL)
    AND (${!account} OR d.account_id=${account} OR d.account_id IS NULL) AND (${!thread} OR d.thread_id=${thread} OR d.thread_id IS NULL)
    AND (${!search} OR strpos(lower(d.title),lower(${search}))>0 OR strpos(lower(v.filename),lower(${search}))>0)
    ORDER BY d.title,d.id,v.revision DESC ${page(p)}`);
  return { items: data };
}
export async function insertChunks(tx: Tx, org: string, versionId: string, pieces: Chunk[], title: string) {
  for (let i = 0; i < pieces.length; i += 80) {
    const values = pieces.slice(i, i + 80).map((c, j) => {
      const heading = normalizeTerms([title, c.locator.heading ?? c.locator.sheet ?? ''].join(' '));
      const terms = [...new Set([...heading, ...normalizeTerms(c.text)])];
      return sql`(${randomUUID()},${org},${versionId},${i + j},${JSON.stringify(c.locator)}::jsonb,${c.text},${terms}::text[],${heading}::text[])`;
    });
    await tx.$executeRaw(
      sql`INSERT INTO chatbot_document_chunks(id,org_id,version_id,position,locator,text,words,heading_words) VALUES ${Prisma.join(values)}`,
    );
  }
}
export async function ingestDocument(
  v: Viewer,
  body: Input,
  file: { filename: string; mime?: string; data: Buffer; sourceUrl?: string },
  docId?: string,
) {
  manage(v);
  const filename = field(file.filename, 250, true),
    mime = format(filename, file.mime);
  check(
    (file.sourceUrl || file.data.length > 0) && file.data.length <= maxBytes,
    'Tệp trống hoặc vượt giới hạn 5 MiB.',
  );
  const hash = createHash('sha256').update(file.data).digest('hex');
  const rid = await tenantTransaction(async (tx) => {
    const id = docId ?? randomUUID();
    if (docId) {
      await editable(v, docId, tx);
    } else {
      const s = await verifyScope(v, body, tx),
        title = field(body.title ?? filename, 180, true);
      await tx.$executeRaw`INSERT INTO chatbot_documents(id,org_id,title,assistant_id,account_id,thread_id,created_by)
        VALUES(${id},${v.orgId},${title},${s.assistantId},${s.accountId},${s.threadId},${v.userId})`;
    }
    const [last] = await rows<{ id: string; revision: number; hash: string; state: string }>(
      sql`SELECT id,revision,content_hash AS hash,state FROM chatbot_document_versions
      WHERE org_id=${v.orgId} AND document_id=${id} ORDER BY revision DESC LIMIT 1`,
      tx,
    );
    if (!file.sourceUrl && last?.hash === hash && last.state !== 'revoked') return last.id;
    const idV = randomUUID();
    await tx.$executeRaw`INSERT INTO chatbot_document_versions(id,org_id,document_id,revision,filename,mime,content_hash,original,source_url)
      VALUES(${idV},${v.orgId},${id},${(last?.revision ?? 0) + 1},${filename},${mime},${hash},${file.data},${file.sourceUrl ?? null})`;
    return idV;
  });
  return processVersion(v, rid, false);
}
export async function processVersion(v: Viewer, id: string, retry: boolean) {
  manage(v);
  const start = await tenantTransaction(async (tx) => {
    const current = await version(v, id, tx, true);
    if (current.state !== 'processing' && !(retry && current.state === 'error')) return { current };
    await editable(v, current.id, tx);
    await tx.$executeRaw`UPDATE chatbot_document_versions SET state='processing',error=NULL WHERE id=${id} AND org_id=${v.orgId}`;
    const [source] = await rows<{ original: Uint8Array; sourceUrl: string | null }>(
      sql`SELECT original,source_url AS "sourceUrl" FROM chatbot_document_versions WHERE org_id=${v.orgId} AND id=${id}`,
      tx,
    );
    return { current, data: Buffer.from(source.original), sourceUrl: source.sourceUrl };
  });
  if (!start.data) return start.current;
  let pieces: Chunk[] = [],
    error: string | null = null;
  let downloaded: Buffer | undefined;
  try {
    if (start.sourceUrl && !start.data.length) downloaded = (await importGoogle(start.sourceUrl)).data;
    pieces = await parseDocument(start.current.filename, downloaded ?? start.data);
  } catch (err) {
    error =
      err instanceof Error && 'statusCode' in err
        ? err.message
        : 'Không tải hoặc đọc được tệp. Kiểm tra quyền chia sẻ rồi thử lại.';
  }
  return tenantTransaction(async (tx) => {
    const current = await version(v, id, tx, true);
    if (current.state !== 'processing') return current;
    if (downloaded)
      await tx.$executeRaw`UPDATE chatbot_document_versions SET original=${downloaded},content_hash=${createHash('sha256').update(downloaded).digest('hex')}
      WHERE id=${id} AND org_id=${v.orgId}`;
    if (!error) await insertChunks(tx, v.orgId, id, pieces, current.title);
    await tx.$executeRaw`UPDATE chatbot_document_versions SET state=${error ? 'error' : 'ready'},error=${error} WHERE id=${id} AND org_id=${v.orgId}`;
    return version(v, id, tx);
  });
}
function canRead(v: Viewer, d: DocumentRow) {
  const now = Date.now();
  check(
    d.state !== 'revoked' &&
      (!d.effectiveUntil || d.effectiveUntil.getTime() > now) &&
      (v.manager || (d.state === 'published' && d.effectiveFrom && d.effectiveFrom.getTime() <= now)),
    'Không có bằng chứng khả dụng.',
    404,
  );
}
export async function preview(v: Viewer, id: string, p: Input) {
  return tenantTransaction(async (tx) => {
    const d = await version(v, id, tx);
    canRead(v, d);
    const data = await rows<{ chunkId: string; text: string; locator: object }>(
      sql`SELECT id AS "chunkId",text,locator FROM chatbot_document_chunks WHERE org_id=${v.orgId} AND version_id=${id} ORDER BY position ${page(p)}`,
      tx,
    );
    if (v.manager && d.state === 'ready')
      await tx.$executeRaw`UPDATE chatbot_document_versions SET previewed_by=${v.userId} WHERE org_id=${v.orgId} AND id=${id} AND state='ready'`;
    return { ...d, chunks: data };
  });
}
export async function original(v: Viewer, id: string) {
  return tenantTransaction(async (tx) => {
    const d = await version(v, id, tx);
    canRead(v, d);
    const [source] = await rows<{ original: Uint8Array }>(
      sql`SELECT original FROM chatbot_document_versions WHERE org_id=${v.orgId} AND id=${id}`,
      tx,
    );
    check(source.original.length > 0, 'Chưa có tệp gốc.', 404);
    return { data: Buffer.from(source.original), mime: d.mime, filename: d.filename };
  });
}
function timestamp(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const d = new Date(field(value, 64, true));
  check(Number.isFinite(d.getTime()), 'Ngày hiệu lực không hợp lệ.');
  return d;
}
export async function publishDocument(v: Viewer, id: string, body: Input, revoke = false) {
  manage(v);
  return tenantTransaction(async (tx) => {
    const d = await version(v, id, tx, true);
    await editable(v, d.id, tx);
    if (revoke) {
      check(d.state !== 'revoked', 'Phiên bản đã thu hồi.', 409);
      await tx.$executeRaw`UPDATE chatbot_document_versions SET state='revoked' WHERE id=${id} AND org_id=${v.orgId}`;
    } else {
      check(
        d.state === 'ready' && d.previewedBy,
        'Cần xem trước phiên bản sẵn sàng trước khi xuất bản.',
        409,
      );
      const newer = await rows(
        sql`SELECT id FROM chatbot_document_versions WHERE org_id=${v.orgId} AND document_id=${d.id}
        AND revision>${d.revision} AND effective_from IS NOT NULL LIMIT 1`,
        tx,
      );
      check(!newer.length, 'Đã có phiên bản mới hơn.', 409);
      if (['assistantId', 'accountId', 'threadId'].some((k) => Object.hasOwn(body, k))) {
        const scope = await verifyScope(v, { ...d, ...body }, tx);
        check(
          d.revision === 1 ||
            (d.assistantId === scope.assistantId &&
              d.accountId === scope.accountId &&
              d.threadId === scope.threadId),
          'Để đổi phạm vi của nguồn đã có phiên bản, hãy tạo tài liệu mới.',
        );
        await tx.$executeRaw`UPDATE chatbot_documents SET assistant_id=${scope.assistantId},account_id=${scope.accountId},thread_id=${scope.threadId}
          WHERE org_id=${v.orgId} AND id=${d.id}`;
      }
      const from = timestamp(body.effectiveFrom) ?? new Date(),
        until = timestamp(body.effectiveUntil);
      check(!until || until > from, 'Khoảng hiệu lực không hợp lệ.');
      await tx.$executeRaw`UPDATE chatbot_document_versions SET state='published',published_by=${v.userId},effective_from=${from},effective_until=${until}
        WHERE id=${id} AND org_id=${v.orgId}`;
    }
    return version(v, id, tx);
  });
}
