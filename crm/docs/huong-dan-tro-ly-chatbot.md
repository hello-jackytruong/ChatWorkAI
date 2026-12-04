# Trợ lý trực tin nhắn Zalo

Vào **Trợ lý** trên thanh điều hướng CRM. Người quản lý cấu hình trợ lý và bot. Nhân viên xử lý cuộc trò chuyện trong phạm vi nick được cấp quyền. **Trợ lý** giữ chuyên môn, tài liệu, skill và model. **Bot** gắn trợ lý với một hoặc nhiều nick, chọn người được trả lời và điều kiện gửi.

## Thiết lập lần đầu

1. Cấu hình nhà cung cấp AI trong cài đặt của tổ chức. Tạo trợ lý, nhập vai trò và hướng dẫn, chọn model, mức suy luận và công cụ mà model hỗ trợ. Tạo skill cho quy tắc nghiệp vụ cần tái sử dụng, gắn vào trợ lý và xuất bản.
2. Trong **Tài liệu**, tải TXT, Markdown, PDF có lớp văn bản hoặc XLSX, tối đa 5 MiB/tệp. Có thể nhập liên kết Google Docs/Sheets mà máy chủ được phép đọc. Xem bản trích xuất và vị trí đoạn, kiểm tra phạm vi trợ lý, nick, cuộc trò chuyện và thời gian hiệu lực trước khi xuất bản. PDF ảnh cần có lớp văn bản. Khi nhập lỗi, xem lý do rồi thử lại hoặc thay nguồn.
3. Trong **Bot**, tạo bot, chọn nick, trợ lý và chế độ. Mỗi nick có một bot phụ trách. Bot mới ở trạng thái tắt. Trong **Bot trả lời ai**, chọn một trong bốn chế độ. **Tự động hóa tất cả** bật mọi chat và tự đánh giá trong nhóm, có điều chỉnh ngưỡng theo phản hồi bộ phán xử. Kiểm tra cách lên tiếng trong nhóm, dấu đang soạn, giờ trực, thời gian chờ gom tin và nhường sau tin tay. Điền nhãn bỏ qua, ngoại lệ tin riêng, hành vi khi gặp câu khó và người phụ trách theo nhu cầu.
4. Chọn **Thử** với câu hỏi đại diện cho khách. Thử một câu có nguồn, một câu thiếu dữ liệu và một câu ngoài phạm vi. Sau đó bật **Nháp** cho nick thử. Chuyển sang **Tự gửi** khi đã kiểm tra trên đúng tài khoản và đúng nhóm.

Trong nhóm Zalo, dấu **Đang soạn** xuất hiện khi bot ở chế độ **Tự gửi** và bắt đầu soạn phản hồi. Nếu dùng **Tự đánh giá**, bot đợi bộ phán xử cho phép trả lời. Bot làm mới dấu trong lúc soạn và dừng trước khi chuyển tin sang hàng đợi gửi.

Tải lên và xuất bản nguồn ở **Trợ lý → Tài liệu**. Chọn phạm vi của trợ lý khi tải lên để dành riêng nguồn cho trợ lý đó. Sau đó mở tab **Trợ lý**, chọn trợ lý cần sửa, chọn nguồn trong **Tài liệu của trợ lý** rồi bấm **Lưu và xuất bản**. Danh sách tài liệu áp dụng cho các bot dùng trợ lý này và phiên chat riêng. Tài liệu cần còn hiệu lực. Nguồn riêng theo nick hoặc hội thoại chỉ được truy xuất trong đúng phạm vi đó. Lượt mới dùng phiên bản có hiệu lực hiện tại của các tài liệu đã chọn.

Trong cấu hình trợ lý, chọn **Mức quyền**, **Công cụ được phép** và các công cụ tại **Công cụ và kết nối MCP**. Mức **Chỉ gợi ý** dùng trích đoạn hệ thống tra sẵn và không gọi công cụ. **Đọc tài liệu** cho phép các công cụ tài liệu đã cấp. MCP ngoài cần quyền **Ghi CRM** hoặc cao hơn. Công cụ ghi CRM cần thêm quyền thực thi theo nick và cấu hình OAuth. Dùng **Kiểm tra kết nối** để xác nhận kết nối MCP có thể khám phá công cụ. Trong **Bot trực**, chọn tài khoản kết nối, trợ lý phụ trách, đối tượng trả lời, giờ trực và quy tắc vận hành. Ngoại lệ tin riêng có thể chỉnh thời gian gom tin.


Khi endpoint OpenAI-compatible của tổ chức công bố `gpt-5.6-luna`, có thể chọn model này cùng mức suy luận Medium và ba công cụ tài liệu. Runtime gọi `/v1/responses` cho model này.

| Trong Inbox | Hành vi |
|---|---|
| Nhân viên | Nhân viên giữ quyền trả lời. Có thể dùng luồng gợi ý tin nhắn hiện có. |
| Nháp | AI tạo bản nháp riêng. Nhân viên sửa, duyệt gửi hoặc bỏ qua. Tin mới và thay đổi quyền tiếp quản có thể làm nháp hết hiệu lực. |
| Tự gửi | Bot được gửi khi thỏa chính sách, quyền, hạn mức và điều kiện nguồn. Nhân viên có thể chuyển riêng cuộc trò chuyện về Nhân viên. |

## Thao tác hồ sơ khách hàng qua Zalo

Trong **Trợ lý → Công cụ được phép**, bật **Thao tác hồ sơ khách hàng**, lưu và xuất bản. Gắn trợ lý vào bot Zalo. Trong **Bot trả lời ai**, chọn **Mọi tin riêng và nhóm được chọn** để mở cho bất kỳ người nào nhắn riêng và thêm các nhóm cần thao tác hồ sơ. Chọn **Chỉ người và nhóm được chọn** nếu muốn giới hạn người nhắn riêng. Thành viên trong nhóm đã chọn có thể yêu cầu báo cáo, tạo và sửa theo quyền CRM của tài khoản chạy bot. Họ có thể nhắn trực tiếp trong nhóm mà không cần nhắc tên bot.

- Nhắn riêng “Tìm hồ sơ Đỗ Tường Vy”, nhập SĐT hoặc gửi “CCCD đuôi 001234”. Bot hỏi thêm khi kết quả trùng. Nếu gửi CCCD đầy đủ trong tin chữ, CRM che phần đầu và giữ đúng sáu số cuối. Tin gốc vẫn có thể hiện trên Zalo.
- Trong tin riêng hoặc nhóm đã chọn, nhắn “Tạo hồ sơ cho Vy, SĐT …” hoặc “Hồ sơ này đã duyệt ngày 4/12/2026”. Trong vòng 10 phút, chính người yêu cầu chọn **Trả lời** vào đúng tin đề xuất trên Zalo và nhắn **OK**, hoặc gửi **Xác nhận** kèm mã trong cùng hội thoại. Tin **OK** gửi rời không ghi CRM. Chỉ chế độ **Tự gửi** có thể ghi CRM. Nhắn **Hủy** kèm mã để bỏ đề xuất. Bot rút gọn thông tin định danh trong bản tóm tắt ở nhóm. Muốn xem chi tiết hồ sơ, nhắn riêng.
- Hỏi “Có bao nhiêu hồ sơ chưa kích hoạt?” để đếm hồ sơ đã duyệt và chưa ghi ngày kích hoạt. Hỏi “Có bao nhiêu hồ sơ chưa chi tiêu?” để lấy số theo ghi nhận thủ công. Có thể ghi nhận **Đã chi tiêu** hoặc **Chưa chi tiêu** trong CRM hoặc qua bot và xác nhận. **Chưa có dữ liệu** được đếm riêng.
- Trong **Giới hạn mỗi lượt xử lý**, chọn số lần gọi AI và số lần gọi công cụ tối đa. **Mặc định hệ thống** dùng quy tắc hiện tại. Mức **0 lần gọi công cụ** tắt việc AI gọi công cụ. Giới hạn AI bao gồm bước tự đánh giá trong nhóm và bước sửa phản hồi media khi áp dụng. Gửi mã xác nhận do backend xử lý trực tiếp.
- Để tắt nghiệp vụ, bỏ chọn **Thao tác hồ sơ khách hàng** và xuất bản lại. Các đề xuất của bản cũ hết hiệu lực.

## Phản hồi theo ngữ cảnh

Trong cấu hình bot, chọn cho phép **im lặng khi khách kết lời**, bật **thả cảm xúc** khi muốn dùng ❤️ hoặc 👍, rồi chọn **Không tách tin** hoặc **Tách theo ngữ cảnh**. Bot mới dùng một tin, có thể im lặng khi đã tư vấn đủ và mặc định tắt cảm xúc. Bot đang chạy từ phiên bản cũ giữ cách trả lời hiện tại cho tới khi lưu thiết lập mới. Ở chế độ tách, số tin tối đa mỗi lượt mặc định là **3**, có thể đặt từ **1 đến 10**. Câu ngắn vẫn có thể chỉ cần một tin. Nếu gặp nhiều ý hơn giới hạn, bot gộp các ý dư vào tin cuối, giữ nguyên thứ tự.

Vào **Trợ lý → Trợ lý → Chỉnh sửa → Chỉ dẫn** để đặt quy tắc trả lời, im lặng, thả cảm xúc, tham gia nhóm và chuyển người. Mở **Mẫu chỉ dẫn**, chọn **Tư vấn theo ngữ cảnh**, **Thiếu dữ kiện hoặc cần nhân viên** hoặc **Tham gia hội thoại nhóm** rồi bấm **Thêm mẫu vào cuối chỉ dẫn**. Nội dung được thêm vào ô đang sửa. Có thể giữ một phần, viết lại hoặc xóa, sau đó lưu bản nháp. Nếu trợ lý đang có quy tắc tương tự, gộp các đoạn trước khi xuất bản để tránh chỉ dẫn mâu thuẫn.

Dùng **Thử bản nháp đã lưu** trong **Lịch sử → Chi tiết lượt AI** để thử bản nháp trên ngữ cảnh của một lượt khách của bot. Mô phỏng cho xem từng tin và cảm xúc mà bot đề xuất. Có thể xuất bản rồi dùng **Thử bot** để kiểm tra câu mới. Bản nháp đã lưu chỉ áp dụng cho bot sau khi xuất bản. Backend kiểm tra cấu trúc phản hồi, giới hạn số tin, nguồn dữ kiện và điều kiện gửi. Mẫu tham gia nhóm dùng với chế độ tự động xác định có nên trả lời trong nhóm. Các đoạn có ký hiệu hành động dành cho bot đã bật cấu hình phản hồi theo ngữ cảnh.

Dùng **Chèn ký hiệu** để diễn đạt quy tắc. Các ký hiệu mặc định gồm `[IM_LANG]`, `[TIM]`, `[LIKE]` và `[TACH_TIN]`. Có thể đổi nhãn theo bot và xem trước cách chỉ dẫn hiển thị. Ví dụ cho trợ lý tư vấn khóa học:

> Sau khi đã xác nhận đủ thông tin, khách nhắn “Ok” thì dùng [IM_LANG]. Có thể dùng [TIM] trên đúng tin xác nhận nếu phù hợp. Khi em vừa đề nghị gửi lịch và khách nhắn “Ok”, hãy gửi lịch có nguồn hoặc chuyển nhân viên nếu thiếu thông tin. Nếu khách vừa cảm ơn vừa hỏi thêm, trả lời câu hỏi. Với câu hỏi nhiều ý, dùng [TACH_TIN] ở ranh giới từng ý.

Một lượt có thể chỉ thả cảm xúc. Với cấu hình soạn trước đây, bot gửi các tin chữ rồi thả cảm xúc vào tin khách đã chọn. Lượt im lặng kết thúc ngay; khách nhắn tiếp sẽ được xét theo chính sách trực hiện hành.

Trong cấu hình bot, **Lập kế hoạch gửi theo thứ tự** cho phép AI chọn thứ tự lời nhắn, tư liệu và cảm xúc trong cùng lượt. Bật trước trên bot thử ở chế độ Nháp. Quan sát một lượt khách xin PDF, bot hỏi khóa và khách chỉ trả lời tên khóa. Bot có thể tiếp tục yêu cầu đang mở khi câu hỏi trước đã được gửi và người trả lời thuộc cùng ngữ cảnh.

Bot thường viết một câu ngắn giải thích tư liệu. AI có thể đặt câu trước hoặc sau ảnh, album hay tệp. Lời xác nhận đã gửi chỉ đi sau biên nhận của phần cần xác nhận. Nếu khách chỉ muốn nhận lại đúng tệp, bot có thể gửi riêng tệp khi phiên bản còn hợp lệ và lượt trước đã được xác nhận.

Trong **Nháp**, xem từng tin chữ, cảm xúc và tin đích trước khi duyệt. Có thể sửa nội dung, bỏ phần dư hoặc bỏ cảm xúc. Tin khách mới hay nhân viên tiếp quản sẽ làm nháp cũ hết hiệu lực. Trong **Lịch sử**, xem trạng thái từng phần theo thứ tự. Nếu Zalo chưa xác nhận một phần, các phần sau phải chờ đối soát. Khi xác nhận tin chữ, chọn đúng tin gửi đi đã đồng bộ. Với reaction, kiểm đúng nick, tin gốc và emoji trên Zalo rồi ghi kết quả cùng ghi chú. Việc xác nhận thủ công không gửi lại hành động.

## Ảnh, album và tệp trong tư vấn

Trong trang chi tiết trợ lý đã xuất bản, mở **Quản lý tư liệu**. Trong **Phạm vi sử dụng**, chọn nick theo tên hoặc chọn **Dùng chung cho trợ lý** với tư liệu được phép dùng chung. Tư liệu lưu từ hội thoại gắn với nick nguồn. Tìm ảnh, tệp hoặc album trong kho rồi khai báo đối tượng nhận, sản phẩm hoặc khóa học, mục đích và tình huống nên dùng. Lịch học, bảng giá và chương trình cần cơ sở, kỳ, nguồn và phiên bản. Chỉ xuất bản ảnh đánh giá đã được phép chia sẻ. Thu hồi tư liệu khi nội dung hoặc quyền chia sẻ thay đổi.

Chỉnh cách dùng tư liệu bằng **Chỉ dẫn**, dùng **Tài liệu** cho dữ kiện nghiệp vụ và đính kèm file thật trong **Quản lý tư liệu**. Dùng mẫu **Tư vấn theo ngữ cảnh** để thử câu dẫn, kết lời và các lượt khách chỉ bổ sung một chi tiết. Bot chọn tư liệu theo hội thoại và tránh gửi lặp. Bản nháp hiển thị thứ tự, tên và nút xem từng mục. Trong kế hoạch gửi theo thứ tự, khi bỏ một bước tư liệu, Inbox bỏ các lời nhắn phụ thuộc vào bước đó. Có thể sửa lời nhắn còn lại trước khi duyệt.

Hai cờ media mặc định bật sau khi áp dụng migration và cập nhật backend, worker và frontend. Bot chỉ tự gửi nhóm tư liệu đã được chọn tại **Tư liệu được tự gửi**, trong hội thoại mà bot được phép tự trả lời. Đặt `CHATBOT_MEDIA_AUTO_ENABLED=false` để dừng gửi media tự động và giữ luồng Nháp. Đặt `CHATBOT_MEDIA_ENABLED=false` để tắt cả đề xuất và gửi media. Hai cờ cũng nhận giá trị `0` để tắt. Kiểm trên nick thử rằng ảnh hiển thị đúng thứ tự, tệp tải đúng và lượt chưa rõ vẫn đi qua đối soát trước khi mở thêm nick.

Khi Zalo phản hồi thiếu, mở **Chờ đối soát** trong Inbox của đúng nick. Chỉ gắn những tin đã kiểm tra với lần gửi. Chỉ yêu cầu gửi bù các mục xác định chưa tới. Nếu cần quay về phiên bản chỉ hiểu chữ và reaction, giữ phiên bản hỗ trợ media để dừng hàng chờ và xử lý các lượt đang đối soát trước.

## Khi AI trả lời sai

Từ Inbox mở **Xem lượt AI**, hoặc vào **Trợ lý → Lịch sử** rồi chọn cuộc trò chuyện theo khách, nhóm hoặc nick. Ô tìm kiếm hỗ trợ tên có dấu và không dấu. Mở **Bộ lọc** để chọn loại lượt, kết quả hoặc thời gian. Hội thoại hiển thị tin đầu vào và nội dung trợ lý tạo theo thứ tự thời gian. Bấm **Chi tiết lượt AI** dưới phản hồi để xem các lần gọi model, bước công cụ hoặc MCP, nguồn tài liệu, phiên bản cấu hình và giao nhận. Mở **Dữ liệu bước này** để xem thông tin kỹ thuật đã lưu, gồm số tin theo vai trò và công cụ có sẵn khi gọi model. Với tin khách đã nhận, xem trạng thái SDK chấp nhận, đã giao hoặc đã đọc trong phần **Giao nhận**.

Ví dụ, nếu bot tư vấn sai giá HSK3, mở đoạn được trích dẫn và kiểm tra lớp, số tiền, phạm vi và ngày hiệu lực. Thay bảng học phí và xuất bản phiên bản mới. Chạy lại với cấu hình gốc rồi với cấu hình hiện hành để so sánh. Trong **Ca hồi quy**, nhập tiêu chí, bấm **Lưu ca hồi quy**, rồi chọn **Chạy ca hồi quy**. Hệ thống dùng cấu hình hiện tại trên tình huống gốc và ghi kết quả từng tiêu chí cùng liên kết đến lượt chạy. Nếu cần sửa cho khách, đưa nội dung sang ô soạn của đúng cuộc trò chuyện, đọc lại rồi gửi. Bài học nghiệp vụ có thể tạo từ lượt đã xem. Sau khi duyệt, trợ lý tra dữ kiện mới trong đúng phạm vi đã cấp. Thu hồi sẽ loại dữ kiện khỏi các lượt sau.

Nếu lượt gửi hiện **Chờ đối soát**, kiểm tra trong Zalo của đúng nick và cuộc trò chuyện. Người có quyền quản trị nick ghi nhận kết quả trong Inbox. Với tin chữ, chọn tin đã đồng bộ từ danh sách đối chiếu theo thời điểm và mã Zalo. Với cảm xúc, kiểm tra đúng nick, tin đích, biểu tượng và thời điểm của lần thử, rồi ghi chú kết quả quan sát. Hệ thống giữ lịch sử lần gửi ban đầu và ghi người xác nhận. Tin khách gửi tiếp ở cuộc trò chuyện này chờ kết quả đối soát.

## Vận hành máy chủ

Chạy các migration của bản phát hành trước khi khởi động ứng dụng mới. Khi database còn thiếu migration, Inbox hiển thị chế độ Nhân viên và trang quản trị Trợ lý báo cần nâng cấp. AI gợi ý tiếp tục dùng cách tính hạn mức của phiên bản CRM đang chạy. Với Docker dev, rebuild image và chạy migration theo [hướng dẫn local](../README.md#chạy-local-bằng-docker). Ba cờ dưới đây mặc định bật khi bỏ trống. Cấu hình `false` hoặc `0` để tắt từng tính năng, rồi khởi động lại backend. Bot mới vẫn ở trạng thái tắt cho đến khi người quản trị bật.

| Cấu hình để tắt | Tác dụng |
|---|---|
| `CHATBOT_ENABLED=false` | Dừng xử lý tin mới của bot, gửi qua kênh và ghi CRM qua MCP. |
| `CHATBOT_LIVE_SEND_ENABLED=false` | Dừng tác động qua kênh, gồm gửi tự động và gửi nháp đã duyệt. Đồng thời dừng ghi CRM qua MCP. |
| `CHATBOT_MCP_WRITES=false` | Dừng thao tác ghi CRM qua MCP. Khi bật, vẫn cần MCP OAuth, đăng ký worker và quyền ứng với nick cùng tổ chức. |

Quyền **Trợ lý**, **Tài liệu trợ lý**, **Xuất bản**, **Bot**, **Bật tự động**, **Lịch sử**, **Duyệt tác động** và **MCP** được cấp riêng trong Phân quyền. Để chạy một lượt cần thêm quyền **AI**. Nội dung hội thoại và tài liệu gắn nick chỉ xuất hiện khi nhân viên có quyền đọc hội thoại, có quyền trên nick, và đáp ứng điều kiện mở khóa đối với nick Riêng tư.

Worker kiểm lại quyền của tài khoản bot, quyền trên nick và phiên bản trợ lý trước khi gửi. Với tác động do nhân viên duyệt, worker cũng kiểm tra phiên và quyền của người duyệt. Sau nâng cấp, các lượt gửi chờ duyệt từ bản cũ thiếu thông tin phiên hoặc phiên bản sẽ bị hủy khi đến lượt. Nhân viên cần tạo hoặc duyệt lại đề xuất mới sau khi kiểm tra nội dung.

MCP dùng công cụ khai báo trước. Công cụ tài liệu gồm `list_documents`, `search_documents` và `read_document`. Với MCP ghi CRM, đăng ký client chuyên dụng trong cấu hình OAuth hiện có với `worker.chatbot=true`, đúng `orgId`, `userId` và scope `crm:write`. Tài khoản thực thi phải được quyền trên nick, khách và thao tác tương ứng. Trong triển khai hiện tại, đường MCP của bot cần được định tuyến về tiến trình backend đã mở lượt chạy để kiểm lại quyền theo lượt. Hai thao tác hỗ trợ là thêm ghi chú khách và tạo lịch hẹn. Nháp và chạy lại có thể hiển thị đề xuất thao tác. Phê duyệt thao tác là hành động riêng.

Để kết nối MCP ngoài, quản trị viên triển khai khai báo `CHATBOT_MCP_CONNECTIONS_JSON` trên backend. Mỗi mục có `id`, `orgId`, `name`, `url` HTTPS, danh sách tên `readOnlyTools` và `token` Bearer tùy chọn. Thêm `"readOnlyCredentials":true` sau khi xác minh ở dịch vụ đích rằng tài khoản kết nối chỉ có quyền đọc. Giữ token trong cấu hình của máy chủ. Ví dụ không có token:

```json
[{"id":"catalog","orgId":"<organization-id>","name":"Danh mục khóa học","url":"https://mcp.example.com/mcp","readOnlyTools":["lookup_course"],"readOnlyCredentials":true}]
```

Chỉ đăng ký endpoint tin cậy do quản trị viên kiểm soát và giới hạn egress đến danh sách endpoint đã duyệt. Công cụ cần khai báo `readOnlyHint` và dùng tham số chuỗi, số hoặc boolean trong schema đối tượng. Các lượt thử có thể gọi công cụ được chọn. Chạy lại không gọi MCP ngoài. Kết quả công cụ ngoài không được lưu làm nguồn để tái hiện. Nếu lượt gốc đã gọi công cụ ngoài, chế độ bản gốc báo thiếu ảnh chụp nguồn. Chế độ hiện tại có thể dùng các nguồn nội bộ được phép.

Trong **Bot**, đặt hạn mức AI dành cho bot. Mặc định bot dùng tối đa 60% trần lượt/ngày của tổ chức. Ngày tính theo múi giờ tổ chức. Thống kê chi phí dùng số token do provider trả và bảng giá do quản trị viên cấu hình trong `CHATBOT_MODEL_PRICES_JSON`. Khi thiếu bảng giá hoặc usage, chi phí hiển thị chưa xác định. PostgreSQL lưu sự kiện, bản nháp, trạng thái gửi và lịch sử. Redis báo cho worker có việc mới, worker cũng quét PostgreSQL để khôi phục khi mất thông báo.

Để dừng một nick, tắt bot hoặc chuyển cuộc trò chuyện sang Nhân viên. Để dừng gửi Zalo và ghi qua MCP CRM, tắt cờ gửi rồi khởi động lại backend. Để dừng kết nối MCP ngoài, bỏ cấu hình kết nối khỏi máy chủ rồi khởi động lại. Đối soát các yêu cầu đã rời máy trước thời điểm dừng. Khi lùi phiên bản ứng dụng, dùng bản hỗ trợ hàng đợi nhiều thao tác và giữ các bảng lịch sử cùng migration đã áp dụng. Lần nâng cấp đầu cần dừng worker cũ trước khi sao lưu và migrate. Nếu kích hoạt lỗi sau migration, giữ worker cũ dừng cho tới khi có bản tương thích. Xem [quy trình nâng cấp và khôi phục](./HUONG-DAN-TRIEN-KHAI-PRODUCTION-COMMUNITY.md).
