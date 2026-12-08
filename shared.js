// Hằng số dùng chung cho background.js (importScripts), bridge.js (content script) và popup.js
// youtube.com không nằm ở đây: trang tin cậy thì extension không chặn gì, kể cả quảng cáo video của YouTube
const PB_DEFAULT_WHITELIST = ['google.com', 'facebook.com', 'github.com'];
const PB_TEMP_ALLOW_MINUTES = 30;

// Dùng cho các lỗi đáng chú ý (rule mạng, lưu trữ...), để không thất bại trong im lặng
function pbLogWarning(context) {
    return (err) => console.warn(`[Popup & Overlay Blocker] ${context}:`, err);
}

// Tên miền người dùng nhập (có thể dán cả địa chỉ đầy đủ) -> dạng dùng trong danh sách, hoặc '' nếu không hợp lệ.
// Chỉ nhận chữ, số, dấu gạch và dấu chấm: các quy tắc mạng (requestDomains) từ chối mọi dạng khác
function pbNormalizeHost(input) {
    let host = String(input || '').trim().toLowerCase();
    host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^www\./, '').replace(/\.$/, '');
    if (host.length > 253) return '';
    return /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(host) ? host : '';
}

function pbHostInList(host, list) {
    return list.some(domain => host === domain || host.endsWith('.' + domain));
}

// Các trang đang được tạm bỏ chặn và chưa hết hạn. tempAllow có dạng { 'tinhte.vn': <thời điểm hết hạn ms> }
function pbActiveTempAllow(tempAllow) {
    const now = Date.now();
    return Object.keys(tempAllow || {}).filter(host => tempAllow[host] > now);
}
