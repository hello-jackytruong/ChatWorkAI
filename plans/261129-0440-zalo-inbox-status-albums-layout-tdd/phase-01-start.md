---
phase: 1
title: "Socket và nguyên nhân đồng bộ lịch sử"
priority: P1
status: pending
dependencies: []
---

# Socket và nguyên nhân đồng bộ lịch sử

**Hiện trạng.** Trong `apps/builder/src/features/zalo-accounts/components/`, `zalo-account-groups.tsx` bỏ sót prop `socketOpen` mà `zalo-account-status.tsx` dùng để phân biệt mở, đóng và chưa xác minh. `zalo-history-sync-controls.tsx` bỏ qua lỗi của `groupCatchup`, ẩn lỗi của `run` khi failed và chỉ dịch riêng một số ít mã. Snapshot kết nối mới không chứng minh lần lấy trang trước đó thành công.

**Điểm chẩn đoán.** Đi từ `apps/zalo-account-gateway/src/runtime/history-page.ts` qua command transport đến `packages/business/src/zalo-account/history-sync.service.ts` và `history-sync-state.ts`. DM đọc sự kiện old_messages, nhóm đọc một cửa sổ getGroupChatHistory. Pages chỉ tăng sau khi chấp nhận trang. ZaloCRM đếm cả yêu cầu đọc trang DM trong `backend/src/modules/zalo/zalo-history-backfill.ts`. Dùng đúng nghĩa của bộ đếm hiện tại.

## Tests Before

- [x] Render **Quản trị nhóm** qua query thật của component với fixture socket mở, đóng, thiếu mẫu, hết hạn và query lỗi. So với nhãn trên màn chi tiết cùng snapshot. Gateway hoạt động một mình chưa đủ để báo socket mở.
- [x] Tách bốn tình huống 0 tin. DM lỗi trước checkpoint có 0 trang và lý do; DM nhận trang rỗng hợp lệ có 1 trang, 0 tin; catch-up không có nhóm đủ điều kiện có thể hoàn tất với 0 trang; nhóm chưa có binding tăng số bỏ qua. Render hai khối có tiêu đề riêng nếu cùng xuất hiện.
- [ ] Với nonce/run đã ẩn danh, thu tối thiểu loại luồng, trạng thái, mã công khai, số đếm và bước cuối đã xác nhận. Tái hiện với fixture ở đúng bước. Nếu thiếu dữ liệu của lần cũ, UI thể hiện giới hạn chẩn đoán. Thử timeout trước callback, callback đến muộn, lease đổi lúc ghi, lỗi persist một phần và trang lặp.
- [x] Fixture catch-up có nhóm đầu trả more>0, nhóm thứ hai có dữ liệu và trường hợp socket mất giữa hai nhóm. Hiện vòng lặp dừng bất cứ khi nào group.error có giá trị và có thể giữ nguyên offset khi page_limit là giới hạn cửa sổ bình thường.

## Thay đổi và nghiệm thu

- [x] Truyền cùng dữ liệu socket đã xác minh vào badge. Tại từng khối DM/nhóm, ánh xạ đủ busy, interrupted, invalid_provider_page, page_limit, persistence_incomplete, provider_unavailable, repeated_cursor, repeated_page, socket_changed, timeout qua i18n. Phân biệt lỗi đọc trạng thái, lỗi gửi lệnh và kết quả lần chạy. Lỗi thiếu mã dùng mô tả trung thực. Gắn hành động vào đúng scope và canResume.
- [x] Nếu transport đã gộp nhiều lỗi thành một mã, giữ lại nguyên nhân an toàn ở điểm đầu còn phân biệt được. UI chỉ hiển thị mã cho phép và hướng dẫn thích hợp. Không trả raw SDK, nội dung tin, UID, URL hoặc stack.
- [x] Sửa đúng nhánh tái hiện được. Phân biệt hết hạn mức cửa sổ một nhóm với lỗi toàn lượt, tiếp tục các nhóm còn lại trong ngân sách đang có. Giữ checkpoint/cursor, dedupe, giới hạn trang/byte, timeout và thứ tự lease. Reader DM đã quá hạn có thể nhận callback muộn thiếu request ID; chỉ cho thử lại trên thế hệ socket an toàn. Không tự reconnect tài khoản đang hoạt động hay tăng timeout dựa trên ảnh.
- [x] Kiểm tra lại sau mở lại màn hình, đổi account và resume. Ca có tin hợp lệ phải tăng đúng trang/tin, không nhập trùng hoặc chạy automation. Dịch en/vi, chạy kiểm tra locale theo quy ước repo.

## Lệnh xác minh tuần tự

```sh
pnpm -C apps/builder exec vitest run --maxWorkers=1 zalo-account-manage-ui.test.tsx zalo-account-status-query.test.tsx
pnpm -C apps/zalo-account-gateway exec vitest run --maxWorkers=1 history-page.test.ts
pnpm -C packages/business exec vitest run --maxWorkers=1 zalo-account-history-sync.test.ts zalo-account-history-sync-state.test.ts
```

Nếu cần hoàn tác UI, giữ nguyên snapshot và số đếm. Chỉ thay đổi xử lý checkpoint sau khi test retry và gián đoạn cùng đạt.

## Kết quả triển khai

79 test đích qua. Mã lỗi của lần chạy được báo chưa có trong bộ bằng chứng.
