(function () {
    const originalWindowOpen = window.open;
    const originalClick = HTMLElement.prototype.click;

    // Kênh handshake bảo mật riêng giữa inject.js (MAIN) và bridge.js (ISOLATED)
    let isSiteProtected = true;
    const sessionSecret = (window.crypto && window.crypto.randomUUID)
        ? window.crypto.randomUUID()
        : ('pb_' + Math.random().toString(36).substring(2) + Date.now().toString(36));

    window.addEventListener('__pb_sync_' + sessionSecret, function (e) {
        if (e.detail && typeof e.detail.active === 'boolean') {
            isSiteProtected = e.detail.active;
        }
    });

    window.dispatchEvent(new CustomEvent('__pb_handshake__', { detail: { token: sessionSecret } }));

    function isProtectionActive() {
        return isSiteProtected;
    }

    // Báo cho bridge.js chuyển tiếp tới background để cập nhật bộ đếm & badge
    function reportBlocked() {
        window.dispatchEvent(new CustomEvent('__pb_blocked_' + sessionSecret));
    }

    // Biến quản lý số lượng popup mở trong cùng một cử chỉ click (chống Popup Flooding) - dùng chung cho mọi frame
    let lastPopupTimestamp = 0;

    // YouTube phát hiện trình chặn quảng cáo qua việc quảng cáo không được tải rồi bắt gỡ tiện ích.
    // Cách êm nhất: bỏ thông tin quảng cáo khỏi dữ liệu trình phát trước khi YouTube đọc, nên trình phát không có gì để tải/đợi
    if (/(^|\.)youtube\.com$/.test(location.hostname)) {
        const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots'];
        const pruneAds = (obj) => {
            try {
                if (!isSiteProtected || !obj || typeof obj !== 'object') return obj;
                const target = obj.playerResponse && typeof obj.playerResponse === 'object' ? obj.playerResponse : obj;
                if (!('videoDetails' in target) && !('streamingData' in target) && !('playabilityStatus' in target)) return obj;
                AD_KEYS.forEach((k) => { if (k in target) delete target[k]; });
            } catch (_) { }
            return obj;
        };

        const nativeParse = JSON.parse;
        JSON.parse = new Proxy(nativeParse, {
            apply(fn, thisArg, args) { return pruneAds(Reflect.apply(fn, thisArg, args)); }
        });

        // Dữ liệu nhúng sẵn trong trang đầu tiên
        let initialResponse;
        try {
            Object.defineProperty(window, 'ytInitialPlayerResponse', {
                configurable: true,
                get() { return initialResponse; },
                set(v) { initialResponse = pruneAds(v); }
            });
        } catch (_) { }

        const nativeFetch = window.fetch;
        window.fetch = new Proxy(nativeFetch, {
            apply(fn, thisArg, args) {
                const promise = Reflect.apply(fn, thisArg, args);
                try {
                    const req = args[0];
                    const url = typeof req === 'string' ? req : (req && req.url) || '';
                    if (!isSiteProtected || !/\/youtubei\/v1\/(player|next|reel\/reel_item_watch)/.test(url)) return promise;
                    return promise.then((res) => res.clone().text().then((text) => {
                        let data;
                        try { data = nativeParse(text); } catch (_) { return res; }
                        pruneAds(data);
                        return new Response(JSON.stringify(data), { status: res.status, statusText: res.statusText, headers: res.headers });
                    }, () => res), (e) => { throw e; });
                } catch (_) {
                    return promise;
                }
            }
        });
    }

    // 1. Ghi đè & Kiểm soát window.open thông minh (Học hỏi từ uBlock Origin)
    // Bọc bằng Proxy để Function.prototype.toString vẫn trả về "[native code]", trang khó nhận biết extension
    function createGuardedOpen(targetWin, nativeOpen) {
        return new Proxy(nativeOpen, {
            apply(_, __, args) {
            const url = args[0];
            if (!isProtectionActive()) {
                return Reflect.apply(nativeOpen, targetWin, args);
            }

            // Kiểm tra cử chỉ người dùng qua navigator.userActivation (chuẩn Chromium)
            const hasUserGesture = navigator.userActivation && navigator.userActivation.isActive;
            const now = Date.now();

            // Nếu KHÔNG có cử chỉ bấm chuột từ người dùng -> Chặn 100% (Popunder, Timer popup)
            // blob:/data: không phải trang quảng cáo: đó là cách web app (Gemini, Docs...) trao file tải về sau khi xử lý bất đồng bộ
            const isFileUrl = typeof url === 'string' && /^\s*(blob:|data:(?!text\/html))/i.test(url);
            if (isFileUrl) return Reflect.apply(nativeOpen, targetWin, args);

            if (!hasUserGesture) {
                console.log('[Popup & Overlay Blocker] Đã chặn popup tự kích hoạt (Không có user gesture):', url);
                reportBlocked();
                return createDummyWindow();
            }

            // Chống Popup Flood: Người dùng bấm 1 cái nhưng trang web gọi window.open hàng loạt (>= 2 lần trong 800ms)
            if (now - lastPopupTimestamp < 800) {
                console.log('[Popup & Overlay Blocker] Đã chặn popup liên tiếp (Popup Flood):', url);
                reportBlocked();
                return createDummyWindow();
            }

            // Chặn các URL nguy hiểm hoặc rác
            if (url) {
                const trimmedUrl = String(url).trim().toLowerCase();
                if (trimmedUrl.startsWith('javascript:') || trimmedUrl === '#' || trimmedUrl === 'data:text/html') {
                    console.log('[Popup & Overlay Blocker] Đã chặn popup URL đáng ngờ:', url);
                    reportBlocked();
                    return createDummyWindow();
                }
            }

            // Ghi nhận thời điểm mở popup hợp lệ (OAuth Google/Facebook, Print, Xem trước)
            lastPopupTimestamp = now;

            // Chống chiêu trò Popunder (làm mờ popup ngay sau khi mở)
            try {
                const realWin = Reflect.apply(nativeOpen, targetWin, args);
                if (realWin) {
                    try {
                        realWin.focus();
                    } catch (_) { }
                }
                return realWin;
            } catch (err) {
                return createDummyWindow();
            }
            }
        });
    }

    // Trang hợp lệ hay bọc window.open bằng cách gán lại (viết lại URL, đo lường...). Ở chế độ strict, phép gán vào
    // thuộc tính chỉ đọc ném TypeError và dừng cả ứng dụng của trang, nên phải nhận phép gán.
    // Lớp bọc của trang chỉ nhận được hàm bảo vệ làm giá trị cũ, và không có cách nào lấy được window.open gốc,
    // nên hàm bảo vệ vẫn nằm trong chuỗi gọi. Không cho cấu hình lại: lần khóa thứ hai (iframe đã được khóa) sẽ ném TypeError và bị bỏ qua
    function lockWindowOpen(win, nativeOpen) {
        let current = createGuardedOpen(win, nativeOpen);
        Object.defineProperty(win, 'open', {
            configurable: false,
            enumerable: true,
            get() { return current; },
            set(value) { current = value; }
        });
    }

    lockWindowOpen(window, originalWindowOpen);

    // 1b. Chống lách qua iframe rỗng (about:blank): iframe.contentWindow.open(...) dùng window.open gốc của frame con.
    // Content script có thể chưa kịp chạy trong frame vừa tạo, nên khóa window.open của frame con ngay khi trang truy cập nó.
    function guardFrameWindow(win) {
        if (!win || win === window) return;
        try {
            const nativeOpen = win.open; // Frame khác origin sẽ ném SecurityError -> bỏ qua
            lockWindowOpen(win, nativeOpen); // Đã khóa rồi (non-configurable) sẽ ném TypeError -> bỏ qua
        } catch (_) { }
    }

    [window.HTMLIFrameElement, window.HTMLFrameElement, window.HTMLObjectElement].forEach(function (Ctor) {
        if (!Ctor) return;
        const winDesc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'contentWindow');
        if (winDesc && winDesc.get) {
            Object.defineProperty(Ctor.prototype, 'contentWindow', {
                configurable: winDesc.configurable,
                enumerable: winDesc.enumerable,
                get: new Proxy(winDesc.get, {
                    apply(nativeGet, thisArg) {
                        const win = Reflect.apply(nativeGet, thisArg, []);
                        guardFrameWindow(win);
                        return win;
                    }
                })
            });
        }
        const docDesc = Object.getOwnPropertyDescriptor(Ctor.prototype, 'contentDocument');
        if (docDesc && docDesc.get) {
            Object.defineProperty(Ctor.prototype, 'contentDocument', {
                configurable: docDesc.configurable,
                enumerable: docDesc.enumerable,
                get: new Proxy(docDesc.get, {
                    apply(nativeGet, thisArg) {
                        const doc = Reflect.apply(nativeGet, thisArg, []);
                        if (doc) guardFrameWindow(doc.defaultView);
                        return doc;
                    }
                })
            });
        }
    });

    function createDummyWindow() {
        return {
            closed: false,
            focus: function () { },
            blur: function () { },
            close: function () { },
            postMessage: function () { },
            location: { href: '', replace: function () { }, reload: function () { } },
            document: { write: function () { }, open: function () { }, close: function () { } }
        };
    }

    // 2. Chặn tự động click vào thẻ <a> ẩn NHƯNG không chặn tải file blob/data/download
    // Cho phép gán lại (như thuộc tính gốc) vì trang hợp lệ có thể bọc click(); xem lockWindowOpen
    Object.defineProperty(HTMLElement.prototype, 'click', {
        configurable: true,
        writable: true,
        value: new Proxy(originalClick, {
            apply(nativeClick, element, args) {
                if (isProtectionActive() && element && element.tagName === 'A') {
                    const href = element.getAttribute('href') || '';
                    const isDownload = element.hasAttribute('download') ||
                        href.startsWith('blob:') ||
                        href.startsWith('data:');

                    // Cho phép 100% các hành vi xuất/tải file từ web app (Google Docs, Canvas, Excel, PDF...)
                    if (isDownload) {
                        return Reflect.apply(nativeClick, element, args);
                    }

                    const hasUserGesture = navigator.userActivation && navigator.userActivation.isActive;
                    // Nếu JS tự động bấm vào link mở tab mới mà không có tương tác người dùng -> Chặn!
                    if (!hasUserGesture && (element.target === '_blank' || !element.isConnected)) {
                        console.log('[Popup & Overlay Blocker] Đã chặn JS tự động click mở tab ẩn:', href);
                        reportBlocked();
                        return;
                    }
                }
                return Reflect.apply(nativeClick, element, args);
            }
        })
    });

    // 3. Chặn sự kiện click giả mạo & Chống Reverse Tabnabbing (Tab Hijacking)
    window.addEventListener('click', function (e) {
        if (!isProtectionActive()) return;

        const anchor = e.target instanceof Element ? e.target.closest('a') : null;
        if (!anchor) return;

        // Chỉ chặn click giả lập (dispatchEvent) nhắm vào link mở tab mới.
        // Các click giả lập khác (input.click() mở hộp chọn file, dropdown của React/Vue...) phải được giữ nguyên.
        if (!e.isTrusted) {
            const href = anchor.getAttribute('href') || '';
            const isDownload = anchor.hasAttribute('download') || /^(blob:|data:)/i.test(href);
            if (anchor.target === '_blank' && !isDownload) {
                e.stopImmediatePropagation();
                e.preventDefault();
                reportBlocked();
            }
            return;
        }

        // Ngăn chặn Tab Hijacking: Ép buộc thêm rel="noopener noreferrer" cho mọi link target="_blank"
        if (anchor.target === '_blank') {
            const rel = (anchor.getAttribute('rel') || '').toLowerCase();
            if (!rel.includes('noopener')) {
                anchor.setAttribute('rel', (rel + ' noopener noreferrer').trim());
            }
        }

        // Chặn link target="_blank" có href là javascript: hoặc #
        if (anchor.target === '_blank' && anchor.href) {
            try {
                const targetUrl = new URL(anchor.href, window.location.href);
                if (targetUrl.protocol === 'javascript:' || anchor.getAttribute('href') === '#') {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                }
            } catch (err) { }
        }
    }, true);

    // 4. Cơ chế vô hiệu hóa thư viện phát hiện chặn quảng cáo nâng cao (Anti-Adblock Defusers)
    try {
        window.canRunAds = true;
        window.isAdBlockActive = false;
        window.adblockEnabled = false;
        window.google_ad_status = 1;

        const fakeFab = {
            check: function () { return false; },
            clearEvent: function () { return this; },
            on: function (detected, fn) {
                if (!detected && typeof fn === 'function') fn();
                return this;
            },
            onDetected: function () { return this; },
            onNotDetected: function (fn) {
                if (typeof fn === 'function') setTimeout(fn, 1);
                return this;
            },
            setOption: function () { return this; }
        };

        window.fuckAdBlock = fakeFab;
        window.FuckAdBlock = fakeFab;
        window.blockAdBlock = fakeFab;
        window.BlockAdBlock = fakeFab;
        window.snigelPubConf = window.snigelPubConf || {};
    } catch (e) { }

    // 5. Tự động giải phóng thanh cuộn nếu website cố tình khóa scroll khi phát hiện chặn quảng cáo
    const unlockScroll = () => {
        try {
            if (!isProtectionActive()) return;
            const body = document.body;
            const docEl = document.documentElement;
            if (body && (getComputedStyle(body).overflow === 'hidden' || getComputedStyle(docEl).overflow === 'hidden')) {
                const hasAdBlockOverlay = document.querySelector('[class*="adblock"], [id*="adblock"], [class*="overlay-ad"]');
                if (hasAdBlockOverlay) {
                    body.style.setProperty('overflow', 'auto', 'important');
                    docEl.style.setProperty('overflow', 'auto', 'important');
                }
            }
        } catch (err) { }
    };

    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', unlockScroll);
    } else {
        unlockScroll();
    }
    setTimeout(unlockScroll, 1000);
    setTimeout(unlockScroll, 2500);
})();
