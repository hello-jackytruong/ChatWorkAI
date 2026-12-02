const errors = {
  AI_DISABLED: [400, 'AI is disabled for this organization'],
  AI_PROVIDER_UNCONFIGURED: [400, 'Chưa cấu hình API key'],
  AI_PROVIDER_UNAVAILABLE: [502, 'Không kết nối được với nhà cung cấp AI'],
  AI_PROVIDER_INVALID: [400, 'Nhà cung cấp AI không hợp lệ'],
  AI_ENDPOINT_INVALID: [400, 'Địa chỉ nhà cung cấp AI không hợp lệ'],
  AI_ENDPOINT_KEY_REQUIRED: [400, 'Nhập API key dành cho endpoint mới hoặc xóa key trước khi đổi endpoint'],
  AI_MODEL_INVALID: [400, 'Model không phù hợp với nhà cung cấp AI'],
  AI_CONFIG_CONFLICT: [409, 'Cấu hình AI vừa thay đổi. Hãy tải lại và lưu lại.'],
  AI_INPUT_INVALID: [400, 'Dữ liệu AI không hợp lệ'],
  AI_SOURCE_NOT_FOUND: [404, 'Không tìm thấy nguồn dữ liệu AI'],
} as const;

export class AiError extends Error {
  readonly statusCode: number;

  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
    this.statusCode = errors[code][0];
  }
}
