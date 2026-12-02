import { Prisma } from '@prisma/client';

// These models inherit ownership through their relations instead of an orgId field.
const inherited = [
  'RefreshToken', 'ZaloAccountAccess', 'Message', 'TelegramTopicMap', 'FriendTag',
  'ContactTag', 'UserPreference', 'NoteReaction', 'SyncLog', 'MessageReaction',
  'AccountFolderMember', 'SequenceStep', 'CustomerListEntry', 'CareSessionEvent',
  'DepartmentMember', 'UserPrivacySession', 'PrivacyOtpToken', 'FriendRequestOutbox',
  'CustomerListSaleAssignment', 'MediaAlbumItem',
];

export const ORG_SCOPED_MODELS: ReadonlySet<string> = new Set([
  ...Prisma.dmmf.datamodel.models
    .filter(model => model.fields.some(field => field.name === 'orgId'))
    .map(model => model.name),
  ...inherited,
]);
