---
phase: 3
title: "Album gọn hai chiều và lưu ảnh vào kho"
status: in-progress
priority: "P1"
---

# Album gọn hai chiều và lưu ảnh vào kho

`features/messages/components/zalo-image-gallery.tsx` đang có grid và khung `w-80`, `zalo-album-bubble.tsx` xử lý album. Đối chiếu `frontend/src/components/chat/MessageThread.vue` của ZaloCRM, đặc biệt luồng lưu 1/nhiều/cả album. Kho hiện tại ở `packages/business/src/media-library-file/service.ts`.

## Test trước khi sửa

- [ ] Test hai dạng gửi và nhận gồm nhiều attachment trên một tin hoặc nhiều event cùng album. Chạy cho 1/2/4/6/9/12 ảnh, ảnh dọc dài, thiếu một phần, trùng sự kiện, đảo thứ tự. Hai lần gửi gần nhau có album ID khác phải được tách.

## Thực hiện và nghiệm thu

- [ ] Dùng account/thread/sender và album hoặc batch ID tin cậy, xếp theo chỉ số gốc. Ưu tiên thumbnail, cell cùng tỉ lệ, caption và giờ một lần. Đề xuất giới hạn 288 px desktop, co theo viewport. Bốn ảnh thành 2×2, sáu ảnh thành 3×2, chín ảnh thành 3×3, dư hiện +N và mở đủ ảnh trong viewer. Ảnh đơn giữ tỉ lệ. Test bounding box tại 360 và 1280 px, không tải đồng thời toàn bộ ảnh gốc.
- [ ] Chọn một/nhiều/toàn bộ ảnh lưu kho có quyền, tái dùng object đã lưu nếu vòng đời/quyền cho phép. Chống lưu trùng và cho thử lại riêng ảnh lỗi. Dùng đúng provider ID khi thao tác từng ảnh, ẩn thao tác không xác định được đích. Giữ URL gốc, tải R2 nền và quyền xem bản thu hồi, tránh sao chép sticker/GIF.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter builder exec vitest run --maxWorkers=1 zalo-inbox-gallery.test.tsx media-library-actions.test.ts
```

Quyền lưu lại media riêng biệt với quyền đọc bản gốc đã thu hồi. Kiểm tra object còn truy cập được sau khi xóa một trong hai tham chiếu hợp lệ.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Đã có gallery giới hạn chín tile và lưu ảnh theo tập chọn. Test service bao phủ dedup ổn định trước/sau archive và dọn bản sao khi xóa workspace. Chờ đo layout thật.
