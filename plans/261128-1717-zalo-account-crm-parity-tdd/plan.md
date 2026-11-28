---
title: "Zalo Account · hoàn thiện Inbox và các luồng còn thiếu so với ZaloCRM"
description: "Kế hoạch TDD theo 5 nhóm, ưu tiên bảo toàn media và trải nghiệm Inbox."
status: pending
priority: P1
tags: [zalo-account, tdd]
created: 2026-11-29
---

# Zalo Account và ZaloCRM

Mốc đối chiếu 29/11/2026. Phạm vi là các chênh lệch đã nhận diện ở năm nhóm và các tình huống trong ảnh tham khảo. Lỗi media là P0 vì nhân viên đang mất nội dung trên màn hình khi thao tác. Phục hồi nhóm và các tương tác thường dùng là P1. Các thao tác quản trị ít dùng hơn là P2.

## Thứ tự triển khai

| Pha | Nhóm checklist | Ưu tiên | Kết quả nghiệm thu |
|---|---|---|---|
| 1 | 2 · Media và thu hồi | P0 | [Reaction giữ nguyên media ngay trong Inbox](phase-01-start.md) |
| 2 | 1 · Inbox và UI/UX | P1 | [Bubble, reply, emoji và bộ lọc](phase-02-inbox.md) |
| 3 | 2 · Media và thu hồi | P1 | [Album gọn hai chiều và lưu ảnh vào kho](phase-03-albums.md) |
| 4 | 4 · Danh bạ và hồ sơ | P1–P2 | [Avatar nhóm, gửi danh thiếp và quản lý danh bạ](phase-04-contacts.md) |
| 5 | 3 · Realtime và phục hồi | P1 | [Bắt kịp lịch sử nhóm sau offline](phase-05-history.md) |
| 6 | 5 · Quản trị nhóm và tài khoản | P2 | [Cài đặt nhóm, bình chọn và tin ghim](phase-06-groups.md) |
| 7 | 5 · Quản trị nhóm và tài khoản | P2 | [Theo dõi và vận hành nhiều tài khoản](phase-07-operations.md) |

Pha 2 và 3 dùng kết quả bảo toàn media của pha 1. Trong pha 4, giao avatar và picker P1 trước, tách phần quét/gộp P2 để ưu tiên bắt kịp lịch sử ở pha 5. Pha 6 và 7 có thể giao độc lập. Mỗi lượt test/build chạy tuần tự.

## Ranh giới và kiểm chứng

- Chỉ gắn hành vi mới khi thread/account là Zalo Account, bao gồm cả lúc mở Inbox hỗn hợp. Tái dùng Chuỗi action/API → business service → repository và các nút/tooltip đã có. Với operation mới, thêm public procedure, quyền, i18n và cập nhật CLI/MCP theo quy ước repo.
- Dùng fixture tổng hợp của hai chiều gửi/nhận, SDK đã pin, cache cũ và socket replay. Không cần tài khoản Zalo thật. Tách các khác biệt chưa chứng minh được như alias hoặc API ghim theo từng loại thread khỏi các khả năng đã kiểm chứng.
- Bộ test giao diện dùng cùng fixture tại desktop/mobile, light/dark, chuột/phím/cảm ứng. Chụp album, reply và hover để đối chiếu ba ảnh tham khảo. Thử thêm Messenger, WhatsApp và Zalo OA qua entry point dùng chung để phát hiện thay đổi ngoài kênh.
- Mỗi pha ghi test đỏ → xanh và cập nhật [checklist](../../docs/zalo-account-checklist.md). Khi hoàn tất toàn bộ mới chạy lần lượt `pnpm lint`, `pnpm check-types:cold`, rồi `VITEST_MAX_WORKERS=1 pnpm exec turbo run test --concurrency=1`. Schema mới nếu thật sự cần phải có migration được rà soát riêng. Triển khai và PR thuộc bước thực hiện sau kế hoạch.
