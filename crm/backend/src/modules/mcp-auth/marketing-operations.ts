const base = '/customer-lists';
const list = base + '/:id';
const entries = list + '/entries';
const entry = entries + '/:id';

export const marketingOperations = {
  'crm:read': {
    GET: [base, list, entries, entry],
    POST: [base + '/dry-run'],
  },
  'crm:write': {
    POST: [base, list + '/archive', list + '/unarchive', list + '/rescan-zalo', entries, entries + '/bulk', entry + '/find-zalo'],
    PATCH: [list, entry],
    DELETE: [list, entry],
  },
} as const;
