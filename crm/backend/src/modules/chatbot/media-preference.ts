const textOnly = /\b(?:chi (?:muon |can )?(?:nhan |nhan tin |gui |tra loi )?(?:bang )?(?:chu|van ban|text)|(?:khong (?:can |muon )?|dung )(?:gui |nhan )?(?:anh|hinh|file|tep)|text only)\b/;
const attachment = /\b(?:anh|hinh anh|hinh|tep|file|pdf|album|picture|photo|attachment)\b/;
const request = /\b(?:xin|gui|muon|cho (?:em|minh|toi) xem|can|please|show|send)\b/;

export function explicitAttachment(text: string) {
  return request.test(text) && attachment.test(text);
}

export function mediaPreference(text: string): boolean | undefined {
  const value = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  if (textOnly.test(value)) return true;
  if (explicitAttachment(value)) return false;
}
