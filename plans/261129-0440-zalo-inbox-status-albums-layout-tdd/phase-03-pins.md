---
phase: 3
title: "Hiển thị thao tác ghim từ Zalo"
priority: P1
status: pending
dependencies: []
---

# Hiển thị thao tác ghim từ Zalo

**Điểm cần phân biệt.** Dòng “Tin nhắn Zalo chưa được hỗ trợ” trong timeline và preview trên thanh ghim đi qua hai đường. Trong `apps/zalo-account-gateway/src/runtime/`, `zca-client.ts` nghe cả message và group_event. `provider-message.ts` có fallback cho object lạ; `provider-group-event.ts` gom nhiều sự kiện board thành topicUpdated. ZaloCRM ghi nhận group event trong `backend/src/modules/zalo/zalo-listener-factory.ts`; việc có sự kiện ở đây chưa chứng minh tin cụ thể là một pin.

## Tests Before

- [ ] Xác định thread cá nhân hay nhóm, sự kiện live hay lịch sử và discriminator SDK bằng fixture đã ẩn danh. Lưu ví dụ pin, unpin, đổi thứ tự, cập nhật chủ đề không liên quan và object thực sự chưa hỗ trợ. Kiểm tra riêng thông báo trong timeline và preview trên thanh ghim.
- [ ] Cùng một lần ghim đến qua cả hai callback và history replay chỉ hiện một thông báo cho thao tác đó. Fixture cho tin chữ, ảnh, sticker, file, tin cũ chưa tải, tin đã thu hồi và đích thuộc hội thoại khác. Thiếu tên người ghim vẫn có nhãn đúng.

## Thay đổi và nghiệm thu

- [x] Ở nhánh đã chứng minh, chuẩn hóa hành động và định danh tin đích. Trong timeline dùng thông báo hệ thống gọn như “Đã ghim một tin nhắn”, kèm người thực hiện khi xác định được; cập nhật thanh ghim hiện hữu theo sự kiện. Phân biệt ghim và bỏ ghim. Giữ fallback cho loại lạ và trường hợp thiếu bằng chứng. Có chiến lược đọc bản ghi cũ khi còn discriminator lưu được.
- [x] Dùng `packages/business/src/zalo-account/group-lifecycle.service.ts`, `group-read.service.ts` và `apps/builder/src/features/messages/components/zalo-pinned-messages.tsx` cho nhóm. Preview theo quyền và loại nội dung, nhảy đúng ID khi có đích. Tin bị thu hồi hoặc chưa đồng bộ hiện nhãn phù hợp. Nếu fixture là DM, xử lý nhãn trong đường message DM; chỉ hiển thị danh sách ghim khi có nguồn quyền và dữ liệu cho DM.
- [x] Không gọi API board cho từng bubble; giới hạn việc làm mới vào đúng hội thoại. Không phát automation cho thông báo ghim. Hoàn tác parser cho riêng discriminator mới nếu SDK đổi.

## Lệnh xác minh tuần tự

```sh
pnpm -C apps/zalo-account-gateway exec vitest run --maxWorkers=1 provider-message.test.ts history-page.test.ts
pnpm -C packages/business exec vitest run --maxWorkers=1 zalo-account-group-read.service.test.ts zalo-account-group-event-order.test.ts
pnpm -C apps/builder exec vitest run --maxWorkers=1 zalo-pinned-messages.test.tsx zalo-account-group-message.test.tsx
```

## Kết quả triển khai

54 test đích qua. Nhận diện loại Message của GroupTopic; payload của dòng fallback cũ đang chờ bằng chứng.
