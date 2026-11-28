---
phase: 6
title: "Cài đặt nhóm, bình chọn và tin ghim"
status: in-progress
priority: "P2"
---

# Cài đặt nhóm, bình chọn và tin ghim

`apps/zalo-account-gateway/src/runtime/group-management.ts` đang chặn cập nhật toàn bộ cài đặt. `zalo-pinned-messages.tsx` đọc các ghim nhóm đã khớp tin local. Tham khảo `backend/src/modules/zalo/group-routes.ts` và `group-moderation-routes.ts` trong ZaloCRM.

## Test trước khi sửa

- [ ] Dựng fixture leader/deputy/member, cài đặt chưa biết, quyền đổi giữa lúc mở và lưu, bình chọn hết hạn/đã khóa, ghim khi tin đã thu hồi. Phân biệt ID tin ghim với ID ghim hội thoại.

## Thực hiện và nghiệm thu

- [ ] Chỉ mở trường cài đặt có fixture chứng minh thay đổi một trường giữ được các giá trị còn lại, kiểm tra lại trạng thái trước khi ghi. Bổ sung tạo/xem chi tiết/bỏ phiếu/khóa/chia sẻ poll. Ghim/gỡ tin từ menu và làm mới thanh đầu hội thoại khi SDK hỗ trợ kiểu thread và đích đó. Với DM kiểm tra capability riêng, trả lý do rõ khi provider thiếu hợp đồng.
- [ ] Mỗi thao tác qua cùng business service cho UI và public API, quyền được kiểm ở server. Test từ chối sai account, rollback khi provider từ chối, bỏ phiếu lặp, không retry thao tác có kết quả chưa rõ. Chỉ bật action có đích và quyền xác định.

## Kiểm tra tuần tự

Mở rộng các suite dưới đây hoặc thêm suite cùng workspace khi cần test đúng entry point. Chạy test mới để ghi nhận lỗi đúng kỳ vọng, sửa tối thiểu rồi chạy lại cùng ca và các ca hồi quy.

```sh
pnpm --filter zalo-account-gateway exec vitest run --maxWorkers=1 group-admin.test.ts group-administration.test.ts
```

Chạy tiếp `pnpm --filter builder exec vitest run --maxWorkers=1 zalo-rich-poll.test.tsx zalo-pinned-messages.test.tsx`.

- [ ] Ghi kết quả và phần còn mở vào [checklist](../../docs/zalo-account-checklist.md) sau khi test đạt. Nếu phát sinh hồi quy, hoàn tác thay đổi pha này theo commit riêng.

## Kết quả hiện tại

Đã tích hợp các thao tác bình chọn. Pinned SDK không có hàm ghi ghim tin đã kiểm chứng. Update group settings gửi giá trị mặc định cho những trường provider ngoài phần có thể đọc nên vẫn chỉ xem.
