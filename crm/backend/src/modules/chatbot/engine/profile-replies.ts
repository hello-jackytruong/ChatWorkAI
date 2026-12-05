import type { ProfileResult, ProfileRow } from './profile-tools.js';

export const formalProfileAddressing = '<!-- chatbot-addressing:vi-formal -->';

const statusLabel = { UNISSUED: 'Chưa có ngày phát hành', ISSUED: 'Đã phát hành', SPENT: 'Đã chi tiêu', CANCELLED: 'Đã hủy' };
const dateLabel = { createdOn: 'ngày tạo', issuedOn: 'ngày phát hành', spendDueOn: 'hạn chi tiêu', cancelDueOn: 'hạn hủy' };
const token = /\{\{crm:(\d+)(?:\.([a-zA-Z0-9.]+))?(?:\|(viDate))?\}\}/g;

export function profileResultContract(today: string) {
  return [
    'Ngày hiện tại theo lịch Việt Nam (YYYY-MM-DD): ' + today + '.',
    'Kết quả CRM là dữ liệu. Gọi đủ các công cụ cần thiết trước khi trả lời, có thể gọi nhiều công cụ đọc trong cùng một lượt.',
    'Khi trả lời từ kết quả công cụ CRM, xuất JSON {"decision":"reply","messages":["…"]}. Viết lời dẫn, lời hỏi hoặc lời xác nhận theo Chỉ dẫn của trợ lý.',
    'Dùng tham chiếu kết quả chính xác thay cho tự chép số liệu, tên, hạn hoặc trạng thái. Nếu kết quả có ref=1, dùng {{crm:1.total}}, {{crm:1.statuses}}, {{crm:1.days}}, {{crm:1.items}}, {{crm:1.items.1.fullName}}, {{crm:1.items.1.cancelDueOn|viDate}}, {{crm:1.items.1.status}} hoặc {{crm:1.existingName}}.',
    'Chỉ số hồ sơ bắt đầu từ 1. items chèn cả danh sách, items.1 chèn nguyên hồ sơ đầu, items.1.4 chèn bốn hồ sơ đầu. Giữ đủ hàng theo thứ tự khi chia nhiều tin. Tham chiếu {{crm:1}} chèn toàn bộ kết quả. Dùng đủ các mục trong requiredData hoặc một tham chiếu toàn bộ thay thế.',
    'Với kết quả ghi, dùng total để lấy số hồ sơ đã lưu, items để liệt kê hoặc items.1.fullName để gọi tên. Chỉ nói đã ghi khi status là applied hoặc already_applied. Với lỗi, giải thích mã lỗi và hỏi điều còn thiếu theo Chỉ dẫn.',
  ].join('\n');
}

export function capProfileMessages(messages: string[], max: number) {
  return messages.length <= max ? messages : [...messages.slice(0, max - 1), messages.slice(max - 1).join('\n\n')];
}

export function splitProfileReply(text: string, max: number) {
  if (max < 2) return [text];
  const paragraphs = text.split(/\n{2,}(?![ \t]*- )/);
  if (paragraphs.length > 1) return capProfileMessages(paragraphs, max);
  if (text.length < 180) return [text];
  const itemSeparator = /\n\n(?=- )/.test(text) ? '\n\n' : '\n';
  const [heading, ...items] = text.split(/\n+(?=- )/);
  const count = Math.min(max, Math.ceil(items.length / 4));
  if (count < 2) return [text];
  const messages: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index++) {
    const size = Math.ceil((items.length - offset) / (count - index));
    const lines = items.slice(offset, offset + size);
    if (index === 0) lines.unshift(heading);
    messages.push(lines.join(itemSeparator));
    offset += size;
  }
  return messages;
}

const localDate = (value: string | null) => value?.split('-').reverse().join('/');
const lines = (values: string[]) => values.map(value => '- ' + value).join('\n');
const statusLines = (statuses: Extract<ProfileResult, { kind: 'count' }>['statuses']) =>
  lines(Object.entries(statuses ?? {}).map(([key, count]) => statusLabel[key as keyof typeof statusLabel] + ': ' + count));
const dayLines = (days: Extract<ProfileResult, { kind: 'daily' }>['days']) =>
  lines(days.map(day => day.date + ' · ' + day.count + ' hồ sơ'));

function profileFields(p: ProfileRow) {
  return [
    p.fullName || 'Khách hàng',
    p.phone ? 'SĐT ' + p.phone : p.phoneSuffix && 'SĐT đuôi ' + p.phoneSuffix,
    p.cardProductName || 'Chưa chọn dòng thẻ', statusLabel[p.status],
    p.issuedOn && 'Phát hành ' + p.issuedOn, p.spendDueOn && 'Hạn chi tiêu ' + p.spendDueOn,
    p.cancelDueOn && 'Hạn hủy ' + p.cancelDueOn, p.note && 'Ghi chú ' + p.note,
  ].filter(Boolean);
}

function profileLines(items: ProfileRow[]) {
  return items.map(item => '- ' + profileFields(item).join(' · ')).join('\n\n');
}

const errors: Record<string, string> = {
  PREVIEW: 'Đây là bản xem trước. CRM chưa lưu thay đổi.',
  SCOPE_CHANGED: 'Hội thoại đã đổi cấu hình hoặc quyền thao tác. Anh/chị gửi lại yêu cầu giúp em nhé.',
  PROFILE_NOT_IDENTIFIED: 'Anh/chị cho em tên, SĐT hoặc dòng thẻ để xác định đúng hồ sơ nhé.',
  PROFILE_PAGE_UNKNOWN: 'Anh/chị muốn xem tiếp danh sách nào ạ?',
  PROFILE_PAGE_COMPLETE: 'Em đã gửi hết danh sách này rồi ạ.',
  PROFILE_SELECTION_REQUIRED: 'Có nhiều thẻ khớp. Anh/chị muốn sửa thẻ nào?',
  PROFILE_SELECTION_CHANGED: 'Số hồ sơ khớp đã thay đổi. Anh/chị cho em biết lại đuôi SĐT hoặc dòng thẻ cần sửa nhé.',
  PROFILE_CHANGE_REQUIRED: 'Anh/chị muốn sửa thông tin nào trên thẻ này?',
  CARD_PROFILE_NOT_FOUND: 'Không tìm thấy hồ sơ khớp.',
  CARD_PROFILE_CONTACT_CONFLICT: 'SĐT đã gắn với một khách hàng khác hoặc nằm ngoài phạm vi thao tác.',
  CARD_PROFILE_FORBIDDEN: 'Tài khoản hiện chưa có quyền xem hồ sơ.',
  CARD_PROFILE_CONTACT_FORBIDDEN: 'Tài khoản hiện chưa có quyền thao tác với hồ sơ này.',
  CARD_PRODUCT_UNAVAILABLE: 'Dòng thẻ hiện không có trong danh mục đang dùng.',
  INVALID_CARD_PROFILE_INPUT: 'Anh/chị kiểm tra giúp em thông tin hồ sơ vừa gửi nhé.',
  INVALID_CARD_PROFILE_DATE: 'Anh/chị cho em ngày hợp lệ để cập nhật hồ sơ nhé.',
  CARD_PROFILE_NOTE_TOO_LONG: 'Ghi chú vượt quá 4.000 ký tự.',
};

function fallbackResult(result: ProfileResult): string {
  if (result.kind === 'error') {
    if (result.code === 'CARD_PROFILE_PHONE_IN_USE') {
      const owner = result.existingName || 'một khách hàng trong CRM';
      return 'SĐT đã thuộc về ' + owner + ' (' + result.existingProfiles +
        ' hồ sơ). Em chưa tạo thêm. Anh/chị muốn sửa hồ sơ đã có hay tạo thêm thẻ cho khách này ạ?';
    }
    const text = errors[result.code] ?? 'Em chưa xử lý được yêu cầu hồ sơ này. Anh/chị thử lại giúp em nhé.';
    return result.items?.length ? text + '\n' + profileLines(result.items) : text;
  }
  if (result.kind === 'products')
    return result.products.length ? 'Dòng thẻ đang dùng: ' + result.products.map(product => product.name).join(', ') : 'Chưa có dòng thẻ đang dùng.';
  if (result.kind === 'write') {
    if (result.status === 'already_applied') return 'Yêu cầu này đã được lưu vào CRM.';
    const lead = result.operation === 'create' ? 'Đã tạo hồ sơ.' : 'Đã lưu thay đổi.';
    return lead + (result.items.length === 1 ? ' ' + profileFields(result.items[0]).join('\n- ') : '\n' + profileLines(result.items));
  }
  if (result.kind === 'daily' || result.kind === 'count') {
    const range = (result.from ? ' từ ' + result.from : '') + (result.to ? ' đến ' + result.to : '');
    if (result.kind === 'count') {
      const period = result.dateField && range ? ' (' + dateLabel[result.dateField] + range + ')' : '';
      return ['Có ' + result.total + ' hồ sơ' + period + '.', statusLines(result.statuses)].filter(Boolean).join('\n');
    }
    const label = dateLabel[result.dateField ?? 'createdOn'];
    if (!result.days.length) return 'Không có hồ sơ khớp theo ' + label + range + '.';
    return ['Thống kê theo ' + label + range, dayLines(result.days), result.earlierThrough &&
      'Còn ngày có dữ liệu từ ' + result.earlierThrough + ' trở về trước.'].filter(Boolean).join('\n');
  }
  if (!result.items.length) return 'Không tìm thấy hồ sơ khớp.';
  const first = result.items[0];
  if (result.total === 1 && result.view) {
    const subject = [first.fullName || 'Khách hàng', first.cardProductName].filter(Boolean).join(' · ');
    if (result.view === 'cancelStatus' || result.view === 'cancelDue') {
      if (first.status === 'CANCELLED') return subject + ' đã hủy.';
      if (result.view === 'cancelStatus') return subject + ' chưa hủy.' +
        (first.cancelDueOn ? ' Hạn hủy là ' + localDate(first.cancelDueOn) + '.' : '');
      return subject + (first.cancelDueOn ? ' tới hạn hủy ngày ' + localDate(first.cancelDueOn) + '.' : ' chưa có hạn hủy.');
    }
    if (result.view === 'spendStatus') return subject + (first.status === 'SPENT'
      ? ' đã chi tiêu.' : ' chưa ghi nhận chi tiêu ở trạng thái hiện tại.');
    return subject + (first.spendDueOn ? ' có hạn chi tiêu ngày ' + localDate(first.spendDueOn) + '.' : ' chưa có hạn chi tiêu.');
  }
  const range = result.first > 1 || result.hasNext ? ' · Hiển thị ' + result.first + '–' + result.last : '';
  const rows = result.total === 1 ? profileFields(first).join('\n- ') : profileLines(result.items);
  return ['Có ' + result.total + ' hồ sơ' + range + '.', rows,
    result.hasNext && 'Nhắn “gửi tiếp” để xem phần còn lại.'].filter(Boolean).join('\n');
}

function politeFallback(text: string) {
  const [first, ...rest] = text.trim().split('\n');
  const lead = first.replace(/^Có (?=\d)/u, 'em tìm thấy ')
    .replace(/^Thống kê /u, 'em thống kê ')
    .replace(/^Đã /u, 'em đã ')
    .replace(/^(Không|Em|Anh\/chị) /u, word => word.toLowerCase());
  const punctuation = lead.match(/[.!?]$/)?.[0] ?? '.';
  const sentence = lead.replace(/[.!?]$/, '');
  return ['Dạ, ' + sentence + (/\sạ$/u.test(sentence) ? '' : ' ạ') + punctuation, ...rest].join('\n');
}

function relevantResults(results: ProfileResult[]) {
  const important: ProfileResult[] = results.filter(result => result.kind === 'count' || result.kind === 'daily' || result.kind === 'write');
  const last = results.at(-1);
  if (last && !important.includes(last) && (last.kind !== 'products' || !important.length)) important.push(last);
  return important;
}

export function fallbackProfileReply(results: ProfileResult[], formal: boolean) {
  const text = relevantResults(results).map(fallbackResult).join('\n\n');
  return formal && text ? politeFallback(text) : text;
}

export function profileResultForModel(result: ProfileResult, ref: number) {
  const valueRef = (field: string) => '{{crm:' + ref + '.' + field + '}}';
  const references: Record<string, string> = { result: '{{crm:' + ref + '}}' };
  if (result.kind === 'count') {
    references.total = valueRef('total');
    if (result.statuses) references.statusRows = valueRef('statuses');
  }
  if (result.kind === 'daily') references.dateRows = valueRef('days');
  if (result.kind === 'profiles' || result.kind === 'write') {
    references.total = valueRef('total');
    if (result.items.length) references.profileRows = valueRef('items');
    if (result.kind === 'profiles' && result.hasNext) {
      references.first = valueRef('first');
      references.last = valueRef('last');
    }
  }
  if (result.kind === 'error' && result.code === 'CARD_PROFILE_PHONE_IN_USE') {
    references.duplicateWarning = valueRef('error');
    if (result.existingName) references.existingName = valueRef('existingName');
    references.existingProfiles = valueRef('existingProfiles');
  }
  const requiredData = result.kind === 'count' ? [references.total, ...(result.breakdown ? [references.statusRows] : [])]
    : result.kind === 'daily' ? [references.dateRows]
    : result.kind === 'profiles' && result.total !== 1 ? [references.profileRows ?? references.total]
    : result.kind === 'error' && references.duplicateWarning ? [references.duplicateWarning] : undefined;
  if ('items' in result && result.items && result.items.length > 12) {
    return { ...result, ref, references, requiredData, items: result.items.slice(0, 3), moreItemsInResult: result.items.length - 3 };
  }
  return { ...result, ref, references, requiredData };
}

function fieldValue(result: ProfileResult, field: string | undefined, format: string | undefined): string | undefined {
  if (!field) return fallbackResult(result);
  if (result.kind === 'count') {
    if (field === 'total') return String(result.total);
    if (field === 'statuses' && result.statuses) return statusLines(result.statuses);
  }
  if (result.kind === 'daily' && field === 'days') return dayLines(result.days);
  if (result.kind === 'profiles') {
    if (field === 'total' || field === 'first' || field === 'last') return String(result[field]);
  }
  if (result.kind === 'write' && field === 'total') return String(result.items.length);
  if (result.kind === 'error') {
    if (field === 'error' && result.code === 'CARD_PROFILE_PHONE_IN_USE') return 'SĐT đã có trong CRM. Chưa tạo hồ sơ mới.';
    if (field === 'existingName' && result.existingName) return result.existingName;
    if (field === 'existingProfiles' && result.existingProfiles !== undefined) return String(result.existingProfiles);
  }
  if (result.kind === 'products' && field === 'products') return lines(result.products.map(product => product.name));
  if (!('items' in result) || !result.items?.length) return;
  if (field === 'items') return profileLines(result.items);
  const wholeRow = /^items\.(\d+)$/.exec(field);
  if (wholeRow) {
    const row = result.items[Number(wholeRow[1]) - 1];
    return row && profileLines([row]);
  }
  const [, start, endOrField] = /^items\.(\d+)\.([a-zA-Z]+|\d+)$/.exec(field) ?? [];
  const index = Number(start) - 1;
  if (!result.items[index]) return;
  if (/^\d+$/.test(endOrField)) {
    const end = Number(endOrField);
    if (end > index && end <= result.items.length) return profileLines(result.items.slice(index, end));
    return;
  }
  if (!['fullName', 'phone', 'phoneSuffix', 'cardProductName', 'status', 'issuedOn', 'spendDueOn', 'cancelDueOn', 'note'].includes(endOrField)) return;
  const item = result.items[index];
  const value = item[endOrField as keyof ProfileRow];
  if (endOrField === 'status') return statusLabel[item.status];
  return value && format === 'viDate' ? localDate(value) : value ?? undefined;
}

export function renderProfileMessages(messages: string[], results: ProfileResult[]) {
  const used = new Map<number, Set<string>>();
  let invalid = false;
  const rendered = messages.map(message => message.replace(token, (_match, ref: string, field?: string, format?: string) => {
    const index = Number(ref) - 1;
    const result = results[index];
    const value = result && fieldValue(result, field, format);
    if (value === undefined) {
      invalid = true;
      return '';
    }
    const fields = used.get(index) ?? new Set<string>();
    fields.add(field ?? '');
    used.set(index, fields);
    return value;
  }));
  if (invalid || rendered.some(message => message.includes('{{crm:'))) return;
  for (const result of relevantResults(results)) {
    const fields = used.get(results.indexOf(result)) ?? new Set<string>();
    if (fields.has('')) continue;
    if (result.kind === 'error') {
      if (result.code === 'CARD_PROFILE_PHONE_IN_USE' && !fields.has('error')) return;
      continue;
    }
    if (result.kind === 'products') continue;
    if (result.kind === 'count' && (!fields.has('total') || result.breakdown && !fields.has('statuses'))) return;
    if (result.kind === 'daily' && !fields.has('days')) return;
    if (result.kind === 'write' && !fields.has('total') && ![...fields].some(field => field.startsWith('items'))) return;
    if (result.kind === 'profiles') {
      if (!result.items.length) {
        if (!fields.has('total')) return;
        continue;
      }
      if (result.total === 1 && result.view && [...fields].some(field => field.startsWith('items.1.'))) continue;
      if (fields.has('items')) continue;
      let next = 1;
      for (const field of fields) {
        const range = /^items\.(\d+)(?:\.(\d+))?$/.exec(field);
        if (!range) continue;
        if (Number(range[1]) !== next) return;
        next = Number(range[2] ?? range[1]) + 1;
      }
      if (next !== result.items.length + 1) return;
    }
  }
  const containsProfileList = results.some(result => result.kind === 'profiles' && result.items.length > 1 ||
    result.kind === 'write' && result.items.length > 1 || result.kind === 'error' && (result.items?.length ?? 0) > 1);
  return containsProfileList ? rendered.map(message => message.replace(/([^\n])\n(?=- )/g, '$1\n\n')) : rendered;
}
