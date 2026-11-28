---
phase: 5
title: "Bắt kịp lịch sử nhóm sau offline"
status: in-progress
priority: "P1"
---

# Bắt kịp lịch sử nhóm sau offline

`packages/business/src/zalo-account/history-sync.service.ts`, `history-sync-state.ts`, `history-ingest.ts`. ZaloCRM bật fallback nhóm ở `backend/src/modules/zalo/zalo-message-sync.ts`. ChatWorkAI đã bắt kịp một trang DM khi socket mở. SDK nhóm hiện trả một cửa sổ.

## Test trước khi sửa

- [ ] Test socket ngắt rồi mở, hai reconnect sát nhau, nhóm hoạt động nhiều, worker chết giữa chừng, đổi lease, history và socket giao nhau, thu hồi tới trước bản gốc.

## Thực hiện và nghiệm thu

- [ ] Dùng worker hiện có, ưu tiên nhóm vừa hoạt động trong khoảng offline. Một lượt/account, một cửa sổ/nhóm, checkpoint và giới hạn nhóm mỗi lượt. Tiếp tục hữu hạn khi còn nhóm đủ điều kiện. Dồn reconnect lặp, backoff khi provider giới hạn. Tránh timer riêng cho mỗi nhóm.
- [ ] Lấp phần cửa sổ lấy được, hiển thị phạm vi và kết quả một phần khi thiếu dữ liệu. Không tạo tin trùng, đánh dấu tin cũ thành tin mới hoặc kích hoạt bot. Test DM và checkpoint thủ công không bị ghi đè. Thu hồi và revision vẫn thắng dữ liệu cũ.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter @chatbotx.io/business exec vitest run --maxWorkers=1 zalo-account-history-sync.test.ts zalo-account-history-ingest.test.ts
```

Theo dõi số cửa sổ đã yêu cầu, số tin nhập và lý do dừng cho từng lượt, test retry lỗi tạm thời với đồng hồ giả.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Đã có checkpoint nhóm độc lập, tối đa ba cửa sổ mỗi lần reconnect, giữ tiến độ tới lần reconnect đủ điều kiện kế tiếp. API và UI hiển thị trạng thái riêng của quét nhóm.
