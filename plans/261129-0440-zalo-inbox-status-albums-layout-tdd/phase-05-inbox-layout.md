---
phase: 5
title: "Nền Inbox, bubble, thanh thao tác và bộ lọc"
priority: P1
status: pending
dependencies: [2, 3, 4]
---

# Nền Inbox, bubble, thanh thao tác và bộ lọc

**Nguyên nhân nhìn thấy trong code.** `apps/builder/src/features/messages/message-list.tsx` chỉ gắn bg-muted cho Zalo Account. Trong `components/message-item.tsx`, bubble nhận dùng màu secondary, hàng nút có nhiều wrapper với căn giữa khác nhau. `components/message-bubble.tsx` ẩn chi tiết bằng opacity nên tên/giờ vẫn có thể chiếm chỗ. Trong `message-list.tsx` còn có padding giữa hàng và cuối cụm. ZaloCRM có thể tham khảo tại `frontend/src/components/chat/message-bubble.vue`, `MessageThread.vue` và `ConversationFilterBar.vue`.

## Tests Before

- [x] Dựng fixture timeline có ba tin ngắn cùng người, đổi người, qua ngày, ảnh dọc, album, file, audio, thu hồi, reaction nhiều, quote và timestamp dài. Tách fixture DM, nhóm và Inbox hỗn hợp. Bắt lỗi ở trình duyệt theo bounding box của ba icon và chiều cao hàng; test chỉ kiểm tra class không chứng minh được căn hàng.
- [x] Chụp giao diện cũ ở viewport hẹp/rộng, theme sáng/tối. Kiểm tra tin nhận, tin gửi, caption và metadata trên nền chung ở Zalo Account, Messenger, WhatsApp và Zalo OA; các kênh khác đi qua cùng container. Đánh dấu vị trí sidebar, composer và tin hệ thống làm đối chứng.
- [x] Bộ lọc hiện tại có cùng kết quả và payload khi áp dụng, reset, đổi kênh hoặc mở lại. Kiểm thử Escape, điều hướng phím, focus trở lại nút lọc và số bộ lọc đang áp dụng.

## Thay đổi và nghiệm thu

- [x] Đặt một nền xám trung tính cho **phần cuộn tin nhắn của tất cả các kênh trong Inbox**. Dùng token cục bộ phù hợp theme, bubble nhận là bề mặt sáng có viền nhẹ, tin gửi theo màu hành động đang có. Dark mode dùng cặp surface/text tương ứng. Rà cả caption, quote, chip ngày, receipt và reaction. Chữ thường tối thiểu 4.5:1 trên nền thực tế; sidebar và composer vẫn nhận diện bằng bề mặt riêng. Giữ widget webchat phía khách bên ngoài phạm vi.
- [x] Gom reply, reaction và menu vào một hàng inline-flex căn giữa, kích thước nút đồng nhất, neo vào bubble theo chiều gửi/nhận. Với album dùng cùng quy tắc cho đúng tile đang chọn. Desktop hiện khi hover/focus-within, touch có cách truy cập rõ ràng. So tâm dọc của ba nút lệch tối đa 1 CSS px trên desktop, kể cả trên ảnh cao. Test mở từng menu, không làm mất media hay nhảy cuộn.
- [x] Tên/avatar hiển thị đầu cụm tin của người gửi trong nhóm. DM tránh lặp tên khi header đã đủ. Giữ chip đổi ngày, receipt ở tin gửi cuối; đưa giờ ngắn vào cuối cụm hoặc trong bubble, ngày giờ đầy đủ và tác giả có thể xem trên từng tin qua hover/focus/chạm. Các chi tiết ẩn không tạo hàng trống. Giảm padding trùng giữa list và item; giữ khoảng riêng khi có reaction, lỗi gửi, caption hoặc thông báo ghim. Hover không thay đổi chiều cao hàng Virtuoso.
- [x] Chỉnh giao diện popover của `apps/builder/src/features/conversations/conversation-filter.tsx` theo nhóm điều khiển hiện hữu, ưu tiên các lựa chọn hay dùng, giữ phần nâng cao thu gọn; canh lề, khoảng cách, trạng thái chọn và badge có thể đọc ở hai theme. Giữ điều kiện lọc cá nhân/nhóm gắn đúng kênh. Tái dùng query hiện hành.
- [x] Đối chiếu lại ảnh tham khảo ở light/dark và touch, ghi kết quả vào checklist. Hoàn tác phần nền chung độc lập với bố cục Zalo; không đổi route, điều kiện lọc hoặc hợp đồng gửi nhận của kênh khác.

## Lệnh xác minh tuần tự

```sh
pnpm -C apps/builder exec vitest run --maxWorkers=1 message-list.test.tsx message-item-timestamp.test.tsx message-item-avatar.test.tsx
pnpm -C apps/builder exec vitest run --maxWorkers=1 conversation-filter.test.tsx zalo-inbox-gallery.test.tsx
```

Chạy kiểm tra hình học/ảnh bằng trình duyệt trên fixture thật của MessageList, thay vì dựa vào snapshot có mock MessageItem. Tại mốc cuối chạy lần lượt các lệnh tổng trong plan.md.

## Kết quả triển khai

Chrome đo bố cục fixture tại hai kích thước. Ba nút lệch tâm dọc 0 px. Album 6 ô 3×2. Nền và bubble khác màu trong cả light/dark. Các suite Builder đích đã qua.
