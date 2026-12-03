export const connectionStatuses: Record<string, string> = {
  active: 'Đang hoạt động',
  consented: 'Đã chấp thuận',
  paused: 'Đang tạm dừng',
  access_lost: 'Đã mất quyền truy cập',
  expired: 'Đã hết hạn',
  revoked: 'Đã thu hồi',
  unknown: 'Chưa xác định',
};

export const auditOutcomes: Record<string, string> = {
  accepted: 'Đã tiếp nhận',
  running: 'Đang thực hiện',
  success: 'Thành công',
  partial: 'Kết quả một phần',
  denied: 'Bị từ chối',
  failed: 'Thất bại',
  unknown: 'Chưa xác định',
};

export const auditSources: Record<string, string> = {
  oauth: 'OAuth',
  pat: 'Token MCP',
  stdio: 'Stdio',
  worker: 'Tác vụ nền',
  internal: 'Trợ lý CRM',
  settings: 'Cài đặt',
};

export const tokenGroupNames: Record<string, string> = {
  reports_read: 'Chỉ đọc báo cáo',
  reports_manage: 'Quản lý báo cáo',
  reports_admin: 'Quản trị báo cáo',
  crm_read: 'Đọc dữ liệu CRM',
  crm_write: 'Cập nhật dữ liệu CRM',
  zalo_health: 'Đọc trạng thái tài khoản Zalo',
  zalo_groups_read: 'Đọc nhóm Zalo',
  zalo_groups_admin: 'Quản trị nhóm Zalo',
};

export const tokenScopeNames: Record<string, string> = {
  'crm:read': 'Đọc',
  'crm:write': 'Thao tác',
  'group:admin': 'Quản trị nhóm',
  'crm:admin': 'Quản trị CRM',
};

export const nickPermissionNames = {
  read: 'Đọc',
  chat: 'Chat',
  admin: 'Quản trị',
};

export const tokenToolReasons: Record<string, string> = {
  web_only: 'Chỉ thao tác trên web',
  rollout_disabled: 'Công cụ chưa được mở cho token MCP.',
  tool_unavailable: 'Công cụ hiện chưa khả dụng.',
  missing_permission: 'Danh tính đã chọn hoặc người cấp thiếu quyền.',
  personal_only: 'Chỉ người sở hữu mới có thể cấp token cho dữ liệu cá nhân này.',
  no_eligible_nick: 'Chưa có nick Zalo đủ quyền.',
  issuance_disabled: 'Hiện không thể cấp token.',
};

const vietnamTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short',
});

export function formatMcpTime(iso?: string | null) {
  const value = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(value) ? vietnamTime.format(value) : 'Chưa ghi nhận';
}

export const tokenScopeModes = { workspace: 'Workspace', nick: 'Theo nick Zalo', mixed: 'Workspace và nick Zalo' };

export const tokenExclusionReasons: Record<string, string> = {
  ...tokenToolReasons,
  missing_nick_permission: 'Nick đã chọn thiếu quyền cho công cụ này.',
  nick_permission_missing: 'Nick đã chọn thiếu quyền cho công cụ này.',
  nick_unavailable: 'Nick không còn khả dụng cho danh tính đã chọn.',
  account_not_eligible: 'Nick không đủ điều kiện cho danh tính đã chọn.',
  workspace_only: 'Chỉ chọn quyền Workspace.',
  upload_unavailable: 'Danh tính đã chọn không có quyền tải tệp.',
  operation_unavailable: 'Thao tác hiện chưa khả dụng.',
};
