import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

const styles = `
:root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif;--bg:#f1f5fb;--panel:#fff;--text:#172a42;--muted:#475971;--border:#ccd7e5;--primary:#1358c4;--primary-text:#fff;--accent:#e9f2ff;--error:#a62828}
@media(prefers-color-scheme:dark){:root{--bg:#101827;--panel:#172337;--text:#eef4fc;--muted:#b7c6da;--border:#455970;--primary:#9ac2ff;--primary-text:#14243d;--accent:#223b60;--error:#ffb4b4}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center;padding:24px;background:var(--bg);color:var(--text)}
main{width:min(100%,28rem);padding:clamp(24px,6vw,40px);border:1px solid var(--border);border-radius:20px;background:var(--panel);box-shadow:0 12px 36px #10234518}
.brand{display:inline-block;margin-bottom:1.5rem;padding:.3rem .65rem;border-radius:8px;background:var(--accent);font-weight:750}
h1{margin:0 0 .6rem;font-size:clamp(1.45rem,5vw,1.85rem);line-height:1.22;overflow-wrap:anywhere}p{margin:0 0 1rem;color:var(--muted)}
form{margin-top:1.5rem}label{display:grid;gap:.35rem;margin-bottom:1rem;font-weight:600}
input{width:100%;min-height:46px;border:1px solid var(--border);border-radius:8px;padding:.55rem .7rem;background:var(--panel);color:var(--text);font:inherit}
.actions{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:1.3rem}button,a{font:inherit;font-weight:650}
button{min-height:44px;padding:.55rem .9rem;border:1px solid var(--border);border-radius:8px;background:var(--panel);color:var(--text);cursor:pointer}
button.primary{background:var(--primary);border-color:var(--primary);color:var(--primary-text)}
:focus-visible{outline:3px solid var(--primary);outline-offset:3px}a{color:var(--primary)}
ul{margin:.6rem 0 1rem;padding-left:1.35rem}li{margin-bottom:.35rem}
.error{color:var(--error)}
`;
const styleHash = createHash('sha256').update(styles).digest('base64');

export function escapeHtml(text: string) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}

export function html(res: ServerResponse, status: number, content: string) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    // Preserve Origin on the browser's same-origin form POST.
    'Referrer-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end('<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<title>Kết nối ZaloCRM</title><style>' + styles + '</style></head><body><main><span class="brand">ZaloCRM</span>' +
    content + '</main></body></html>');
}

const scopeLabels: Record<string, string> = {
  'crm:read': 'Đọc hồ sơ, hội thoại và lịch hẹn trong phạm vi tài khoản.',
  'crm:write': 'Gửi tin nhắn và cập nhật dữ liệu CRM theo quyền tài khoản.',
  'crm:admin': 'Quản trị cấu hình và xem dữ liệu quản trị theo quyền ZaloCRM hiện hành.',
  'group:admin': 'Quản lý nhóm và thành viên theo quyền của nick Zalo.',
  offline_access: 'Duy trì kết nối khi bạn không mở trang ZaloCRM.',
  openid: 'Xác nhận danh tính ZaloCRM.',
};

export function interactionForm(
  client: string, prompt: 'login' | 'consent', csrf: string, requestedScopes: string, canRefresh: boolean, error?: string,
) {
  const name = escapeHtml(client);
  const scopeItems = requestedScopes.split(/\s+/).filter(Boolean)
    .map((scope) => '<li>' + escapeHtml(scopeLabels[scope] ?? scope) + '</li>').join('');
  const login = prompt === 'login';
  return (login
    ? '<h1>Đăng nhập ZaloCRM</h1><p>Dùng tài khoản ZaloCRM của bạn để kết nối với <strong>' + name + '</strong>.</p>'
    : '<h1>Cấp quyền cho ' + name + '</h1><p>Ứng dụng yêu cầu các quyền sau. ZaloCRM sẽ áp dụng quyền của tài khoản bạn.</p>' +
      (scopeItems ? '<ul>' + scopeItems + '</ul>' : '') +
      (canRefresh ? '<p>Ứng dụng có thể tự gia hạn kết nối trong phiên đăng nhập ZaloCRM.</p>' : '')) +
    (error ? '<p class="error" role="alert">' + escapeHtml(error) + '</p>' : '') +
    '<form method="post"><input type="hidden" name="csrf" value="' + escapeHtml(csrf) + '">' +
    (login ? '<label>Email hoặc số điện thoại<input name="identifier" autocomplete="username" required></label>' +
      '<label>Mật khẩu<input name="password" type="password" autocomplete="current-password" required></label>' : '') +
    '<div class="actions"><button class="primary" name="action" value="' + (login ? 'login">Đăng nhập' : 'allow">Cho phép') +
    '</button><button name="action" value="deny" formnovalidate>Từ chối</button></div></form>';
}
