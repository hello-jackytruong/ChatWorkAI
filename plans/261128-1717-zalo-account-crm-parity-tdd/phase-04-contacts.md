---
phase: 4
title: "Avatar nhóm, gửi danh thiếp và quản lý danh bạ"
status: in-progress
priority: "P1–P2"
---

# Avatar nhóm, gửi danh thiếp và quản lý danh bạ

`features/messages/components/zalo-composer.tsx` đang nhập `userId` cho contactCard. Tái dùng `zalo-group-inbox-roster.tsx`, API contact-operations và `packages/business/src/zalo-account/profile.service.ts`. Tham khảo ZaloCRM `use-group-avatar-cache.ts`, `GroupScanView.vue`, `DuplicateReviewDialog.vue`.

## Test trước khi sửa

- [ ] Test nhóm lớn với nhiều tin cùng người, đổi nhóm/tài khoản khi request còn chạy, thiếu ảnh, lỗi lookup, avatar cập nhật. Picker tìm theo tên, hỗ trợ trùng tên, danh bạ trống, chuyển tài khoản, dữ liệu điện thoại bị hạn chế.

## Thực hiện và nghiệm thu

- [ ] P1 tự nạp tên/ảnh cho sender đang xuất hiện và roster sidebar, gom ID thiếu thành batch, cache theo workspace/account/group với TTL và dedupe request. Dùng avatar nhóm thật hoặc ảnh ghép từ thành viên có sẵn. Picker danh thiếp tải danh bạ của đúng account, debounce, phân trang và chọn theo tên/ảnh, gửi UID nội bộ đã kiểm tra quyền. Một trang có nhiều tin cùng người chỉ yêu cầu một lượt batch cho tập ID thiếu.
- [ ] P2 cho chọn nhóm để quét theo job phân trang, tiến độ, hủy/resume và chống trùng. Hiển thị ứng viên, bằng chứng trùng và bản xem trước thay đổi khi gộp. Kiểm tra quyền, transaction, giữ provider ID theo từng account và lịch sử hội thoại. Fixture hai workspace có cùng UID bắt buộc cách ly.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter builder exec vitest run --maxWorkers=1 zalo-account-friends.test.tsx zalo-rich-conversation.test.tsx
```

Chạy thêm `pnpm --filter @chatbotx.io/business exec vitest run --maxWorkers=1 zalo-account-friend-sync.test.ts`. Bổ sung test service quét/gộp trước khi viết worker.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Picker, cache avatar, quyền sender và tác vụ quét roster có test tự động. Đã nối UI và API quét nhóm. Khả năng gộp hai liên hệ với hai cuộc hội thoại DM còn mở vì ràng buộc một DM trên mỗi liên hệ.
