---
phase: 7
title: "Theo dõi và vận hành nhiều tài khoản"
status: in-progress
priority: "P2"
---

# Theo dõi và vận hành nhiều tài khoản

Tái dùng `packages/business/src/zalo-account/runtime-state.service.ts`, UI account status. Tham khảo ZaloCRM `frontend/src/composables/use-zalo-accounts-dashboard.ts`, `AccountDetailDrawer.vue`, `SdkLimitsDialog.vue` và `backend/src/modules/zalo/zalo-pool.ts`.

## Test trước khi sửa

- [ ] Test socket mở/đóng/unknown, khoảng thiếu mẫu, 24h/7d/30d, giới hạn burst và ngày, batch thành công một phần, account của workspace khác, proxy lỗi khi reconnect.

## Thực hiện và nghiệm thu

- [ ] Dashboard tổng hợp uptime từ sự kiện đã biết, thể hiện thời gian thiếu dữ liệu, hoạt động gần nhất và mức dùng/hạn mức có nguồn. Tổng hợp trên server theo trang, mở drawer mới lấy chi tiết. Cho reconnect/sync danh bạ/disable các account được chọn với giới hạn đồng thời và kết quả từng account.
- [ ] Cấu hình proxy theo account cho QR và reconnect, lưu bí mật mã hóa, trả cấu hình đã che và kiểm tra đích mạng theo chính sách kết nối của dự án. Thử lại có giới hạn, kiểm tra account khác vẫn dùng route cũ. Đo số request tại tab ẩn, không polling từng dòng. Regression worker, quyền public API và trạng thái kênh khác.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter builder exec vitest run --maxWorkers=1 zalo-account-status-query.test.tsx
```

Chạy tiếp `pnpm --filter @chatbotx.io/business exec vitest run --maxWorkers=1 zalo-account-runtime-state.test.ts`. Thêm fixture gateway xác nhận proxy gắn đúng account và được che trong log/API.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Đã có dashboard phân trang, thống kê uptime, thao tác hàng loạt và proxy riêng theo tài khoản. Các test fixture tập trung đang được xác nhận lại cùng hợp đồng public API.
