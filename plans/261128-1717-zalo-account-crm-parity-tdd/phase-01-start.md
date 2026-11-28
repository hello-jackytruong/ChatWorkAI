---
phase: 1
title: "Reaction giữ nguyên media ngay trong Inbox"
status: in-progress
priority: "P0"
---

# Reaction giữ nguyên media ngay trong Inbox

ChatWorkAI `features/chat/chat-realtime.tsx` chuyển `messageContentUpdated` tới `features/chat/store/chat-store.ts`, nơi cập nhật có thể thay toàn bộ `contentAttributes`. Đây là điểm điều tra. ZaloCRM tách dữ liệu reaction khỏi media khi render trong `frontend/src/components/chat/message-bubble.vue`.

## Test trước khi sửa

- [ ] Dựng test đi qua listener → store → bubble từ một tin đã tải. Chạy cho ảnh đơn có caption, album, file tải được và voice đang phát. Thử reaction của nhân viên và người khác, thêm/đổi/gỡ, sự kiện trùng và đến ngược thứ tự. Chụp payload trước/sau để xác định nơi mất attachment, URL hoặc metadata.

## Thực hiện và nghiệm thu

- [ ] Sửa ở nơi đầu tiên làm mất dữ liệu. Kiểm tra cả optimistic update, rollback khi gửi lỗi, socket echo, tin đang chờ R2 và lần tải lại. Phân biệt patch hoạt động với snapshot đầy đủ và thu hồi thật. Giữ nguyên ID ổn định của bubble/player.
- [ ] Không cần reload để ảnh/file/voice xuất hiện. Reaction thay đổi đúng một lần, voice không mất vị trí phát, tin thu hồi không hiện lại. Fixture Messenger cập nhật nội dung và xóa attachment thật vẫn cho kết quả cũ.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter builder exec vitest run --maxWorkers=1 chat-realtime.test.tsx chat-store.test.ts zalo-inbox-gallery.test.tsx
```



- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Tái hiện đỏ trên sự kiện realtime. Kiểm tra xanh 155 test realtime và chat store, gồm reload state, cập nhật attachment và marker thu hồi. Playback đầu-cuối vẫn cần fixture trình duyệt.
