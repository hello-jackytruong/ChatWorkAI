import { explicitAttachment, mediaPreference } from '../media-preference.js';
import type { MediaCandidate, MediaPurpose } from '../catalog/media.js';
import { mediaBlocked, type MediaBlock } from '../media-dedup.js';
import type { ReplyMedia } from '../reply-behavior.js';
import { requestedMediaPurposes, type MediaGrounding } from './grounding.js';
import type { replyTurnData } from './inputs.js';
import { emptyMediaScope, foldMediaText, hasMediaLabel, mediaDimensions, mediaInScope, mediaMentions,
  resolveMediaScope, sameMediaLabel, type MediaScopeEntry, type MediaScopeLine } from './media-scope.js';

type Turn = ReturnType<typeof replyTurnData>;
export type MediaPin = { revisionId: string; assetId: string; blobId: string; contentHash: string };
export type CandidateItem = { pin: MediaPin; item: ReplyMedia; description: string; role: string; position: number; mustResend: boolean };
export type MediaSelection = ReturnType<typeof selectTurnMedia>;
export type MediaSnapshot = {
  pins: MediaPin[];
  textOnly?: boolean;
  resendAllowed: string[];
  mustResend: string[];
  evidence: ReturnType<typeof resolveMediaScope>['evidence'];
  grounding: Omit<MediaGrounding, 'media'> & { entries: MediaScopeEntry[] };
  ordered?: import('./conversation-state.js').RecordedMediaTurn;
};
type MediaDimension = typeof mediaDimensions[number];
type MediaKind = ReplyMedia['kind'];
type MediaIntentKind = 'request' | 'proactive' | 'continue' | 'open' | 'offer' | 'accept' | 'decline' |
  'text_only' | 'topic_change' | 'discuss' | 'resend';
export type MediaMessageRef = { id: string; hash: string; epoch?: number };
export type MediaStateEvent = {
  kind: MediaIntentKind; sourceId: string; sourceHash: string; epoch?: number; throughSeq?: string;
  purpose?: MediaPurpose; mediaKind?: MediaKind; missing?: MediaDimension[]; questionRef?: string;
  questionHash?: string; questionPosition?: number; scopeEvidence?: MediaMessageRef[];
};
type ScopedMessage = MediaMessageRef & { content: string; speaker: string };
export type PendingMediaRequest = {
  source: ScopedMessage;
  question: MediaMessageRef & { content: string };
  purpose: MediaPurpose; mediaKind?: MediaKind; missing: MediaDimension[]; scopeEvidence?: ScopedMessage[];
};
export type OrderedSentMedia = {
  ref: string; items: ReplyMedia[]; label: string; evidence?: MediaMessageRef[];
};
export type OrderedMediaEvidence = {
  eligible: boolean; epoch?: number; throughSeq?: string; pending?: PendingMediaRequest; offer?: PendingMediaRequest;
  sent?: OrderedSentMedia[]; preference?: boolean; preferenceEvidence?: MediaMessageRef;
};
type OrderedSelection = OrderedMediaEvidence & {
  candidates: MediaCandidate[]; turn: Turn; scopeSources: Turn['mediaHistory'];
};
type MediaIntentResult = {
  ok: boolean; reason?: string; permitted: Map<string, ReplyMedia>; grounding: MediaSnapshot['grounding'];
  question: string; state?: MediaStateEvent; contextEvidence: MediaMessageRef[];
};
type MediaProposal = { id: string; resend?: boolean };
type MediaActionProposal = { type: string; items: readonly MediaProposal[] };

const resend = /\b(?:gui lai|xin lai|resend|send again)\b/;
const acceptance = /^(?:ok(?:ay)?|vang|da|uh|duoc|dong y|yes)(?: (?:a|nhe|em|chi|anh|luon|gui em|gui minh))*$/;
const followup = /^(?:con|the con|vay con|vay|what about|and)\b/;
const purposeName: Record<string, string> = {
  price: 'học phí', schedule: 'lịch học', program: 'chương trình', review: 'đánh giá',
  file: 'tài liệu', product: 'sản phẩm',
};
const mediaPurposes: MediaPurpose[] = ['overview', 'product', 'schedule', 'price', 'program', 'review', 'file'];
const mediaIntentKinds: MediaIntentKind[] = ['request', 'proactive', 'continue', 'open', 'offer', 'accept', 'decline',
  'text_only', 'topic_change', 'discuss', 'resend'];
const caption = /\b(?:dinh kem|gui kem|(?:day la|em gui|minh gui|toi gui) (?:anh|hinh|lich|tep|file|tai lieu)|attached|see (?:the )?(?:attachment|image|file|below))\b/;
export const requiresAttachment = (text: string) => caption.test(foldMediaText(text));

export function mediaTurnFacts(turn: Turn) {
  const current = turn.mediaTriggers;
  const latest = current.at(-1);
  const homogeneous = current.length === turn.data.triggers.length;
  const currentText = current.map(line => line.content).join('\n');
  const offer = latest && turn.precedingOffer && acceptance.test(foldMediaText(latest.content)) &&
    /\b(?:gui|nhan|send|share)\b/.test(foldMediaText(turn.precedingOffer)) ? turn.precedingOffer : undefined;
  const intents = offer ? offer + '\n' + currentText : currentText;
  const requested = requestedMediaPurposes(intents);
  const inherited = !requested.length && latest && followup.test(foldMediaText(latest.content))
    ? [...turn.mediaHistory, ...current.slice(0, -1)].reverse()
        .map(line => requestedMediaPurposes(line.content)).find(purposes => purposes.length) ?? []
    : [];
  const attachmentRequested = explicitAttachment(foldMediaText(intents)) || (!!offer && requested.length > 0);
  const customer = [...turn.mediaHistory, ...current];
  let restrictText = turn.storedMediaTextOnly ?? false;
  for (const line of customer) {
    const preference = mediaPreference(line.content);
    if (preference !== undefined) restrictText = preference;
  }
  return {
    customer, latest, homogeneous, offer, currentText,
    question: [currentText, ...inherited.map(purpose => purposeName[purpose])].join('\n'),
    requested: [...requested, ...inherited], attachmentRequested, restrictText,
    resendRequested: !!latest && resend.test(foldMediaText(latest.content)),
  };
}

export function selectTurnMedia(
  candidates: MediaCandidate[], turn: Turn, blocks: MediaBlock[], triggerIds: string[], ordered?: OrderedMediaEvidence,
) {
  if (ordered) return selectOrderedCandidates(candidates, turn, blocks, triggerIds, ordered);
  const facts = mediaTurnFacts(turn);
  const lines: MediaScopeLine[] = [...facts.customer];
  if (facts.offer && turn.mediaOffer) lines.splice(lines.length - 1, 0, turn.mediaOffer);
  const scope = resolveMediaScope(lines, candidates);
  const applicable = candidates.filter(candidate => mediaInScope({
    subject: candidate.subject,
  }, { ...emptyMediaScope(), subjects: scope.scope.subjects }, emptyMediaScope()) &&
    facts.requested.includes(candidate.purpose));
  if (applicable.length && ['campus', 'term', 'variant'].some(key => {
    const field = key as 'campus' | 'term' | 'variant';
    const dimension = field === 'campus' ? 'campuses' : field === 'term' ? 'terms' : 'variants';
    return !scope.scope[dimension].length && applicable.some(candidate => candidate[field] !== null);
  })) scope.ambiguous = true;
  const allowed = new Map<string, CandidateItem>();
  const rejected = new Map<string, { reason: string; required: boolean }>();
  const defaults = emptyMediaScope();
  const authorizedHistory = new Set(turn.mediaHistory.map(line => line.id));
  for (const publication of candidates) {
    let rejectedPublication: string | undefined;
    if (!facts.homogeneous || !facts.latest) rejectedPublication = 'speaker_unresolved';
    else if (facts.restrictText) rejectedPublication = 'text_requested';
    else if (scope.ambiguous) rejectedPublication = 'scope_ambiguous';
    else if (!mediaInScope(publication, scope.scope, defaults)) rejectedPublication = 'scope_mismatch';
    else if (facts.requested.length && !facts.requested.includes(publication.purpose) &&
      !(facts.attachmentRequested && publication.purpose === 'file')) rejectedPublication = 'unrelated_purpose';
    else if (!facts.requested.length && !facts.attachmentRequested && ['schedule', 'price', 'program'].includes(publication.purpose))
      rejectedPublication = 'unrelated_purpose';
    const items = publication.items.map(asset => {
      const { ref, value } = candidateItem(publication, asset);
      const item = value.item;
      const prior = blocks.some(block => block.item.hash === item.hash &&
        !['queued', 'dispatching', 'unknown'].includes(block.status) &&
        (!turn.mediaGroup || block.triggerIds.some(id => authorizedHistory.has(id))));
      const identified = [publication.name, asset.filename].some(name => hasMediaLabel(facts.currentText, name));
      const allowResend = facts.resendRequested && (identified || (prior &&
        (facts.requested.includes(publication.purpose) || (facts.attachmentRequested && scope.scope.subjects.length === 1))));
      const normalBlocked = mediaBlocked(item, blocks, triggerIds);
      if (allowResend) item.resend = true;
      const blocked = rejectedPublication ?? (mediaBlocked(item, blocks, triggerIds) ? 'already_sent_or_pending' : undefined);
      return { ref, blocked, value: { ...value, mustResend: normalBlocked && !blocked } };
    });
    const requiredUnavailable = items.some(entry => entry.blocked && entry.value.item.requiredTogether);
    for (const entry of items) {
      const blocked = entry.blocked ?? (requiredUnavailable ? 'required_member_unavailable' : undefined);
      if (blocked) rejected.set(entry.ref, { reason: blocked, required: requiredUnavailable });
      else allowed.set(entry.ref, entry.value);
    }
  }
  return { ...scope, allowed, rejected, facts, ordered: undefined };
}

function candidateItem(publication: MediaCandidate, asset: MediaCandidate['items'][number]) {
  const role = JSON.stringify([publication.subject, publication.purpose, publication.campus, publication.term, publication.variant]
    .map(value => foldMediaText(value ?? '')));
  const item: ReplyMedia = {
    id: publication.id, assetId: asset.assetId, version: publication.revisionId,
    kind: asset.kind, name: asset.filename, purpose: publication.purpose, subject: publication.subject,
    hash: asset.originalHash, scopeKey: role,
    ...(asset.required ? { group: publication.id, requiredTogether: true } : {}),
  };
  return { ref: publication.id + ':' + asset.assetId, value: {
    item, description: asset.description || publication.description, position: asset.position, role,
    pin: { revisionId: publication.revisionId, assetId: asset.assetId, blobId: asset.blobId, contentHash: asset.contentHash },
    mustResend: false,
  } };
}

const sameAttachment = (item: ReplyMedia, prior: ReplyMedia) => item.id === prior.id && item.assetId === prior.assetId &&
  item.version === prior.version && item.hash === prior.hash;

function selectOrderedCandidates(candidates: MediaCandidate[], turn: Turn, blocks: MediaBlock[], triggerIds: string[],
  ordered: OrderedMediaEvidence) {
  const current = turn.mediaTriggers;
  const scope = resolveMediaScope(current, candidates);
  const active = current.at(-1)?.speaker;
  const scopeSources = turn.mediaHistory.filter(line => {
    const sameSpeaker = line.speaker === active || (!turn.mediaGroup && (line.speaker === 'unknown' || active === 'unknown'));
    if (!sameSpeaker) return false;
    const fields = mediaMentions(line.content, candidates, scope.vocabulary);
    return mediaDimensions.some(dimension => fields[dimension].length);
  }).slice(-4);
  const allowed = new Map<string, CandidateItem>();
  const rejected = new Map<string, { reason: string; required: boolean }>();
  for (const publication of candidates) {
    const compatible = matchesKnownScope(publication, scope.scope);
    const items = publication.items.map(asset => {
      const { ref, value } = candidateItem(publication, asset);
      const item = value.item;
      const sent = ordered.sent?.some(receipt => receipt.items.some(prior => sameAttachment(item, prior)));
      const blocked = mediaBlocked(item, blocks, triggerIds);
      const canResend = sent && !mediaBlocked({ ...item, resend: true }, blocks, triggerIds);
      if (canResend) item.resend = true;
      value.mustResend = Boolean(canResend);
      const reason = !ordered.eligible || current.length !== turn.data.triggers.length ? 'speaker_unresolved' :
        !compatible ? 'scope_mismatch' : ((blocked || sent) && !canResend) ? 'already_sent_or_pending' : undefined;
      return { ref, value, reason };
    });
    const requiredUnavailable = items.some(entry => entry.reason && entry.value.item.requiredTogether);
    for (const { ref, value, reason } of items) {
      if (reason || requiredUnavailable) rejected.set(ref, { reason: reason ?? 'required_member_unavailable', required: requiredUnavailable });
      else allowed.set(ref, value);
    }
  }
  const currentText = current.map(line => line.content).join('\n');
  const facts = { customer: current, latest: current.at(-1), homogeneous: current.length === turn.data.triggers.length,
    currentText, question: currentText, requested: [] as string[], attachmentRequested: false,
    restrictText: ordered.preference ?? false, resendRequested: false, offer: undefined };
  return { ...scope, allowed, rejected, facts, ordered: { ...ordered, candidates, turn, scopeSources } };
}

function matchesKnownScope(publication: MediaScopeEntry, scope: ReturnType<typeof emptyMediaScope>) {
  const fields = [publication.subject, publication.campus, publication.term, publication.variant];
  return mediaDimensions.every((key, index) => {
    const value = fields[index];
    return !scope[key].length || (!!value && scope[key].some(field => sameMediaLabel(value, field)));
  });
}

export function orderedGroundingQuestion(turn: Pick<Turn, 'mediaTriggers'>,
  grounding: Pick<MediaGrounding, 'requestedPurpose' | 'requestedPurposes'>) {
  const purposes = grounding.requestedPurposes ?? (grounding.requestedPurpose ? [grounding.requestedPurpose] : []);
  return [...turn.mediaTriggers.map(line => line.content), ...purposes.flatMap(purpose => purposeName[purpose] ?? [])].join('\n');
}

export function validateOrderedMediaIntent(raw: unknown, selection: MediaSelection,
  proposed: readonly MediaProposal[], proposedMediaActions?: readonly MediaActionProposal[]): MediaIntentResult {
  const { ordered, facts } = selection;
  const permitted = new Map<string, ReplyMedia>();
  const entries = ordered?.candidates.map(({ subject, aliases, campus, term, variant }) => ({ subject, aliases, campus, term, variant })) ?? [];
  const grounding = { scope: selection.scope, vocabulary: selection.vocabulary, ambiguous: selection.ambiguous, entries };
  const base = { permitted, grounding, question: facts.currentText, contextEvidence: [] as MediaMessageRef[] };
  const fail = (reason: string): MediaIntentResult => ({ ...base, ok: false, reason });
  if (raw === undefined) return proposed.length ? fail('media_intent_required') : { ...base, ok: true };
  if (!ordered?.eligible || !facts.homogeneous || !facts.latest || !raw || typeof raw !== 'object' || Array.isArray(raw))
    return fail('media_intent_source');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !['kind', 'sourceRef', 'contextRef', 'scopeRef', 'purpose', 'purposes', 'mediaKind', 'missing', 'questionRef'].includes(key)))
    return fail('media_intent_shape');
  const kind = value.kind as MediaIntentKind;
  if (!mediaIntentKinds.includes(kind)) return fail('media_intent_shape');
  const source = ordered.turn.mediaTriggers.find(line => line.ref === value.sourceRef);
  if (!source) return fail('media_intent_source');
  const wanted = value.purpose as MediaPurpose | undefined;
  const wantedKind = value.mediaKind as MediaKind | undefined;
  if ((wanted !== undefined && !mediaPurposes.includes(wanted)) || (wantedKind !== undefined && wantedKind !== 'image' && wantedKind !== 'file'))
    return fail('media_intent_shape');
  const multiple = value.purposes as MediaPurpose[] | undefined;
  if (multiple !== undefined && (!Array.isArray(multiple) || multiple.length < 2 || multiple.length > 6 ||
      new Set(multiple).size !== multiple.length || !multiple.every(purpose => mediaPurposes.includes(purpose)) ||
      wanted !== undefined || (kind !== 'request' && kind !== 'proactive'))) return fail('media_intent_shape');
  const missing = value.missing as MediaDimension[] | undefined;
  if (missing !== undefined && (!Array.isArray(missing) || missing.length > mediaDimensions.length ||
      new Set(missing).size !== missing.length || missing.some(key => !mediaDimensions.includes(key)) || kind !== 'open'))
    return fail('media_intent_shape');
  const questionRef = value.questionRef;
  if (questionRef !== undefined && (typeof questionRef !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(questionRef) ||
      (kind !== 'open' && kind !== 'offer'))) return fail('media_intent_shape');
  const pending = kind === 'continue' || (kind === 'open' && value.contextRef === 'pending') ? ordered.pending :
    kind === 'accept' ? ordered.offer : undefined;
  const sent = kind === 'discuss' || kind === 'resend' ? ordered.sent?.find(item => item.ref === value.contextRef) : undefined;
  const needsPending = kind === 'continue' || kind === 'accept' || (kind === 'open' && value.contextRef === 'pending');
  const needsSent = kind === 'discuss' || kind === 'resend';
  if ((needsPending && (!pending || (kind === 'accept' ? value.contextRef !== 'offer' : value.contextRef !== 'pending'))) ||
      (needsSent && !sent) || (!needsPending && !needsSent && value.contextRef !== undefined)) return fail('media_intent_context');
  if (pending && ((wanted !== undefined && wanted !== pending.purpose) || (wantedKind !== undefined && pending.mediaKind && wantedKind !== pending.mediaKind)))
    return fail('media_intent_context');
  const purpose = pending?.purpose ?? wanted;
  const purposes = multiple ?? (purpose ? [purpose] : []);
  const mediaKind = pending?.mediaKind ?? wantedKind;
  if ((kind === 'open' && (!purpose || !missing?.length)) || (kind === 'offer' && !purpose) ||
      (kind === 'proactive' && !purposes.length)) return fail('media_intent_shape');

  const previous = pending && { id: pending.source.id, speaker: pending.source.speaker, content: pending.source.content };
  const offered = pending && kind === 'accept' && { id: pending.question.id, speaker: 'staff', content: pending.question.content };
  const scopeSource = value.scopeRef === undefined ? undefined : ordered.scopeSources.find(line => line.ref === value.scopeRef);
  if (value.scopeRef !== undefined && (!scopeSource || pending || !['request','proactive','open','offer'].includes(kind)))
    return fail('media_intent_scope_ref');
  const lines = [...(pending?.scopeEvidence ?? []), ...(previous ? [previous] : []), ...(offered ? [offered] : []),
    ...(scopeSource ? [scopeSource] : []), ...ordered.turn.mediaTriggers];
  const scope = resolveMediaScope(lines, entries);
  const citedScope = [...(pending?.scopeEvidence ?? []), ...(previous ? [previous] : []), ...(scopeSource ? [scopeSource] : [])];
  if (citedScope.length && scopeChanged(citedScope.map(line => line.content).join('\n'), facts.currentText, entries, scope.vocabulary))
    return fail('media_scope_changed');
  if (kind === 'open' && missing?.some(dimension => scope.scope[dimension].length === 1)) return fail('media_scope_resolved');
  const contextEvidence = [
    ...(source.id !== 'simulation:m1' ? [{ id: source.id, hash: source.hash, epoch: ordered.epoch }] : []),
    ...(scopeSource ? [{ id: scopeSource.id, hash: scopeSource.hash }] : []),
    ...(pending ? [{ id: pending.source.id, hash: pending.source.hash }, { id: pending.question.id, hash: pending.question.hash }] : []),
    ...(pending?.scopeEvidence ?? []).map(({ id, hash }) => ({ id, hash })),
    ...(sent?.evidence ?? []),
    ...(ordered.preferenceEvidence ? [ordered.preferenceEvidence] : []),
  ];
  const canSend = ['request', 'continue', 'accept', 'resend', 'proactive'].includes(kind);
  const restricted = ordered.preference === true && kind !== 'request' && kind !== 'resend';
  if (proposed.length && (!canSend || restricted)) return fail('media_intent_text_only');
  if (canSend && !restricted) {
    for (const [ref, candidate] of selection.allowed) {
      const { item } = candidate;
      const publication = ordered.candidates.find(entry => entry.id === item.id && entry.revisionId === item.version);
      if (!publication || !matchesKnownScope(publication, scope.scope)) continue;
      if (kind === 'resend') {
        if (item.resend && sent?.items.some(prior => sameAttachment(item, prior))) permitted.set(ref, item);
      } else if (!candidate.mustResend && !scope.ambiguous && mediaInScope(publication, scope.scope, emptyMediaScope()) &&
        (!mediaKind || item.kind === mediaKind) &&
        (!purposes.length || purposes.includes(item.purpose as MediaPurpose) || (purposes.includes('file') && item.kind === 'file'))) {
        permitted.set(ref, item);
      }
    }
    const unavailableGroups = new Set([...selection.allowed].flatMap(([ref, { item }]) =>
      item.requiredTogether && item.group && !permitted.has(ref) ? [item.group] : []));
    for (const [ref, item] of permitted) if (item.group && unavailableGroups.has(item.group)) permitted.delete(ref);
  }
  if (proposed.some(({ id, resend }) => !permitted.has(id) || (resend === true) !== (kind === 'resend')))
    return fail('media_intent_candidate');
  if (kind === 'resend' && proposed.length && sent && !matchesOriginalAction(proposed, proposedMediaActions, sent.items))
    return fail('media_intent_resend_order');
  const roles = new Map<string, string>();
  for (const { id } of proposed) {
    const candidate = selection.allowed.get(id)!;
    const prior = roles.get(candidate.role);
    if (kind !== 'resend' && prior && prior !== candidate.item.id) return fail('media_intent_duplicate_role');
    roles.set(candidate.role, candidate.item.id);
  }
  if (kind === 'resend' && proposed.length && sent) {
    const publications = ordered.candidates.filter(publication => sent.items.some(item =>
      item.id === publication.id && item.version === publication.revisionId));
    if (!publications.length) return fail('media_intent_candidate');
    scope.scope.subjects = distinctLabels(publications.map(publication => publication.subject));
    scope.scope.campuses = distinctLabels(publications.flatMap(publication => publication.campus ?? []));
    scope.scope.terms = distinctLabels(publications.flatMap(publication => publication.term ?? []));
    scope.scope.variants = distinctLabels(publications.flatMap(publication => publication.variant ?? []));
    scope.ambiguous = false;
  }
  const scopeEvidence = [
    ...(pending?.scopeEvidence ?? []), ...(pending ? [pending.source] : []), ...(scopeSource ? [scopeSource] : []),
    ...ordered.turn.mediaTriggers.filter(line => line.id !== source.id),
  ].filter(line => mediaDimensions.some(dimension => mediaMentions(line.content, entries, scope.vocabulary)[dimension].length))
    .slice(-4).map(({ id, hash }) => ({ id, hash }));
  const state: MediaStateEvent = { kind, sourceId: source.id, sourceHash: source.hash,
    epoch: ordered.epoch, throughSeq: ordered.throughSeq,
    ...(purpose && { purpose }), ...(mediaKind && { mediaKind }), ...(missing && { missing }),
    ...((kind === 'open' || kind === 'offer') && scopeEvidence.length && { scopeEvidence }),
    ...(typeof questionRef === 'string' && { questionRef }) };
  const attachmentRequested = canSend && !restricted && kind !== 'proactive';
  const requestedPurpose = attachmentRequested ? purpose : undefined;
  const finalGrounding = { ...grounding, scope: scope.scope, ambiguous: scope.ambiguous,
    attachmentRequested, ...(requestedPurpose && { requestedPurpose }),
    ...(attachmentRequested && multiple && { requestedPurposes: multiple }) };
  return { ok: true, permitted, grounding: finalGrounding, question: orderedGroundingQuestion(ordered.turn, finalGrounding), state, contextEvidence };
}

function matchesOriginalAction(proposed: readonly MediaProposal[], actions: readonly MediaActionProposal[] | undefined,
  original: readonly ReplyMedia[]) {
  const expected = original.length > 1 ? 'album' : original[0]?.kind;
  if (proposed.length !== original.length || (actions && (actions.length !== 1 || actions[0].type !== expected)) ||
      (!actions && original.length > 1)) return false;
  const grouped = actions?.[0].items ?? proposed;
  return grouped.length === original.length && original.every((item, index) =>
    proposed[index].id === item.id + ':' + item.assetId && grouped[index].id === proposed[index].id && grouped[index].resend === true);
}

const distinctLabels = (values: string[]) => values.filter((value, index) =>
  values.findIndex(other => sameMediaLabel(value, other)) === index);

function scopeChanged(prior: string, current: string, entries: MediaScopeEntry[], vocabulary: ReturnType<typeof emptyMediaScope>) {
  const before = mediaMentions(prior, entries, vocabulary);
  const now = mediaMentions(current, entries, vocabulary);
  return now.subjects.length > 0 && before.subjects.length > 0 && !now.subjects.some(subject =>
    before.subjects.some(other => sameMediaLabel(subject, other)));
}

export function prepareMediaAnswer(raw: Record<string, unknown> | null, selection: Pick<MediaSelection, 'allowed' | 'rejected'>) {
  if (!Array.isArray(raw?.media) || raw.media.length > 6) return { raw, dropped: [] as string[] };
  const dropped: string[] = [];
  const roles = new Map<string, string>();
  const seen = new Set<string>();
  const media = raw.media.filter(proposed => {
    const ref: unknown = proposed?.id;
    if (typeof ref !== 'string' || !proposed || typeof proposed !== 'object' || Array.isArray(proposed) ||
        Object.keys(proposed).some(key => key !== 'id' && key !== 'resend') ||
        (proposed.resend !== undefined && typeof proposed.resend !== 'boolean') || seen.has(ref)) return true;
    seen.add(ref);
    const item = selection.allowed.get(ref);
    const rejected = selection.rejected.get(ref);
    if (rejected && !rejected.required) {
      dropped.push(rejected.reason);
      return false;
    }
    if (!item) return true;
    if (item.mustResend && proposed.resend !== true) {
      dropped.push('resend_required');
      return false;
    }
    const prior = roles.get(item.role);
    if (prior && prior !== item.item.id && !item.item.requiredTogether) {
      dropped.push('duplicate_role');
      return false;
    }
    roles.set(item.role, item.item.id);
    return true;
  });
  for (const publication of new Set([...selection.allowed.values()].map(({ item }) => item.id))) {
    const indices = media.map((entry, index) => selection.allowed.get(entry?.id)?.item.id === publication ? index : -1)
      .filter(index => index >= 0);
    const order = indices.map(index => media[index]).sort((a, b) =>
      selection.allowed.get(a.id)!.position - selection.allowed.get(b.id)!.position);
    for (const [index, target] of indices.entries()) media[target] = order[index];
  }
  return { raw: { ...raw, media }, dropped };
}
