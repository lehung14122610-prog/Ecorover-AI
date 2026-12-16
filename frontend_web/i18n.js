/**
 * EcoRover AI — Bộ từ điển Song ngữ Việt – Anh (VI / EN)
 * Hỗ trợ toàn bộ trang: Trang chủ (/), Buồng lái (/cockpit), Trực tiếp (/live), Quản trị (/admin)
 */
(function () {
  const DICT = {
    vi: {
      fileProtocolWarn:
        '⚠️ CẢNH BÁO: Bạn đang mở trực tiếp bằng giao thức file:// — Trình duyệt chặn CORS, Webcam, Google Auth và Firebase Realtime. Hãy bấm đúp start_local.bat để chạy qua http://localhost:5500!',
      brandSubtitle: 'Xe Robot Tự Hành Thu Gom Rác Tái Chế • STEM 2026–2027',
      schoolBadge: 'THCS Lương Thế Vinh • Đắk Lắk',

      // Liquid Glass Navbar
      navHome: 'Trang chủ',
      navCockpit: 'Buồng lái',
      navLive: 'Trực tiếp',
      navFeatures: 'Tính năng',
      navAdmin: 'Admin',
      navLoginGoogle: 'Đăng nhập Google',
      navLogout: 'Đăng xuất',
      roleSuperAdmin: 'SUPER ADMIN',
      roleAdmin: 'ADMIN',
      roleOperator: 'OPERATOR',
      roleUser: 'MEMBER',

      // Auth Modal
      authModalTitle: 'Đăng nhập EcoRover AI',
      authModalDesc:
        'Đăng nhập bằng tài khoản Google để đồng bộ quyền điều khiển Buồng lái và truy cập Trang Quản trị.',
      btnGoogleSignIn: 'Tiếp tục với Google',
      authErrPopupBlocked: 'Trình duyệt đã chặn cửa sổ bật lên Google. Hãy cho phép popup và thử lại.',
      authErrNotEnabled:
        'Google Sign-In chưa được bật trên Firebase Console (Authentication → Sign-in method → Google).',
      authErrUnauthorizedDomain:
        'Tên miền hiện tại chưa được thêm vào Authorized Domains trong Firebase Console.',
      authSyncSuccess: 'Đăng nhập Google thành công!',
      authLogoutDone: 'Đã đăng xuất khỏi hệ thống.',

      // API Status
      apiChecking: 'Đang kiểm tra API...',
      apiOnline: 'Worker Sẵn Sàng',
      apiOnlineLocal: 'Worker Local :8787',
      apiOnlineStaging: 'Worker Staging',
      apiOnlineCloud: 'Worker Cloud',
      apiOffline: 'Mất kết nối Worker',

      // Home Page (/)
      homeHeroBadge: 'Ngày Hội STEM 2026–2027 • THCS Lương Thế Vinh, Đắk Lắk',
      homeHeroTitle1: 'Xe Robot Tự Hành',
      homeHeroTitle2: 'Thu Gom Rác Tái Chế Thông Minh',
      homeHeroDesc:
        'Kết hợp AI thị giác Gemini Robotics-ER 2, thị giác thời gian thực ESP32-CAM, điều khiển phần cứng Arduino Nano và nền tảng Edge Cloud (Cloudflare Workers + Firebase RTDB).',
      homeCtaCockpit: 'Mở Buồng Lái Điều Khiển',
      homeCtaLive: 'Xem Dữ Liệu Trực Tiếp',
      homeCtaAdmin: 'Vào Trang Quản Trị',
      homeStatItems: 'Rác đã thu gom',
      homeStatPlastic: 'Nhựa tái chế',
      homeStatCo2: 'CO₂ đã giảm',
      homeStatSessions: 'Phiên nhiệm vụ',
      homeLivePreviewTitle: 'TÍN HIỆU THỜI GIAN THỰC',
      homeLivePreviewSub: 'Đồng bộ trực tiếp từ Firebase Realtime Database',
      homeFeaturesEyebrow: 'CÔNG NGHỆ CỐT LÕI',
      homeFeaturesTitle: 'Kiến Trúc Robot & Đám Mây Toàn Diện',
      homeFeaturesSub:
        'Thiết kế tối ưu cho vòng thuyết trình STEM: độ trễ cực thấp, an toàn phần cứng tuyệt đối và đo lường tác động môi trường minh bạch.',
      feat1Title: 'AI Thị Giác 3 Tầng Dự Phòng',
      feat1Desc:
        'Chế độ chính Gemini Robotics-ER 2 Live API, dự phòng Vertex AI khi mạng chập chờn và YOLOv8s Fine Tuned + ArUco ID:0 chạy cục bộ khi mất mạng.',
      feat2Title: 'Phần Cứng Chuẩn Công Nghiệp Mini',
      feat2Desc:
        'Arduino Nano V3 + L298N 4 động cơ, 3 Servo MG90S/SG90 nguồn Buck 5V-3A độc lập, cảm biến siêu âm HC-SR04 và Watchdog tự dừng 500ms.',
      feat3Title: 'Edge Cloud 0đ — Độ Trễ Tức Thì',
      feat3Desc:
        'Cloudflare Workers xác thực OAuth2 RS256 bằng Web Crypto API, nén ảnh bằng chứng 320×240 (<150KB) đồng bộ realtime tới mọi điện thoại.',
      feat4Title: 'Đo Lường Tác Động Môi Trường & Mã QR',
      feat4Desc:
        'Tự động quy đổi từng món rác thu gom sang gam nhựa tái chế và lượng CO₂ tiết kiệm (1 chai PET = 18g nhựa = 27g CO₂), kèm mã QR trực tiếp cho khán giả.',
      homeArchTitle: '3 Chế Độ Vận Hành Thông Minh',
      arch1Badge: 'CHẾ ĐỘ CHÍNH',
      arch1Title: 'Gemini Robotics-ER 2 Live',
      arch1Desc: 'Truyền luồng video/giọng nói thời gian thực và gọi hàm Function Calling (BLOCKING) điều khiển tay kẹp chuẩn xác.',
      arch2Badge: 'DỰ PHÒNG 1',
      arch2Title: 'Vertex AI GenerateContent',
      arch2Desc: 'Khi Wi-Fi hội trường chập chờn, tự động chuyển sang phân tích ảnh tĩnh độ trễ ổn định với thinking_level MEDIUM.',
      arch3Badge: 'DỰ PHÒNG 2 (OFFLINE)',
      arch3Title: 'YOLO26s Fine Tuned + OpenCV ArUco',
      arch3Desc: 'Chạy 100% cục bộ trên GPU RTX 3050, tự nhận diện chai nhựa PET và định vị trạm thùng rác bằng mã ArUco ID:0.',

      // Features Page (/features) & Scroll Cue
      scrollExplore: 'Cuộn xuống để khám phá công nghệ',
      featuresHeroBadge: 'Hồ Sơ Kỹ Thuật & Tính Năng • EcoRover AI',
      featuresPageTitle1: 'Chi Tiết Công Nghệ',
      featuresPageTitle2: 'Phần Cứng, AI & Đám Mây',
      featuresPageSub:
        'Khám phá đầy đủ cấu trúc 2 tầng vi điều khiển, bộ não AI thị giác 3 tầng dự phòng, giao thức UART 9600 bps và hạ tầng Edge Cloud 0 đồng của xe robot EcoRover AI.',
      hwSpecEyebrow: 'THÔNG SỐ PHẦN CỨNG CHUẨN',
      hwSpecTitle: 'Sơ Đồ Chân & Tập Lệnh UART 9600 bps',
      hwLayer1Title: 'Tầng 1: Arduino Nano V3.0 (ATmega328P)',
      hwLayer2Title: 'Tầng 2: ESP32-CAM & Giao Thức Lệnh',

      // Footer
      footerDesc:
        'Xe robot tự hành thu gom rác tái chế ứng dụng trí tuệ nhân tạo cho Ngày hội STEM 2026–2027.',
      footerColExplore: 'Khám Phá',
      footerColContact: 'Liên Hệ',
      footerLinkCockpit: 'Buồng lái điều khiển',
      footerLinkLive: 'Theo dõi trực tiếp',
      footerCopyright: '© 2026 EcoRover AI. Toàn bộ quyền được bảo lưu.',
      footerBackTop: 'Lên đầu trang ↑',

      // Cockpit Vision
      visionTitle: 'LUỒNG THỊ GIÁC & HUD CĂN TÂM',
      srcMock: 'Mô phỏng (Canvas)',
      srcWebcam: 'Webcam Laptop',
      srcEsp32: 'ESP32-CAM',
      srcBackendAi: '🤖 Backend AI (:8000)',
      espIpPlaceholder: 'IP xe (vd: 192.168.4.1)',
      btnConnectEsp: 'Kết nối',
      hudZoneLabel: 'VÙNG KẸP CHUẨN 35%–65%',
      hudCamLabel: 'GÓC CỔ CAM',
      hudDistLabel: 'SIÊU ÂM',
      hudModeMock: 'MÔ PHỎNG HOẠT ẢNH',
      hudModeWebcam: 'WEBCAM TRỰC TIẾP',
      hudModeEsp32: 'LUỒNG MJPEG ESP32',
      hudModeBackendAi: 'BACKEND AI (:8000)',
      aiWsOnline: 'AI :8000 Sẵn sàng',
      aiWsOffline: 'AI :8000 Chưa bật',
      aiPanelTitle: 'BỘ NÃO TỰ HÀNH HYBRID (YOLO + GEMINI ER2)',
      optEngineHybrid: '⚡ Hybrid (Song song)',
      yoloStreamInit: 'YOLO: Đang kiểm tra...',
      yoloStreamReady: 'YOLO Sẵn sàng',
      yoloStreamErr: 'YOLO Lỗi',
      er2StreamReady: 'ER-2 Sẵn sàng',
      er2StreamCooldown: 'ER-2 Hồi chiêu',
      er2Pacing: 'ER-2 Chờ slot',
      er2RpdFull: 'ER-2 Hết RPD ngày',
      btnAmbientBoxes: '👁 Khung mờ YOLO',
      aiPromptPlaceholder: 'Lệnh tự nhiên cho AI (vd: Ưu tiên nhặt chai nhựa PET)...',
      btnSendPrompt: 'Gửi lệnh',
      btnTestAiFrame: '🔍 Soi thử 1 khung hình',
      btnAutoHuntOn: '🤖 Bật Tự Hành 5 Pha',
      btnAutoHuntOff: '⏹ Dừng Tự Hành',
      btnLiveSessionOn: '⚡ Mở Live Session',
      btnLiveSessionOff: '⏹ Đóng Live Session',
      liveSessionIdle: 'LIVE: CHƯA MỞ',
      liveSessionStreaming: 'LIVE: ĐANG STREAM',
      fsmP1: '1. Quét rác',
      fsmP2: '2. Xoay thân',
      fsmP3: '3. Bám & Kẹp',
      fsmP4: '4. Tìm ArUco',
      fsmP5: '5. Về & Thả',
      aiReadoutIdle: 'Chưa chạy AI — Bật start_ai.bat rồi bấm "Soi thử 1 khung hình" hoặc Tự hành.',
      visionTermTitle: 'TERMINAL OPENVINO & ER-2 (HYBRID)',
      visionTermWaiting: 'Đang chờ sự kiện OpenVINO / ER-2 từ Backend AI (:8000)...',
      camPresetTitle: 'Cổ Camera SG90 (D11):',
      camLeft: '[1] Trái 20° (C0)',
      camCenter: '[2] Giữa 90° (C1)',
      camRight: '[3] Phải 160° (C2)',
      camSliderLabel: 'Góc tự do P(10–170°):',

      // Cockpit Controls
      driveTitle: 'ĐIỀU KHIỂN CHUYỂN ĐỘNG & TAY KẸP',
      driveHint: 'Dùng bàn phím W/A/S/D, Space, G/E, Q, 1/2/3 hoặc bấm nút',
      btnForward: 'TIẾN (F)',
      btnBackward: 'LÙI (B)',
      btnLeft: 'TRÁI (L)',
      btnRight: 'PHẢI (R)',
      btnStop: 'PHANH KHẨN (S)',
      btnGrip: 'KẸP RÁC (G)',
      btnDrop: 'THẢ RÁC (D)',
      btnSensor: 'ĐỌC CẢM BIẾN (Q)',
      stateIdle: 'ĐANG DỪNG (S)',
      stateUnknown: 'CHƯA RÕ TRẠNG THÁI',
      estopBadgeSending: 'ĐANG GỬI PHANH...',
      estopBadgeAck: 'ĐÃ NHẬN ACK PHANH (S)',
      estopBadgeSim: 'CHỈ DỪNG MÔ PHỎNG (S)',
      estopBadgeUnconfirmed: 'CHƯA XÁC NHẬN DỪNG!',
      estopSendingMsg: 'Đang gửi lệnh phanh khẩn cấp (S) qua HTTP...',
      estopAckMsg:
        'Đã nhận ACK OK:STOP từ bộ điều khiển xe (ESP32_HTTP). Lưu ý: phản hồi phần mềm không đo được bánh xe đã đứng hẳn.',
      estopSimMsg: 'Chỉ dừng mô phỏng (SIMULATOR) — không phải xác nhận dừng xe thật.',
      estopMockOnlyMsg: 'Chỉ dừng mô phỏng trên trình duyệt — trang công khai không điều khiển xe thật.',
      estopUnconfirmedMsg:
        'CHƯA XÁC NHẬN DỪNG XE THẬT — dùng công tắc/ngắt nguồn vật lý ngay nếu xe đang chạy!',
      estopPublicBlocked:
        'Trang công khai không được điều khiển xe — hãy mở Cockpit cục bộ (localhost).',
      estopReasonTimeout: 'hết thời gian chờ HTTP',
      estopReasonNetwork: 'không liên lạc được Backend :8000',
      estopReasonUnknownSource: 'chưa biết nguồn xác nhận',
      estopReasonInvalidReply: 'phản hồi không hợp lệ',
      stateFwd: 'ĐANG TIẾN (F)',
      stateBack: 'ĐANG LÙI (B)',
      stateLeft: 'QUAY TRÁI (L)',
      stateRight: 'QUAY PHẢI (R)',
      stateGrip: 'ĐANG KẸP VẬT (G)',
      stateDrop: 'ĐANG MỞ NGÀM (D)',
      uartTitle: 'NHẬT KÝ LỆNH UART (9600 bps)',
      btnClearUart: 'Xóa log',

      // Cockpit Cloud Panel
      cloudTitle: 'ĐỒNG BỘ ĐÁM MÂY & BẰNG CHỨNG',
      cockpitAuthAuto: 'Đã xác thực qua Google',
      cockpitAuthHint: 'Hoặc nhập mã x-ecorover-secret nếu chưa đăng nhập Operator/Admin:',
      secretLabel: 'Mã bí mật ghi dữ liệu (x-ecorover-secret)',
      secretPlaceholder: 'Nhập chuỗi 32 hex từ .dev.vars...',
      btnToggleSecret: 'Hiện/Ẩn',
      sessionLabel: 'Tên phiên nhiệm vụ',
      sessionPlaceholder: 'VD: Vòng chung kết STEM #1',
      btnNewSession: '+ Tạo phiên mới',
      activeSessionNone: 'Chưa chọn phiên',
      statItems: 'Món rác',
      statPlastic: 'Nhựa (g)',
      statCo2: 'CO₂ giảm (g)',
      wasteTypeLabel: 'Phân loại vật thể thu gom',
      optPlasticBottle: 'Chai nhựa PET (+18g nhựa / +27g CO₂)',
      optPlasticCup: 'Ly / Hộp nhựa (+18g nhựa / +27g CO₂)',
      optAluminumCan: 'Lon nhôm tái chế (+15g nhôm / +27g CO₂)',
      optPaper: 'Giấy / Bìa carton (+5g giấy / +7.5g CO₂)',
      optOther: 'Rác tái chế khác (+18g nhựa / +27g CO₂)',
      btnCaptureLog: '📸 Chụp 320×240 & Gửi Lên Cloud',
      previewEmpty: 'Ảnh từ lần kiểm tra khung hình sẽ hiện ở đây.',
      btnResetDemo: '🗑️ Xóa dữ liệu mẫu (Reset Demo)',
      confirmReset:
        'Bạn có chắc muốn xóa toàn bộ phiên và ảnh bằng chứng mẫu trên Firebase RTDB không? (Danh sách tài khoản Admin được giữ nguyên)',
      msgNeedSecret: 'Đăng nhập tài khoản nhóm đã được cấp quyền.',
      msgSessionCreated: 'Đã khởi tạo phiên nhiệm vụ mới:',
      msgLogSaved: 'Đã lưu bằng chứng (+1 món) lên Firebase RTDB!',
      msgResetDone: 'Đã xóa sạch dữ liệu mẫu trên Firebase RTDB.',
      msgWebcamErr: 'Không mở được Webcam. Đã giữ chế độ Canvas mô phỏng.',
      cameraOfflineWarn: 'Camera ESP32-CAM chưa sẵn sàng hoặc đã mất tín hiệu — bấm Kết nối để mở lại.',
      cameraLostWarn: 'Mất hình camera ESP32-CAM — xe đã dừng & khóa an toàn. Bấm Kết nối lại khi camera ổn định.',
      cameraPublicBlocked: 'Trang công khai không tải video robot cục bộ — hãy mở Cockpit cục bộ (localhost).',

      // Live Page
      liveTitle: 'Bảng Theo Dõi Tác Động Môi Trường Thời Gian Thực',
      liveConnRtdb: 'TRỰC TIẾP FIREBASE RTDB',
      liveConnFallback: 'Đồng bộ qua Worker',
      liveConnInit: 'ĐANG KẾT NỐI REALTIME...',
      btnShowQr: '📱 Mã QR',
      btnRefreshLive: '↻ Làm mới',
      activeSessionPrefix: 'Phiên hiện tại:',
      noActiveSession: 'Đang chờ phiên thu gom đầu tiên...',
      metricItemsTitle: 'TỔNG RÁC TÁI CHẾ THU GOM',
      metricItemsUnit: 'món vật thể',
      metricPlasticTitle: 'KHỐI LƯỢNG NHỰA TÁI CHẾ',
      metricPlasticUnit: 'gam nhựa ước tính',
      metricCo2Title: 'LƯỢNG KHÍ THẢI CO₂ TIẾT KIỆM',
      metricCo2Unit: 'gam CO₂ quy đổi',
      eduSimNote:
        'ℹ️ Ghi chú mô phỏng giáo dục: Số liệu tác động môi trường được tính ước lượng theo mô hình chuẩn 1 chai nhựa PET = 18g nhựa tái chế = 27g CO₂ tiết kiệm nhằm phục vụ thuyết trình và giáo dục STEM.',
      chartTitle: 'BIỂU ĐỒ PHÂN LOẠI RÁC THU GOM',
      catPlasticBottle: 'Chai nhựa PET',
      catPlasticCup: 'Ly / Hộp nhựa',
      catAluminumCan: 'Lon nhôm',
      catPaper: 'Giấy / Carton',
      catOther: 'Rác tái chế khác',
      galleryTitle: 'LƯỚI 20 ẢNH BẰNG CHỨNG MỚI NHẤT',
      galleryEmpty:
        'Chưa có ảnh bằng chứng nào. Hãy mở Buồng lái (/cockpit) và bấm chụp thu gom để xem cập nhật tức thì!',
      qrModalTitle: 'Quét Mã QR Xem Trực Tiếp Trên Điện Thoại',
      qrModalDesc:
        'Ban giám khảo và khán giả quét mã QR dưới đây để theo dõi số liệu thu gom rác theo thời gian thực.',
      btnCopyUrl: 'Sao chép liên kết',
      btnCopied: 'Đã sao chép!',
      btnCloseModal: 'Đóng',

      // Admin Page (/admin)
      adminPageTitle: 'Trung Tâm Quản Trị Hệ Thống',
      adminPageSub: 'Quản lý người dùng Google, phân quyền đa tầng RBAC, dữ liệu thu gom và nhật ký kiểm toán.',
      adminGateLoginTitle: 'Yêu Cầu Đăng Nhập Quản Trị',
      adminGateLoginDesc:
        'Trang Quản trị chỉ dành cho tài khoản Google có vai trò Admin hoặc Super Admin (Tier Ngầm).',
      adminGateDeniedTitle: 'Tài Khoản Chưa Có Quyền Quản Trị',
      adminGateDeniedDesc:
        'Tài khoản hiện tại của bạn chưa được cấp quyền Admin. Hãy liên hệ Super Admin hoặc kích hoạt quyền Super Admin bằng mã bí mật hệ thống.',
      adminClaimTitle: 'Kích Hoạt Super Admin (Tier Ngầm)',
      adminClaimDesc:
        'Dành cho chủ dự án: nhập mã x-ecorover-secret (trong .dev.vars / Cloudflare Secrets) một lần để nâng tài khoản Google hiện tại lên Super Admin.',
      adminClaimBtn: '👑 Kích hoạt Super Admin',
      adminSuperBannerTitle: 'Chế Độ Super Admin (Tier Ngầm) Đang Hoạt Động',
      adminSuperBannerDesc:
        'Bạn có toàn quyền cấp/thu hồi quyền Admin, Operator, Member, cấp quyền trước theo Email và ẩn danh huy hiệu trên thanh điều hướng.',
      adminStealthLabel: 'Ẩn danh Tier Ngầm (Hiển thị là ADMIN trên thanh menu)',
      adminStatUsers: 'Tổng người dùng',
      adminStatPrivileged: 'Admin & Operator',
      adminStatItems: 'Rác đã ghi nhận',
      adminStatAudits: 'Nhật ký kiểm toán',
      adminTabUsers: '👥 Người dùng & Phân quyền',
      adminTabPreassign: '✉️ Cấp quyền trước (Email)',
      adminTabData: '🗂️ Phiên & Bằng chứng',
      adminTabAiKeys: 'Khóa AI',
      adminTabAudit: '🛡️ Nhật ký kiểm toán',
      roverLink: 'Kết nối robot',
      frameSource: 'Camera',
      commandState: 'Lệnh / ACK',
      lineState: 'Dò line / sonar',
      sortingState: 'Rác / marker đích',
      observedMarker: 'Marker quan sát / lần thả',
      quotaState: 'Quota project / phục hồi',
      syncQueue: 'Hàng đợi đồng bộ',
      safetyBlocked: 'An toàn đang chặn',
      linkOffline: 'Mất kết nối',
      liveDisabled: 'Live chưa hỗ trợ qua proxy',
      needRoverView: 'Chọn camera robot trước khi bật tự hành.',
      aiSecretBindings: 'Quản lý khóa bằng Cloudflare Secret bindings.',
      adminSearchPlaceholder: 'Tìm theo tên hoặc email Google...',
      adminFilterAll: 'Tất cả',
      adminFilterSuper: 'Super Admin',
      adminFilterAdmin: 'Admin',
      adminFilterOperator: 'Operator',
      adminFilterUser: 'Member',
      adminFilterBanned: 'Đã khóa',
      adminColUser: 'Tài khoản Google',
      adminColRole: 'Vai trò',
      adminColPerms: 'Quyền chi tiết',
      adminColStatus: 'Trạng thái',
      adminColLastLogin: 'Đăng nhập gần nhất',
      adminColActions: 'Thao tác',
      adminBtnEdit: 'Phân quyền',
      adminBtnProtected: 'Được bảo vệ',
      adminStatusActive: 'Hoạt động',
      adminStatusBanned: 'Đã khóa',
      adminEditModalTitle: 'Cập Nhật Vai Trò & Quyền Hạn',
      adminRoleSelectLabel: 'Chọn vai trò tài khoản',
      adminStatusSelectLabel: 'Trạng thái tài khoản',
      adminPermsGroupLabel: 'Ma trận quyền hạn chi tiết',
      permDrive: 'Điều khiển Buồng lái (/cockpit)',
      permUpload: 'Chụp & Ghi dữ liệu lên Cloud',
      permReset: 'Đặt lại dữ liệu mẫu (Reset Demo)',
      permManage: 'Truy cập Trang Quản trị (/admin)',
      adminSaveBtn: 'Lưu thay đổi',
      adminCancelBtn: 'Hủy',
      adminPreassignTitle: 'Cấp Quyền Trước Qua Email Google',
      adminPreassignDesc:
        'Nhập địa chỉ Gmail của thành viên/giáo viên. Ngay khi họ đăng nhập Google lần đầu, hệ thống sẽ tự động cấp đúng vai trò đã chọn.',
      adminPreassignEmailPlaceholder: 'vd: thanhvien.stem@gmail.com',
      adminPreassignNotePlaceholder: 'Ghi chú (vd: Đội trưởng phần cứng)',
      adminPreassignSubmit: '+ Cấp quyền ngay',
      adminPreassignEmpty: 'Chưa có email nào được cấp quyền trước.',
      adminAuditEmpty: 'Chưa có nhật ký kiểm toán nào.',
      adminLogsEmpty: 'Chưa có ảnh bằng chứng nào trên hệ thống.',
      adminDeleteLogBtn: 'Xóa',
      adminConfirmDeleteLog: 'Xóa bản ghi bằng chứng này và tự động cập nhật lại tổng số liệu?'
    },
    en: {
      fileProtocolWarn:
        '⚠️ WARNING: Opened directly via file:// protocol — Browser blocks CORS, Webcam, Google Auth, and Firebase Realtime. Double-click start_local.bat to launch via http://localhost:5500!',
      brandSubtitle: 'Autonomous Recycling Rover • STEM Festival 2026–2027',
      schoolBadge: 'Luong The Vinh Secondary School • Dak Lak',

      // Liquid Glass Navbar
      navHome: 'Home',
      navCockpit: 'Cockpit',
      navLive: 'Live',
      navFeatures: 'Features',
      navAdmin: 'Admin',
      navLoginGoogle: 'Sign in with Google',
      navLogout: 'Sign out',
      roleSuperAdmin: 'SUPER ADMIN',
      roleAdmin: 'ADMIN',
      roleOperator: 'OPERATOR',
      roleUser: 'MEMBER',

      // Auth Modal
      authModalTitle: 'Sign in to EcoRover AI',
      authModalDesc:
        'Sign in with your Google account to unlock Cockpit cloud sync and access the Admin Control Panel.',
      btnGoogleSignIn: 'Continue with Google',
      authErrPopupBlocked: 'Google popup was blocked by your browser. Please allow popups and try again.',
      authErrNotEnabled:
        'Google Sign-In is not enabled yet in Firebase Console (Authentication → Sign-in method → Google).',
      authErrUnauthorizedDomain:
        'Current domain is not in Firebase Authorized Domains yet.',
      authSyncSuccess: 'Signed in with Google successfully!',
      authLogoutDone: 'Signed out successfully.',

      // API Status
      apiChecking: 'Checking API...',
      apiOnline: 'Worker Ready',
      apiOnlineLocal: 'Worker Local :8787',
      apiOnlineStaging: 'Worker Staging',
      apiOnlineCloud: 'Worker Cloud',
      apiOffline: 'Worker Offline',

      // Home Page (/)
      homeHeroBadge: 'STEM Festival 2026–2027 • Luong The Vinh School, Dak Lak',
      homeHeroTitle1: 'Autonomous AI Rover',
      homeHeroTitle2: 'Smart Recyclable Waste Collection',
      homeHeroDesc:
        'Powered by Gemini Robotics-ER 2 visual intelligence, ESP32-CAM live streaming, Arduino Nano precision kinematics, and a real-time Edge Cloud (Cloudflare Workers + Firebase RTDB).',
      homeCtaCockpit: 'Launch Mission Cockpit',
      homeCtaLive: 'Watch Live Impact',
      homeCtaAdmin: 'Open Admin Panel',
      homeStatItems: 'Items Collected',
      homeStatPlastic: 'Plastic Recycled',
      homeStatCo2: 'CO₂ Saved',
      homeStatSessions: 'Mission Sessions',
      homeLivePreviewTitle: 'REAL-TIME TELEMETRY',
      homeLivePreviewSub: 'Synced instantaneously from Firebase Realtime Database',
      homeFeaturesEyebrow: 'CORE ARCHITECTURE',
      homeFeaturesTitle: 'End-to-End Robotics & Cloud Platform',
      homeFeaturesSub:
        'Engineered for STEM exhibition reliability: ultra-low latency vision, hardware failsafes, and transparent environmental impact tracking.',
      feat1Title: '3-Tier Resilient AI Brain',
      feat1Desc:
        'Primary Gemini Robotics-ER 2 Live API, Vertex AI fallback for weak Wi-Fi, and local YOLOv8s Fine Tuned + ArUco ID:0 offline mode on RTX 3050.',
      feat2Title: 'Precision Dual-Layer Hardware',
      feat2Desc:
        'Arduino Nano V3 + L298N 4WD drive, 3 isolated Buck 5V-3A servos (MG90S/SG90), HC-SR04 sonar, and mandatory 500ms Watchdog auto-stop.',
      feat3Title: 'Zero-Cost Real-Time Edge Cloud',
      feat3Desc:
        'Cloudflare Workers signs Google OAuth2 RS256 via Web Crypto API, storing 320×240 (<150KB) evidence snapshots synced live to any phone.',
      feat4Title: 'Environmental Impact & Live QR Tracking',
      feat4Desc:
        'Automatically converts each collected recyclable into grams of plastic and CO₂ saved (1 PET bottle = 18g plastic = 27g CO₂), with instant QR sharing for spectators.',
      homeArchTitle: '3 Adaptive Operating Modes',
      arch1Badge: 'PRIMARY MODE',
      arch1Title: 'Gemini Robotics-ER 2 Live',
      arch1Desc: 'Real-time video & voice streaming with BLOCKING Function Calling for smooth autonomous gripping.',
      arch2Badge: 'FALLBACK 1',
      arch2Title: 'Vertex AI GenerateContent',
      arch2Desc: 'Automatically switches to resilient single-frame reasoning (thinking_level MEDIUM) when venue Wi-Fi fluctuates.',
      arch3Badge: 'FALLBACK 2 (OFFLINE)',
      arch3Title: 'YOLO26s Fine Tuned + OpenCV ArUco',
      arch3Desc: 'Runs 100% locally on GPU RTX 3050, detecting PET bottles and homing to the recycling bin via ArUco ID:0.',

      // Features Page (/features) & Scroll Cue
      scrollExplore: 'Scroll down to explore core tech',
      featuresHeroBadge: 'Technical Specs & Capabilities • EcoRover AI',
      featuresPageTitle1: 'Technology Deep Dive',
      featuresPageTitle2: 'Hardware, AI & Edge Cloud',
      featuresPageSub:
        'Explore EcoRover AI’s dual-layer microcontroller architecture, 3-tier resilient AI vision stack, 9600 bps UART protocol, and zero-cost Edge Cloud.',
      hwSpecEyebrow: 'STANDARD HARDWARE SPECS',
      hwSpecTitle: 'Pinout & 9600 bps UART Protocol',
      hwLayer1Title: 'Layer 1: Arduino Nano V3.0 (ATmega328P)',
      hwLayer2Title: 'Layer 2: ESP32-CAM & Command Protocol',

      // Footer
      footerDesc:
        'Autonomous AI recyclable waste collection robot for STEM Festival 2026–2027.',
      footerColExplore: 'Explore',
      footerColContact: 'Contact',
      footerLinkCockpit: 'Mission Cockpit',
      footerLinkLive: 'Live Impact Dashboard',
      footerCopyright: '© 2026 EcoRover AI. All rights reserved.',
      footerBackTop: 'Back to top ↑',

      // Cockpit Vision
      visionTitle: 'VISION STREAM & 35%–65% ALIGNMENT HUD',
      srcMock: 'Simulated Canvas',
      srcWebcam: 'Laptop Webcam',
      srcEsp32: 'ESP32-CAM',
      srcBackendAi: '🤖 Backend AI (:8000)',
      espIpPlaceholder: 'Rover IP (e.g. 192.168.4.1)',
      btnConnectEsp: 'Connect',
      hudZoneLabel: 'TARGET GRIP ZONE 35%–65%',
      hudCamLabel: 'NECK PAN',
      hudDistLabel: 'SONAR',
      hudModeMock: 'ANIMATED SIMULATION',
      hudModeWebcam: 'LIVE WEBCAM',
      hudModeEsp32: 'ESP32 MJPEG STREAM',
      hudModeBackendAi: 'BACKEND AI (:8000)',
      aiWsOnline: 'AI :8000 Online',
      aiWsOffline: 'AI :8000 Offline',
      aiPanelTitle: 'HYBRID AUTONOMOUS BRAIN (YOLO + GEMINI ER2)',
      optEngineHybrid: '⚡ Hybrid (Parallel)',
      yoloStreamInit: 'YOLO: Checking...',
      yoloStreamReady: 'YOLO Ready',
      yoloStreamErr: 'YOLO Error',
      er2StreamReady: 'ER-2 Ready',
      er2StreamCooldown: 'ER-2 Cooldown',
      er2Pacing: 'ER-2 Slot Wait',
      er2RpdFull: 'ER-2 Daily RPD Full',
      btnAmbientBoxes: '👁 YOLO Boxes',
      aiPromptPlaceholder: 'Natural command for AI (e.g. Prioritize clear PET bottles)...',
      btnSendPrompt: 'Set Prompt',
      btnTestAiFrame: '🔍 Test 1 Frame',
      btnAutoHuntOn: '🤖 Start 5-Phase Auto',
      btnAutoHuntOff: '⏹ Stop Auto-Hunt',
      btnLiveSessionOn: '⚡ Start Live Session',
      btnLiveSessionOff: '⏹ Stop Live Session',
      liveSessionIdle: 'LIVE: IDLE',
      liveSessionStreaming: 'LIVE: STREAMING',
      fsmP1: '1. Scan Trash',
      fsmP2: '2. Align Body',
      fsmP3: '3. Approach & Grab',
      fsmP4: '4. Find ArUco',
      fsmP5: '5. Return & Drop',
      aiReadoutIdle: 'AI idle — Run start_ai.bat then click "Test 1 Frame" or Start Auto.',
      visionTermTitle: 'OPENVINO & ER-2 TERMINAL (HYBRID)',
      visionTermWaiting: 'Waiting for OpenVINO / ER-2 events from Backend AI (:8000)...',
      camPresetTitle: 'SG90 Camera Neck (D11):',
      camLeft: '[1] Left 20° (C0)',
      camCenter: '[2] Center 90° (C1)',
      camRight: '[3] Right 160° (C2)',
      camSliderLabel: 'Free Angle P(10–170°):',

      // Cockpit Controls
      driveTitle: 'DRIVE & CLAW TELEOPERATION',
      driveHint: 'Use keys W/A/S/D, Space, G/E, Q, 1/2/3 or click controls',
      btnForward: 'FORWARD (F)',
      btnBackward: 'REVERSE (B)',
      btnLeft: 'LEFT (L)',
      btnRight: 'RIGHT (R)',
      btnStop: 'E-STOP (S)',
      btnGrip: 'GRIP ITEM (G)',
      btnDrop: 'RELEASE (D)',
      btnSensor: 'PING SONAR (Q)',
      stateIdle: 'STOPPED (S)',
      stateUnknown: 'STATE UNKNOWN',
      estopBadgeSending: 'SENDING E-STOP...',
      estopBadgeAck: 'STOP ACK RECEIVED (S)',
      estopBadgeSim: 'SIMULATOR STOP ONLY (S)',
      estopBadgeUnconfirmed: 'STOP UNCONFIRMED!',
      estopSendingMsg: 'Sending emergency stop (S) over HTTP...',
      estopAckMsg:
        'Controller ACK OK:STOP received (ESP32_HTTP). Note: software ACK cannot verify physical wheel stop.',
      estopSimMsg: 'Simulator stop only (SIMULATOR) — NOT confirmation that a physical rover stopped.',
      estopMockOnlyMsg:
        'Browser mock simulation stopped only — public pages cannot control a physical rover.',
      estopUnconfirmedMsg:
        'PHYSICAL ROVER STOP UNCONFIRMED — use the physical kill switch / cut power immediately if the rover is moving!',
      estopPublicBlocked:
        'Public pages cannot control the rover — open the local Cockpit (localhost) to operate.',
      estopReasonTimeout: 'HTTP timeout',
      estopReasonNetwork: 'Backend :8000 unreachable',
      estopReasonUnknownSource: 'unknown confirmation source',
      estopReasonInvalidReply: 'invalid reply',
      stateFwd: 'MOVING FWD (F)',
      stateBack: 'REVERSING (B)',
      stateLeft: 'TURNING LEFT (L)',
      stateRight: 'TURNING RIGHT (R)',
      stateGrip: 'GRIPPING (G)',
      stateDrop: 'RELEASING (D)',
      uartTitle: 'UART COMMAND LOG (9600 bps)',
      btnClearUart: 'Clear',

      // Cockpit Cloud Panel
      cloudTitle: 'CLOUD TELEMETRY & EVIDENCE LOG',
      cockpitAuthAuto: 'Authenticated via Google',
      cockpitAuthHint: 'Or enter x-ecorover-secret if not signed in as Operator/Admin:',
      secretLabel: 'Write Secret Header (x-ecorover-secret)',
      secretPlaceholder: 'Enter 32-hex secret from .dev.vars...',
      btnToggleSecret: 'Show/Hide',
      sessionLabel: 'Mission Session Title',
      sessionPlaceholder: 'e.g. STEM Final Round #1',
      btnNewSession: '+ New Session',
      activeSessionNone: 'No session selected',
      statItems: 'Items',
      statPlastic: 'Plastic (g)',
      statCo2: 'CO₂ Saved (g)',
      wasteTypeLabel: 'Collected Item Category',
      optPlasticBottle: 'PET Plastic Bottle (+18g plastic / +27g CO₂)',
      optPlasticCup: 'Plastic Cup / Box (+18g plastic / +27g CO₂)',
      optAluminumCan: 'Aluminum Can (+15g aluminum / +27g CO₂)',
      optPaper: 'Paper / Cardboard (+5g paper / +7.5g CO₂)',
      optOther: 'Other Recyclable (+18g plastic / +27g CO₂)',
      btnCaptureLog: '📸 Capture 320×240 & Upload Log',
      previewEmpty: 'The frame-test image appears here.',
      btnResetDemo: '🗑️ Reset Demo Data',
      confirmReset:
        'Are you sure you want to wipe all demo sessions and evidence logs from Firebase RTDB? (Admin accounts are preserved)',
      msgNeedSecret: 'Sign in with an authorized team account.',
      msgSessionCreated: 'Created new mission session:',
      msgLogSaved: 'Uploaded evidence log (+1 item) to Firebase RTDB!',
      msgResetDone: 'All demo data has been reset on Firebase RTDB.',
      msgWebcamErr: 'Unable to access Webcam. Staying on Simulated Canvas.',
      cameraOfflineWarn: 'ESP32-CAM stream is offline or stale — click Connect to reopen.',
      cameraLostWarn: 'ESP32-CAM feed lost — rover stopped & safety-latched. Click Connect once camera recovers.',
      cameraPublicBlocked: 'Public pages cannot load local rover video — open the local Cockpit (localhost).',

      // Live Page
      liveTitle: 'Real-Time Environmental Impact Dashboard',
      liveConnRtdb: 'LIVE FIREBASE RTDB',
      liveConnFallback: 'Worker sync',
      liveConnInit: 'CONNECTING REALTIME...',
      btnShowQr: '📱 QR Code',
      btnRefreshLive: '↻ Refresh',
      activeSessionPrefix: 'Active Session:',
      noActiveSession: 'Waiting for first collection mission...',
      metricItemsTitle: 'TOTAL RECYCLABLES COLLECTED',
      metricItemsUnit: 'items recovered',
      metricPlasticTitle: 'ESTIMATED PLASTIC RECYCLED',
      metricPlasticUnit: 'grams of plastic',
      metricCo2Title: 'ESTIMATED CO₂ EMISSIONS SAVED',
      metricCo2Unit: 'grams CO₂ equivalent',
      eduSimNote:
        'ℹ️ Educational simulation note: Environmental impact figures are estimated using the standard reference of 1 PET plastic bottle = 18g recycled plastic = 27g CO₂ saved for STEM educational demonstration.',
      chartTitle: 'WASTE CLASSIFICATION BREAKDOWN',
      catPlasticBottle: 'PET Plastic Bottle',
      catPlasticCup: 'Plastic Cup / Box',
      catAluminumCan: 'Aluminum Can',
      catPaper: 'Paper / Cardboard',
      catOther: 'Other Recyclable',
      galleryTitle: 'LATEST 20 EVIDENCE SNAPSHOTS',
      galleryEmpty:
        'No evidence photos logged yet. Open the Mission Cockpit (/cockpit) and capture an item to see instant live updates!',
      qrModalTitle: 'Scan QR Code for Mobile Live View',
      qrModalDesc:
        'Judges and spectators can scan this QR code to follow EcoRover AI collection metrics in real time.',
      btnCopyUrl: 'Copy Link',
      btnCopied: 'Copied!',
      btnCloseModal: 'Close',

      // Admin Page (/admin)
      adminPageTitle: 'System Admin Control Center',
      adminPageSub: 'Manage Google users, multi-tier RBAC permissions, telemetry logs, and security audit trails.',
      adminGateLoginTitle: 'Administrator Sign-In Required',
      adminGateLoginDesc:
        'The Admin Panel is restricted to authenticated Google accounts with Admin or Super Admin (Hidden Tier) privileges.',
      adminGateDeniedTitle: 'Insufficient Admin Privileges',
      adminGateDeniedDesc:
        'Your current account does not have Admin access. Ask a Super Admin to grant your role, or claim Super Admin using the system secret.',
      adminClaimTitle: 'Activate Super Admin (Hidden Tier)',
      adminClaimDesc:
        'Project Owner bootstrap: enter x-ecorover-secret (from .dev.vars / Cloudflare Secrets) once to promote your Google account to Super Admin.',
      adminClaimBtn: '👑 Claim Super Admin',
      adminSuperBannerTitle: 'Super Admin (Hidden Tier) Active',
      adminSuperBannerDesc:
        'You hold root governance: assign/revoke Admin, Operator, and Member roles, pre-authorize emails, and toggle stealth navbar badge.',
      adminStealthLabel: 'Stealth Hidden Tier (Display as ADMIN on navbar)',
      adminStatUsers: 'Total Users',
      adminStatPrivileged: 'Admins & Operators',
      adminStatItems: 'Logged Items',
      adminStatAudits: 'Audit Events',
      adminTabUsers: '👥 Users & Roles',
      adminTabPreassign: '✉️ Pre-Assign Email',
      adminTabData: '🗂️ Sessions & Logs',
      adminTabAiKeys: 'AI credentials',
      adminTabAudit: '🛡️ Audit Trail',
      roverLink: 'Robot link',
      frameSource: 'Camera',
      commandState: 'Command / ACK',
      lineState: 'Line / sonar',
      sortingState: 'Load / target marker',
      observedMarker: 'Markers seen / last drop',
      quotaState: 'Project quota / recovery',
      syncQueue: 'Sync queue',
      safetyBlocked: 'Safety blocked',
      linkOffline: 'Disconnected',
      liveDisabled: 'Live unavailable through proxy',
      needRoverView: 'Select the rover camera before starting autonomy.',
      aiSecretBindings: 'Manage credentials through Cloudflare secret bindings.',
      adminSearchPlaceholder: 'Search by name or Google email...',
      adminFilterAll: 'All',
      adminFilterSuper: 'Super Admin',
      adminFilterAdmin: 'Admin',
      adminFilterOperator: 'Operator',
      adminFilterUser: 'Member',
      adminFilterBanned: 'Banned',
      adminColUser: 'Google Account',
      adminColRole: 'Role',
      adminColPerms: 'Permissions',
      adminColStatus: 'Status',
      adminColLastLogin: 'Last Sign-In',
      adminColActions: 'Actions',
      adminBtnEdit: 'Manage',
      adminBtnProtected: 'Protected',
      adminStatusActive: 'Active',
      adminStatusBanned: 'Banned',
      adminEditModalTitle: 'Edit User Role & Permissions',
      adminRoleSelectLabel: 'Account Role',
      adminStatusSelectLabel: 'Account Status',
      adminPermsGroupLabel: 'Granular Permission Matrix',
      permDrive: 'Operate Cockpit (/cockpit)',
      permUpload: 'Capture & Upload Cloud Logs',
      permReset: 'Reset Demo Data',
      permManage: 'Access Admin Panel (/admin)',
      adminSaveBtn: 'Save Changes',
      adminCancelBtn: 'Cancel',
      adminPreassignTitle: 'Pre-Authorize Google Email',
      adminPreassignDesc:
        'Enter a teammate or teacher Gmail. As soon as they sign in with Google, they will automatically receive the assigned role.',
      adminPreassignEmailPlaceholder: 'e.g. stem.member@gmail.com',
      adminPreassignNotePlaceholder: 'Note (e.g. Hardware Lead)',
      adminPreassignSubmit: '+ Pre-Assign Role',
      adminPreassignEmpty: 'No pre-authorized emails yet.',
      adminAuditEmpty: 'No audit trail entries yet.',
      adminLogsEmpty: 'No evidence logs stored yet.',
      adminDeleteLogBtn: 'Delete',
      adminConfirmDeleteLog: 'Delete this evidence log and recalculate totals?'
    }
  };

  let currentLang = 'vi';
  try {
    const saved = localStorage.getItem('ecorover_lang');
    if (saved === 'vi' || saved === 'en') currentLang = saved;
  } catch {}

  function t(key) {
    return (DICT[currentLang] && DICT[currentLang][key]) || DICT.vi[key] || key;
  }

  function applyI18n() {
    document.documentElement.lang = currentLang;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      if (key) el.setAttribute('placeholder', t(key));
    });
    document.querySelectorAll('[data-lang-toggle]').forEach((langBtn) => {
      langBtn.innerHTML =
        currentLang === 'vi'
          ? '<span class="lang-active">VI</span><span class="lang-sep">/</span><span>EN</span>'
          : '<span>VI</span><span class="lang-sep">/</span><span class="lang-active">EN</span>';
    });
    window.dispatchEvent(new CustomEvent('ecorover:langchange', { detail: { lang: currentLang } }));
  }

  function setLang(lang) {
    currentLang = lang === 'en' ? 'en' : 'vi';
    try {
      localStorage.setItem('ecorover_lang', currentLang);
    } catch {}
    applyI18n();
  }

  function toggleLang() {
    setLang(currentLang === 'vi' ? 'en' : 'vi');
  }

  window.ECOROVER_I18N = {
    t,
    getLang: () => currentLang,
    setLang,
    toggleLang,
    applyI18n
  };

  document.addEventListener('DOMContentLoaded', () => {
    if (window.location.protocol === 'file:') {
      const warnEl = document.getElementById('fileProtocolBanner');
      if (warnEl) warnEl.hidden = false;
    }
    applyI18n();
  });
})();
