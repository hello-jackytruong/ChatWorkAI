export type HistoryMediaState = 'ready' | 'pending' | 'expired' | 'retryable' | 'unavailable';
export type HistoryMediaEntry = { slot: number; state: HistoryMediaState; name: string | null; size: number | null; mime: string | null };

export function historyMediaLabel(kind: string, state: HistoryMediaState) {
  const label = kind === 'image' || kind === 'gif' ? 'Ảnh'
    : kind === 'video' ? 'Video'
    : kind === 'voice' || kind === 'audio' ? 'Tin nhắn thoại'
    : kind === 'sticker' ? 'Sticker' : 'Tệp';
  switch (state) {
    case 'expired': return label + ' đã hết hạn';
    case 'retryable': return 'Chưa tải được';
    case 'unavailable': return 'Zalo không cung cấp ' + label.toLocaleLowerCase('vi-VN');
    case 'pending': return 'Đang lưu ' + label.toLocaleLowerCase('vi-VN');
    case 'ready': return 'Mở ' + label.toLocaleLowerCase('vi-VN');
  }
}

export function historyMediaCaption(content: string | null) {
  try {
    const parsed = JSON.parse(content ?? '');
    return typeof parsed?.caption === 'string' ? parsed.caption : '';
  } catch { return ''; }
}
