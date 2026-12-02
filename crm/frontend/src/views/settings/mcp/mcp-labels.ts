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

const vietnamTime = new Intl.DateTimeFormat('vi-VN', {
  timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short',
});

export function formatMcpTime(iso?: string | null) {
  const value = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(value) ? vietnamTime.format(value) : 'Chưa ghi nhận';
}
