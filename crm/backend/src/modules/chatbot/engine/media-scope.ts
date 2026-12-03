export const foldMediaText = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim();

export const mediaDimensions = ['subjects', 'campuses', 'terms', 'variants'] as const;
type Dimension = typeof mediaDimensions[number];
export type MediaScopeValues = Record<Dimension, string[]>;
export type MediaScopeEntry = {
  subject: string;
  aliases?: string[];
  campus?: string | null;
  term?: string | null;
  variant?: string | null;
};
export type MediaScopeLine = { id: string; speaker: string; content: string };
type Confirmation = { id: string; speaker: string; values: string[] };

const subjectCode = /\b(hskk?)\s*(\d+)\b/g;
const termCode = /\b(?:hoc ky|ky|dot|term)\s*(\d+[a-z]?)\b/g;
const referential = /\b(?:ben kia|cho kia|co so kia|chi nhanh kia|loai kia|ban kia|cai kia|mau kia|the other(?: one)?)\b/;
const comparative = /\b(?:so sanh|khac nhau|ca hai|hai ben|versus|vs|compare)\b/;
export const emptyMediaScope = (): MediaScopeValues => ({ subjects: [], campuses: [], terms: [], variants: [] });

const label = (value: string) => foldMediaText(value).replace(subjectCode, '$1$2');
export const hasMediaLabel = (text: string, value: string) => {
  const needle = label(value);
  return !!needle && (' ' + label(text) + ' ').includes(' ' + needle + ' ');
};
const unique = (values: string[]) => [...new Map(values.map(value => [label(value), value])).values()];
export const sameMediaLabel = (a: string, b: string) => label(a) === label(b);
const fromEntry = (entry: MediaScopeEntry): Record<Dimension, string | null | undefined> => ({
  subjects: entry.subject, campuses: entry.campus, terms: entry.term, variants: entry.variant,
});

export function mediaVocabulary(entries: MediaScopeEntry[]): MediaScopeValues {
  const values = emptyMediaScope();
  for (const entry of entries) {
    const fields = fromEntry(entry);
    for (const key of mediaDimensions) if (fields[key]) values[key].push(fields[key]);
  }
  for (const key of mediaDimensions) values[key] = unique(values[key]);
  return values;
}

export function mediaMentions(text: string, entries: MediaScopeEntry[], known: MediaScopeValues): MediaScopeValues {
  const subjects = entries.filter(entry => [entry.subject, ...(entry.aliases ?? [])].some(alias => hasMediaLabel(text, alias)))
    .map(entry => entry.subject);
  const normalized = foldMediaText(text);
  for (const [_, prefix, number] of normalized.matchAll(subjectCode)) {
    if (!subjects.some(subject => hasMediaLabel(subject, prefix + number))) subjects.push(prefix + number);
  }
  for (const subject of known.subjects) if (hasMediaLabel(text, subject)) subjects.push(subject);
  const terms = known.terms.filter(value => hasMediaLabel(text, value));
  for (const [_, number] of normalized.matchAll(termCode)) {
    if (!terms.some(term => [...foldMediaText(term).matchAll(termCode)].some(hit => hit[1] === number))) {
      terms.push('kỳ ' + number);
    }
  }
  return {
    subjects: unique(subjects),
    campuses: known.campuses.filter(value => hasMediaLabel(text, value)),
    terms: unique(terms),
    variants: known.variants.filter(value => hasMediaLabel(text, value)),
  };
}

export function resolveMediaScope(lines: MediaScopeLine[], entries: MediaScopeEntry[]) {
  const vocabulary = mediaVocabulary(entries);
  const scope = emptyMediaScope();
  const evidence: Partial<Record<Dimension, Confirmation>> = {};
  let ambiguous = false;
  for (const line of lines) {
    const mentioned = mediaMentions(line.content, entries, vocabulary);
    const text = foldMediaText(line.content);
    // A new subject invalidates the campus, term and variant inherited from the former topic.
    if (mentioned.subjects.length && scope.subjects.length && mentioned.subjects.every(value =>
      !scope.subjects.some(prior => sameMediaLabel(value, prior)))) {
      for (const key of mediaDimensions.slice(1)) {
        scope[key] = [];
        delete evidence[key];
      }
      ambiguous = false;
    } else if (mentioned.campuses.length && scope.campuses.length && mentioned.campuses.every(value =>
      !scope.campuses.some(prior => sameMediaLabel(value, prior)))) {
      scope.terms = [];
      delete evidence.terms;
    }
    for (const key of mediaDimensions) {
      if (!mentioned[key].length) continue;
      scope[key] = mentioned[key];
      evidence[key] = { id: line.id, speaker: line.speaker, values: mentioned[key] };
    }
    if (mediaDimensions.some(key => mentioned[key].length)) ambiguous = false;
    if (referential.test(text) || (/\b(?:co so|chi nhanh|campus)\b/.test(text) && !mentioned.campuses.length)) ambiguous = true;
    if (mediaDimensions.some(key => mentioned[key].length > 1) &&
        !comparative.test(text) && !/\bva\b/.test(text)) ambiguous = true;
  }
  return { scope, evidence, vocabulary, ambiguous };
}

/** Match a published attachment to confirmed scope. A dimension can default only if
 * the applicable catalog has one value and the publication also carries that value. */
export function mediaInScope(
  entry: MediaScopeEntry, scope: MediaScopeValues, defaults: MediaScopeValues,
) {
  const fields = fromEntry(entry);
  return mediaDimensions.every(key => {
    const value = fields[key];
    const allowed = scope[key].length ? scope[key] : defaults[key].length === 1 ? defaults[key] : [];
    return value ? allowed.some(option => sameMediaLabel(option, value)) : !scope[key].length;
  });
}
