---
phase: 2
title: "Bubble, reply, emoji và bộ lọc"
status: in-progress
priority: "P1"
---

# Bubble, reply, emoji và bộ lọc

Sửa trong `features/messages/message-list.tsx`, `components/message-bubble.tsx`, `zalo-quote-preview.tsx`, `zalo-rich-text-composer.tsx` và vỏ Inbox khi kênh là Zalo Account. So `message-bubble.vue`, `EmojiPicker.vue`, `FilterRail.vue` trong ZaloCRM. Picker tham khảo khai báo danh sách Unicode theo nhóm. Chưa tìm được bảng alias Zalo đầy đủ tại đó.

## Test trước khi sửa

- [ ] Tạo fixture DM/nhóm, hai nhân viên, bot AI, tự gửi từ Zalo, người gửi chưa có tên, lịch sử lật trang và hai múi giờ. Kiểm tra mọi loại bubble kể cả sticker, ảnh, file, voice và tin lỗi. Test reply tới text, ảnh, file, tin chưa tải và đã thu hồi. Test mã `:v`, `:')`, `:d`, alias trùng tiền tố cạnh Unicode/mention/link.

## Thực hiện và nghiệm thu

- [ ] Nền xám riêng vùng tin nhắn, thích ứng dark mode. Khi trỏ chuột hoặc focus trong bubble mới hiện reply, biểu cảm, menu, tên và ngày giờ đến phút theo timezone UI. Cảm ứng dùng nhấn giữ hoặc nút truy cập tương đương. Giữ badge reaction đã thả. Tên ưu tiên người thao tác ChatWorkAI hoặc danh tính AI có bằng chứng, tiếp đến tên gửi của Zalo rồi tên dự phòng đã dịch. Reply nằm trong bubble, có tên và 1–2 dòng trích đoạn hoặc thumbnail/nhãn loại, bấm tới nguồn nếu còn quyền. Chỉ bubble gửi đi mới nhất của hội thoại hiện nhãn gửi/nhận, kể cả sau khi khách trả lời. Giữ lỗi gửi và nút thử lại trên chính tin lỗi.
- [ ] Kiểm kê alias/asset Zalo từ nguồn phiên bản xác định, ghi nguồn và toàn bộ alias vào fixture. Một bảng dùng cho picker, gõ tay, render inbound, optimistic và reload. Giữ text gốc khi gửi và copy, giữ offset rich text/mention, bỏ qua URL và mã lạ. Nghiệm thu mọi mục trong bảng qua round-trip, ghi rõ khoảng trống nếu nguồn chưa đầy đủ. Đưa định dạng vùng bôi đen vào composer chính, giữ undo/redo, selection và draft. Thu gọn bộ lọc theo tài khoản, cá nhân/nhóm, trạng thái, hiện lựa chọn và xóa lọc, giữ phân trang. Kiểm tra chuột, Tab, cảm ứng, desktop/mobile và Inbox đa kênh.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter builder exec vitest run --maxWorkers=1 zalo-rich-conversation.test.tsx zalo-rich-text-composer.test.tsx
```

Kiểm tra trên cùng dữ liệu trước/sau reload. Với phân trang, chỉ thay nhãn khi xác định đúng tin gửi mới nhất toàn thread. Mốc ngày và tên nhóm gom theo người gửi còn đọc được trên nền xám.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Kiểm tra xanh lựa chọn định dạng, undo/redo, mention và nhãn gửi cuối. Tập 88 alias theo nguồn phiên bản cố định. Chờ kiểm tra UI trình duyệt và đối chiếu provider.
