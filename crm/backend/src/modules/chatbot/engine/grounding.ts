import { foldMediaText, mediaDimensions, mediaInScope, mediaMentions, sameMediaLabel,
  type MediaScopeEntry, type MediaScopeValues } from './media-scope.js';

const normalize = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd');
const course = /\b(hskk?)\s*[- ]?(\d+)\b/g;
const priceQuestion = /\b(hoc phi|bao gia|bao nhieu tien|tuition|price|pricing|hoc bong|gia .*bao nhieu|dat coc|tien coc)\b/;
const scheduleQuestion = /\b(khai giang|lich hoc|lich lop|lich mo lop|mo lop khi nao|bat dau khi nao|gio hoc|thoi gian hoc|opening date|class schedule)\b/;
const priceTypes: Record<string, RegExp> = {
  tuition: /\b(hoc phi|gia niem yet|gia khoa hoc|gia|tuition)\b/g,
  deposit: /\b(tien coc|dat coc|coc|deposit)\b/g,
  discount: /\b(giam gia|giam|uu dai|chiet khau|hoc bong|discount)\b/g,
  monthly: /\b(moi thang|hang thang)\b/g,
  other: /\b(le phi|phi (dang ky|ghi danh|tai lieu|thi)|tra gop)\b/g,
};
const scheduleTypes: Record<string, RegExp> = {
  opening: /\b(khai giang|mo lop|bat dau|starts?|opening date)\b/g,
  class: /\b(lich hoc|gio hoc|buoi hoc|class schedule)\b/g,
  deadline: /\b(han (chot|dang ky)|chot dang ky|ket thuc|be giang|deadline)\b/g,
};
const money = /(\d+(?:[.,]\d+)*(?:[ \u00a0]+\d{3}(?!\d))*)\s*(trieu|tr\b|nghin|ngan|dong|vnd|d\b|₫|%|k\b)(?:\s*(\d{3}(?!\d)|ruoi\b))?|\b(mien phi|free of charge|tuition-free)\b/g;
const bareMoney = /(?<![\d.,/:-])\d{1,3}(?:[., ]\d{3})+\b|(?<![\d.,/:-])\d{4,}(?![\d.,/:-])/g;
const calendar = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b|\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?\b|\b(?:ngay\s+)?(\d{1,2})\s+thang\s+(\d{1,2})(?:\s+(?:nam\s+)?(\d{4}))?\b/g;
const weekday = /\bthu\s*(hai|ba|tu|nam|sau|bay|[2-7])\b|\bchu nhat\b/g;
const clock = /\b(\d{1,2})(?::(\d{2})|\s*(?:h|gio)(?:\s*(\d{2}))?)(?!\d)/g;
const relativeDate = /\b(ngay (mai|kia)|mai nay|(tuan|thang|nam) (nay|sau|toi|ke tiep)|cuoi tuan)\b/g;
const negated = /\b(chua|khong|huy|hoan|vi du|gia su|du kien)\b/;

type Fact = { topic: string | null; type: string; value: string; on?: string };
type Value = { index: number; end: number; value: string; type?: string; on?: string };
type Source = { title: string; text: string; locator?: Record<string, string | number> };

const topics = (value: string) => [...value.matchAll(course)].map(hit => hit[1] + hit[2]);
const single = (values: string[]) => new Set(values).size === 1 ? values[0] : null;

function lastLabel(value: string, labels: Record<string, RegExp>) {
  let latest = -1, length = 0;
  let result: string | undefined;
  for (const [type, pattern] of Object.entries(labels)) {
    for (const hit of value.matchAll(pattern)) {
      const end = hit.index + hit[0].length;
      if (end > latest || (end === latest && hit[0].length > length)) {
        latest = end;
        length = hit[0].length;
        result = type;
      }
    }
  }
  return result;
}

function dates(value: string): Value[] {
  return [...value.matchAll(calendar)].map(hit => {
    const day = Number(hit[3] ?? hit[4] ?? hit[7]);
    const month = Number(hit[2] ?? hit[5] ?? hit[8]);
    const year = hit[1] ?? hit[6] ?? hit[9] ?? '';
    return {
      index: hit.index,
      end: hit.index + hit[0].length,
      value: day > 0 && day <= 31 && month > 0 && month <= 12
        ? `date:${month}/${day}/${year.length === 2 ? '20' + year : year}`
        : 'invalid_date',
    };
  });
}

function prices(value: string, allowBare = false): Value[] {
  const explicit = [...value.matchAll(money)].map(hit => {
    const scale = /^(trieu|tr)$/.test(hit[2]) ? 1e6 : /^(nghin|ngan|k)$/.test(hit[2]) ? 1000 : 1;
    const unit = hit[2] === '%' ? '%' : 'vnd';
    const raw = hit[1]?.replace(/\s/g, '');
    const amount = raw == null ? 0 : scale === 1 && unit === 'vnd'
      ? Number(raw.replace(/[.,]/g, ''))
      : Number(raw.replace(',', '.')) * scale;
    const remainder = scale === 1e6 && hit[3] ? hit[3] === 'ruoi' ? 500000 : Number(hit[3]) * 1e3 : 0;
    return { index: hit.index, end: hit.index + hit[0].length, value: (amount + remainder) + unit, type: unit === '%' ? 'discount' : undefined };
  });
  if (!allowBare && !priceQuestion.test(value) && !lastLabel(value, priceTypes)) return explicit;
  const dateParts = dates(value);
  const bare = [...value.matchAll(bareMoney)].filter(hit =>
    ![...explicit, ...dateParts].some(part => hit.index >= part.index && hit.index < part.end),
  );
  return [...explicit, ...bare.map(hit => ({
    index: hit.index, end: hit.index + hit[0].length, value: Number(hit[0].replace(/\D/g, '')) + 'vnd',
  }))].sort((a, b) => a.index - b.index);
}

function times(value: string): Value[] {
  const days = ['hai', 'ba', 'tu', 'nam', 'sau', 'bay'];
  const dayValues = [
    ...dates(value),
    ...[...value.matchAll(weekday)].map(hit => ({
      index: hit.index, end: hit.index + hit[0].length,
      value: 'day:' + (!hit[1] ? 8 : Number(hit[1]) || days.indexOf(hit[1]) + 2),
    })),
  ];
  const times = [...value.matchAll(clock)].map(hit => {
      const hour = Number(hit[1]), minute = Number(hit[2] ?? hit[3] ?? 0);
      const time = {
        index: hit.index, end: hit.index + hit[0].length,
        value: hour < 24 && minute < 60 ? `time:${hour}:${minute}` : 'invalid_time',
      };
      const related = dayValues.filter(day => {
        const gap = day.index < time.index ? value.slice(day.end, time.index) : value.slice(time.end, day.index);
        return gap.length <= 32 && !/[,;]|\b(va|hoac)\b/.test(gap) && !lastLabel(gap, scheduleTypes);
      }).sort((a, b) => Math.abs(a.index - time.index) - Math.abs(b.index - time.index))[0];
      return { ...time, on: related?.value };
  });
  return [
    ...dayValues, ...times,
    ...[...value.matchAll(relativeDate)].map(hit => ({ index: hit.index, end: hit.index + hit[0].length, value: 'invalid_relative' })),
  ].sort((a, b) => a.index - b.index);
}

function facts(
  text: string, initialTopic: string | null, initialType: string,
  values: (value: string) => Value[], labels: Record<string, RegExp>,
): Fact[] {
  let topic = initialTopic, type = initialType;
  const facts: Fact[] = [];
  for (const line of text.split(/\r?\n|[;!?]|\.(?=\s+[a-z])/)) {
    let previous = 0;
    const atoms = values(line);
    for (const [index, value] of atoms.entries()) {
      const before = line.slice(previous, value.index);
      const after = line.slice(value.end, atoms[index + 1]?.index);
      const mentioned = topics(before);
      if (mentioned.length) topic = single(mentioned);
      type = lastLabel(before, labels) ?? type;
      const monthly = labels === priceTypes && /^\s*(?:(?:dong|vnd)\s*)?(?:\/\s*thang\b|moi thang\b|hang thang\b)/.test(after);
      facts.push({
        topic, type: value.type ?? (monthly ? 'monthly' : type), on: value.on,
        value: mentioned.length > 1 || negated.test(before) ? 'invalid_statement' : value.value,
      });
      previous = value.end;
    }
    const tail = line.slice(previous);
    const mentioned = topics(tail);
    if (mentioned.length) topic = single(mentioned);
    type = lastLabel(tail, labels) ?? type;
  }
  return facts;
}

function supported(claims: Fact[], evidence: Fact[], requestedTopics: string[]) {
  const matchingValue = (claim: string, source: string) => source === claim ||
    (claim.startsWith('date:') && claim.endsWith('/') && source.startsWith(claim));
  return claims.length > 0 && claims.every(claim =>
    !claim.value.startsWith('invalid_') &&
    // A single price/date without a named course is ambiguous for multi-course questions.
    (!!claim.topic || !requestedTopics.length) &&
    (!claim.topic || !requestedTopics.length || requestedTopics.includes(claim.topic)) &&
    evidence.some(source => source.topic === claim.topic && source.type === claim.type &&
      matchingValue(claim.value, source.value) && (!claim.on || !!source.on && matchingValue(claim.on, source.on))),
  );
}
export function groundedPrice(question: string, reply: string, hits: Source[]) {
  const q = normalize(question), answer = normalize(reply);
  const requested = topics(q);
  const claims = facts(answer, single(requested), lastLabel(q, priceTypes) ?? 'tuition',
    line => prices(line, /\bbao nhieu\b/.test(q) || priceQuestion.test(q)), priceTypes);
  if (!claims.length && !priceQuestion.test(q)) return true;
  const evidence = hits.flatMap(hit => {
    const title = normalize([hit.title, hit.locator?.heading].filter(Boolean).join(' '));
    return facts(normalize(hit.text), single(topics(title)), lastLabel(title, priceTypes) ?? 'tuition', prices, priceTypes);
  });
  return supported(claims, evidence, requested);
}

export function groundedSchedule(question: string, reply: string, hits: Source[], checkUnsolicited = false) {
  const q = normalize(question), answer = normalize(reply);
  const implicitSchedule = /\b(khi nao|hom nao|ngay nao|luc nao|may gio)\b/.test(q) && times(answer).length > 0;
  if (!scheduleQuestion.test(q) && !scheduleQuestion.test(answer) && !implicitSchedule && !(checkUnsolicited && times(answer).length)) return true;
  const requested = topics(q);
  const claims = facts(answer, single(requested), lastLabel(q, scheduleTypes) ?? 'class', times, scheduleTypes);
  if (!claims.length && !scheduleQuestion.test(q)) return true;
  const evidence = hits.flatMap(hit => {
    const title = normalize([hit.title, hit.locator?.heading].filter(Boolean).join(' '));
    return facts(normalize(hit.text), single(topics(title)), lastLabel(title, scheduleTypes) ?? 'class', times, scheduleTypes);
  });
  return supported(claims, evidence, requested);
}

export function groundedReply(question: string, answer: string, sources: Source[], contextual = false) {
  return groundedPrice(question, answer, sources) && groundedSchedule(question, answer, sources, contextual);
}

export function groundedContextualReply(
  question: string, answer: string, sources: Source[], reason: string | null, precedingOffer?: string,
  media?: MediaGrounding,
) {
  if (media) return groundedMediaReply(
    reason === 'accepted_offer' && precedingOffer ? precedingOffer + '\n' + question : question,
    answer, sources, media,
  );
  if (reason !== 'accepted_offer' || !precedingOffer) return groundedReply(question, answer, sources, true);
  const offer = normalize(precedingOffer);
  if (!single(topics(offer)) || topics(normalize(question)).length)
    return groundedReply(question, answer, sources, true);

  const proposed = normalize(answer);
  const combined = precedingOffer + '\n' + question;
  const priceContext = (priceQuestion.test(offer) || lastLabel(offer, priceTypes)) && prices(proposed, true).length
    ? combined : question;
  const scheduleContext = (scheduleQuestion.test(offer) || /\blich\b/.test(offer)) && times(proposed).length
    ? combined : question;
  return groundedPrice(priceContext, answer, sources) && groundedSchedule(scheduleContext, answer, sources, true);
}

type GroundingMedia = MediaScopeEntry & { purpose: string; kind?: 'image' | 'file' };
export type MediaGrounding = {
  scope: MediaScopeValues;
  vocabulary?: MediaScopeValues;
  entries?: MediaScopeEntry[];
  media: GroundingMedia[];
  ambiguous?: boolean;
  attachmentRequested?: boolean;
  requestedPurpose?: string;
  requestedPurposes?: string[];
};

export function requestedMediaPurposes(question: string) {
  const text = foldMediaText(question);
  return [
    ...(priceQuestion.test(text) ? ['price'] : []),
    ...(scheduleQuestion.test(text) || /\b(lich|thoi khoa bieu|timetable)\b/.test(text) ? ['schedule'] : []),
    ...(/\b(chuong trinh|giao trinh|curriculum|syllabus|noi dung (?:hoc|khoa|chuong trinh))\b/.test(text) ? ['program'] : []),
    ...(/\b(danh gia|phan hoi|feedback|review|testimonial)\b/.test(text) ? ['review'] : []),
    ...(/\b(tai lieu|tep|file|pdf|download|tai ve)\b/.test(text) ? ['file'] : []),
    ...(/\b(san pham|mau|phien ban|product|sku|variant)\b/.test(text) ? ['product'] : []),
  ];
}

function groundedMediaReply(question: string, answer: string, sources: Source[], options: MediaGrounding) {
  const { scope, media, vocabulary = scope, entries = [] } = options;
  const purposes = requestedMediaPurposes(question);
  const q = normalize(question), output = normalize(answer);
  const priceClaims = prices(output, purposes.includes('price'));
  const scheduleClaims = times(output);
  const missingScope = options.ambiguous === true;
  if (missingScope && (media.length || priceClaims.length || scheduleClaims.length)) return false;
  if (answer.trim().endsWith('?') && !media.length && !priceClaims.length && !scheduleClaims.length &&
      /\b(cho em hoi|cho minh hoi|xac nhan|co so nao|chi nhanh nao|khoa nao|ky nao|dot nao|mau nao|phien ban nao|ban nao|which)\b/.test(foldMediaText(answer)))
    return true;
  const proposed = mediaMentions(answer, entries, vocabulary);
  if (mediaDimensions.some(key => scope[key].length && proposed[key].some(value =>
    scope[key].every(required => !sameMediaLabel(required, value))))) return false;
  if (media.some(item => !mediaInScope(item, scope, vocabulary))) return false;

  const matchesPurpose = (item: GroundingMedia, purpose: string) =>
    item.purpose === purpose || (purpose === 'file' && item.kind === 'file');
  const covers = (purpose: string) => media.some(item => matchesPurpose(item, purpose)) &&
    mediaDimensions.every(key => scope[key].every(value =>
      media.some(item => {
        if (!matchesPurpose(item, purpose)) return false;
        const mentioned = mediaMentions([item.subject, item.campus, item.term, item.variant].filter(Boolean).join(' '), entries, vocabulary);
        return mentioned[key].some(field => sameMediaLabel(field, value));
      }),
    ));
  if (!answer.trim()) return media.length > 0 &&
    (options.attachmentRequested === true || purposes.length > 0) && purposes.every(covers);
  if (!priceClaims.length && purposes.includes('price') && !covers('price')) return false;
  if (!scheduleClaims.length && purposes.includes('schedule') && !covers('schedule')) return false;
  if (!priceClaims.length && !scheduleClaims.length) return true;

  // Bind each claim to the campus, term and variant named in its clause. A comparison
  // must name the particular endpoint alongside each fact.
  const sourceScope = sources.map(source => ({ source, fields: mediaMentions(
    [source.title, source.locator?.heading, source.text].filter(Boolean).join(' '), entries, vocabulary,
  ) }));
  const chunks = answer.split(/\r?\n|[;!?]|\.(?=\s+[\p{L}])/u);
  return chunks.every(chunk => {
    const part = normalize(chunk);
    const price = prices(part, purposes.includes('price'));
    const schedule = times(part);
    if (!price.length && !schedule.length) return true;
    const named = mediaMentions(chunk, entries, vocabulary);
    const required = Object.fromEntries(mediaDimensions.map(key => [key, named[key].length ? named[key] : scope[key]])) as MediaScopeValues;
    if (mediaDimensions.some(key => required[key].length > 1)) return false;
    const evidence = sourceScope.filter(({ fields }) => mediaDimensions.every(key =>
      !required[key].length || (fields[key].length === 1 && sameMediaLabel(required[key][0], fields[key][0])),
    )).map(({ source }) => source);
    const topic = required.subjects.join(' ');
    const priceContext = lastLabel(q, priceTypes) === 'deposit' ? 'tiền cọc' :
      lastLabel(q, priceTypes) === 'discount' ? 'học bổng' : 'học phí';
    const scheduleContext = lastLabel(q, scheduleTypes) === 'opening' ? 'khai giảng' : 'lịch học';
    return (!price.length || groundedPrice(priceContext + ' ' + topic, chunk, evidence)) &&
      (!schedule.length || groundedSchedule(scheduleContext + ' ' + topic, chunk, evidence, true));
  });
}
