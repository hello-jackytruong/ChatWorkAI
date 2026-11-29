---
title: "Sửa trạng thái Zalo Account và bố cục Inbox"
description: "Kế hoạch TDD cho đồng bộ lịch sử, album ảnh, tin ghim, chatbot nhóm và nền hội thoại dùng chung."
status: in-progress
priority: P1
tags: [zalo-account, inbox, bugfix, tdd]
branch: dev
created: 2026-11-29
---

# Sửa trạng thái Zalo Account và bố cục Inbox

Mục tiêu là để nhân viên biết vì sao đồng bộ dừng, xem ảnh theo đúng lần gửi và thao tác trong hội thoại nhóm ngay ở đầu khung chat. Thay đổi thị giác dùng chung là nền luồng tin nhắn và độ tương phản cần thiết trên nền đó. Các hành vi mới về tin ghim, album và bot thuộc kênh Zalo Account.

## Thứ tự và tiêu chí bàn giao

| Ưu tiên | Pha | Dấu hiệu hoàn tất |
|---|---|---|
| P1 | [1 · Socket và lịch sử](phase-01-start.md) | Hai màn hình thống nhất trạng thái. Từng lần chạy cho biết lỗi, dữ liệu rỗng hoặc giới hạn và thao tác khả dụng. |
| P1 | [2 · Album và trình xem ảnh](phase-02-albums.md) | Sáu ảnh cùng lượt gửi hoặc nhận hiện một lưới 3×2. Lưu vào kho nằm trong trình xem. |
| P1 | [3 · Tin ghim](phase-03-pins.md) | Ghim từ Zalo có thông báo đúng nghĩa và bản xem trước đúng quyền khi tìm được tin gốc. |
| P1 | [4 · Chatbot và avatar nhóm](phase-04-group-controls.md) | Có thể bật/tắt chatbot cho đúng nhóm. AI mặc định tắt. Avatar thiếu ảnh lấy chữ trong tên nhóm. |
| P1, bộ lọc P2 | [5 · Màu nền, khoảng cách và thanh thao tác](phase-05-inbox-layout.md) | Nền Inbox thống nhất, bubble nhận dễ phân biệt, ba nút thẳng hàng, xem đủ tên và giờ với khoảng cách gọn. |

Triển khai theo thứ tự trên. Các pha 1–4 có thể khảo sát độc lập. Hoàn thiện bố cục sau khi đã có album, thông báo ghim và nút bot để kiểm thử chúng cùng nhau. Sau mỗi pha ghi kết quả đỏ → xanh và giới hạn đã kiểm chứng vào [checklist Zalo Account](../../docs/zalo-account-checklist.md).

## Quy ước kiểm thử

- Dùng fixture đã ẩn danh hoặc dữ liệu tổng hợp khớp cấu trúc SDK. Chạy từng lệnh, một Vitest worker. Test giao diện bằng DOM và kiểm tra hình học bằng trình duyệt, nhất là trạng thái hover và chiều cao ảnh.
- Cuối kế hoạch chạy tuần tự `pnpm lint`, `pnpm check-types:cold`, rồi `VITEST_MAX_WORKERS=1 pnpm exec turbo run test --concurrency=1`. Ghi nhận lỗi có trước riêng khi có đối chứng trên dev. Đối chiếu giao diện sáng/tối, màn hình hẹp và Inbox hỗn hợp.
- Mỗi pha có thể hoàn tác độc lập theo phần code sở hữu. Giữ bản ghi tin nhắn, attachment, lượt gửi và lịch sử đã nhập.

## Giới hạn bằng chứng

Đã đối chiếu code lịch sử, gallery, chính sách nhóm và các thành phần Inbox ở nhánh dev với cách ZaloCRM đọc album, nhập lịch sử và bố trí bubble. Chưa có mã lỗi của lần đồng bộ trong ảnh, định danh payload tin ghim cụ thể hoặc bộ metadata của chính sáu ảnh. Pha 1–3 có bước phân biệt những trường hợp này trước khi sửa. Kế hoạch dùng được với fixture, không yêu cầu tài khoản Zalo thật.
