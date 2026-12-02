import { Prisma } from '@prisma/client';
import { rows, sql, type Tx } from './db.js';
import { normalizeTerms } from './ingest.js';
import { contextScope, type KnowledgeScope } from './scope.js';

export type DocumentHit = {
  documentId: string;
  versionId: string;
  chunkId: string;
  locator: Record<string, string | number>;
  text: string;
  title: string;
};
const ids = sql`d.id AS "documentId",d.title,v.id AS "versionId"`;
const hit = (limit?: number) => sql`${ids},c.id AS "chunkId",c.locator,
  ${limit === undefined ? sql`c.text` : sql`left(c.text,${limit})`} AS text`;
const latest = sql`JOIN LATERAL (SELECT v.* FROM chatbot_document_versions v WHERE v.org_id=d.org_id AND v.document_id=d.id
  AND v.state IN ('published','revoked') AND v.effective_from<=now() ORDER BY v.revision DESC LIMIT 1) v ON true`;
const active = sql`v.state='published' AND (v.effective_until IS NULL OR v.effective_until>now())`;
export function documentSelection(scope: KnowledgeScope) {
  if (scope.documentIds == null) return Prisma.empty;
  const selected = scope.documentIds.length ? sql`d.id IN (${Prisma.join(scope.documentIds)})` : sql`false`;
  // The caller still applies the document's assistant, account and thread scope.
  return sql`AND (${selected} OR EXISTS(SELECT 1 FROM chatbot_lessons lesson
    WHERE lesson.org_id=d.org_id AND lesson.document_id=d.id AND lesson.kind='fact' AND lesson.state='published'))`;
}
const chunks = sql`JOIN chatbot_document_chunks c ON c.org_id=v.org_id AND c.version_id=v.id`;
const versionFilter = (scope: KnowledgeScope) => scope.versionIds === undefined ? Prisma.empty
  : sql`AND v.id=ANY(${scope.versionIds}::text[])`;
const candidates = (scope: KnowledgeScope) => scope.versionIds === undefined ? latest
  : sql`JOIN chatbot_document_versions v ON v.org_id=d.org_id AND v.document_id=d.id AND v.effective_from<=now()`;
export function captureDocumentVersions(scope: KnowledgeScope, tx: Tx) {
  return rows<{ id: string }>(sql`SELECT v.id FROM chatbot_documents d ${latest}
    WHERE ${contextScope(scope)} ${documentSelection(scope)} AND ${active}
    ORDER BY d.id LIMIT 1000`, tx).then(versions => versions.map(version => version.id));
}
export async function listDocuments(scope: KnowledgeScope) {
  return rows<
    Pick<DocumentHit, 'documentId' | 'versionId' | 'title'>
  >(sql`SELECT ${ids} FROM chatbot_documents d ${candidates(scope)} WHERE ${contextScope(scope)} ${documentSelection(scope)} ${versionFilter(scope)}
    AND ${active} ORDER BY d.title,d.id LIMIT 100`);
}
function retrieve(scope: KnowledgeScope, version: string, chunk: string, historical: boolean, textLimit?: number) {
  const versionJoin = historical
    ? sql`JOIN chatbot_document_versions v ON v.org_id=d.org_id AND v.document_id=d.id AND v.effective_from<=now()`
    : candidates(scope);
  return rows<DocumentHit>(sql`SELECT ${hit(textLimit)} FROM chatbot_documents d ${versionJoin} ${chunks} WHERE ${contextScope(scope)} ${documentSelection(scope)} ${versionFilter(scope)} AND ${active}
    AND v.id=${version} AND c.id=${chunk}`).then((result) => result[0] ?? null);
}
export const readDocument = (s: KnowledgeScope, v: string, c: string) => retrieve(s, v, c, false);
export const readHistoricalDocument = (s: KnowledgeScope, v: string, c: string, textLimit?: number) =>
  retrieve(s, v, c, true, textLimit);

const stop = new Set([
  'co',
  'cho',
  'toi',
  'la',
  'bao',
  'nhieu',
  'cua',
  'thi',
  'xin',
  'hoi',
  'va',
  'duoc',
  'nhung',
  'nay',
  'nhu',
  'the',
  'nao',
  'khong',
  'voi',
  'ban',
  'minh',
]);
export async function searchDocuments(scope: KnowledgeScope, query: string) {
  const terms = normalizeTerms(query.slice(0, 1500))
    .filter((w) => !stop.has(w))
    .slice(0, 48);
  if (!terms.length) return [];
  const question = normalizeTerms(query).join(' ');
  const fee = /\b(hoc phi|gia|chi phi|bao nhieu tien)\b/.test(question);
  const anchors = terms.filter((t) => /\d/.test(t));
  const anchor = anchors.length ? sql`AND c.words && ARRAY[${Prisma.join(anchors)}]::text[]` : Prisma.empty;
  const price = fee
    ? sql`AND (c.text ~* '[[:digit:]][[:digit:]., ]*[[:space:]]*(đồng|vnd|vnđ|₫|đ|triệu|nghìn|ngàn|tr\\M|k\\M)'
    OR c.text ~* 'miễn phí' OR
    (c.words && ARRAY['phi','gia'] AND c.text ~ '[[:digit:]][[:digit:][:space:].,]{3,}'))`
    : Prisma.empty;
  return rows<DocumentHit>(sql`WITH candidates AS (
    SELECT ${hit()},c.words,c.heading_words,d.account_id,d.thread_id FROM chatbot_documents d ${candidates(scope)} ${chunks}
      WHERE ${contextScope(scope)} ${documentSelection(scope)} ${versionFilter(scope)} AND ${active} AND c.words && ARRAY[${Prisma.join(terms)}]::text[] ${anchor} ${price}
  ), matched AS (SELECT c.*,term FROM candidates c CROSS JOIN unnest(ARRAY[${Prisma.join(terms)}]::text[]) term WHERE term=ANY(c.words)),
  weighted AS (SELECT m.*,count(*) OVER (PARTITION BY term) AS frequency FROM matched m)
  SELECT "documentId","versionId","chunkId",locator,text,title FROM weighted
    GROUP BY "documentId","versionId","chunkId",locator,text,title,thread_id,account_id
    ORDER BY sum((1.0+CASE WHEN term=ANY(heading_words) THEN 1.0 ELSE 0 END)/sqrt(frequency)) DESC,
    (thread_id IS NOT NULL) DESC,(account_id IS NOT NULL) DESC,"chunkId" LIMIT 4`);
}
export function getLessonInstructions(scope: KnowledgeScope, kind: 'method' | 'policy', tx?: Tx) {
  const selected = scope.lessonVersions === undefined ? Prisma.empty
    : scope.lessonVersions.length ? sql`AND (${Prisma.join(scope.lessonVersions.map(lesson =>
      sql`(d.id=${lesson.id} AND d.revision=${lesson.revision})`), ' OR ')})` : sql`AND FALSE`;
  return rows<{
    id: string;
    revision: number;
    text: string;
  }>(sql`SELECT id,revision,text FROM chatbot_lessons d WHERE ${contextScope(scope)}
    AND kind=${kind} AND state='published' ${selected} ORDER BY (thread_id IS NOT NULL) DESC,(account_id IS NOT NULL) DESC,id LIMIT 20`, tx);
}
