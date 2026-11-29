---
phase: 4
title: "Nút chatbot và avatar của nhóm Zalo"
priority: P1
status: pending
dependencies: []
---

# Nút chatbot và avatar của nhóm Zalo

**Hiện trạng.** `apps/builder/src/features/messages/message-head.tsx` loại group khỏi nút bật bot và dùng slice(0,2) làm avatar. Kiểm tra cả nút tắt ở `features/chat/chat-panes.tsx`. Anchor nhóm được tạo với botEnabled=false trong `packages/database/src/repositories/integration-zalo-account/group-repository.ts`. Mode disabled/mentionOnly/all quản lý automation nhóm hiện hữu. Worker `apps/worker/src/integration/handlers/zalo-account-group-message.ts` gọi replyToGroupMessage để xét keyword/flow. Nút chatbot cần kiểm chứng được **phản hồi AI thật sự** bằng adapter AI giả lập trong test.

## Tests Before

- [x] Nhóm mới, nhóm cũ thiếu cấu hình AI, nhóm được bật rõ ràng, nhóm có keyword đã cấu hình. Hiển thị trạng thái thực ở đúng nhóm sau reload/đổi hội thoại. Thử tài khoản có quyền, chỉ đọc, nhóm mất quyền, lỗi lưu, double click. DM vẫn dùng thao tác riêng hiện có.
- [x] Ở worker dùng fixture nhóm với AI agent đã cấu hình. Tắt → không có job AI; bật chỉ khi nhắc → nhắc đúng UID mới trả lời; bật mọi tin → một phản hồi cho tin hợp lệ. Kiểm tra tự gửi, tin lịch sử, sự kiện hệ thống, giao lại cùng tin, tắt trong lúc job chờ, rule đã trả lời, thiếu agent và quyền thành viên đã đổi. Gửi thủ công tiếp tục hoạt động ở mọi mode.
- [x] Header, danh sách và sidebar đều có test tên “🔥 Đội bán hàng” → “Đ”, “👩‍💻 Équipe” → “É”, chữ có dấu tổ hợp, tên toàn emoji và ảnh hỏng. Không làm hỏng tên hiển thị đầy đủ.

## Thay đổi và nghiệm thu

- [x] Header nhóm mở control nhỏ với trạng thái **Tắt / Chỉ khi được nhắc / Mọi tin nhắn** cho AI. Mặc định tắt, trạng thái có quyền và có agent mới cho phép bật hữu hiệu; lỗi hiển thị tại control. Dùng cache đúng workspace/account/group, xác thực quyền trên server, đồng bộ sau mutation.
- [x] Rà lại đường DM và group trước khi chọn chỗ lưu. Chỉ tái dùng botEnabled/mode nếu biểu diễn được opt-in AI và giữ nguyên lựa chọn keyword/flow đã lưu. Nếu hai điều kiện độc lập, lưu tùy chọn AI tối thiểu tại nhóm bằng mẫu policy hiện có, field vắng tương đương tắt. Tránh thao tác bật AI vô tình kích hoạt hoặc tắt các rule cũ. Nếu public policy cần thêm field, mở rộng tương thích cả API lẫn UI qua cùng service.
- [x] Tại worker, bổ sung nhánh AI có groupAudience giới hạn theo thread và người gửi; giữ thứ tự ưu tiên của phản hồi đã có. Đảm bảo đúng nhóm khi enqueue và ngay trước khi gửi, chống trùng và bỏ job cũ sau thay đổi quyền. Không ghép context cá nhân hay lịch sử nhóm khác. Test adapter tạo câu trả lời và send path đúng thread, kể cả sau khi đổi hội thoại UI.
- [x] Ưu tiên avatar nhóm hợp lệ; tái dùng ảnh ghép đang có nơi phù hợp. Fallback ở các nơi đang lấy ký tự dùng chữ Unicode đầu tiên sau khi bỏ emoji/ký hiệu/khoảng trắng, giữ dấu, dùng icon nhóm trung tính khi không có chữ. Giữ nguyên luồng avatar cá nhân và tránh truy vấn thành viên riêng cho từng hàng.
- [x] Hoàn tác độc lập thay đổi avatar và nhánh AI. Nếu cần field mới, bản cũ đọc an toàn và giữ nguyên dữ liệu; rà migration riêng trước khi áp dụng.

## Lệnh xác minh tuần tự

```sh
pnpm -C apps/builder exec vitest run --maxWorkers=1 message-head.test.tsx zalo-group-panel.test.tsx conversation-item.test.tsx
pnpm -C packages/business exec vitest run --maxWorkers=1 zalo-account-group-policy.test.ts
pnpm -C apps/worker exec vitest run --maxWorkers=1 zalo-account-group-ai.test.ts
```

File worker cuối là test hồi quy mới cần viết đầu pha. Dùng lời đáp tổng hợp để kiểm tra send, không gọi model hoặc Zalo thật.

## Kết quả triển khai

Test quyền, chế độ, avatar, nguồn tin thu hồi và gửi đúng nhóm đã qua. Job có định danh ổn định và revision riêng. Cấu hình lưu trên hội thoại, không cần migration.
