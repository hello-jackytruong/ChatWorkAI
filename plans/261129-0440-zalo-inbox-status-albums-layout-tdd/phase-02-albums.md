---
phase: 2
title: "Gom ảnh gửi và nhận, lưu ảnh trong trình xem"
priority: P1
status: pending
dependencies: []
---

# Gom ảnh gửi và nhận, lưu ảnh trong trình xem

**Bằng chứng.** ZaloCRM `backend/src/modules/zalo/zalo-message-helpers.ts` đọc `content.params` dạng object/JSON với `is_group_layout`, `group_layout_id`, `id_in_group`, `total_item_in_group`. Gateway `apps/zalo-account-gateway/src/runtime/provider-album.ts` đọc các tên camelCase. Khi metadata bị mất, `apps/builder/src/features/messages/lib/zalo-conversation-rows.ts` giữ mỗi ảnh là một hàng. `zalo-image-gallery.tsx` đã có lưới ba cột khi trên bốn ảnh và có nút lưu cả ngoài lẫn trong dialog.

## Tests Before

- [x] Tái hiện sáu ảnh với params snake_case dạng JSON và object qua gateway → metadata → hàng Inbox. Bao gồm payload camelCase đang hoạt động, index đầu/cuối theo nguồn, metadata xung đột, hai album cùng phút, hai người cùng gửi, ảnh thực sự gửi lẻ.
- [x] Hai chiều DM/nhóm. Kiểm tra gửi từ composer sáu ảnh với/không caption, echo đến trước/sau ACK, nhận dần và tải lại, history replay, album qua ranh giới hai trang. Kiểm thử cả một message nhiều attachment và nhiều message có cùng ID album.
- [x] Assert một lưới sáu ô, đúng thứ tự, một caption nếu cùng nội dung, phản ứng/thu hồi/reply vẫn nhắm đúng ảnh. Bấm ô thứ năm phải mở đúng ảnh thứ năm. Trước mở dialog không có nút lưu và không gọi thao tác lưu.

## Thay đổi và nghiệm thu

- [x] Chuẩn hóa alias có bằng chứng ở gateway, kiểm tra cờ, layout ID, count và quy ước index của từng nguồn. Đi suốt luồng live/history đến projection. Đối chiếu composer, `apps/zalo-account-gateway/src/runtime/send-outbound.ts` và `packages/business/src/zalo-account/send-attempt.service.ts`. Khi một lượt gửi bị chia lệnh, bảo toàn định danh batch do ứng dụng biết trước lúc gửi và liên kết echo/ACK cùng lượt theo hợp đồng hiện hữu. Tránh gửi đôi khi retry.
- [x] Với bản ghi cũ, dùng metadata đáng tin còn lưu hoặc lịch sử có thể nhập lại có giới hạn, kiểm tra nhánh dedupe có bổ sung metadata thiếu. Thiếu bằng chứng thì giữ ảnh riêng. Không suy album từ thời gian, quét toàn bảng hoặc tải lại ảnh vào R2.
- [x] Tái dùng `zalo-album-bubble.tsx` và `zalo-image-gallery.tsx`. Giới hạn chiều rộng theo viewport; tối đa ba cột, sáu ảnh = 3×2 trên màn hình đủ rộng. Thumbnail đều kích thước, ảnh đơn giữ tỉ lệ. Mở modal bằng chuột, phím hoặc chạm để xem nguyên ảnh.
- [x] Di chuyển lưu từng ảnh/lưu nhiều ảnh, chọn ảnh, báo lỗi và retry vào modal, giữ kiểm tra quyền và thao tác theo attachment ID. Ảnh thu hồi giữ trạng thái riêng. Kiểm tra đổi từ URL Zalo sang URL đã lưu vẫn giữ cùng ô và thứ tự. Hoàn tác bằng cách bỏ alias mới và đổi lại vị trí control, không đụng file media.

## Lệnh xác minh tuần tự

```sh
pnpm -C apps/zalo-account-gateway exec vitest run --maxWorkers=1 conversation-context.test.ts
pnpm -C apps/builder exec vitest run --maxWorkers=1 zalo-inbox-gallery.test.tsx zalo-rich-conversation.test.tsx message-item-attachments.test.tsx
```

Kiểm tra hình thực tế ở desktop và mobile với 1, 2, 4, 6, 9 ảnh, ảnh dọc và caption dài. So với bố cục 3×2 trong ảnh tham khảo.

## Kết quả triển khai

149 test đích qua. Ảnh cũ thiếu metadata chỉ được gom nếu lịch sử trả lại định danh đáng tin; album canonical giữ thao tác theo tin nhắn.
