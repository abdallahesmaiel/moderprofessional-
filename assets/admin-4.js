
        // ============================================================
        // ===== Firebase Imports =====
        // ============================================================
        import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";
        import { getDatabase, ref, get, set, push, update, remove, onValue, runTransaction } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-database.js";
        import { getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged, setPersistence, browserLocalPersistence, browserSessionPersistence } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
        import { getMessaging, getToken, onMessage, isSupported as isMessagingSupported } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging.js";

        // ============================================================
        // ===== Firebase Configuration =====
        // ============================================================
        const firebaseConfig = {
            apiKey: "AIzaSyARX12v1lvgKaFhIoYWRtv1Nqxpt8zz8HE",
            authDomain: "rashfa-9d95d.firebaseapp.com",
            databaseURL: "https://rashfa-9d95d-default-rtdb.asia-southeast1.firebasedatabase.app",
            projectId: "rashfa-9d95d",
            storageBucket: "rashfa-9d95d.firebasestorage.app",
            messagingSenderId: "973516999258",
            appId: "1:973516999258:web:e71f8d42efd8e461e0a663"
        };

        let app = null, database = null, auth = null;
        let firebaseReady = false, firebaseInitError = null;

        // ============================================================
        // ===== Admin Notifications / Firebase Cloud Messaging =====
        // ============================================================
        let messaging = null;
        let pushRegistration = null;
        let pushInitialized = false;
        let pushListenersInitialized = false;
        let pushToken = '';
        try { pushToken = localStorage.getItem('admin_fcm_token') || ''; } catch (_) {}
        const FCM_VAPID_KEY = 'BBewszrMAow4Jtcb1B8TxTQRKsWgaTTHJYT1z-73DqlUkpnsMeMuoEE7qHLaoELdM68RgSjAu7aZcwqCvjuRHqs'; // Firebase Web Push VAPID public key.

        // ===== تنبيهات الطلبات على تليفون صاحب المتجر (Web Push من المتجر) =====
        // المتجر يبعت كل طلب جديد لكل صف في pushSubs. الصفوف بتتكتب من هنا بصلاحية
        // الأدمن المسجّل دخوله، فمش محتاج مفتاح بوت في إعدادات Vercel.
        // مفتاح VAPID لازم يكون نفس مفتاح المتجر، وإلا Google يرفض الإرسال.
        const ORDER_PUSH_VAPID_KEY = 'BPBjPY6hA-mxx72IkGyYry0dqO0lcctmCuzjYPnS_MKNMiloc_oHWkv3koD6ohelx1IfdN4cX2C_y2Rue1YhhxU';
        const ORDER_PUSH_ROOT = 'pushSubs';

        function orderPushKeyToU8(base64) {
            const pad = new Array(5 - (base64.length % 4 || 4)).join('=');
            const s = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
            const raw = atob(s);
            const out = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
            return out;
        }

        function orderPushSubId(endpoint) {
            return crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(endpoint)))
                .then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 40));
        }

        // يشترك في Web Push بمفتاح المتجر ويكتب الصف في pushSubs.
        // لو الجهاز عليه اشتراك قديم بمفتاح تاني (مفتاح Firebase Messaging) بنستبدله،
        // لأن تسجيل واحد ما بيقدرش يحمل اشتراكين.
        async function ensureOrderAlertSubscription(registration) {
            if (!database || !currentUser?.uid) return { ok: false, reason: 'no_user' };
            if (!registration || !('PushManager' in window)) return { ok: false, reason: 'unsupported' };
            if (!('Notification' in window) || Notification.permission !== 'granted') return { ok: false, reason: 'permission' };
            try {
                const wanted = orderPushKeyToU8(ORDER_PUSH_VAPID_KEY);
                let sub = await registration.pushManager.getSubscription();
                if (sub) {
                    const cur = sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
                    const same = cur && cur.length === wanted.length && cur.every((v, i) => v === wanted[i]);
                    if (!same) { await sub.unsubscribe().catch(() => {}); sub = null; }
                }
                if (!sub) {
                    sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
                }
                const json = sub.toJSON();
                const id = await orderPushSubId(json.endpoint);
                await set(ref(database, `${ORDER_PUSH_ROOT}/${id}`), {
                    endpoint: json.endpoint,
                    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
                    label: 'admin',
                    ua: (navigator.userAgent || '').slice(0, 200),
                    createdAt: Date.now()
                });
                return { ok: true, id };
            } catch (e) {
                console.warn('Order alert subscription failed:', e);
                return { ok: false, reason: (e && e.message) || 'error' };
            }
        }
        const PUSH_TOKEN_ROOT = 'adminNotificationTokens';
        const knownOrderIds = new Set();
        const knownReturnRequestIds = new Set();
        const previousLowStockState = new Map();
        let pushDatabaseInitialized = false;

        function notificationText(value, fallback = '') {
            const s = String(value ?? '').trim();
            return s || fallback;
        }

        async function showLocalNotification(title, body, data = {}) {
            try {
                if (!('Notification' in window) || Notification.permission !== 'granted') return false;
                const registration = window.pushServiceWorkerRegistration || await getPushServiceWorkerRegistration();
                if (!registration) return false;
                await registration.showNotification(notificationText(title, 'تنبيه لوحة التحكم'), {
                    body: notificationText(body, 'لديك تحديث جديد.'),
                    icon: './notification-icon-512.png',
                    badge: './notification-96.png',
                    tag: notificationText(data.tag, 'admin-pro-notification'),
                    renotify: true,
                    dir: 'rtl',
                    lang: 'ar',
                    data: { ...data, url: data.url || './index.html' }
                });
                return true;
            } catch (e) {
                console.warn('Notification display failed:', e);
                return false;
            }
        }

        async function getPushServiceWorkerRegistration() {
            if (!('serviceWorker' in navigator)) return null;
            if (pushRegistration) return pushRegistration;
            try {
                pushRegistration = await navigator.serviceWorker.ready;
                return pushRegistration;
            } catch (e) {
                console.warn('Service Worker is not ready for notifications:', e);
                return null;
            }
        }

        function safeTokenKey(token) {
            return String(token || '').replace(/[.#$\[\]/]/g, '_').slice(0, 500);
        }

        async function savePushToken(token) {
            if (!token || !database || !currentUser?.uid) return false;
            pushToken = token;
            try { localStorage.setItem('admin_fcm_token', token); } catch (_) {}
            const key = safeTokenKey(token);
            if (!key) return false;
            try {
                await set(ref(database, `${PUSH_TOKEN_ROOT}/${currentUser.uid}/${key}`), {
                    token,
                    uid: currentUser.uid,
                    userAgent: navigator.userAgent || '',
                    platform: navigator.platform || '',
                    updatedAt: Date.now()
                });
                pushToken = token;
                return true;
            } catch (e) {
                console.warn('Could not save FCM token:', e);
                return false;
            }
        }

        async function initFirebaseMessaging() {
            if (pushInitialized && messaging) return true;
            if (!firebaseReady || !app || !currentUser) return false;
            try {
                const supported = await isMessagingSupported();
                if (!supported) {
                    console.warn('Firebase Messaging is not supported in this browser.');
                    return false;
                }
                messaging = getMessaging(app);
                pushInitialized = true;

                if (!pushListenersInitialized) {
                    onMessage(messaging, (payload) => {
                        const n = payload?.notification || {};
                        const d = payload?.data || {};
                        showLocalNotification(
                            n.title || d.title || 'تنبيه من لوحة التحكم',
                            n.body || d.body || 'لديك تحديث جديد.',
                            d
                        );
                    });
                    pushListenersInitialized = true;
                }

                return true;
            } catch (e) {
                pushInitialized = false;
                console.warn('Firebase Messaging initialization failed:', e);
                return false;
            }
        }

        async function enablePushNotifications() {
            const btn = document.getElementById('enableNotificationsBtn');
            try {
                if (!firebaseReady || !currentUser) {
                    showToast('⚠️ سجّل الدخول أولاً', 'warning');
                    return;
                }
                if (!('Notification' in window)) {
                    showToast('⚠️ هذا المتصفح لا يدعم إشعارات الويب', 'warning');
                    return;
                }
                if (Notification.permission === 'denied') {
                    showToast('⚠️ الإشعارات محظورة من إعدادات المتصفح', 'warning');
                    updateNotificationButton();
                    return;
                }

                if (btn) {
                    btn.disabled = true;
                    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري التفعيل...';
                }

                const permission = Notification.permission === 'granted'
                    ? 'granted'
                    : await Notification.requestPermission();

                if (permission !== 'granted') {
                    showToast('⚠️ لم يتم السماح بالإشعارات', 'warning');
                    return;
                }

                const sw = await getPushServiceWorkerRegistration();
                if (!sw) {
                    showToast('⚠️ خدمة PWA غير جاهزة؛ أعد فتح الصفحة بعد التأكد من وجود sw.js', 'warning');
                    return;
                }

                // ١) تنبيهات الطلبات على هذا الجهاز — ده اللي المتجر بيبعت عليه فعلًا.
                const orderAlerts = await ensureOrderAlertSubscription(sw);
                updateNotificationButton();

                // ٢) رمز Firebase Messaging القديم: لو فشل مايمنعش تنبيهات الطلبات.
                try {
                    const ready = await initFirebaseMessaging();
                    if (ready) {
                        const options = { serviceWorkerRegistration: sw };
                        if (FCM_VAPID_KEY) options.vapidKey = FCM_VAPID_KEY;
                        const token = await getToken(messaging, options);
                        if (token) {
                            pushToken = token;
                            try { localStorage.setItem('admin_fcm_token', token); } catch (_) {}
                            await savePushToken(token);
                        }
                    }
                } catch (e) {
                    console.warn('FCM token unavailable (order alerts unaffected):', e);
                }

                updateNotificationButton();
                if (orderAlerts && orderAlerts.ok) {
                    showToast('🔔 تم تفعيل تنبيهات الطلبات على هذا الجهاز');
                } else {
                    showToast('⚠️ الإشعارات مفعّلة لكن تعذر تسجيل الجهاز لتنبيهات الطلبات: ' + ((orderAlerts && orderAlerts.reason) || 'خطأ غير معروف'), 'warning');
                }
                updateNotificationButton();
            } catch (e) {
                console.error('Enable notifications failed:', e);
                showToast('❌ تعذر تفعيل الإشعارات: ' + (e?.message || 'خطأ غير معروف'), 'error');
            } finally {
                updateNotificationButton();
            }
        }
        window.enablePushNotifications = enablePushNotifications;

        function updateNotificationButton() {
            const btn = document.getElementById('enableNotificationsBtn');
            if (!btn) return;
            // مهم: لا نخفي الزر على الهاتف حتى لو كان المتصفح لا يدعم Notification.
            // كان إخفاؤه هو سبب عدم ظهور زر الإشعارات في بعض الأجهزة.
            btn.style.display = 'inline-flex';
            btn.disabled = false;
            if (!('Notification' in window)) {
                btn.className = 'btn btn-warning btn-sm';
                btn.innerHTML = '<i class="fa-solid fa-bell"></i> الإشعارات غير مدعومة';
                btn.title = 'هذا المتصفح لا يدعم إشعارات الويب؛ استخدم Chrome أو Edge';
                btn.disabled = true;
                return;
            }
            btn.title = '';
            if (Notification.permission === 'granted' && pushToken) {
                btn.className = 'btn btn-success btn-sm';
                btn.innerHTML = '<i class="fa-solid fa-bell"></i> الإشعارات مفعلة';
            } else if (Notification.permission === 'denied') {
                btn.className = 'btn btn-danger btn-sm';
                btn.innerHTML = '<i class="fa-solid fa-bell-slash"></i> الإشعارات محظورة';
            } else {
                btn.className = 'btn btn-warning btn-sm';
                btn.innerHTML = '<i class="fa-solid fa-bell"></i> تفعيل الإشعارات';
            }
        }

        function setupPushDatabaseNotifications() {
            if (pushDatabaseInitialized || !database) return;
            pushDatabaseInitialized = true;

            // الطلبات الجديدة فقط — لا نرسل إشعاراً لكل الطلبات القديمة عند فتح اللوحة.
            onValue(ref(database, 'orders'), (snap) => {
                const d = snap.exists() ? (snap.val() || {}) : {};
                const ids = Object.keys(d);

                if (!window._pushOrdersPrimed) {
                    ids.forEach(id => knownOrderIds.add(id));
                    window._pushOrdersPrimed = true;
                    return;
                }

                ids.forEach(id => {
                    if (knownOrderIds.has(id)) return;
                    knownOrderIds.add(id);
                    const o = d[id] || {};
                    try { window.playNewOrderSound?.(); showToast('🛒 وصل طلب جديد من ' + notificationText(o.recipientName, 'عميل'), 'info'); } catch (_) {}
                    showLocalNotification(
                        '🛒 طلب جديد',
                        `${notificationText(o.recipientName, 'عميل جديد')} — ${notificationText(o.invoiceCode || o.invoiceNumber || id, 'طلب جديد')}${o.total != null ? ` — ${Number(o.total || 0).toFixed(2)} ج` : ''}`,
                        { type: 'order', id, tag: `order-${id}` }
                    );
                });
            }, (e) => console.warn('Orders notification listener failed:', e));

            // طلبات المرتجع الجديدة التي تكون حالتها pending فقط.
            onValue(ref(database, 'returnRequests'), (snap) => {
                const d = snap.exists() ? (snap.val() || {}) : {};
                const ids = Object.keys(d);

                if (!window._pushReturnsPrimed) {
                    ids.forEach(id => knownReturnRequestIds.add(id));
                    window._pushReturnsPrimed = true;
                    return;
                }

                ids.forEach(id => {
                    if (knownReturnRequestIds.has(id)) return;
                    knownReturnRequestIds.add(id);
                    const r = d[id] || {};
                    if (r.status !== 'pending') return;
                    showLocalNotification(
                        '↩️ طلب إرجاع جديد',
                        `${notificationText(r.customerName || r.recipientName, 'عميل')} — ${notificationText(r.invoiceCode || r.orderId || id, 'طلب إرجاع')}`,
                        { type: 'return', id, tag: `return-${id}` }
                    );
                });
            }, (e) => console.warn('Return notification listener failed:', e));

            // تنبيه المخزون فقط عند انتقال المنتج من حالة سليمة إلى منخفض/نافد.
            onValue(ref(database, 'products'), (snap) => {
                const d = snap.exists() ? (snap.val() || {}) : {};
                const ids = Object.keys(d);

                if (!window._pushProductsPrimed) {
                    ids.forEach(id => {
                        const p = d[id] || {};
                        const qty = Number(p.quantity || 0);
                        const initial = Number(p.initialStock || p.quantity || 0);
                        const low = qty <= Math.max(1, Math.ceil(initial * 0.05));
                        previousLowStockState.set(id, low);
                    });
                    window._pushProductsPrimed = true;
                    return;
                }

                ids.forEach(id => {
                    const p = d[id] || {};
                    const qty = Number(p.quantity || 0);
                    const initial = Number(p.initialStock || p.quantity || 0);
                    const low = qty <= Math.max(1, Math.ceil(initial * 0.05));
                    const wasLow = previousLowStockState.get(id) === true;
                    previousLowStockState.set(id, low);

                    if (low && !wasLow) {
                        const title = qty <= 0 ? '⛔ المنتج نفد' : '⚠️ المخزون منخفض';
                        showLocalNotification(
                            title,
                            `${notificationText(p.name, 'منتج')} — المتبقي: ${Math.max(0, qty)}`,
                            { type: 'stock', id, tag: `stock-${id}` }
                        );
                    }
                });

                // المنتجات المحذوفة.
                for (const id of Array.from(previousLowStockState.keys())) {
                    if (!Object.prototype.hasOwnProperty.call(d, id)) previousLowStockState.delete(id);
                }
            }, (e) => console.warn('Products notification listener failed:', e));
        }

        try {
            app = initializeApp(firebaseConfig);
            database = getDatabase(app);
            auth = getAuth(app);
            firebaseReady = true;
        } catch (error) {
            firebaseInitError = error;
            console.error('Firebase initialization failed:', error);
        }

        function firebaseErrorMessage(error, fallback = 'تعذر الاتصال بقاعدة البيانات') {
            const code = String(error?.code || '');
            const message = String(error?.message || '');
            if (code.includes('permission-denied')) return '❌ ليس لديك صلاحية للوصول';
            if (code.includes('network') || message.toLowerCase().includes('network')) return '❌ تعذر الاتصال بـ Firebase';
            if (code.includes('auth/invalid-credential')) return '❌ البريد أو كلمة المرور غير صحيحة';
            if (code.includes('auth/user-not-found')) return '❌ المستخدم غير موجود';
            if (code.includes('auth/wrong-password')) return '❌ كلمة المرور غير صحيحة';
            if (code.includes('auth/too-many-requests')) return '❌ محاولات كثيرة، انتظر قليلاً';
            return fallback;
        }

        // ============================================================
        // ===== Page Loading =====
        // ============================================================
        function ensurePageLoadingOverlay() {
            let el = document.getElementById('pageLoadingOverlay');
            if (el) return el;
            el = document.createElement('div');
            el.id = 'pageLoadingOverlay';
            el.className = 'page-loading-overlay';
            el.innerHTML = '<div class="page-loading-card"><div class="page-loading-spinner"></div><div class="page-loading-title" id="pageLoadingTitle">جاري الحفظ...</div><div class="page-loading-subtitle" id="pageLoadingSubtitle">يرجى الانتظار</div></div>';
            document.body.appendChild(el);
            return el;
        }
        
        function showPageLoading(title='جاري الحفظ...', subtitle='يرجى الانتظار') {
            const el = ensurePageLoadingOverlay();
            document.getElementById('pageLoadingTitle').textContent = title;
            document.getElementById('pageLoadingSubtitle').textContent = subtitle;
            el.classList.add('show');
            document.body.classList.add('is-busy');
        }
        
        function hidePageLoading() {
            document.getElementById('pageLoadingOverlay')?.classList.remove('show');
            document.body.classList.remove('is-busy');
        }
        
        function setButtonLoading(btn, loadingText='جاري الحفظ...') {
            if (!btn) return () => {};
            const original = btn.innerHTML;
            btn.disabled = true;
            btn.classList.add('is-loading');
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ' + loadingText;
            return () => {
                btn.disabled = false;
                btn.classList.remove('is-loading');
                btn.innerHTML = original;
            };
        }

        // ============================================================
        // ===== Configs =====
        // ============================================================
        const EMAILJS_CONFIG = {
            PUBLIC_KEY: 'WwsyznCAitoTGWICk',
            SERVICE_ID: 'service_57jhjvj',
            TEMPLATE_ID: 'template_ihnxbyd'
        };

        const CLOUDINARY_CLOUD_NAME = 'dzprjrvu7';
        const CLOUDINARY_UPLOAD_PRESET = 'rashfa_preset';
        const CLOUDINARY_API_KEY = '671577839241732';
        const CLOUDINARY_UPLOAD_URL = `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`;
        const CORS_PROXY = 'https://corsproxy.io/?';

        const CONVOBEST_CONFIG = {
            instanceId: 'aa7a2d79-0d6b-4320-a16d-6147035e2989',
            apiToken: '979f73cd13bc0153b326f95f28f376f3',
            apiUrl: 'https://api.convobest.com/v1/messages/send'
        };

        const CATEGORIES = [
            { id: 'مستلزمات شخصية', icon: 'fa-shopping-basket', emoji: '🛒', label: 'بقالة' },
            { id: 'ألعاب وإكسسوارات', icon: 'fa-gamepad', emoji: '🎮', label: 'ألعاب و اكسسوارات' },
            { id: 'أجهزة كهربائية', icon: 'fa-plug', emoji: '🔌' },
            { id: 'أجهزة شخصية', icon: 'fa-mobile-screen', emoji: '📱' },
            { id: 'عناية طبيعية', icon: 'fa-leaf', emoji: '🌿' },
            { id: 'ملابس', icon: 'fa-shirt', emoji: '👕' }
        ];

        const PAYMENT_METHODS = {
            'cod': { name: 'الدفع عند الاستلام', icon: 'fa-hand-holding-dollar', color: '#9ca3af', badge: 'payment-cod' },
            'vodafone': { name: 'فودافون كاش', icon: 'fa-mobile-screen', color: '#dc2626', badge: 'payment-vodafone' },
            'etisalat': { name: 'اتصالات كاش', icon: 'fa-mobile-screen', color: '#059669', badge: 'payment-etisalat' },
            'orange': { name: 'أورنج كاش', icon: 'fa-mobile-screen', color: '#ff6600', badge: 'payment-orange' },
            'we': { name: 'وي بي', icon: 'fa-building-columns', color: '#7B3FAF', badge: 'payment-we' },
            'instapay': { name: 'إنستا باي', icon: 'fa-bolt', color: '#00BFA5', badge: 'payment-instapay' },
            'bank': { name: 'تحويل بنكي', icon: 'fa-university', color: '#2E7D32', badge: 'payment-bank' },
            'visa': { name: 'فيزا كارد', icon: 'fa-cc-visa', color: '#1e40af', badge: 'payment-visa' }
        };

        const ADMIN_UIDS = ['bGaNd7dz74VaffyUlkWwAl9BTCq2', 'GYfllL1eBmgtbF6mc2dCHnyWhXp2'];
        const STATUS_FLOW = ['pending', 'accepted', 'delivering', 'delivered'];
        
        // ✅ ثوابت المؤقتات (المطلوبة)
        const DELETE_FROM_PAGE_MINUTES = 5; // اختفاء الطلبات المكتملة/طلبات المتجر من صفحة الطلبات فقط
        const REJECTED_RETURN_HIDE_MINUTES = 10; // اختفاء المرتجعات المرفوضة من صفحة المرتجعات
        const DELETE_FROM_DB_HOURS = 24; // حذف من قاعدة البيانات
        const RETURN_WINDOW_HOURS = 24; // نافذة الاسترجاع للعميل

        // ============================================================
        // ===== State =====
        // ============================================================
        let allOrders = [];
        let allProducts = [];
        let allCoupons = [];
        let allMessages = [];
        let allPromoSlides = [];
        
        // ✅ timers for hiding from page only (5 minutes)
        let hideFromPageTimers = {};
        let hideFromPageCountdowns = {};
        
        // ✅ timers for deleting from DB (24 hours)
        let deleteFromDBTimers = {};
        let deletingOrderIds = new Set();
        let rejectedReturnHideTimers = {};
        let rejectedReturnHideCountdowns = {};
        
        let previousStatuses = {};
        let currentFilter = 'all';
        let currentOrderQuery = '';
        let productsListener = null;
        let selectedProductImage = null;
        window.selectedProductImageMeta = null;
        let selectedLogoImage = null;
        let selectedPromoImage = null;
        let currentUser = null;
        let analyticsCache = null;
        // وقت تصفير المبيعات الشهرية الحالي؛ يمنع إعادة احتساب الطلبات القديمة بعد التصفير.
        let monthlySalesClearedAt = 0;
        let monthlySalesClearedMonthKey = '';
        let messageLog = [];
        let currentCategoryFilter = 'all';
        let currentSearchQuery = '';
        let currentDiscountType = 'none';
        let editCurrentDiscountType = 'none';

        let messageAutomationSettings = { enabled: true };
        let invoiceSettings = {
            storeName: 'بروفيشنال', storePhone: '', storeAddress: '',
            showStoreName: true, showStorePhone: false, showStoreAddress: false,
            showBarcode: true, showQR: false, qrContent: '',
            taxEnabled: false, taxRate: 0, taxMode: 'invoice'
        };

        let barcodeScannerStream = null;
        let barcodeScannerReader = null;
        let barcodeScannerLoop = false;
        let barcodeScannerTarget = 'add';
        let barcodeScannedValue = '';
        let barcodeLastCandidate = '';
        let barcodeCandidateHits = 0;

        const deductedOrders = new Set();
        const deductingOrders = new Set();

        let flashSaleSettings = {
            status: 'active', duration: 24, count: 4, autoReset: true,
            minDiscount: 5, sortOrder: 'highest-discount', showOutOfStock: false,
            endTime: Date.now() + 24 * 60 * 60 * 1000
        };
        let flashSaleEndTime = Date.now() + 24 * 60 * 60 * 1000;

        const defaultWalletNumbers = {
            vodafone: '01097570965', etisalat: '01152321199', orange: '01234567890',
            we: '01012345678', instapay: '01098765432',
            bank: 'EG28 1234 5678 9012 3456 7890', visa: '0000-0000-0000-0000'
        };
        let walletNumbers = { ...defaultWalletNumbers };

        let returnsCache = [];
        let returnRequestsCache = [];
        let currentReturnsTab = 'requests';

        // ✅ Hidden orders IDs (الطلبات المخفية من الصفحة لمدة 5 دقائق)
        let hiddenOrderIds = new Set();

        // ============================================================
        // ===== Utility Functions =====
        // ============================================================
        function showToast(msg, type = 'success') {
            const c = document.getElementById('toastContainer');
            if (!c) return;
            const t = document.createElement('div');
            t.className = `toast toast-${type}`;
            const icons = { success: 'check-circle', error: 'exclamation-circle', warning: 'exclamation-triangle', info: 'info-circle' };
            const ic = document.createElement('i'); ic.className = `fa-solid fa-${icons[type] || 'info-circle'}`;
            const tx = document.createElement('span'); tx.textContent = msg; t.append(ic, tx);
            c.appendChild(t);
            setTimeout(() => {
                t.style.opacity = '0';
                t.style.transform = 'translateX(120px)';
                setTimeout(() => t.remove(), 300);
            }, 3500);
        }

        function formatTime(s) {
            const m = Math.floor(s / 60);
            const sec = s % 60;
            return `${m}:${sec.toString().padStart(2, '0')}`;
        }

        function formatTimeLong(s) {
            const h = Math.floor(s / 3600);
            const m = Math.floor((s % 3600) / 60);
            const sec = s % 60;
            if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`;
            return `${m}:${sec.toString().padStart(2, '0')}`;
        }

        function formatPhoneNumber(phone) {
            if (!phone) return '';
            let c = phone.replace(/[^0-9]/g, '');
            if (c.startsWith('01') && c.length === 11) c = '20' + c.substring(1);
            else if (c.startsWith('0')) c = '20' + c.substring(1);
            return c;
        }

        function calculateFinalPrice(bp, dt, dv) {
            if (!dt || dt === 'none' || !dv) return bp;
            const p = parseFloat(bp) || 0;
            const v = parseFloat(dv) || 0;
            if (dt === 'amount') return Math.max(0, p - v);
            if (dt === 'percent') return Math.max(0, p - p * (Math.min(v, 100) / 100));
            return p;
        }

        function getCategoryEmoji(id) {
            const cat = CATEGORIES.find(c => c.id === id);
            return cat ? cat.emoji : '📱';
        }

        function getCategoryIcon(id) {
            const cat = CATEGORIES.find(c => c.id === id);
            return cat ? cat.icon : 'fa-mobile-screen';
        }

        function getPaymentMethodName(m) { return PAYMENT_METHODS[m]?.name || 'غير معروف'; }
        function getPaymentMethodIcon(m) { return PAYMENT_METHODS[m]?.icon || 'fa-credit-card'; }
        function getPaymentMethodColor(m) { return PAYMENT_METHODS[m]?.color || '#94a3b8'; }
        function getPaymentBadge(m) { return PAYMENT_METHODS[m]?.badge || 'payment-cod'; }

        function money(value) {
            const n = Number(value);
            return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0;
        }
        function moneyText(value) { return money(value).toFixed(2); }
        function escapeHtml(v) {
            return String(v ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
        }

        // ============================================================
        // ===== Upload Progress =====
        // ============================================================
        function getUploadProgressElements(prefix = '') {
            if (!prefix) {
                return {
                    container: document.getElementById('uploadProgressContainer'),
                    label: document.getElementById('progressLabel'),
                    percent: document.getElementById('progressPercent'),
                    fill: document.getElementById('progressFill'),
                    statusText: document.getElementById('uploadStatusText'),
                    statusMessage: document.getElementById('uploadStatusMessage'),
                    preview: document.getElementById('imgPreview'),
                    uploadArea: document.getElementById('imgUploadArea')
                };
            }
            return {
                container: document.getElementById(prefix + 'UploadProgressContainer'),
                label: document.getElementById(prefix + 'ProgressLabel'),
                percent: document.getElementById(prefix + 'ProgressPercent'),
                fill: document.getElementById(prefix + 'ProgressFill'),
                statusText: document.getElementById(prefix + 'UploadStatusText'),
                statusMessage: document.getElementById(prefix + 'UploadStatusMessage'),
                preview: document.getElementById(prefix + 'ImagePreview'),
                uploadArea: document.getElementById(prefix + 'UploadArea')
            };
        }

        function updateUploadProgress(prefix, percent, message, status = 'loading') {
            const e = getUploadProgressElements(prefix);
            if (!e.container) return;
            e.container.classList.add('show');
            const p = Math.min(100, Math.max(0, percent));
            e.percent.textContent = `${p}%`;
            e.fill.style.width = `${p}%`;
            e.fill.className = 'progress-fill';
            if (status === 'error') e.fill.classList.add('error');
            else if (status === 'success') e.fill.classList.add('success');
            const spinner = '<span class="spinner"><i class="fa-solid fa-spinner"></i></span>';
            e.label.innerHTML = status === 'loading' ? `${spinner} ${message}` : message;
            e.statusMessage.textContent = message;
            const iconEl = e.statusText.querySelector('.status-icon');
            if (iconEl) {
                if (status === 'loading') iconEl.innerHTML = '<i class="fa-solid fa-spinner"></i>';
                else if (status === 'success') iconEl.innerHTML = '<i class="fa-solid fa-circle-check"></i>';
                else if (status === 'error') iconEl.innerHTML = '<i class="fa-solid fa-circle-xmark"></i>';
            }
            e.statusText.className = 'upload-status-text ' + status;
        }

        function hideUploadProgress(prefix) {
            getUploadProgressElements(prefix).container?.classList.remove('show');
        }

        function resetUploadProgress(prefix) {
            const e = getUploadProgressElements(prefix);
            if (e.container) {
                e.container.classList.remove('show');
                e.percent.textContent = '0%';
                e.fill.style.width = '0%';
                e.fill.className = 'progress-fill';
                const spinner = '<span class="spinner"><i class="fa-solid fa-spinner"></i></span>';
                e.label.innerHTML = `${spinner} جاري رفع الصورة...`;
                e.statusMessage.textContent = 'جاري رفع الصورة...';
                e.statusText.className = 'upload-status-text loading';
                const iconEl = e.statusText.querySelector('.status-icon');
                if (iconEl) iconEl.innerHTML = '<i class="fa-solid fa-spinner"></i>';
            }
        }

        async function uploadToCloudinaryWithProgress(file, folder = 'rashfa-products', prefix = '', retryCount = 0) {
            if (!file?.type?.startsWith('image/')) throw new Error('ملف غير صالح. اختر صورة JPG أو PNG.');
            if (file.size > 10 * 1024 * 1024) throw new Error('حجم الصورة كبير. الحد الأقصى 10 ميجابايت.');
            const maxRetries = 3;
            updateUploadProgress(prefix, retryCount > 0 ? 5 : 0,
                retryCount > 0 ? `إعادة المحاولة ${retryCount + 1}/${maxRetries}...` : 'بدء الرفع...', 'loading');
            const fd = new FormData();
            fd.append('file', file);
            fd.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
            fd.append('folder', folder);
            fd.append('api_key', CLOUDINARY_API_KEY);
            try {
                const result = await new Promise((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('POST', CLOUDINARY_UPLOAD_URL, true);
                    xhr.timeout = 120000;
                    xhr.upload.addEventListener('loadstart', () => updateUploadProgress(prefix, 1, 'بدء الرفع...', 'loading'));
                    xhr.upload.addEventListener('progress', (event) => {
                        if (event.lengthComputable && event.total > 0) {
                            const p = Math.min(99, Math.round((event.loaded / event.total) * 100));
                            updateUploadProgress(prefix, p, `جاري رفع الصورة... ${p}%`, 'loading');
                        } else {
                            // بعض المتصفحات/الهواتف لا ترسل total؛ أبقِ المؤشر ظاهرًا بدل اختفائه.
                            updateUploadProgress(prefix, 50, 'جاري رفع الصورة... 50%', 'loading');
                        }
                    });
                    xhr.addEventListener('load', () => {
                        let data = null;
                        try { data = JSON.parse(xhr.responseText || '{}'); } catch (_) {}
                        if (xhr.status >= 200 && xhr.status < 300 && data?.secure_url) {
                            updateUploadProgress(prefix, 100, '✅ تم الرفع بنجاح!', 'success');
                            resolve({ url: data.secure_url, public_id: data.public_id, delete_token: data.delete_token || '' });
                        } else reject(new Error(data?.error?.message || `فشل الرفع: ${xhr.status}`));
                    });
                    xhr.addEventListener('error', () => reject(new Error('تعذر الاتصال بخدمة الرفع.')));
                    xhr.addEventListener('abort', () => reject(new Error('تم الإلغاء.')));
                    xhr.addEventListener('timeout', () => reject(new Error('انتهت المهلة.')));
                    xhr.send(fd);
                });
                setTimeout(() => hideUploadProgress(prefix), 1800);
                return result;
            } catch (e) {
                if (retryCount < maxRetries - 1) {
                    updateUploadProgress(prefix, 0, `⚠️ فشلت المحاولة، إعادة...`, 'error');
                    await new Promise(r => setTimeout(r, 1000 * (retryCount + 1)));
                    return uploadToCloudinaryWithProgress(file, folder, prefix, retryCount + 1);
                }
                updateUploadProgress(prefix, 0, `❌ فشل الرفع: ${e.message}`, 'error');
                setTimeout(() => hideUploadProgress(prefix), 3500);
                throw e;
            }
        }

        // ============================================================
        // ===== Invoice EAN-13 + WhatsApp details =====
        // ============================================================
        const EAN13_PARITY = [
            'LLLLLL','LLGLGG','LLGGLG','LLGGGL','LGLLGG',
            'LGGLLG','LGGGLL','LGLGLG','LGLGGL','LGGLGL'
        ];
        const EAN13_L = {0:'0001101',1:'0011001',2:'0010011',3:'0111101',4:'0100011',5:'0110001',6:'0101111',7:'0111011',8:'0110111',9:'0001011'};
        const EAN13_G = {0:'0100111',1:'0110011',2:'0011011',3:'0100001',4:'0011101',5:'0111001',6:'0000101',7:'0010001',8:'0001001',9:'0010111'};
        const EAN13_R = {0:'1110010',1:'1100110',2:'1101100',3:'1000010',4:'1011100',5:'1001110',6:'1010000',7:'1000100',8:'1001000',9:'1110100'};

        function calculateEAN13CheckDigit(first12) {
            const digits = String(first12).replace(/\D/g, '').slice(0, 12).padStart(12, '0');
            let sum = 0;
            for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (i % 2 ? 3 : 1);
            return String((10 - (sum % 10)) % 10);
        }

        function getInvoiceBarcode(orderOrId) {
            const obj = orderOrId && typeof orderOrId === 'object' ? orderOrId : null;
            const existing = obj?.invoiceBarcode || obj?.ean13;
            if (/^\d{13}$/.test(String(existing || ''))) return String(existing);
            const source = String(obj?.orderId || obj?.invoiceCode || obj?.id || orderOrId || '0');
            let hash = 0;
            for (let i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) >>> 0;
            const body = ('20' + String(hash).padStart(10, '0')).slice(-12);
            return body + calculateEAN13CheckDigit(body);
        }

        function buildEAN13Svg(value) {
            const code = String(value || '');
            const digits = /^\d{13}$/.test(code) ? code : getInvoiceBarcode(code);
            const first = Number(digits[0]);
            const parity = EAN13_PARITY[first];
            let bits = '101';
            for (let i = 1; i <= 6; i++) bits += (parity[i - 1] === 'L' ? EAN13_L : EAN13_G)[digits[i]];
            bits += '01010';
            for (let i = 7; i <= 12; i++) bits += EAN13_R[digits[i]];
            bits += '101';
            const module = 3, height = 100, quiet = 10, width = bits.length * module + quiet * 2;
            let bars = '';
            for (let i = 0; i < bits.length; i++) if (bits[i] === '1') bars += `<rect x="${quiet + i * module}" y="0" width="${module}" height="${height}" fill="#000"/>`;
            return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 128" width="100%" height="128" role="img" aria-label="EAN-13 ${digits}">${bars}<text x="${width/2}" y="122" text-anchor="middle" font-family="Arial, sans-serif" font-size="14" fill="#111">${digits}</text></svg>`;
        }

        function getOrderCouponText(o) {
            const c = o?.coupon;
            if (!c) return 'لا يوجد كوبون';
            if (c.free_shipping || c.type === 'free_shipping' || c.discountType === 'free_shipping') return `كوبون ${c.code || ''} — شحن مجاني`;
            const discount = Number(c.discount || c.value || 0);
            if (discount > 0) return `كوبون ${c.code || ''} — خصم ${discount.toFixed(2)} ج`;
            return `كوبون ${c.code || ''}`;
        }

        function getOrderShippingText(o) {
            const fee = Number(o?.deliveryFee || 0);
            return fee <= 0 ? 'مجاني 🎉' : `${fee.toFixed(2)} ج`;
        }

        function buildDetailedOrderMessage(o, statusTitle) {
            const items = (o?.items || []).map((i, n) => `${n + 1}. ${i.name || 'منتج'}${i.customNote ? ` (✍️ ${i.customNote})` : ''} × ${Number(i.quantity || 0)} = ${(Number(i.price || 0) * Number(i.quantity || 0)).toFixed(2)} ج`).join('\n') || 'لا توجد منتجات';
            const subtotal = (o?.items || []).reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
            const codFee = Number(o?.codFee || 0);
            const discount = Number(o?.coupon?.discount || 0);
            const adminDisc = getAdminDiscount(o);
            return `مرحباً ${o?.recipientName || 'عميلنا'}،\n\n${statusTitle}\n📋 رقم الطلب: #${String(o?.id || '').slice(-8)}\n🔢 باركود الفاتورة EAN-13: ${getInvoiceBarcode(o)}\n\n🛒 المنتجات:\n${items}\n\n💰 إجمالي المنتجات: ${subtotal.toFixed(2)} ج\n🚚 الشحن: ${getOrderShippingText(o)}\n${codFee > 0 ? `💳 رسوم الدفع: ${codFee.toFixed(2)} ج\n` : ''}${o?.coupon ? `🎫 ${getOrderCouponText(o)}\n` : ''}${discount > 0 ? `🏷️ قيمة الخصم: ${discount.toFixed(2)} ج\n` : ''}${adminDisc > 0 ? `🎁 خصم خاص على الطلب${o.orderDiscount?.type === 'percent' ? ` (${Number(o.orderDiscount.value)}%)` : ''}: ${adminDisc.toFixed(2)} ج\n` : ''}💵 الإجمالي النهائي: ${Number(o?.total || 0).toFixed(2)} ج\n💳 طريقة الدفع: ${getPaymentMethodName(o?.paymentMethod || 'cod')}\n\n📍 العنوان: ${o?.address || '---'}\n📞 الهاتف: ${o?.phone || '---'}${o?.notes ? `\n📝 ملاحظات: ${o.notes}` : ''}\n\n🏪 بروفيشنال`;
        }

        // ============================================================
        // ===== WhatsApp =====
        // ============================================================
        function msgAccept(o) { return buildDetailedOrderMessage(o, '✅ تم قبول طلبك'); }
        function msgDelivering(o) { return buildDetailedOrderMessage(o, '🚚 طلبك في الطريق'); }
        function msgDelivered(o) { return buildDetailedOrderMessage(o, '📦 تم تسليم طلبك بنجاح'); }
        function msgRejected(o) { return `${buildDetailedOrderMessage(o, '❌ تم رفض طلبك')}\n\nسبب الرفض: ${o?.rejectionReason || 'أسباب تقنية'}\n📞 01103127696`; }

        async function sendWhatsApp(phone, message, type = 'واتساب', options = {}) {
            if (!options.manual && messageAutomationSettings.enabled === false) {
                addToMessageLog(phone || 'غير معروف', type, false, 'تم الإيقاف من إعدادات الطلبات');
                return false;
            }
            if (!phone || !message) { addToMessageLog(phone || 'غير معروف', type, false, 'بيانات ناقصة'); return false; }
            const cp = formatPhoneNumber(phone);
            try {
                const r = await fetch(`${CORS_PROXY}${encodeURIComponent(CONVOBEST_CONFIG.apiUrl)}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                    body: JSON.stringify({ instance_id: CONVOBEST_CONFIG.instanceId, access_token: CONVOBEST_CONFIG.apiToken, phone: cp, message })
                });
                const d = await r.json();
                if (r.ok && (d.success || d.status === 'success' || d.status === 'sent' || d.id)) {
                    addToMessageLog(cp, type, true, 'Convobest ✓');
                    return true;
                }
                addToMessageLog(cp, type, false, `Convobest: ${d.message || d.error || 'فشل'}`);
            } catch (e) { addToMessageLog(cp, type, false, `خطأ: ${e.message}`); }
            try {
                window.open(`https://wa.me/${cp}?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
                addToMessageLog(cp, type, true, 'wa.me');
                return true;
            } catch (e) {}
            return false;
        }

        // ============================================================
        // ===== Message Log =====
        // ============================================================
        function addToMessageLog(phone, type, success, details = '') {
            messageLog.unshift({ time: new Date().toLocaleString('ar-EG'), phone, type, success, details });
            if (messageLog.length > 100) messageLog.pop();
            try { localStorage.setItem('pro_message_log', JSON.stringify(messageLog)); } catch (e) {}
        }
        function loadMessageLog() {
            try { const d = localStorage.getItem('pro_message_log'); if (d) messageLog = JSON.parse(d); } catch (e) {}
        }

        // ============================================================
        // ===== Email =====
        // ============================================================
        async function sendReplyEmail(message, replyText) {
            try {
                if (!window.emailjsReady || !window.emailjs || typeof window.emailjs.send !== 'function') {
                    return { success: false, error: 'خدمة البريد الإلكتروني غير متاحة حالياً' };
                }
                if (!message.email || !message.email.includes('@')) return { success: false, error: 'بريد غير صحيح' };
                const params = {
                    to_email: message.email,
                    to_name: message.name || 'عميلنا العزيز',
                    subject: message.subject || 'تواصل معنا',
                    original_message: message.message || '',
                    reply_message: replyText,
                    reply_date: new Date().toLocaleString('ar-EG')
                };
                const response = await emailjs.send(EMAILJS_CONFIG.SERVICE_ID, EMAILJS_CONFIG.TEMPLATE_ID, params, EMAILJS_CONFIG.PUBLIC_KEY);
                return { success: true, response };
            } catch (error) {
                let errorMessage = 'فشل الإرسال';
                if (error.text) { try { errorMessage = JSON.parse(error.text).message || errorMessage; } catch (e) {} }
                return { success: false, error: errorMessage };
            }
        }

        // ============================================================
        // ===== About & Contact =====
        // ============================================================
        function loadAboutSettings() {
            get(ref(database, 'settings/about')).then(s => {
                if (s.exists()) {
                    const d = s.val();
                    document.getElementById('aboutTitle').value = d.title || 'من نحن';
                    document.getElementById('aboutContent').value = d.content || '';
                    document.getElementById('aboutExtra').value = d.extra || '';
                    updateAboutPreview();
                }
            }).catch(() => {});
        }
        function updateAboutPreview() {
            const title = document.getElementById('aboutTitle').value || 'من نحن';
            const content = document.getElementById('aboutContent').value || 'نحن متجر بروفيشنال...';
            const extra = document.getElementById('aboutExtra').value || '';
            const preview = document.getElementById('aboutPreviewContent');
            if (preview) preview.innerHTML = `<h2 style="color:var(--gold-300);font-size:16px;">${title}</h2><p style="color:var(--text-secondary);font-size:13px;">${content}</p>${extra ? `<div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--border-color);color:var(--text-muted);font-size:12px;">${extra}</div>` : ''}`;
        }
        window.saveAboutSettings = async function() {
            const title = document.getElementById('aboutTitle').value?.trim() || 'من نحن';
            const content = document.getElementById('aboutContent').value?.trim() || '';
            const extra = document.getElementById('aboutExtra').value?.trim() || '';
            if (!content) { showToast('⚠️ أدخل محتوى الصفحة', 'error'); return; }
            const restore = setButtonLoading(document.activeElement, 'جاري الحفظ...');
            showPageLoading('جاري حفظ "من نحن"...');
            try {
                await set(ref(database, 'settings/about'), { title, content, extra, updatedAt: Date.now() });
                showToast('✅ تم الحفظ');
            } catch (e) { showToast('❌ فشل الحفظ', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        function loadContactSettings() {
            get(ref(database, 'settings/contact')).then(s => {
                if (s.exists()) {
                    const d = s.val();
                    document.getElementById('contactPhone').value = d.phone || '';
                    document.getElementById('contactWhatsapp').value = d.whatsapp || '';
                    document.getElementById('contactFacebook').value = d.facebook || '';
                    document.getElementById('contactInstagram').value = d.instagram || '';
                    document.getElementById('contactEmail').value = d.email || '';
                    updateContactPreview();
                }
            }).catch(() => {});
        }
        function updateContactPreview() {
            document.getElementById('previewPhone').textContent = document.getElementById('contactPhone').value || 'غير محدد';
            document.getElementById('previewWhatsapp').textContent = document.getElementById('contactWhatsapp').value || 'غير محدد';
            document.getElementById('previewFacebook').textContent = document.getElementById('contactFacebook').value || 'غير محدد';
            document.getElementById('previewInstagram').textContent = document.getElementById('contactInstagram').value || 'غير محدد';
            document.getElementById('previewEmail').textContent = document.getElementById('contactEmail').value || 'غير محدد';
        }
        window.saveContactSettings = async function() {
            const phone = document.getElementById('contactPhone').value?.trim() || '';
            const whatsapp = document.getElementById('contactWhatsapp').value?.trim() || '';
            const facebook = document.getElementById('contactFacebook').value?.trim() || '';
            const instagram = document.getElementById('contactInstagram').value?.trim() || '';
            const email = document.getElementById('contactEmail').value?.trim() || '';
            const restore = setButtonLoading(document.activeElement, 'جاري الحفظ...');
            showPageLoading('جاري حفظ "تواصل معنا"...');
            try {
                await set(ref(database, 'settings/contact'), { phone, whatsapp, facebook, instagram, email, updatedAt: Date.now() });
                showToast('✅ تم الحفظ');
            } catch (e) { showToast('❌ فشل الحفظ', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        // ============================================================
        // ===== Client Messages =====
        // ============================================================
        function loadClientMessages() {
            if (!database) return;
            onValue(ref(database, 'contactMessages'), (snap) => {
                const messages = [];
                if (snap.exists()) {
                    const d = snap.val();
                    for (const k in d) if (d.hasOwnProperty(k)) messages.push({ id: k, ...d[k] });
                }
                messages.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                allMessages = messages;
                renderMessages();
                updateMessageBadge();
            });
        }

        function renderMessages() {
            const c = document.getElementById('messagesList');
            if (!c) return;
            if (!allMessages.length) {
                c.innerHTML = `<div class="empty-state"><i class="fa-regular fa-inbox"></i><h3>لا توجد رسائل</h3></div>`;
                return;
            }
            c.innerHTML = allMessages.map(m => {
                const date = m.createdAt ? new Date(m.createdAt).toLocaleString('ar-EG') : '';
                const isRead = m.read || false;
                const hasReply = m.reply && m.reply.trim().length > 0;
                return `<div class="message-card ${!isRead ? 'unread' : ''}">
                    <div class="msg-header">
                        <span class="msg-sender"><i class="fa-solid fa-user"></i> ${escapeHtml(m.name || 'زائر')}</span>
                        <span class="msg-date">${date}</span>
                        ${!isRead ? '<span style="font-size:10px;background:var(--gold-500);color:#000;padding:2px 8px;border-radius:50px;font-weight:700;">جديد</span>' : ''}
                        ${hasReply ? '<span style="font-size:10px;background:var(--status-delivering);color:#fff;padding:2px 8px;border-radius:50px;font-weight:700;">تم الرد</span>' : ''}
                    </div>
                    <div class="msg-subject">${escapeHtml(m.subject || 'لا يوجد موضوع')}</div>
                    <div class="msg-body">${escapeHtml(m.message || '')}</div>
                    ${m.email ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;"><i class="fa-solid fa-envelope"></i> ${escapeHtml(m.email)}</div>` : ''}
                    ${hasReply ? `<div style="margin-top:6px;padding:8px 12px;background:rgba(16,185,129,0.05);border-radius:var(--radius-sm);border-right:3px solid var(--status-delivering);font-size:12px;">
                        <span style="font-size:10px;color:var(--text-muted);">📨 الرد:</span>
                        <p style="color:var(--text-secondary);margin-top:3px;">${escapeHtml(m.reply)}</p>
                    </div>` : ''}
                    <div class="msg-actions">
                        <button class="btn btn-sm ${hasReply ? 'btn-outline' : 'btn-gold'}" onclick="window.openReplyMessage('${m.id}')"><i class="fa-solid fa-reply"></i> ${hasReply ? 'تعديل' : 'رد'}</button>
                        ${!isRead ? `<button class="btn btn-sm btn-info" onclick="window.markMessageRead('${m.id}')"><i class="fa-solid fa-check"></i> مقروء</button>` : ''}
                        <button class="btn btn-sm btn-danger" onclick="window.deleteMessage('${m.id}')"><i class="fa-solid fa-trash"></i> حذف</button>
                    </div>
                    <div class="msg-reply" id="reply-${m.id}">
                        <textarea id="replyText-${m.id}" placeholder="اكتب ردك هنا...">${escapeHtml(m.reply || '')}</textarea>
                        <div class="reply-actions">
                            <button class="btn btn-sm btn-gold" onclick="window.sendReply('${m.id}')"><i class="fa-solid fa-paper-plane"></i> إرسال</button>
                            <button class="btn btn-sm btn-outline" onclick="window.closeReply('${m.id}')">إلغاء</button>
                        </div>
                        <div class="reply-status" id="replyStatus-${m.id}"></div>
                    </div>
                </div>`;
            }).join('');
        }

        function updateMessageBadge() {
            const unread = allMessages.filter(m => !m.read).length;
            const badge = document.getElementById('messageBadge');
            if (badge) { badge.textContent = unread; badge.classList.toggle('hidden', unread === 0); }
        }

        window.openReplyMessage = function(id) {
            document.querySelectorAll('.msg-reply').forEach(el => el.classList.remove('show'));
            const box = document.getElementById(`reply-${id}`);
            if (box) { box.classList.add('show'); box.closest('.message-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        };
        window.closeReply = function(id) { document.getElementById(`reply-${id}`)?.classList.remove('show'); };

        window.sendReply = async function(id) {
            const ta = document.getElementById(`replyText-${id}`);
            const text = ta?.value?.trim();
            if (!text) { showToast('⚠️ اكتب الرد', 'error'); return; }
            const statusEl = document.getElementById(`replyStatus-${id}`);
            if (statusEl) { statusEl.style.display = 'block'; statusEl.textContent = '⏳ جاري الإرسال...'; statusEl.style.color = 'var(--status-pending)'; }
            try {
                const message = allMessages.find(m => m.id === id);
                if (!message) { showToast('❌ الرسالة غير موجودة', 'error'); return; }
                await update(ref(database, `contactMessages/${id}`), { reply: text, repliedAt: Date.now(), read: true });
                if (message.email) {
                    const r = await sendReplyEmail(message, text);
                    if (r.success) showToast('✅ تم الإرسال والبريد');
                    else showToast(`⚠️ تم الحفظ لكن فشل البريد`, 'warning');
                } else showToast('✅ تم حفظ الرد');
                if (statusEl) { statusEl.textContent = '✅ تم'; statusEl.style.color = 'var(--status-delivering)'; setTimeout(() => statusEl.style.display = 'none', 3000); }
                setTimeout(() => window.closeReply(id), 1500);
                renderMessages();
            } catch (e) { showToast('❌ فشل الإرسال', 'error'); if (statusEl) { statusEl.textContent = '❌ فشل'; statusEl.style.color = 'var(--status-rejected)'; } }
        };

        window.markMessageRead = async (id) => {
            try { await update(ref(database, `contactMessages/${id}`), { read: true }); showToast('✅ تم'); }
            catch (e) { showToast('❌ فشل', 'error'); }
        };
        window.deleteMessage = async (id) => {
            if (!await window.proConfirm('حذف الرسالة؟')) return;
            try { await remove(ref(database, `contactMessages/${id}`)); showToast('🗑️ تم الحذف'); }
            catch (e) { showToast('❌ فشل', 'error'); }
        };
        window.refreshMessages = function() {
            if (!database) return;
            get(ref(database, 'contactMessages')).then(s => {
                const msgs = [];
                if (s.exists()) { const d = s.val(); for (const k in d) if (d.hasOwnProperty(k)) msgs.push({ id: k, ...d[k] }); }
                msgs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                allMessages = msgs;
                renderMessages();
                updateMessageBadge();
                showToast('🔄 تم التحديث');
            }).catch(() => showToast('❌ فشل', 'error'));
        };

        // ============================================================
        // ===== Products =====
        // ============================================================
        async function loadProducts() {
            const s = await get(ref(database, 'products'));
            const p = [];
            if (s.exists()) { const d = s.val(); for (const k in d) if (d.hasOwnProperty(k)) p.push({ id: k, ...d[k] }); }
            return p;
        }

        function setupProducts() {
            if (productsListener) return;
            loadProducts().then(p => { allProducts = p; updateStats(); renderProducts(); updateAnalyticsCache(); }).catch(e => console.error(e));
            productsListener = onValue(ref(database, 'products'), (s) => {
                const p = [];
                if (s.exists()) { const d = s.val(); for (const k in d) if (d.hasOwnProperty(k)) p.push({ id: k, ...d[k] }); }
                allProducts = p;
                updateStats();
                renderProducts();
                try { renderApprovals(); renderVendorsPanel(); } catch (_) {}
                try { vxSyncMarkup(); } catch (_) {}
                updateAnalyticsCache();
                updateFlashSalePreview();
                updatePromoProductsList();
            });
        }

        window.filterProducts = function() {
            currentSearchQuery = (document.getElementById('productSearchInput')?.value || '').toLowerCase().trim();
            renderProducts();
        };
        window.filterProductsByCategory = function(cat) {
            currentCategoryFilter = cat;
            document.querySelectorAll('.filter-tag').forEach(b => b.classList.toggle('active', b.dataset.category === cat));
            renderProducts();
        };

        // ============================================================
        // ===== تحسينات الأدمن: يحتاج إجراء / بحث شامل / تصدير / نسخة احتياطية =====
        // ============================================================
        var currentStockFilter = 'all', currentProdSort = 'default';
        function lowThr(p) { return Math.max(1, Math.ceil((p.initialStock || p.quantity || 0) * 0.05)); }
        function applyStockFilterAndSort(list) {
            let l = list.slice();
            if (currentStockFilter === 'out') l = l.filter(p => (p.quantity || 0) <= 0);
            else if (currentStockFilter === 'low') l = l.filter(p => (p.quantity || 0) > 0 && (p.quantity || 0) <= lowThr(p));
            const fp = p => Number(p.finalPrice ?? p.price) || 0;
            if (currentProdSort === 'stockAsc') l.sort((a, b) => (a.quantity || 0) - (b.quantity || 0));
            else if (currentProdSort === 'priceDesc') l.sort((a, b) => fp(b) - fp(a));
            else if (currentProdSort === 'priceAsc') l.sort((a, b) => fp(a) - fp(b));
            else if (currentProdSort === 'name') l.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'ar'));
            return l;
        }
        window.setStockFilter = function(v) {
            currentStockFilter = v;
            document.querySelectorAll('#stockFilterTags [data-stock]').forEach(b => b.classList.toggle('active', b.dataset.stock === v));
            renderProducts();
        };
        window.setProdSort = function(v) { currentProdSort = v; renderProducts(); };

        // ----- مركز "يحتاج إجراء" -----
        function renderActionCenter() {
            const box = document.getElementById('actionCenter'); if (!box) return;
            const now = Date.now();
            const pend = allOrders.filter(o => o.status === 'pending' && !hiddenOrderIds.has(o.id));
            const late = pend.filter(o => o.createdAt && now - o.createdAt > 15 * 60 * 1000);
            const appr = (allProducts || []).filter(p => p.vendorId && (p.approval || 'pending') === 'pending').length;
            const rets = (returnRequestsCache || []).filter(r => r.status === 'pending').length;
            let owedN = 0, owedSum = 0;
            try { Object.keys(vxVendors || {}).forEach(vid => { const b = vxAccount(vid).bal; if (b > 0.009) { owedN++; owedSum += b; } }); } catch (_) {}
            const own = (allProducts || []).filter(p => !p.vendorId);
            const out = own.filter(p => (p.quantity || 0) <= 0).length;
            const low = own.filter(p => (p.quantity || 0) > 0 && (p.quantity || 0) <= lowThr(p)).length;
            const cards = [];
            const add = (cls, n, label, act) => cards.push(`<button class="ac-card ${cls}" onclick="${act}"><span class="n">${n}</span><span class="l">${label}</span></button>`);
            if (late.length) add('danger', late.length, 'طلب متأخر أكثر من 15 دقيقة', "window.filterOrders('pending');window.switchTab('orders')");
            if (pend.length - late.length > 0) add('warn', pend.length - late.length, 'طلب جديد بانتظار القبول', "window.filterOrders('pending');window.switchTab('orders')");
            if (appr) add('info', appr, 'منتج تاجر بانتظار الموافقة', "window.switchTab('approvals')");
            if (rets) add('warn', rets, 'طلب مرتجع معلّق', "window.switchTab('returns')");
            if (owedN) add('info', Math.round(owedSum).toLocaleString('en-US'), `ج مستحقة لـ ${owedN} تاجر`, "window.switchTab('vendors')");
            if (out) add('danger', out, 'منتج نافد', "window.switchTab('products');window.setStockFilter('out')");
            if (low) add('warn', low, 'منتج مخزونه منخفض', "window.switchTab('products');window.setStockFilter('low')");
            box.innerHTML = cards.length
                ? `<div class="ac-head">🎯 يحتاج إجراء الآن</div><div class="ac-grid">${cards.join('')}</div>`
                : `<div class="ac-ok">✅ كل شيء تمام — لا توجد مهام معلّقة</div>`;
        }
        setInterval(() => { try { renderActionCenter(); } catch (_) {} }, 60000);

        // ----- بحث شامل -----
        const gsNorm = t => String(t ?? '').toLowerCase().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[\u064B-\u0652\u0640]/g, '');
        let gsItems = [];
        window.openGlobalSearch = function() {
            const o = document.getElementById('gsOverlay'); if (!o) return;
            o.hidden = false; const i = document.getElementById('gsInput'); i.value = ''; window.renderGlobalSearch(''); setTimeout(() => i.focus(), 30);
        };
        window.closeGlobalSearch = function() { const o = document.getElementById('gsOverlay'); if (o) o.hidden = true; };
        window.renderGlobalSearch = function(raw) {
            const q = gsNorm(raw).trim(), box = document.getElementById('gsResults'); gsItems = [];
            if (q.length < 2) { box.innerHTML = '<div class="gs-empty">اكتب حرفين على الأقل للبحث في الطلبات والمنتجات والتجار...</div>'; return; }
            const E = escapeHtml, labels = { pending: 'معلق', accepted: 'مقبول', delivering: 'توصيل', delivered: 'مكتمل', returned: 'مرتجع', rejected: 'مرفوض' };
            const orders = allOrders.filter(o => gsNorm([o.id, String(o.id || '').slice(-8), o.recipientName, o.phone, o.invoiceCode, o.address].join(' ')).includes(q)).slice(0, 6);
            const prods = (allProducts || []).filter(p => gsNorm([p.name, p.barcode, p.category].join(' ')).includes(q)).slice(0, 6);
            const vens = Object.keys(vxVendors || {}).filter(id => gsNorm([vxVendors[id].name, vxVendors[id].username, vxVendors[id].phone].join(' ')).includes(q)).slice(0, 5);
            let h = '';
            const row = (type, key, title, sub) => { gsItems.push({ type, key }); return `<button class="gs-item" data-gs="${gsItems.length - 1}"><span>${title}</span><small>${sub}</small></button>`; };
            if (orders.length) h += '<div class="gs-sec">📋 الطلبات</div>' + orders.map(o => row('order', o.id, `#${E(String(o.id).slice(-8))} — ${E(o.recipientName || '')}`, `${E(labels[o.status] || o.status || '')} · ${Number(o.total || 0).toFixed(0)} ج`)).join('');
            if (prods.length) h += '<div class="gs-sec">📦 المنتجات</div>' + prods.map(p => row('product', p.id, E(p.name || ''), `${p.vendorId ? 'تاجر · ' : ''}${p.quantity || 0} قطعة · ${Number(p.finalPrice ?? p.price ?? 0).toFixed(0)} ج`)).join('');
            if (vens.length) h += '<div class="gs-sec">🏪 التجار</div>' + vens.map(id => row('vendor', id, E(vxVendors[id].name || ''), '@' + E(vxVendors[id].username || ''))).join('');
            box.innerHTML = h || '<div class="gs-empty">لا توجد نتائج مطابقة</div>';
            box.querySelectorAll('[data-gs]').forEach(b => b.addEventListener('click', () => gsGo(gsItems[+b.dataset.gs], raw)));
        };
        function gsGo(it, raw) {
            if (!it) return; window.closeGlobalSearch();
            if (it.type === 'order') {
                window.filterOrders('all'); window.switchTab('orders');
                const i = document.getElementById('ordersSearchInput'); if (i) { i.value = String(it.key).slice(-8); window.searchOrders(i.value); }
            } else if (it.type === 'product') {
                const p = allProducts.find(x => x.id === it.key);
                if (p?.vendorId) { window.switchTab('vendors'); return; }
                window.switchTab('products'); const i = document.getElementById('productSearchInput'); if (i) { i.value = p?.name || ''; window.filterProducts(); }
            } else window.switchTab('vendors');
        }
        document.addEventListener('keydown', e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); window.openGlobalSearch(); }
            else if (e.key === 'Escape') window.closeGlobalSearch();
            else if (e.key === 'Enter' && document.activeElement?.id === 'gsInput') document.querySelector('#gsResults [data-gs]')?.click();
        });

        // ----- تصدير CSV (يفتح في Excel) -----
        function downloadCSV(name, rows) {
            // حماية من حقن الصيغ في Excel: أي نص يبدأ بـ = + - @ أو tab/CR نضيف قبله ' ليُقرأ كنص. الأرقام الحقيقية (number أو نص رقمي بحت) تبقى كما هي.
            const safe = v => { if (typeof v !== 'string') return v ?? ''; return (/^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v)) ? "'" + v : v; };
            const q = v => `"${String(safe(v)).replace(/"/g, '""')}"`;
            const url = URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
            const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
        }
        const stamp = () => new Date().toISOString().slice(0, 10);
        window.exportOrdersCSV = function() {
            if (!allOrders.length) { showToast('لا توجد طلبات للتصدير', 'error'); return; }
            const st = { pending: 'معلق', accepted: 'مقبول', delivering: 'توصيل', delivered: 'مكتمل', returned: 'مرتجع', rejected: 'مرفوض' };
            const rows = [['رقم الطلب', 'التاريخ', 'العميل', 'الهاتف', 'العنوان', 'المنطقة', 'الحالة', 'الدفع', 'المنتجات', 'رسوم التوصيل', 'الإجمالي']];
            allOrders.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).forEach(o => rows.push([
                String(o.id || '').slice(-8), o.createdAt ? new Date(o.createdAt).toLocaleString('ar-EG') : '', o.recipientName, o.phone, o.address, o.shippingZoneName,
                st[o.status] || o.status, o.paymentMethod, (o.items || []).map(i => `${i.name} ×${i.quantity}`).join(' | '), o.deliveryFee || 0, o.total || 0]));
            downloadCSV(`orders-${stamp()}.csv`, rows); showToast('⬇️ تم تصدير الطلبات');
        };
        window.exportProductsCSV = function() {
            if (!allProducts.length) { showToast('لا توجد منتجات للتصدير', 'error'); return; }
            const rows = [['الاسم', 'القسم', 'السعر', 'نوع الخصم', 'قيمة الخصم', 'السعر النهائي', 'الكمية', 'الباركود', 'التاجر']];
            allProducts.forEach(p => rows.push([p.name, p.category, p.price, p.discountType || '', p.discountValue || '', p.finalPrice ?? p.price, p.quantity || 0, p.barcode || '', p.vendorId ? (vxVendors[p.vendorId]?.name || 'تاجر') : '']));
            downloadCSV(`products-${stamp()}.csv`, rows); showToast('⬇️ تم تصدير المنتجات');
        };

        window.exportReturnsCSV = async function() {
            try {
                const [req, done] = await Promise.all([loadReturnRequests(), loadReturns()]);
                const all = [...req.map(r => ({ ...r, _src: 'طلب استرجاع' })), ...done.map(r => ({ ...r, _src: 'مرتجع مكتمل' }))];
                if (!all.length) { showToast('لا توجد مرتجعات للتصدير', 'error'); return; }
                const dt = r => { const t = r.returnedAt || r.requestedAt || r.createdAt; return t ? new Date(Number(t)).toLocaleString('ar-EG') : ''; };
                const rows = [['النوع', 'رقم الطلب', 'التاريخ', 'العميل', 'الهاتف', 'الحالة', 'السبب', 'المنتجات', 'قيمة المسترجع']];
                all.forEach(r => rows.push([r._src, r.orderId || r.id, dt(r), r.customerName, r.phone, r.status, r.reason,
                    (Array.isArray(r.items) ? r.items : []).map(i => `${i.name || ''} ×${i.quantity || i.qty || 1}`).join(' | '), money(r.refundTotal ?? r.total ?? 0)]));
                downloadCSV(`returns-${stamp()}.csv`, rows); showToast('⬇️ تم تصدير المرتجعات');
            } catch (e) { console.error(e); showToast('❌ تعذر تصدير المرتجعات', 'error'); }
        };
        window.exportVendorsCSV = function() {
            const vs = Object.entries(vxVendors || {});
            if (!vs.length) { showToast('لا يوجد تجار للتصدير', 'error'); return; }
            const rows = [['اسم التاجر', 'اسم المستخدم', 'الهاتف', 'الحالة', 'النسبة', 'عدد المنتجات', 'مبيعات مسلَّمة', 'العمولة', 'تم دفعه', 'الرصيد المستحق']];
            vs.forEach(([vid, v]) => {
                let ac = {}; try { ac = vxAccount(vid) || {}; } catch (_) {}
                rows.push([v.name, v.username, v.phone, v.status === 'suspended' ? 'موقوف' : 'نشط', v.commission ?? '',
                    (allProducts || []).filter(p => p.vendorId === vid).length, money(ac.gross || 0), money(ac.comm || 0), money(ac.paid || 0), money(ac.bal || 0)]);
            });
            downloadCSV(`vendors-${stamp()}.csv`, rows); showToast('⬇️ تم تصدير التجار');
        };

        // ----- نسخة احتياطية (قراءة فقط) -----
        window.backupData = async function() {
            try {
                showToast('⏳ جاري تجهيز النسخة الاحتياطية...');
                const nodes = ['products', 'coupons', 'settings', 'promotionalSlides', 'vendors'];
                const snaps = await Promise.all(nodes.map(n => get(ref(database, n))));
                const data = { exportedAt: new Date().toISOString(), note: 'نسخة احتياطية من لوحة تحكم بروفيشنال' };
                nodes.forEach((n, i) => { data[n] = snaps[i].val() || {}; });
                const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
                const a = document.createElement('a'); a.href = url; a.download = `backup-${stamp()}.json`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 3000);
                showToast('✅ تم تنزيل النسخة الاحتياطية');
            } catch (e) { console.error(e); showToast('❌ تعذر إنشاء النسخة الاحتياطية', 'error'); }
        };

        function renderProducts() {
            const g = document.getElementById('productsGrid');
            if (!g) return;
            let filtered = allProducts.filter(p => !p.vendorId); // منتجات التجار لا تظهر هنا (تُدار من تبويب التجار/الموافقات)
            if (currentCategoryFilter !== 'all') filtered = filtered.filter(p => p.category === currentCategoryFilter);
            if (currentSearchQuery) filtered = filtered.filter(p =>
                (p.name || '').toLowerCase().includes(currentSearchQuery) ||
                (p.category || '').toLowerCase().includes(currentSearchQuery) ||
                (p.description || '').toLowerCase().includes(currentSearchQuery) ||
                String(p.barcode || '').toLowerCase().includes(currentSearchQuery));
            filtered = applyStockFilterAndSort(filtered);
            if (!filtered.length) {
                g.innerHTML = `<div class="empty-state"><i class="fa-solid fa-search"></i><h3>لا توجد منتجات مطابقة</h3></div>`;
                return;
            }
            g.innerHTML = filtered.map(p => {
                const init = p.initialStock || p.quantity || 0,
                    cur = p.quantity || 0,
                    pct = init > 0 ? Math.round((cur / init) * 100) : 0;
                let lvl = 'good', lbl = 'متوفر', cls = '', barCls = 'stock-bar-good';
                if (cur === 0) { lvl = 'danger'; lbl = 'نفذ'; cls = 'out-stock'; barCls = 'stock-bar-danger'; }
                else if (cur <= Math.max(1, Math.ceil(init * 0.05))) { lvl = 'warning'; lbl = 'منخفض'; cls = 'low-stock'; barCls = 'stock-bar-warning'; }
                const bp = Number(p.price || 0), dt = p.discountType || 'none', dv = parseFloat(p.discountValue) || 0;
                const fp = calculateFinalPrice(bp, dt, dv), hd = dt !== 'none' && dv > 0 && fp < bp;
                const cat = p.category || 'أجهزة شخصية';
                let ph = hd ?
                    `<div><span class="product-original-price">${bp.toFixed(2)} ج</span><span class="product-final-price">${fp.toFixed(2)} ج</span></div><span class="product-discount-badge"><i class="fa-solid fa-tag"></i> ${dt === 'amount' ? `خصم ${dv.toFixed(2)}` : `خصم ${dv}%`}</span>` :
                    `<span class="product-price-tag">${bp.toFixed(2)} ج</span>`;
                return `<div class="product-card-admin ${cls}">
                    <img class="product-img-admin" src="${p.image || ''}" alt="${escapeHtml(p.name || '')}" loading="lazy" onerror="this.style.background='var(--bg-primary)';this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text x=%2250%25%22 y=%2250%25%22 text-anchor=%22middle%22 dy=%22.3em%22 font-size=%2240%22>🏪</text></svg>';">
                    <div class="product-card-body">
                        <h4>${escapeHtml(p.name || '---')}</h4>
                        ${p.vendorId ? `<div style="margin-bottom:6px;font-size:11px;font-weight:800;color:${p.approval === 'approved' ? '#6ee7b7' : (p.approval === 'rejected' ? '#fca5a5' : '#7dd3fc')}">🏪 ${escapeHtml(p.vendorName || 'تاجر')} — ${p.approval === 'approved' ? 'معتمد' : (p.approval === 'rejected' ? 'مرفوض' : 'بانتظار الموافقة')}</div>` : ''}
                        <div style="margin-bottom:6px;"><span class="category-badge-admin"><i class="fa-solid ${getCategoryIcon(cat)}"></i> ${getCategoryEmoji(cat)} ${cat}</span>${p.needsDetails ? ' <span class="category-badge-admin" style="background:rgba(59,130,246,.15);color:var(--gold-300);" title="يطلب تفاصيل من العميل">✍️ يطلب تفاصيل</span>' : ''}</div>
                        <div class="product-meta">${ph}<span class="stock-indicator stock-${lvl}">📦 ${lbl}</span></div>${(() => { const c = costOf(p); if (!(c > 0)) return ''; const pr = fp - c; return `<div class="cost-line"><span>💼 التكلفة: <b>${c.toFixed(2)} ج</b></span><span class="${pr < 0 ? 'neg' : 'pos'}">${pr < 0 ? 'خسارة' : 'ربح'}: <b>${Math.abs(pr).toFixed(2)} ج</b></span></div>`; })()}
                        <div class="stock-bar"><div class="stock-bar-fill ${barCls}" style="width:${pct}%"></div></div>
                        <small style="color:var(--text-muted);font-size:11px;">المخزون: ${cur} / ${init}</small>
                        <div class="product-actions">
                            <button class="btn btn-gold btn-sm" onclick="window.openEditModal('${p.id}')"><i class="fa-solid fa-pen"></i> تعديل</button>
                            <button class="btn btn-danger btn-sm" onclick="window.deleteProduct('${p.id}')"><i class="fa-solid fa-trash"></i> حذف</button>
                        </div>
                    </div>
                </div>`;
            }).join('');
        }

        window.deleteAllProducts = async function() {
            const own = allProducts.filter(p => !p.vendorId);
            if (!own.length) { showToast('ℹ️ لا توجد منتجات للحذف', 'info'); return; }
            if (!firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            const count = own.length;
            if (!await window.proConfirm(`⚠️ حذف جميع منتجات المتجر نهائياً؟\n\nسيتم حذف ${count} منتج من Firebase ولا يمكن التراجع عن العملية.\n(منتجات التجار لن تُحذف)`)) return;
            showPageLoading('جاري حذف جميع المنتجات...', 'يرجى الانتظار');
            try {
                const up = {}; own.forEach(p => { up[`products/${p.id}`] = null; });
                await update(ref(database), up);
                allProducts = allProducts.filter(p => p.vendorId);
                currentSearchQuery = '';
                currentCategoryFilter = 'all';
                const search = document.getElementById('productSearchInput');
                if (search) search.value = '';
                document.querySelectorAll('#categoryFilterTags .filter-tag').forEach(b => b.classList.toggle('active', b.dataset.category === 'all'));
                renderProducts();
                updateStats();
                showToast(`🗑️ تم حذف منتجات المتجر (${count})`, 'success');
            } catch (e) {
                console.error('deleteAllProducts failed:', e);
                showToast('❌ فشل حذف جميع المنتجات: ' + (e?.message || 'تحقق من صلاحيات Firebase'), 'error');
            } finally { hidePageLoading(); }
        };

        // ============================================================
        // ===== Barcode =====
        // ============================================================
        function normalizeBarcode(v) {
            const ad = '٠١٢٣٤٥٦٧٨٩', ed = '۰۱۲۳۴۵۶۷۸۹';
            return String(v || '').trim().replace(/[٠-٩]/g, c => String(ad.indexOf(c))).replace(/[۰-۹]/g, c => String(ed.indexOf(c))).replace(/\s+/g, '');
        }
        function hasDuplicateBarcode(bc, exceptId = '') {
            const b = normalizeBarcode(bc).toLowerCase();
            if (!b) return false;
            return allProducts.some(p => p.id !== exceptId && normalizeBarcode(p.barcode).toLowerCase() === b);
        }
        function setBarcodeStatus(target, msg, type = 'info') {
            const el = document.getElementById(target === 'edit' ? 'editProdBarcodeStatus' : 'prodBarcodeStatus');
            if (!el) return;
            el.textContent = msg || '';
            el.className = 'barcode-status' + (msg ? ' show' : '');
            el.style.color = type === 'success' ? 'var(--status-delivering)' : type === 'error' ? 'var(--status-rejected)' : 'var(--text-secondary)';
        }
        function putBarcodeInTarget(v) {
            const c = normalizeBarcode(v); if (!c) return;
            const input = document.getElementById(barcodeScannerTarget === 'edit' ? 'editProdBarcode' : 'prodBarcode');
            if (input) { input.value = c; input.dispatchEvent(new Event('input', { bubbles: true })); }
            setBarcodeStatus(barcodeScannerTarget, `✅ ${c}`, 'success');
        }
        function registerBarcodeCandidate(v) {
            const c = normalizeBarcode(v);
            if (!c || c.length < 3) return false;
            if (c === barcodeLastCandidate) barcodeCandidateHits++; else { barcodeLastCandidate = c; barcodeCandidateHits = 1; }
            if (barcodeCandidateHits >= 2) {
                barcodeScannedValue = c;
                document.getElementById('barcodeScanResult')?.classList.add('show');
                document.getElementById('barcodeScanResultValue').textContent = c;
                const ub = document.getElementById('useBarcodeResultBtn'); if (ub) ub.disabled = false;
                window.stopBarcodeCamera();
                document.getElementById('barcodeScannerStatus').textContent = '✅ تم التثبيت. اضغط استخدام.';
                return true;
            }
            return false;
        }

        async function decodeBarcodeFromImageFile(file, target) {
            if (!file || !file.type?.startsWith('image/')) { showToast('⚠️ اختر صورة صحيحة', 'error'); return; }
            barcodeScannerTarget = target;
            setBarcodeStatus(target, '🔎 جاري التحليل...', 'info');
            try {
                const img = document.createElement('img'); const url = URL.createObjectURL(file);
                img.onload = async () => {
                    try {
                        let result = null;
                        if ('BarcodeDetector' in window) {
                            const detector = new BarcodeDetector({ formats: ['aztec','code_128','code_39','ean_8','ean_13','qr_code','upc_a','upc_e','itf','pdf417','codabar','code_93','data_matrix'] });
                            const found = await detector.detect(img); if (found?.length) result = found[0].rawValue;
                        }
                        if (!result) {
                            const mod = await import('https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm');
                            const reader = new mod.BrowserMultiFormatReader();
                            if (typeof reader.decodeFromImageElement === 'function') {
                                const decoded = await reader.decodeFromImageElement(img);
                                result = decoded?.getText?.() || decoded?.text || '';
                            }
                        }
                        if (!result) throw new Error('لم يتم العثور على باركود');
                        const clean = normalizeBarcode(result);
                        if (hasDuplicateBarcode(clean, target === 'edit' ? document.getElementById('editProductId')?.value : '')) {
                            setBarcodeStatus(target, '⚠️ مستخدم لمنتج آخر', 'error'); return;
                        }
                        putBarcodeInTarget(clean);
                    } catch (e) { setBarcodeStatus(target, '❌ لم يتم العثور', 'error'); }
                    finally { URL.revokeObjectURL(url); }
                };
                img.onerror = () => { URL.revokeObjectURL(url); setBarcodeStatus(target, '❌ فشل قراءة الصورة', 'error'); };
                img.src = url;
            } catch (e) { setBarcodeStatus(target, '❌ فشل التحليل', 'error'); }
        }

        window.openBarcodeCamera = function(t = 'add') {
            barcodeScannerTarget = t; barcodeScannedValue = ''; barcodeLastCandidate = ''; barcodeCandidateHits = 0;
            document.getElementById('barcodeScanResult')?.classList.remove('show');
            const ub = document.getElementById('useBarcodeResultBtn'); if (ub) ub.disabled = true;
            const m = document.getElementById('barcodeCameraMessage'); if (m) m.style.display = 'block';
            document.getElementById('barcodeScannerStatus').textContent = 'اضغط تشغيل الكاميرا.';
            document.getElementById('barcodeScannerModal').classList.add('active');
        };

        window.startBarcodeCamera = async function() {
            window.stopBarcodeCamera();
            const video = document.getElementById('barcodeScannerVideo');
            const msg = document.getElementById('barcodeCameraMessage');
            const st = document.getElementById('barcodeScannerStatus');
            const btn = document.getElementById('startBarcodeCameraBtn');
            if (!video) return;
            try {
                barcodeScannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
                video.srcObject = barcodeScannerStream; await video.play();
                if (msg) msg.style.display = 'none';
                if (st) st.textContent = '🔎 جاري البحث...';
                if (btn) btn.disabled = true;
                if ('BarcodeDetector' in window) {
                    const detector = new BarcodeDetector({ formats: ['aztec','code_128','code_39','ean_8','ean_13','qr_code','upc_a','upc_e','itf','pdf417','codabar','code_93','data_matrix'] });
                    barcodeScannerLoop = true;
                    const scan = async () => {
                        if (!barcodeScannerLoop || video.readyState < 2) return;
                        try { const found = await detector.detect(video); if (found?.length) { if (registerBarcodeCandidate(found[0]?.rawValue || '')) return; } } catch (e) {}
                        if (barcodeScannerLoop) setTimeout(scan, 90);
                    };
                    scan();
                } else {
                    const mod = await import('https://cdn.jsdelivr.net/npm/@zxing/browser@0.1.5/+esm');
                    barcodeScannerReader = new mod.BrowserMultiFormatReader();
                    barcodeScannerLoop = true;
                    await barcodeScannerReader.decodeFromVideoDevice(undefined, video, (result) => {
                        if (!barcodeScannerLoop || !result) return;
                        registerBarcodeCandidate(result.getText?.() || result.text || '');
                    });
                }
            } catch (err) {
                if (st) st.textContent = '❌ تعذر تشغيل الكاميرا.';
                if (btn) btn.disabled = false;
                window.stopBarcodeCamera();
            }
        };

        window.stopBarcodeCamera = function() {
            barcodeScannerLoop = false;
            try { barcodeScannerReader?.reset?.(); } catch (e) {}
            barcodeScannerReader = null;
            if (barcodeScannerStream) { barcodeScannerStream.getTracks().forEach(t => t.stop()); barcodeScannerStream = null; }
            const v = document.getElementById('barcodeScannerVideo');
            if (v) { try { v.pause(); } catch (e) {} v.srcObject = null; }
            const b = document.getElementById('startBarcodeCameraBtn'); if (b) b.disabled = false;
        };

        window.closeBarcodeCamera = function() {
            window.stopBarcodeCamera();
            document.getElementById('barcodeScannerModal')?.classList.remove('active');
            barcodeScannedValue = '';
        };

        window.useScannedBarcode = function() {
            const v = normalizeBarcode(barcodeScannedValue); if (!v) return;
            const exceptId = barcodeScannerTarget === 'edit' ? document.getElementById('editProductId')?.value : '';
            if (hasDuplicateBarcode(v, exceptId)) { showToast('⚠️ مستخدم لمنتج آخر', 'error'); return; }
            putBarcodeInTarget(v);
            window.closeBarcodeCamera();
        };

        // ============================================================
        // ===== Add/Edit Product =====
        // ============================================================
        window.updateCategoryEmoji = function() {
            const sel = document.getElementById('prodCategory');
            const emoji = document.getElementById('categoryEmoji');
            if (sel && emoji) emoji.textContent = CATEGORIES.find(c => c.id === sel.value)?.emoji || '📱';
        };

        // ===== نسبة على السعر: زيادة أو خصم يتحسبوا تلقائيًا عند إضافة المنتج =====
        const PA_KEY = 'pro_price_adjust_v1';
        let paState = { mode: 'none', pct: '' }, paSaved = null, paInited = false;
        const paNum = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(n) ? n : 0; };
        window.paApply = function(base) {
            const b = Number(base) || 0, pct = Math.max(0, paNum(paState.pct));
            if (paState.mode === 'none' || !pct) return b;
            const v = paState.mode === 'up' ? b * (1 + pct / 100) : b * (1 - Math.min(100, pct) / 100);
            return money(Math.max(0, v));
        };
        function paRender() {
            const m = paState.mode, pct = Math.max(0, paNum(paState.pct)), up = m === 'up';
            document.querySelectorAll('#paModes button').forEach(b => b.classList.toggle('on', b.dataset.pa === m));
            document.getElementById('paBody').hidden = m === 'none';
            document.querySelectorAll('#paQuick button').forEach(b => b.classList.toggle('on', Number(b.dataset.pct) === pct));
            const inp = document.getElementById('paPct'); if (inp && document.activeElement !== inp) inp.value = paState.pct;
            const base = parseFloat(document.getElementById('prodPrice')?.value), res = document.getElementById('paResult');
            if (m !== 'none') {
                if (!pct) res.innerHTML = 'اكتب النسبة وهتظهر لك النتيجة.';
                else if (!(base > 0)) res.innerHTML = 'اكتب السعر الأساسي في خانة "السعر" فوق وهتظهر النتيجة هنا.';
                else {
                    const fin = window.paApply(base), diff = money(Math.abs(fin - base));
                    res.innerHTML = `${money(base).toFixed(2)} ${up ? '+' : '−'} ${pct}% (${up ? '+' : '−'}${diff.toFixed(2)})<br>هيتحفظ بسعر <b>${fin.toFixed(2)} ج</b><span class="sub">السعر الأساسي اللي كتبته: ${money(base).toFixed(2)} ج</span>`;
                }
            }
            const note = document.getElementById('paSavedNote');
            if (note) note.textContent = !paSaved ? 'لسه ما حفظتش إعداد — اضبط النسبة واضغط الزر عشان تفضل في كل منتج جديد.' : (paSaved.mode === 'none' ? 'المحفوظ: بدون نسبة' : `المحفوظ: ${paSaved.mode === 'up' ? 'زيادة' : 'خصم'} ${paSaved.pct}% على كل منتج جديد`);
            if (typeof updateDiscountPreview === 'function') updateDiscountPreview();
        }
        async function paSave() {
            const s = { mode: paState.mode, pct: paState.mode === 'none' ? '' : paState.pct };
            if (s.mode !== 'none' && !(paNum(s.pct) > 0)) { showToast('⚠️ اكتب النسبة الأول', 'warning'); return; }
            if (s.mode === 'down' && paNum(s.pct) > 100) { showToast('⚠️ نسبة الخصم من 0 إلى 100', 'warning'); return; }
            paSaved = s; try { localStorage.setItem(PA_KEY, JSON.stringify(s)); } catch (_) {}
            paRender();
            const btn = document.getElementById('paSave'); btn.disabled = true;
            try { await set(ref(database, 'settings/priceAdjust'), { ...s, updatedAt: Date.now() }); showToast('✅ تم حفظ إعداد النسبة', 'success'); }
            catch (e) { console.error(e); showToast('⚠️ اتحفظ على الجهاز بس — تعذر الحفظ على السيرفر', 'warning'); }
            finally { btn.disabled = false; }
        }
        function paInit() {
            if (paInited) { paRender(); return; }
            paInited = true;
            try { const l = JSON.parse(localStorage.getItem(PA_KEY) || 'null'); if (l && l.mode) { paSaved = l; paState = { mode: l.mode, pct: l.pct ?? '' }; } } catch (_) {}
            if (database) get(ref(database, 'settings/priceAdjust')).then(s => {
                if (!s.exists()) return; const v = s.val() || {}; if (!v.mode) return;
                paSaved = { mode: v.mode, pct: v.pct ?? '' }; try { localStorage.setItem(PA_KEY, JSON.stringify(paSaved)); } catch (_) {}
                if (!(parseFloat(document.getElementById('prodPrice')?.value) > 0)) paState = { ...paSaved };
                paRender();
            }).catch(() => {});
            document.getElementById('paModes').addEventListener('click', e => { const b = e.target.closest('[data-pa]'); if (!b) return; paState.mode = b.dataset.pa; if (paState.mode === 'none') paState.pct = ''; paRender(); });
            document.getElementById('paPct').addEventListener('input', e => { paState.pct = e.target.value; paRender(); });
            document.getElementById('paQuick').addEventListener('click', e => { const b = e.target.closest('[data-pct]'); if (!b) return; paState.pct = b.dataset.pct; paRender(); });
            document.getElementById('prodPrice').addEventListener('input', paRender);
            document.getElementById('paSave').addEventListener('click', paSave);
            paRender();
        }

        window.selectDiscountType = function(type) {
            currentDiscountType = type;
            document.querySelectorAll('#panel-add .discount-type-btn').forEach(b => b.classList.remove('active'));
            document.querySelector(`#panel-add .discount-type-btn[data-type="${type}"]`)?.classList.add('active');
            const vg = document.getElementById('discountValueGroup'), pv = document.getElementById('discountPreview');
            if (type === 'none') { vg.style.display = 'none'; pv.style.display = 'none'; document.getElementById('prodDiscountValue').value = ''; }
            else {
                vg.style.display = 'block'; pv.style.display = 'block';
                if (type === 'amount') {
                    document.getElementById('discountSymbol').style.display = 'inline';
                    document.getElementById('percentSymbol').style.display = 'none';
                    document.getElementById('discountValueLabel').textContent = 'قيمة الخصم (بالجنيه)';
                } else {
                    document.getElementById('discountSymbol').style.display = 'none';
                    document.getElementById('percentSymbol').style.display = 'inline';
                    document.getElementById('discountValueLabel').textContent = 'نسبة الخصم (%)';
                }
                updateDiscountPreview();
            }
        };

        function updateDiscountPreview() {
            const p = window.paApply ? window.paApply(parseFloat(document.getElementById('prodPrice')?.value) || 0) : (parseFloat(document.getElementById('prodPrice')?.value) || 0);
            const v = parseFloat(document.getElementById('prodDiscountValue')?.value) || 0;
            const pv = document.getElementById('discountPreview'), fe = document.getElementById('finalPricePreview');
            if (currentDiscountType === 'none' || !v) { pv.style.display = 'none'; return; }
            pv.style.display = 'block';
            fe.textContent = calculateFinalPrice(p, currentDiscountType, v).toFixed(2) + ' ج';
        }

        window.resetAddProductForm = function() {
            ['prodName','prodCost','prodPrice','prodQty','prodDesc','prodDiscountValue','prodBarcode'].forEach(id => { const e = document.getElementById(id); if (e) e.value = ''; });
            document.getElementById('prodImageInput').value = '';
            selectedProductImage = null;
            window.selectedProductImageMeta = null;
            document.getElementById('imgPreview').classList.remove('show');
            document.getElementById('imgUploadArea').classList.remove('has-file');
            resetUploadProgress(''); hideUploadProgress('');
            document.getElementById('prodCategory').value = 'أجهزة شخصية';
            window.fillDetailsFields('prod', null);
            window.updateCategoryEmoji();
            currentDiscountType = 'none';
            window.selectDiscountType('none');
            document.getElementById('discountPreview').style.display = 'none';
            if (paInited) paRender();
        };

        window.openEditModal = function(pid) {
            const p = allProducts.find(x => x.id === pid);
            if (!p) { showToast('❌ لم يتم العثور', 'error'); return; }
            document.getElementById('editProductId').value = pid;
            document.getElementById('editProdName').value = p.name || '';
            document.getElementById('editProdCategory').value = p.category || 'أجهزة شخصية';
            document.getElementById('editProdPrice').value = p.price || 0;
            document.getElementById('editProdCost').value = p.costPrice > 0 ? p.costPrice : '';
            document.getElementById('editCostGroup').style.display = p.vendorId ? 'none' : '';
            document.getElementById('editProdQty').value = p.quantity || 0;
            document.getElementById('editProdBarcode').value = p.barcode || '';
            document.getElementById('editProdDesc').value = p.description || '';
            window.fillDetailsFields('edit', p);
            editCurrentDiscountType = p.discountType || 'none';
            document.getElementById('editProdDiscountValue').value = p.discountValue || '';
            window.editSelectDiscountType(editCurrentDiscountType);
            document.getElementById('editProductModal').classList.add('active');
        };

        window.closeEditModal = () => document.getElementById('editProductModal')?.classList.remove('active');

        window.editSelectDiscountType = function(type) {
            editCurrentDiscountType = type;
            document.querySelectorAll('#editDiscountTypeSelector .discount-type-btn').forEach(b => b.classList.remove('active'));
            document.querySelector(`#editDiscountTypeSelector .discount-type-btn[data-type="${type}"]`)?.classList.add('active');
            const vg = document.getElementById('editDiscountValueGroup');
            if (type === 'none') { vg.style.display = 'none'; document.getElementById('editProdDiscountValue').value = ''; }
            else {
                vg.style.display = 'block';
                if (type === 'amount') {
                    document.getElementById('editDiscountSymbol').style.display = 'inline';
                    document.getElementById('editPercentSymbol').style.display = 'none';
                    document.getElementById('editDiscountValueLabel').textContent = 'قيمة الخصم (بالجنيه)';
                } else {
                    document.getElementById('editDiscountSymbol').style.display = 'none';
                    document.getElementById('editPercentSymbol').style.display = 'inline';
                    document.getElementById('editDiscountValueLabel').textContent = 'نسبة الخصم (%)';
                }
            }
        };

        // ===== تفاصيل المنتج المطلوبة من العميل =====
        const DETAIL_PRESETS = {
            numbers: '0,1,2,3,4,5,6,7,8,9',
            colors: 'أحمر,أزرق,أخضر,أصفر,وردي,أسود,أبيض,ذهبي,فضي',
            clear: ''
        };
        window.toggleDetailsFields = function(prefix) {
            const on = document.getElementById(prefix + 'NeedsDetails')?.checked === true;
            const f = document.getElementById(prefix + 'DetailsFields');
            if (f) f.style.display = on ? 'block' : 'none';
        };
        window.setDetailsPreset = function(prefix, kind) {
            const i = document.getElementById(prefix + 'DetailsOptions');
            if (i) i.value = DETAIL_PRESETS[kind] ?? '';
        };
        window.readDetailsFields = function(prefix) {
            const needsDetails = document.getElementById(prefix + 'NeedsDetails')?.checked === true;
            const label = (document.getElementById(prefix + 'DetailsLabel')?.value || '').trim().slice(0, 80);
            const raw = document.getElementById(prefix + 'DetailsOptions')?.value || '';
            const options = [...new Set(raw.split(/[,،\n]/).map(s => s.trim().slice(0, 40)).filter(Boolean))].slice(0, 40);
            return {
                needsDetails,
                detailsLabel: needsDetails ? (label || 'اكتب التفاصيل المطلوبة (مثال: الرقم أو اللون)') : '',
                detailsOptions: needsDetails ? options : []
            };
        };
        window.fillDetailsFields = function(prefix, p) {
            const c = document.getElementById(prefix + 'NeedsDetails'); if (c) c.checked = p?.needsDetails === true;
            const l = document.getElementById(prefix + 'DetailsLabel'); if (l) l.value = p?.detailsLabel || '';
            const o = document.getElementById(prefix + 'DetailsOptions'); if (o) o.value = Array.isArray(p?.detailsOptions) ? p.detailsOptions.join(',') : '';
            window.toggleDetailsFields(prefix);
        };

        window.saveProductEdit = async function() {
            const pid = document.getElementById('editProductId')?.value;
            const name = document.getElementById('editProdName')?.value?.trim();
            const category = document.getElementById('editProdCategory')?.value || 'أجهزة شخصية';
            const price = parseFloat(document.getElementById('editProdPrice')?.value);
            const cost = parseFloat(document.getElementById('editProdCost')?.value);
            const isVendorProd = !!allProducts.find(x => x.id === pid)?.vendorId;
            const qty = parseInt(document.getElementById('editProdQty')?.value);
            const barcode = normalizeBarcode(document.getElementById('editProdBarcode')?.value);
            const desc = document.getElementById('editProdDesc')?.value?.trim();
            const dv = parseFloat(document.getElementById('editProdDiscountValue')?.value) || 0;
            if (!pid || !name || isNaN(price) || isNaN(qty)) { showToast('⚠️ بيانات ناقصة', 'error'); return; }
            if (barcode && hasDuplicateBarcode(barcode, pid)) { showToast('⚠️ باركود مكرر', 'error'); return; }
            if (editCurrentDiscountType === 'percent' && dv > 100) { showToast('⚠️ نسبة > 100%', 'error'); return; }
            const restore = setButtonLoading(document.querySelector('#editProductModal .btn-gold'), 'جاري الحفظ...');
            showPageLoading('جاري حفظ تعديل المنتج...');
            try {
                await update(ref(database, `products/${pid}`), {
                    name, price, ...(isVendorProd ? {} : { costPrice: cost > 0 ? cost : null }), finalPrice: calculateFinalPrice(price, editCurrentDiscountType, dv),
                    category, quantity: qty, barcode: barcode || '', description: desc,
                    discountType: editCurrentDiscountType, discountValue: dv, lastUpdated: Date.now(),
                    ...window.readDetailsFields('edit')
                });
                window.closeEditModal();
                showToast('✅ تم التحديث');
            } catch (e) { showToast('❌ فشل: ' + e.message, 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        window.deleteProduct = async function(pid) {
            const p = allProducts.find(x => x.id === pid);
            if (!await window.proConfirm(`حذف "${p?.name || ''}"؟`)) return;
            showPageLoading('جاري حذف المنتج والصورة...');
            try {
                await remove(ref(database, `products/${pid}`));
                let imageDeleted = false;
                const publicId = p?.cloudinary_public_id || '';
                const deleteToken = p?.cloudinary_delete_token || '';
                if (publicId) {
                    try {
                        const resp = await fetch('/api/cloudinary-delete', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ public_id:publicId, resource_type:'image' }) });
                        imageDeleted = resp.ok;
                    } catch (_) {}
                }
                if (!imageDeleted && deleteToken) {
                    try {
                        const resp = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/delete_by_token`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ token:deleteToken }) });
                        imageDeleted = resp.ok;
                    } catch (_) {}
                }
                showToast(imageDeleted || !p?.image ? '🗑️ تم حذف المنتج والصورة المرتبطة به' : '🗑️ تم حذف المنتج من Firebase؛ تعذر حذف صورة Cloudinary تلقائياً');
            } catch (e) { showToast('❌ فشل الحذف: ' + (e.message || ''), 'error'); }
            finally { hidePageLoading(); }
        };

        // ============================================================
        // ===== Statistics =====
        // ============================================================
        function updateStats() {
            const el = (id) => document.getElementById(id);
            if (el('statOrders')) el('statOrders').textContent = allOrders.length;
            if (el('statPending')) el('statPending').textContent = allOrders.filter(o => ['pending','accepted','delivering'].includes(o.status)).length;
            if (el('statProducts')) el('statProducts').textContent = allProducts.filter(p => !p.vendorId).length;
            const low = allProducts.filter(p => !p.vendorId && (p.quantity || 0) <= Math.max(1, Math.ceil((p.initialStock || p.quantity || 0) * 0.05))).length;
            if (el('statLowStock')) el('statLowStock').textContent = low;
            if (el('statWarningCard')) el('statWarningCard').classList.toggle('warning-stat', low > 0);
            
            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            // الخزنة في الصفحة الرئيسية مرتبطة مباشرة بسجل التحليلات، حتى لا يظهر رقم مختلف عن التحليلات.
            syncHomepageCashbox(monthKey);
            
            const pb = el('pendingBadge'), lb = el('lowStockBadge');
            const pc = allOrders.filter(o => o.status === 'pending').length;
            if (pb) { pb.textContent = pc; pb.classList.toggle('hidden', pc === 0); }
            document.title = (pc > 0 ? `(${pc}) ` : '') + 'لوحة تحكم بروفيشنال | Professional Admin Pro';
            if (lb) { lb.textContent = low; lb.classList.toggle('hidden', low === 0); }
            updateReturnsBadge();
            try { renderActionCenter(); } catch (_) {}
        }

        // مزامنة رقم الخزنة في الصفحة الرئيسية مع نفس سجل التحليلات.
        // عند تعذر قراءة التحليلات نستخدم سجل المبيعات كحل احتياطي فقط، ولا ننشئ رقماً مستقلاً.
        async function syncHomepageCashbox(monthKey) {
            const stat = document.getElementById('statTotalSales');
            if (!stat) return 0;
            // إذا كانت التحليلات محذوفة/مصفّرة يدوياً فالخزنة تتبعها بالضبط (بدون إعادة بناء تلقائية)
            if (analyticsSuppressed) { stat.textContent = '0.00 ج'; return 0; }
            try {
                // الخزنة والتحليلات لهما الآن مصدر واحد فقط: analytics/${monthKey}.
                // لا نقرأ sales كرقم بديل حتى لا يظهر رقم مختلف عن التحليلات.
                if (!database) return 0;
                const aRef = ref(database, `analytics/${monthKey}`);
                let aSnap = await get(aRef);

                // إذا كان سجل التحليلات غير موجود، نبنيه مرة واحدة من سجل المبيعات القديم
                // ثم تصبح analytics هي مصدر الحقيقة بعد ذلك.
                if (!aSnap.exists()) {
                    const rebuilt = await updateAnalyticsCache(true);
                    if (rebuilt) {
                        aSnap = await get(aRef);
                    }
                }

                if (aSnap.exists()) {
                    const d = rebuildAnalyticsSnapshot(aSnap.val() || {}, monthKey);
                    saveAnalyticsLocal(d);
                    const cashbox = cashboxOf(d);
                    stat.textContent = moneyText(cashbox) + ' ج';
                    return cashbox;
                }

                const local = getLocalSalesData(monthKey);
                const fallback = money(local?.total || 0);
                stat.textContent = moneyText(fallback) + ' ج';
                return fallback;
            } catch (e) {
                console.warn('syncHomepageCashbox failed:', e);
                try {
                    const cached = analyticsCache && String(analyticsCache.monthKey || '') === String(monthKey)
                        ? rebuildAnalyticsSnapshot(analyticsCache, monthKey) : null;
                    const fallback = cashboxOf(cached);
                    stat.textContent = moneyText(fallback) + ' ج';
                    return fallback;
                } catch (_) {
                    return 0;
                }
            }
        }

        // ============================================================
        // ===== Sales Data =====
        // ============================================================
        function saveLocalSalesData(monthKey, total, orders = []) {
            try { localStorage.setItem(`sales_${monthKey}`, JSON.stringify({ total, orders, updatedAt: Date.now(), isLocal: true })); return true; } catch (e) { return false; }
        }
        function getLocalSalesData(monthKey) {
            try { const d = localStorage.getItem(`sales_${monthKey}`); if (d) return JSON.parse(d); return null; } catch (e) { return null; }
        }
        function getAdminDiscount(o) { return Math.max(0, Number(o?.orderDiscount?.amount || 0)); }
        function getOrderSalesTotal(order) {
            const items = Array.isArray(order?.items) ? order.items : [];
            // عند وجود المنتجات، نحسب إجمالي الطلب من كل المنتجات وليس من order.total
            // لأن بعض الطلبات القديمة قد تحتوي total يساوي سعر أول/منتج واحد فقط.
            if (items.length) {
                const itemsTotal = items.reduce((sum, item) => {
                    const price = money(item?.price);
                    const qty = Math.max(0, Number(item?.quantity || 0));
                    return sum + (price * qty);
                }, 0);
                const delivery = money(order?.deliveryFee);
                const cod = money(order?.codFee);
                const discount = money(order?.coupon?.discount) + getAdminDiscount(order);
                return money(Math.max(0, itemsTotal + delivery + cod - discount));
            }
            return money(order?.total);
        }

        async function recordDeliveredSale(order) {
            if (!order || !order.id || !database) return false;
            const deliveredAt = Number(order.deliveredAt || Date.now());
            const date = new Date(deliveredAt);
            const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
            const total = getOrderSalesTotal(order);
            try {
                await loadMonthlySalesControl(monthKey);
                const sRef = ref(database, `sales/${monthKey}`);
                const snap = await get(sRef);
                const existing = snap.exists() ? (snap.val() || {}) : {};
                const orderTotals = existing.orderTotals && typeof existing.orderTotals === 'object' ? { ...existing.orderTotals } : {};

                // سجل المبيعات مستقل تماماً عن orders: حذف الطلب لاحقاً لا يحذف هذه القيمة.
                orderTotals[order.id] = total;
                const orderIds = Object.keys(orderTotals);
                const grossTotal = money(Object.values(orderTotals).reduce((sum, value) => sum + money(value), 0));
                // الاحتفاظ بسجل المرتجعات وخصمه من الإجمالي عند وصول طلب جديد،
                // حتى لا تعود قيمة المبيعات إلى الإجمالي قبل الاسترجاع.
                const refundTotals = existing.refundTotals && typeof existing.refundTotals === 'object'
                    ? { ...existing.refundTotals } : {};
                const refundTotal = money(Object.values(refundTotals).reduce((sum, value) => sum + money(value), 0));
                const netTotal = money(Math.max(0, grossTotal - refundTotal));

                await set(sRef, {
                    total: netTotal,
                    orders: orderIds,
                    orderTotals,
                    refundTotals,
                    updatedAt: Date.now(),
                    ledgerVersion: 3
                });
                saveLocalSalesData(monthKey, netTotal, orderIds);

                // التحليلات سجل مستقل أيضاً، ولا يعتمد وجود الطلب في orders.
                await recordDeliveredAnalytics(order, total, monthKey);

                // تحديث الخزنة يتم من analytics فقط داخل recordDeliveredAnalytics،
                // حتى لا يكون للصفحة الرئيسية مصدر مختلف عن صفحة التحليلات.
                return true;
            } catch (e) {
                console.error('recordDeliveredSale failed:', e);
                return false;
            }
        }

        // رصيد الخزنة (يسمح بالصفر الحقيقي ولا يرجع لقيمة المبيعات عند 0)
        function cashboxOf(d) {
            if (!d) return 0;
            return (d.cashboxBalance !== undefined && d.cashboxBalance !== null) ? money(d.cashboxBalance) : money(d.monthlySales || 0);
        }

        function rebuildAnalyticsSnapshot(data, monthKey) {
            const d = (data && typeof data === 'object') ? { ...data } : {};
            const deliveredOrderLedger = d.deliveredOrderLedger && typeof d.deliveredOrderLedger === 'object'
                ? { ...d.deliveredOrderLedger } : {};
            const deliveredOrderMeta = d.deliveredOrderMeta && typeof d.deliveredOrderMeta === 'object'
                ? { ...d.deliveredOrderMeta } : {};
            const rejectedOrderLedger = d.rejectedOrderLedger && typeof d.rejectedOrderLedger === 'object'
                ? { ...d.rejectedOrderLedger } : {};
            const refundTotals = d.refundTotals && typeof d.refundTotals === 'object' ? { ...d.refundTotals } : {};
            const refundLedger = d.refundLedger && typeof d.refundLedger === 'object' ? { ...d.refundLedger } : {};
            // فواتير التجار: تُخصم من الخزنة بتكلفة المنتج فقط (الصافي المستحق للتاجر، بدون عمولة أو توصيل)
            const vendorInvoiceLedger = d.vendorInvoiceLedger && typeof d.vendorInvoiceLedger === 'object' ? { ...d.vendorInvoiceLedger } : {};
            const vendorPaidTotal = money(Object.values(vendorInvoiceLedger).reduce((sum, v) => sum + money(v?.amount ?? v), 0));

            // دعم السجلات القديمة التي كانت تحفظ refundTotals فقط.
            Object.entries(refundTotals).forEach(([rid, amount]) => {
                if (!refundLedger[rid]) refundLedger[rid] = { amount: money(amount), returnedAt: 0, orderId: '' };
            });

            const grossMonthlySales = money(Object.values(deliveredOrderLedger).reduce((sum, value) => sum + money(value), 0));
            const totalRefunds = money(Object.values(refundLedger).reduce((sum, value) => sum + money(value?.amount ?? value), 0));
            const monthlySales = money(Math.max(0, grossMonthlySales - totalRefunds));

            const dailyGross = {};
            Object.entries(deliveredOrderLedger).forEach(([orderId, value]) => {
                const meta = deliveredOrderMeta[orderId] || {};
                const t = Number(meta.deliveredAt || 0);
                if (!t) return;
                const dt = new Date(t);
                const dayKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
                dailyGross[dayKey] = money((dailyGross[dayKey] || 0) + money(value));
            });

            const dailyReturns = {};
            Object.values(refundLedger).forEach(entry => {
                const amount = money(entry?.amount ?? entry);
                if (amount <= 0) return;
                const orderId = String(entry?.orderId || '');
                const meta = orderId ? (deliveredOrderMeta[orderId] || {}) : {};
                const t = Number(meta.deliveredAt || entry?.returnedAt || 0);
                if (!t) return;
                const dt = new Date(t);
                const dayKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
                dailyReturns[dayKey] = money((dailyReturns[dayKey] || 0) + amount);
            });

            const dailySales = {};
            const hasReliableOrderDates = Object.keys(deliveredOrderMeta).length > 0;
            if (hasReliableOrderDates) {
                // نحتفظ بالأيام القديمة التي لا نملك لها تاريخاً على مستوى الطلب، ثم نعيد حساب الأيام
                // التي أصبحت قابلة للحساب من دفتر deliveredOrderMeta. هذا يمنع أول طلب جديد من مسح التاريخ السابق.
                Object.entries(d.dailySales || {}).forEach(([dayKey, value]) => {
                    dailySales[dayKey] = money(value);
                });
                const dayKeys = new Set([...Object.keys(dailyGross), ...Object.keys(dailyReturns)]);
                dayKeys.forEach(dayKey => {
                    const gross = money(dailyGross[dayKey] || 0);
                    const returns = money(dailyReturns[dayKey] || 0);
                    dailySales[dayKey] = money(Math.max(0, gross - returns));
                });
            } else {
                // السجلات القديمة كانت تحفظ dailySales بعد الخصم بالفعل؛ لا نخصم المرتجع القديم مرة ثانية.
                Object.entries(d.dailySales || {}).forEach(([dayKey, value]) => {
                    dailySales[dayKey] = money(value);
                });
            }

            const productMap = d.productSales && typeof d.productSales === 'object' ? { ...d.productSales } : {};
            const topProducts = Object.entries(productMap)
                .sort((a, b) => Number(b[1]?.q || 0) - Number(a[1]?.q || 0))
                .slice(0, 5);

            const deliveredCount = Object.keys(deliveredOrderLedger).length;
            const rejectedCount = Object.keys(rejectedOrderLedger).length;
            const totalOrders = deliveredCount + rejectedCount;

            return {
                ...d,
                monthKey,
                monthlySales,
                totalSalesAll: monthlySales,
                returnsTotal: totalRefunds,
                returnCount: Object.keys(refundLedger).length,
                cashboxBalance: money(Math.max(0, monthlySales - vendorPaidTotal)),
                vendorInvoiceLedger,
                vendorPaidTotal,
                refundTotals: Object.fromEntries(Object.entries(refundLedger).map(([rid, entry]) => [rid, money(entry?.amount ?? entry)])),
                refundLedger,
                deliveredOrderLedger,
                deliveredOrderMeta,
                rejectedOrderLedger,
                totalOrders,
                deliveredCount,
                rejectedOrders: rejectedCount,
                conversionRate: totalOrders > 0 ? ((deliveredCount / totalOrders) * 100).toFixed(1) : '0.0',
                topProducts,
                dailySales,
                dailyReturns,
                productSales: productMap,
                timestamp: Date.now()
            };
        }

        async function recordDeliveredAnalytics(order, total, monthKey) {
            if (!database || !order?.id) return false;
            try {
                const aRef = ref(database, `analytics/${monthKey}`);
                let savedAnalytics = null;
                await runTransaction(aRef, current => {
                    const d = current && typeof current === 'object' ? current : {};
                    const ledger = d.deliveredOrderLedger && typeof d.deliveredOrderLedger === 'object' ? { ...d.deliveredOrderLedger } : {};
                    const meta = d.deliveredOrderMeta && typeof d.deliveredOrderMeta === 'object' ? { ...d.deliveredOrderMeta } : {};
                    const productMap = d.productSales && typeof d.productSales === 'object' ? { ...d.productSales } : {};
                    const isNew = !Object.prototype.hasOwnProperty.call(ledger, order.id);
                    ledger[order.id] = money(total);
                    meta[order.id] = {
                        deliveredAt: Number(order.deliveredAt || Date.now()),
                        paymentMethod: String(order.paymentMethod || 'cod'),
                        total: money(total)
                    };

                    if (isNew) {
                        (Array.isArray(order.items) ? order.items : []).forEach(item => {
                            const name = String(item?.name || item?.productName || item?.productId || 'منتج');
                            const q = Math.max(0, Number(item?.quantity || 0));
                            const r = money(item?.price) * q;
                            const old = productMap[name] && typeof productMap[name] === 'object' ? productMap[name] : { q: 0, r: 0 };
                            productMap[name] = { q: Number(old.q || 0) + q, r: money(Number(old.r || 0) + r) };
                        });
                    }

                    savedAnalytics = rebuildAnalyticsSnapshot({ ...d, deliveredOrderLedger: ledger, deliveredOrderMeta: meta, productSales: productMap }, monthKey);
                    return { ...savedAnalytics, savedAt: Date.now(), schemaVersion: 5 };
                });
                const snap = await get(aRef);
                savedAnalytics = snap.exists() ? rebuildAnalyticsSnapshot(snap.val(), monthKey) : savedAnalytics;
                saveAnalyticsLocal(savedAnalytics);
                const homepageCashbox = cashboxOf(savedAnalytics);
                const homepageStat = document.getElementById('statTotalSales');
                if (homepageStat) homepageStat.textContent = moneyText(homepageCashbox) + ' ج';
                if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(savedAnalytics);
                return true;
            } catch (e) {
                console.error('recordDeliveredAnalytics failed:', e);
                return false;
            }
        }

        async function recordRejectedAnalytics(order) {
            if (!database || !order?.id) return false;
            try {
                const dt = new Date(Number(order.rejectedAt || Date.now()));
                const monthKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
                const aRef = ref(database, `analytics/${monthKey}`);
                await runTransaction(aRef, current => {
                    const d = current && typeof current === 'object' ? current : {};
                    const rejectedOrderLedger = d.rejectedOrderLedger && typeof d.rejectedOrderLedger === 'object' ? { ...d.rejectedOrderLedger } : {};
                    rejectedOrderLedger[order.id] = { rejectedAt: Number(order.rejectedAt || Date.now()) };
                    return { ...rebuildAnalyticsSnapshot({ ...d, rejectedOrderLedger }, monthKey), savedAt: Date.now(), schemaVersion: 5 };
                });
                const snap = await get(aRef);
                if (snap.exists()) saveAnalyticsLocal(rebuildAnalyticsSnapshot(snap.val(), monthKey));
                return true;
            } catch (e) {
                console.error('recordRejectedAnalytics failed:', e);
                return false;
            }
        }

        function getLedgerTotal(data) {
            const ledger = data?.orderTotals;
            if (!ledger || typeof ledger !== 'object') return null;
            return money(Object.values(ledger).reduce((s, v) => s + money(v), 0));
        }

        // خصم قيمة المرتجع من المبيعات الشهرية فقط بعد استلام المرتجع وتسليم الأموال.
        // لا يعتمد هذا الخصم على وجود الطلب داخل orders، ويُسجل returnId لمنع الخصم المكرر.
        // خصم قيمة المرتجع من صافي مبيعات شهر البيع الفعلي، مع إعادة حساب الرقم من السجلات
        // بدلاً من طرحه من قيمة قديمة حتى لا تعود المبيعات إلى الإجمالي السابق عند إكمال طلب جديد.
        async function recordReturnFinancialImpact(returnId, amount, returnedAt, orderId = '') {
            try {
                const refundAmount = money(amount);
                if (!returnId || refundAmount <= 0 || !database) return true;

                let saleDate = null;
                if (orderId) {
                    try {
                        const orderSnap = await get(ref(database, `orders/${orderId}`));
                        if (orderSnap.exists()) {
                            const originalOrder = orderSnap.val() || {};
                            const deliveredAt = Number(originalOrder.deliveredAt || originalOrder.completedAt || originalOrder.updatedAt || 0);
                            if (deliveredAt > 0) saleDate = new Date(deliveredAt);
                        }
                    } catch (_) {}
                }
                if (!saleDate) saleDate = new Date(returnedAt || Date.now());
                const monthKey = `${saleDate.getFullYear()}-${String(saleDate.getMonth() + 1).padStart(2, '0')}`;

                // أولاً: دفتر المبيعات الشهري — Transaction حتى لا يستطيع طلب جديد أن يعيد الرقم القديم.
                const salesRef = ref(database, `sales/${monthKey}`);
                await runTransaction(salesRef, current => {
                    const data = current && typeof current === 'object' ? current : {};
                    const refundTotals = data.refundTotals && typeof data.refundTotals === 'object' ? { ...data.refundTotals } : {};
                    if (Object.prototype.hasOwnProperty.call(refundTotals, returnId)) return data;
                    refundTotals[returnId] = refundAmount;
                    const orderTotals = data.orderTotals && typeof data.orderTotals === 'object' ? data.orderTotals : {};
                    const grossTotal = money(Object.values(orderTotals).reduce((sum, value) => sum + money(value), 0));
                    const totalRefunds = money(Object.values(refundTotals).reduce((sum, value) => sum + money(value), 0));
                    return { ...data, total: money(Math.max(0, grossTotal - totalRefunds)), orders: Object.keys(orderTotals), orderTotals, refundTotals, updatedAt: Date.now(), ledgerVersion: 5 };
                });

                const saved = await get(salesRef);
                const savedData = saved.exists() ? (saved.val() || {}) : {};
                const savedOrderTotals = savedData.orderTotals && typeof savedData.orderTotals === 'object' ? savedData.orderTotals : {};
                const savedRefundTotals = savedData.refundTotals && typeof savedData.refundTotals === 'object' ? savedData.refundTotals : {};
                const savedGross = money(Object.values(savedOrderTotals).reduce((sum, value) => sum + money(value), 0));
                const savedRefunds = money(Object.values(savedRefundTotals).reduce((sum, value) => sum + money(value), 0));
                const savedTotal = money(Math.max(0, savedGross - savedRefunds));
                saveLocalSalesData(monthKey, savedTotal, Object.keys(savedOrderTotals));

                // ثانياً: التحليلات — نفس مصدر الحقيقة وبـTransaction، مع دفتر دائم للمرتجعات.
                const aRef = ref(database, `analytics/${monthKey}`);
                await runTransaction(aRef, current => {
                    const d = current && typeof current === 'object' ? current : {};
                    const refundLedger = d.refundLedger && typeof d.refundLedger === 'object' ? { ...d.refundLedger } : {};
                    if (!refundLedger[returnId]) refundLedger[returnId] = { amount: refundAmount, returnedAt: Number(returnedAt || Date.now()), orderId: String(orderId || '') };
                    return { ...rebuildAnalyticsSnapshot({ ...d, refundLedger }, monthKey), savedAt: Date.now(), schemaVersion: 5 };
                });

                const aSnap = await get(aRef);
                if (aSnap.exists()) {
                    const updatedAnalytics = rebuildAnalyticsSnapshot(aSnap.val(), monthKey);
                    saveAnalyticsLocal(updatedAnalytics);
                    if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(updatedAnalytics);
                }

                const stat = document.getElementById('statTotalSales');
                if (stat && monthKey === `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`) {
                    // نفس قيمة الخزنة المحفوظة في التحليلات؛ لا نعرض قيمة مستقلة من sales.
                    const currentCashbox = (analyticsCache ? cashboxOf(analyticsCache) : money(savedTotal || 0));
                    stat.textContent = moneyText(currentCashbox) + ' ج';
                }
                return true;
            } catch (e) {
                console.error('recordReturnFinancialImpact failed:', e);
                throw e;
            }
        }

        // خصم تكلفة المنتج (الصافي المستحق للتاجر فقط) من الخزنة عند إصدار فاتورة التاجر.
        // المفتاح = رقم الفاتورة، فتعديل نفس الفاتورة يحدّث القيمة ولا يكررها.
        async function recordVendorInvoiceCost(o) {
            try {
                if (!database || !o?.id) return false;
                const amount = money(o.netTotal ?? o.total);
                const dt = new Date(Number(o.createdAt || Date.now()));
                const monthKey = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
                const now = new Date();
                const nowKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
                const aRef = ref(database, `analytics/${monthKey}`);
                if (monthKey === nowKey && !(await get(aRef)).exists()) { try { await updateAnalyticsCache(true); } catch (_) {} }
                await runTransaction(aRef, current => {
                    const d = current && typeof current === 'object' ? current : {};
                    const led = d.vendorInvoiceLedger && typeof d.vendorInvoiceLedger === 'object' ? { ...d.vendorInvoiceLedger } : {};
                    if (amount > 0) led[o.id] = { amount, vendorId: String(o.vendorId || ''), vendorName: String(o.vendorName || ''), at: Number(o.createdAt || Date.now()) };
                    else delete led[o.id];
                    return { ...rebuildAnalyticsSnapshot({ ...d, vendorInvoiceLedger: led }, monthKey), savedAt: Date.now(), schemaVersion: 5 };
                });
                try { await updateMonthlySales(); await updateAnalyticsCache(true); updateStats(); }
                catch (e) { console.warn('vendor invoice refresh failed:', e); }
                return true;
            } catch (e) {
                console.error('recordVendorInvoiceCost failed:', e);
                return false;
            }
        }

        async function getSalesData(monthKey) {
            try {
                const s = await get(ref(database, `sales/${monthKey}`));
                if (s.exists()) return s.val();
            } catch (e) {}
            return getLocalSalesData(monthKey);
        }

        async function loadMonthlySalesControl(monthKey) {
            monthlySalesClearedAt = 0;
            monthlySalesClearedMonthKey = '';
            try {
                const s = await get(ref(database, 'settings/monthlySalesControl'));
                if (s.exists()) {
                    const c = s.val() || {};
                    if (c.cleared === true && String(c.monthKey || '') === String(monthKey)) {
                        monthlySalesClearedAt = Number(c.clearedAt || 0);
                        monthlySalesClearedMonthKey = String(c.monthKey);
                    }
                }
            } catch (e) {}
            return monthlySalesClearedAt;
        }
        async function updateMonthlySales() {
            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            try {
                // المسمى القديم للدالة محفوظ للتوافق، لكن القيمة المعروضة الآن هي رصيد الخزنة
                // من نفس سجل التحليلات، وليس من دفتر مبيعات منفصل.
                const cashbox = await syncHomepageCashbox(monthKey);
                const aSnap = database ? await get(ref(database, `analytics/${monthKey}`)) : null;
                const d = aSnap?.exists() ? rebuildAnalyticsSnapshot(aSnap.val() || {}, monthKey) : null;
                const orderIds = d?.deliveredOrderLedger && typeof d.deliveredOrderLedger === 'object'
                    ? Object.keys(d.deliveredOrderLedger) : [];
                saveLocalSalesData(monthKey, cashbox, orderIds);
                return { totalSales: cashbox, cashboxBalance: cashbox, deliveredOrders: orderIds, saved: true };
            } catch (e) {
                console.error('updateMonthlySales failed:', e);
                return { totalSales: 0, cashboxBalance: 0, deliveredOrders: [], saved: false };
            }
        }

        // ============================================================
        // ===== Analytics =====
        // ============================================================
        // التحليلات تُقرأ من سجل analytics المحفوظ، وليس من orders.
        // لذلك حذف الطلبات أو حذف/قبول المرتجعات لا يغيّر الأرقام التاريخية.
        function calcAnalytics() {
            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            const d = analyticsCache && String(analyticsCache.monthKey || '') === monthKey ? rebuildAnalyticsSnapshot(analyticsCache, monthKey) : {};
            return {
                monthlySales: money(d.monthlySales || 0),
                totalSalesAll: money(d.totalSalesAll || 0),
                returnsTotal: money(d.returnsTotal || 0),
                returnCount: Number(d.returnCount || 0),
                cashboxBalance: cashboxOf(d),
                conversionRate: d.conversionRate ?? '0.0',
                totalOrders: Number(d.totalOrders || 0),
                rejectedOrders: Number(d.rejectedOrders || 0),
                deliveredCount: Number(d.deliveredCount || 0),
                topProducts: Array.isArray(d.topProducts) ? d.topProducts : [],
                dailySales: d.dailySales && typeof d.dailySales === 'object' ? d.dailySales : {},
                dailyReturns: d.dailyReturns && typeof d.dailyReturns === 'object' ? d.dailyReturns : {},
                monthKey,
                timestamp: d.timestamp || Date.now()
            };
        }

        let analyticsSuppressed = false;

        function saveAnalyticsLocal(d) {
            try { localStorage.setItem('pro_analytics', JSON.stringify(d)); analyticsCache = d; } catch (e) {}
        }
        async function saveAnalyticsToFirebase(d, force = false) {
            if (!firebaseReady || !database || (!force && analyticsSuppressed)) return false;
            try { await set(ref(database, `analytics/${d.monthKey}`), { ...d, savedAt: Date.now(), schemaVersion: 3 }); return true; }
            catch (e) { return false; }
        }
        async function updateAnalyticsCache(force = false) {
            if (analyticsSuppressed && !force) {
                analyticsCache = null;
                if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(null);
                return;
            }
            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            try {
                const aRef = ref(database, `analytics/${monthKey}`);
                const snap = await get(aRef);
                if (snap.exists()) {
                    const raw = snap.val() || {};
                    let d = rebuildAnalyticsSnapshot(raw, monthKey);
                    // ترقية السجل القديم مرة واحدة فقط؛ بعدها كل العمليات تستخدم Transactions.
                    if (Number(raw.schemaVersion || 0) < 5 || !raw.deliveredOrderMeta || !raw.refundLedger || raw.cashboxBalance === undefined) {
                        await runTransaction(aRef, current => {
                            const currentData = current && typeof current === 'object' ? current : {};
                            return { ...rebuildAnalyticsSnapshot(currentData, monthKey), savedAt: Date.now(), schemaVersion: 5 };
                        });
                        const upgraded = await get(aRef);
                        if (upgraded.exists()) d = rebuildAnalyticsSnapshot(upgraded.val(), monthKey);
                    }
                    saveAnalyticsLocal(d);
                    if (String(monthKey) === `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`) {
                        const stat = document.getElementById('statTotalSales');
                        if (stat) stat.textContent = moneyText(cashboxOf(d)) + ' ج';
                    }
                    if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(d);
                    return d;
                }
            } catch (e) { console.error('load analytics failed:', e); }

            // إذا لم يوجد سجل تحليلات، ننشئ سجلاً آمناً من دفتر المبيعات فقط، دون إعادة بناء عشوائي من orders.
            try {
                const sd = await getSalesData(monthKey);
                const d = rebuildAnalyticsSnapshot({
                    monthKey,
                    monthlySales: money(sd?.total || 0),
                    totalSalesAll: money(sd?.total || 0),
                    totalOrders: sd?.orderTotals ? Object.keys(sd.orderTotals).length : 0,
                    deliveredCount: sd?.orderTotals ? Object.keys(sd.orderTotals).length : 0,
                    rejectedOrders: 0,
                    topProducts: [],
                    dailySales: {},
                    refundTotals: sd?.refundTotals || {},
                    refundLedger: Object.fromEntries(Object.entries(sd?.refundTotals || {}).map(([rid, amount]) => [rid, { amount: money(amount), returnedAt: 0, orderId: '' }])),
                    deliveredOrderLedger: sd?.orderTotals || {},
                    deliveredOrderMeta: {},
                    productSales: {}
                }, monthKey);
                saveAnalyticsLocal(d);
                if (force) await saveAnalyticsToFirebase(d, true);
                if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(d);
                return d;
            } catch (e) {
                console.error('create analytics fallback failed:', e);
                return null;
            }
        }
        async function loadStoredAnalytics() {
            analyticsSuppressed = false;
            analyticsCache = null;
            try {
                const c = await get(ref(database, 'settings/analyticsControl'));
                if (c.exists() && c.val()?.cleared === true) {
                    analyticsSuppressed = true;
                    localStorage.removeItem('pro_analytics');
                    return;
                }
            } catch (e) {}

            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            try {
                const s = await get(ref(database, `analytics/${monthKey}`));
                if (s.exists()) {
                    analyticsCache = rebuildAnalyticsSnapshot(s.val() || {}, monthKey);
                    saveAnalyticsLocal(analyticsCache);
                    const stat = document.getElementById('statTotalSales');
                    if (stat) stat.textContent = moneyText(cashboxOf(analyticsCache)) + ' ج';
                    if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(analyticsCache);
                    return analyticsCache;
                }
            } catch (e) { console.error('loadStoredAnalytics failed:', e); }
            return await updateAnalyticsCache();
        }

        window.exportAnalyticsCSV = function() {
            const d = analyticsCache;
            if (!d) { showToast('⚠️ لا توجد تحليلات', 'error'); return; }
            let csv = '\uFEFFالبند,القيمة\n';
            csv += `المبيعات الشهرية,"${Number(d.monthlySales || 0).toFixed(2)}"\n`;
            csv += `رصيد الخزنة,"${cashboxOf(d).toFixed(2)}"\n`;
            csv += `المرتجعات,"${Number(d.returnsTotal || 0).toFixed(2)}"\n`;
            csv += `عدد المرتجعات,"${Number(d.returnCount || 0)}"\n`;
            csv += `إجمالي المبيعات,"${Number(d.totalSalesAll || 0).toFixed(2)}"\n`;
            csv += `إجمالي الطلبات,"${d.totalOrders || 0}"\n`;
            csv += `الطلبات المكتملة,"${d.deliveredCount || 0}"\n`;
            csv += `الطلبات المرفوضة,"${d.rejectedOrders || 0}"\n`;
            csv += `معدل التحويل,"${d.conversionRate || 0}%"\n`;
            csv += '\nأفضل المنتجات,الكمية,الإيراد\n';
            (d.topProducts || []).forEach(p => { csv += `"${String(p[0] || '').replace(/"/g, '""')}","${p[1]?.q || 0}","${Number(p[1]?.r || 0).toFixed(2)}"\n`; });
            const b = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
            const a = document.createElement('a'); a.href = URL.createObjectURL(b);
            a.download = `analytics-${d.monthKey || new Date().toISOString().slice(0, 7)}.csv`;
            a.click(); URL.revokeObjectURL(a.href);
            showToast('📥 تم التصدير');
        };

        window.deleteMonthlySales = async function() {
            const now = new Date();
            const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            if (!await window.proConfirm(`حذف المبيعات الشهرية لشهر ${monthKey} نهائياً؟\n\nسيتم حذف بيانات sales/${monthKey} فعلياً من Firebase، ولن تعود الطلبات القديمة بعد التصفير.\nالطلبات والمنتجات نفسها لن تُحذف.`)) return;
            if (!firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            showPageLoading('جاري حذف المبيعات الشهرية من Firebase...');
            try {
                const clearedAt = Date.now();
                await remove(ref(database, `sales/${monthKey}`));
                await set(ref(database, 'settings/monthlySalesControl'), { monthKey, cleared: true, clearedAt });
                const verify = await get(ref(database, `sales/${monthKey}`));
                if (verify.exists()) throw new Error('بيانات المبيعات الشهرية ما زالت موجودة في Firebase');
                monthlySalesClearedAt = clearedAt;
                monthlySalesClearedMonthKey = monthKey;
                saveLocalSalesData(monthKey, 0, []);
                // تصفير الجزء الشهري من سجل التحليلات المحفوظ حتى لا تعود القيمة القديمة عند إعادة الفتح.
                try {
                    const aRef = ref(database, `analytics/${monthKey}`);
                    const aSnap = await get(aRef);
                    if (aSnap.exists()) {
                        const oldAnalytics = aSnap.val() || {};
                        // تصفير الشهر يمسح دفتر المبيعات الشهري داخل التحليلات أيضاً.
                        // لا نترك deliveredOrderLedger القديم حتى لا يعود عند أول طلب جديد.
                        await update(aRef, {
                            monthlySales: 0,
                            dailySales: {},
                            topProducts: [],
                            productSales: {},
                            deliveredOrderLedger: {},
                            deliveredCount: 0,
                            conversionRate: '0.0',
                            totalSalesAll: Number(oldAnalytics.totalSalesAll || 0),
                            savedAt: Date.now()
                        });
                    }
                } catch (e) {}
                try { localStorage.removeItem('pro_analytics'); } catch (e) {}
                analyticsCache = null;
                const salesStatEl = document.getElementById('statTotalSales');
                if (salesStatEl) salesStatEl.textContent = '0 ج';
                if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(null);
                showToast('🗑️ تم حذف المبيعات الشهرية فعلياً من Firebase — ستبدأ المبيعات من الصفر');
            } catch (e) {
                console.error('deleteMonthlySales failed:', e);
                showToast('❌ فشل حذف المبيعات الشهرية: ' + (e?.message || 'تحقق من صلاحيات Firebase'), 'error');
            } finally { hidePageLoading(); }
        };

        window.deleteAnalytics = async function() {
            if (!await window.proConfirm('حذف التحليلات المحفوظة؟\nلن يتم حذف الطلبات أو المنتجات.')) return;
            if (!firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            showPageLoading('جاري حذف التحليلات...');
            try {
                const clearedAt = Date.now();
                // حذف analytics وتفعيل حالة الحذف في عملية Firebase واحدة.
                await remove(ref(database, 'analytics'));
                await set(ref(database, 'settings/analyticsControl'), { cleared: true, clearedAt });
                // تحقق فعلي من Firebase أن بيانات التحليلات اختفت.
                const verify = await get(ref(database, 'analytics'));
                if (verify.exists()) throw new Error('تعذر حذف بيانات analytics من Firebase');
                localStorage.removeItem('pro_analytics');
                analyticsCache = null;
                analyticsSuppressed = true;
                renderAnalyticsHTML(null);
                showToast('🗑️ تم حذف التحليلات من Firebase');
            } catch (e) {
                console.error('deleteAnalytics failed:', e);
                showToast('❌ فشل حذف التحليلات: ' + (e?.message || 'تحقق من صلاحيات Firebase'), 'error');
            } finally { hidePageLoading(); }
        };

        // ============================================================
        // ===== تقرير الأرباح والأداء (يُضاف أسفل التحليلات — قراءة وعرض فقط) =====
        // ============================================================
        const PR_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
        function prBars(items, opt = {}) {
            // items: [{label, v, cls}] → SVG bar chart
            const W = Math.max(320, items.length * (opt.step || 22)), H = 150, pad = 22, top = 10;
            const mx = Math.max(...items.map(x => x.v), 1), bw = W / items.length;
            const bars = items.map((x, k) => {
                const h = Math.round((x.v / mx) * (H - pad - top)), xx = k * bw + bw * 0.14, ww = bw * 0.72, y = H - pad - h;
                const val = x.v > 0 && (opt.showVals || items.length <= 8) ? `<text x="${xx + ww / 2}" y="${y - 3}" text-anchor="middle">${Math.round(x.v).toLocaleString('en-US')}</text>` : '';
                const lab = (!opt.every || k % opt.every === 0 || k === items.length - 1) ? `<text x="${xx + ww / 2}" y="${H - 7}" text-anchor="middle">${x.label}</text>` : '';
                return `<rect class="pr-bar ${x.cls || ''}" x="${xx}" y="${y}" width="${ww}" height="${Math.max(h, x.v > 0 ? 2 : 0)}" rx="3"><title>${x.label}: ${Math.round(x.v).toLocaleString('en-US')} ج</title></rect>${val}${lab}`;
            }).join('');
            return `<svg viewBox="0 0 ${W} ${H}" role="img">${bars}</svg>`;
        }
        let prSalesCache = { t: 0, data: null };
        async function prLoadSales() {
            if (prSalesCache.data && Date.now() - prSalesCache.t < 60000) return { val: () => prSalesCache.data };
            const snap = await get(ref(database, 'sales'));
            prSalesCache = { t: Date.now(), data: snap.val() || {} };
            return snap;
        }
        function appendProfitReport(c, d) {
            const mk = d.monthKey || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
            const [Y, M] = mk.split('-').map(Number), dim = new Date(Y, M, 0).getDate(), now = new Date();
            const isCur = now.getFullYear() === Y && now.getMonth() + 1 === M, dayN = isCur ? now.getDate() : dim;
            const sales = money(d.monthlySales || 0), delivered = Number(d.deliveredCount || 0), returns = money(d.returnsTotal || 0);
            const daily = d.dailySales || {};
            const dayVals = Array.from({ length: dim }, (_, k) => ({ label: String(k + 1), v: money(daily[`${mk}-${String(k + 1).padStart(2, '0')}`] || 0) }));
            const best = dayVals.reduce((a, b) => (b.v > a.v ? b : a), { label: '-', v: 0 });
            dayVals.forEach(x => { if (best.v > 0 && x === best) x.cls = 'hi'; });
            const aov = delivered ? sales / delivered : 0, proj = isCur && dayN ? sales / dayN * dim : sales;
            const retRate = (sales + returns) > 0 ? returns / (sales + returns) * 100 : 0;
            // أيام الأسبوع
            const wk = Array(7).fill(0);
            Object.keys(daily).forEach(k => { const t = new Date(k + 'T12:00:00'); if (!isNaN(t)) wk[t.getDay()] += money(daily[k]); });
            const wkItems = wk.map((v, k) => ({ label: PR_DAYS[k], v }));
            // التجار هذا الشهر
            const inMonth = t => { if (!t) return false; const x = new Date(Number(t)); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}` === mk; };
            let vGross = 0, vComm = 0; const perV = {};
            Object.values(vxParts || {}).forEach(a => a.forEach(p => { if (p.status === 'delivered' && inMonth(p.deliveredAt)) { const g = vxSub(p), cm = Number(p.commissionAmount || 0); vGross += g; vComm += cm; const r = perV[p.vendorId] = perV[p.vendorId] || { g: 0, c: 0, n: 0 }; r.g += g; r.c += cm; r.n++; } }));
            const ownSales = Math.max(0, sales - vGross);
            const margin = (() => { const m = parseFloat(localStorage.getItem('adm_margin')); return isFinite(m) && m >= 0 && m <= 100 ? m : 20; })();
            window.__rep = { mk, sales, vComm, ownSales, delivered, aov, proj, returns, retRate, best, vGross, margin, perV };
            const topV = Object.entries(perV).sort((a, b) => b[1].c - a[1].c).slice(0, 5)
                .map(([vid, r]) => `<div style="display:flex;justify-content:space-between;gap:8px;padding:8px 12px;background:var(--bg-tertiary);border-radius:var(--radius-sm);font-size:12px;flex-wrap:wrap"><b>${escapeHtml(vxVendors[vid]?.name || 'تاجر')}</b><span>${r.n} طلب · مبيعات ${vxFmt(r.g)} ج</span><b style="color:var(--gold-300)">عمولتك ${vxFmt(r.c)} ج</b></div>`).join('') || '<div style="text-align:center;color:var(--text-muted);font-size:12px;padding:10px">لا توجد مبيعات تجار هذا الشهر</div>';
            const kp = (cls, v, l) => `<div class="pr-kpi ${cls}"><b>${v}</b><span>${l}</span></div>`;
            const w = document.createElement('div'); w.id = 'profitReport';
            w.innerHTML = `
                <div class="pr-title">📈 تقرير الأرباح والأداء — ${mk}<span class="sp"></span><button class="btn btn-outline btn-sm" onclick="window.printProfitReport()"><i class="fa-solid fa-print"></i> طباعة التقرير</button></div>
                <div class="pr-kpis">
                    ${kp('gold', `<span id="prEstProfit">—</span> ج`, 'ربح تقديري هذا الشهر')}
                    ${kp('good', `${vxFmt(vComm)} ج`, 'عمولات التجار (ربح فعلي)')}
                    ${kp('', `${vxFmt(aov)} ج`, 'متوسط قيمة الطلب')}
                    ${kp('', `${vxFmt(proj)} ج`, isCur ? 'توقع مبيعات نهاية الشهر' : 'مبيعات الشهر')}
                    ${kp(best.v > 0 ? 'good' : '', best.v > 0 ? `${best.label} · ${vxFmt(best.v)} ج` : '—', 'أفضل يوم مبيعاً')}
                    ${kp(retRate > 10 ? 'bad' : '', `${retRate.toFixed(1)}%`, 'نسبة المرتجعات من المبيعات')}
                </div>
                <div class="pr-margin"><span>هامش ربح منتجاتك (تقديري):</span><input id="prMargin" type="number" min="0" max="100" step="1" value="${margin}"><span>% — مبيعات منتجاتك ${vxFmt(ownSales)} ج. الربح التقديري = مبيعات منتجاتك × الهامش + عمولات التجار.</span></div>
                <div class="pr-title">📅 المبيعات اليومية (صافي)</div><div class="pr-box">${prBars(dayVals, { every: 3, step: 20 })}</div>
                <div class="pr-title">🗓️ أفضل أيام الأسبوع</div><div class="pr-box">${prBars(wkItems, { step: 60, showVals: true })}</div>
                <div class="pr-title">🗂️ آخر 6 أشهر</div><div class="pr-box" id="prMonths"><div style="text-align:center;color:var(--text-muted);font-size:12px;padding:12px"><i class="fa-solid fa-spinner fa-spin"></i> جاري التحميل...</div></div>
                <div class="pr-title">🏪 أعلى التجار عمولةً هذا الشهر</div><div style="display:flex;flex-direction:column;gap:6px">${topV}</div>`;
            c.appendChild(w);
            const upd = () => {
                const m = Math.min(100, Math.max(0, parseFloat(document.getElementById('prMargin')?.value) || 0));
                window.__rep.margin = m; window.__rep.profit = ownSales * m / 100 + vComm;
                const el = document.getElementById('prEstProfit'); if (el) el.textContent = vxFmt(window.__rep.profit);
            };
            document.getElementById('prMargin')?.addEventListener('input', () => { try { localStorage.setItem('adm_margin', String(parseFloat(document.getElementById('prMargin').value) || 0)); } catch (_) {} upd(); });
            upd();
            // اتجاه آخر 6 أشهر من سجل المبيعات
            prLoadSales().then(snap => {
                const box = document.getElementById('prMonths'); if (!box) return;
                const all = snap.val() || {};
                const keys = Object.keys(all).sort().slice(-6);
                if (!keys.length) { box.innerHTML = '<div style="text-align:center;color:var(--text-muted);font-size:12px;padding:12px">لا توجد بيانات شهرية</div>'; return; }
                const items = keys.map(k => ({ label: k.slice(2), v: money(all[k]?.total || 0), cls: k === mk ? 'hi' : '' }));
                const cur = items.find(x => x.cls === 'hi'), prevIdx = keys.indexOf(mk) - 1, prev = prevIdx >= 0 ? items[prevIdx] : null;
                let growth = '';
                if (cur && prev && prev.v > 0) { const g = (cur.v - prev.v) / prev.v * 100; growth = `<div style="text-align:center;margin-top:8px;font-weight:800;font-size:13px;color:${g >= 0 ? '#10b981' : '#ef4444'}">${g >= 0 ? '▲' : '▼'} ${Math.abs(g).toFixed(1)}% مقارنةً بالشهر السابق</div>`; }
                box.innerHTML = prBars(items, { step: 70, showVals: true }) + growth;
                window.__rep.growth = growth ? growth.replace(/<[^>]+>/g, '') : '';
            }).catch(() => { const box = document.getElementById('prMonths'); if (box) box.innerHTML = '<div style="text-align:center;color:var(--text-muted);font-size:12px;padding:12px">تعذر تحميل بيانات الأشهر</div>'; });
        }
        window.printProfitReport = function() {
            const r = window.__rep; if (!r) { showToast('لا توجد بيانات للطباعة', 'error'); return; }
            const w = window.open('', '_blank'); if (!w) { showToast('اسمح بالنوافذ المنبثقة للطباعة', 'error'); return; }
            const row = (a, b) => `<tr><td>${a}</td><td><b>${b}</b></td></tr>`;
            w.document.write(`<html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>تقرير ${r.mk}</title><style>body{font-family:Tahoma,Arial,sans-serif;padding:26px;color:#111}table{width:100%;border-collapse:collapse;margin:12px 0}td{border:1px solid #bbb;padding:9px 12px;font-size:14px}</style></head><body>
                <h2>تقرير الأرباح والأداء — ${r.mk}</h2><p>تاريخ الطباعة: ${new Date().toLocaleString('ar-EG')}</p><table>
                ${row('صافي مبيعات الشهر', vxFmt(r.sales) + ' ج')}${row('عدد الطلبات المكتملة', r.delivered)}${row('متوسط قيمة الطلب', vxFmt(r.aov) + ' ج')}
                ${row('إجمالي المرتجعات', vxFmt(r.returns) + ' ج (' + r.retRate.toFixed(1) + '%)')}${row('مبيعات منتجاتك', vxFmt(r.ownSales) + ' ج')}${row('مبيعات التجار', vxFmt(r.vGross) + ' ج')}
                ${row('عمولات التجار (ربح فعلي)', vxFmt(r.vComm) + ' ج')}${row('هامش ربح منتجاتك (تقديري)', r.margin + '%')}${row('الربح التقديري', vxFmt(r.profit || 0) + ' ج')}
                ${r.best?.v > 0 ? row('أفضل يوم', r.best.label + ' — ' + vxFmt(r.best.v) + ' ج') : ''}${r.growth ? row('مقارنة بالشهر السابق', r.growth) : ''}</table>
                <p style="color:#666;font-size:12px">الربح التقديري يعتمد على الهامش الذي أدخلته لمنتجاتك، أما عمولات التجار فهي أرقام فعلية.</p>
                <script>onload=()=>setTimeout(()=>print(),300)<\/script></body></html>`);
            w.document.close();
        };


        // ===== رسوم إضافية: حالة الطلبات + أفضل المنتجات (قراءة وعرض فقط، من نفس بيانات التحليلات) =====
        function appendExtraCharts(c, d) {
            const delivered = Number(d.deliveredCount || 0), rejected = Number(d.rejectedOrders || 0);
            const total = Number(d.totalOrders || 0), other = Math.max(0, total - delivered - rejected);
            const parts = [
                { label: 'مكتملة', v: delivered, col: '#10b981' },
                { label: 'مرفوضة', v: rejected, col: '#ef4444' },
                { label: 'أخرى', v: other, col: '#9ca3af' }
            ];
            const sum = parts.reduce((a, x) => a + x.v, 0);
            const bar = sum ? '<div style="display:flex;height:16px;border-radius:8px;overflow:hidden;background:var(--bg-tertiary)">' +
                parts.filter(x => x.v > 0).map(x => `<div title="${x.label}: ${x.v}" style="width:${x.v / sum * 100}%;background:${x.col}"></div>`).join('') + '</div>' +
                '<div style="display:flex;gap:14px;flex-wrap:wrap;margin-top:8px;font-size:12px;font-weight:700">' +
                parts.map(x => `<span><i style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${x.col};margin-left:5px"></i>${x.label}: ${x.v} (${(x.v / sum * 100).toFixed(0)}%)</span>`).join('') + '</div>'
                : '<div style="text-align:center;color:var(--text-muted);font-size:12px;padding:12px">لا توجد طلبات</div>';
            const tp = (d.topProducts || []).slice(0, 5);
            const mx = Math.max(...tp.map(p => money(p[1]?.r || 0)), 1);
            const tpHtml = tp.length ? tp.map(p => {
                const r = money(p[1]?.r || 0);
                return `<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:700"><span>${escapeHtml(p[0])}</span><span>${Math.round(r).toLocaleString('en-US')} ج</span></div>` +
                    `<div style="height:10px;border-radius:6px;background:var(--bg-tertiary);margin-top:3px"><div style="height:100%;width:${r / mx * 100}%;border-radius:6px;background:var(--gold-500)"></div></div></div>`;
            }).join('') : '<div style="text-align:center;color:var(--text-muted);font-size:12px;padding:12px">لا توجد مبيعات</div>';
            const w = document.createElement('div'); w.id = 'extraCharts';
            w.innerHTML = '<div class="pr-title">🧾 توزيع حالة الطلبات</div><div class="pr-box">' + bar + '</div>' +
                '<div class="pr-title">🏆 أفضل المنتجات (بالمبيعات)</div><div class="pr-box">' + tpHtml + '</div>';
            const pr = document.getElementById('profitReport');
            if (pr) pr.after(w); else c.appendChild(w);
        }

        function renderAnalyticsHTML(d) {
            const c = document.getElementById('analyticsContent');
            if (!c) return;
            if (!d) {
                c.innerHTML = '<div class="empty-state"><i class="fa-solid fa-chart-bar"></i><h3>لا توجد تحليلات</h3></div>';
                return;
            }
            d = rebuildAnalyticsSnapshot(d, d.monthKey || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`);
            const th = d.topProducts?.length ? d.topProducts.map((p, i) =>
                `<div style="display:flex;justify-content:space-between;align-items:center;background:var(--bg-tertiary);padding:12px 16px;border-radius:var(--radius);border:1px solid var(--border-color);flex-wrap:wrap;gap:8px;">
                    <div style="display:flex;align-items:center;gap:10px;"><span style="font-size:20px;">${['🥇','🥈','🥉','4️⃣','5️⃣'][i]}</span><span style="font-weight:700;font-size:13px;">${escapeHtml(p[0])}</span></div>
                    <div style="text-align:left;"><div style="font-weight:800;color:var(--gold-300);font-size:14px;">${money(p[1]?.r || 0).toFixed(2)} ج</div><small style="color:var(--text-muted);font-size:11px;">${Number(p[1]?.q || 0)} قطعة</small></div>
                </div>`
            ).join('') : '<div class="empty-state"><i class="fa-solid fa-chart-bar"></i><span>لا توجد مبيعات</span></div>';

            const dailyKeys = new Set([...Object.keys(d.dailySales || {}), ...Object.keys(d.dailyReturns || {})]);
            let dh = '';
            if (dailyKeys.size) {
                const rows = [...dailyKeys].sort((a, b) => new Date(a) - new Date(b));
                dh = rows.map(day => `<div style="display:flex;justify-content:space-between;gap:10px;align-items:center;padding:8px 12px;background:var(--bg-tertiary);border-radius:var(--radius-sm);border-bottom:1px solid var(--border-color);font-size:12px;flex-wrap:wrap;">
                    <span>${day}</span><span style="font-weight:700;color:var(--gold-300);">صافي ${money(d.dailySales?.[day] || 0).toFixed(2)} ج</span><span style="font-weight:700;color:var(--status-returned);">مرتجعات ${money(d.dailyReturns?.[day] || 0).toFixed(2)} ج</span>
                </div>`).join('');
            } else dh = '<div style="text-align:center;color:var(--text-muted);padding:12px;font-size:12px;">لا توجد حركة مالية يومية</div>';

            c.innerHTML = `
                <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:12px;">
                    <div class="analytics-stat" style="border-color:var(--gold-500);"><div class="stat-value">${money(d.cashboxBalance || 0).toFixed(2)} ج</div><div class="stat-label">💰 رصيد الخزنة</div><div style="font-size:10px;color:var(--text-muted);margin-top:4px;">صافي المقبوضات بعد المرتجعات وفواتير التجار${Number(d.vendorPaidTotal) > 0 ? ' (مدفوع للتجار: ' + money(d.vendorPaidTotal).toFixed(2) + ' ج)' : ''}</div></div>
                    <div class="analytics-stat"><div class="stat-value">${money(d.monthlySales || 0).toFixed(2)} ج</div><div class="stat-label">المبيعات الشهرية الصافية</div></div>
                    <div class="analytics-stat"><div class="stat-value" style="color:var(--status-returned);">${money(d.returnsTotal || 0).toFixed(2)} ج</div><div class="stat-label">إجمالي المرتجعات</div><div style="font-size:10px;color:var(--text-muted);margin-top:4px;">${Number(d.returnCount || 0)} عملية</div></div>
                    <div class="analytics-stat"><div class="stat-value">${Number(d.deliveredCount || 0)}</div><div class="stat-label">طلبات مكتملة</div></div>
                </div>
                <div class="analytics-grid">
                    <div class="analytics-stat"><div class="stat-value">${Number(d.rejectedOrders || 0)}</div><div class="stat-label">طلبات مرفوضة</div></div>
                    <div class="analytics-stat"><div class="stat-value">${Number(d.totalOrders || 0)}</div><div class="stat-label">إجمالي الطلبات المحتسبة</div></div>
                    <div class="analytics-stat"><div class="stat-value">${d.conversionRate}%</div><div class="stat-label">معدل إكمال الطلبات</div></div>
                    <div class="analytics-stat"><div class="stat-value">${money(d.totalSalesAll || 0).toFixed(2)} ج</div><div class="stat-label">صافي المبيعات</div></div>
                </div>
                <div style="margin-top:20px;">
                    <h3 style="color:var(--gold-300);margin-bottom:12px;font-size:15px;">📊 المبيعات اليومية والمرتجعات</h3>
                    <div style="background:var(--bg-tertiary);border-radius:var(--radius-lg);padding:14px;border:1px solid var(--border-color);">${dh}
                        <div style="margin-top:10px;text-align:center;color:var(--text-muted);font-size:12px;"><i class="fa-solid fa-calculator"></i> صافي الشهر بعد المرتجعات: ${money(d.monthlySales || 0).toFixed(2)} ج</div>
                    </div>
                </div>
                <div style="margin-top:20px;">
                    <h3 style="color:var(--gold-300);margin-bottom:12px;font-size:15px;">🏆 أفضل المنتجات</h3>
                    <div style="display:flex;flex-direction:column;gap:8px;">${th}</div>
                </div>
                ${vxAnalyticsHtml(d)}
                <div style="text-align:center;margin-top:14px;color:var(--text-muted);font-size:11px;">آخر تحديث: ${new Date(d.timestamp || Date.now()).toLocaleString('ar-EG')}</div>`;
            try { appendProfitReport(c, d); } catch (e) { console.warn('profit report', e); }
            try { appendExtraCharts(c, d); } catch (e) { console.warn('extra charts', e); }
        }

        window.refreshAnalytics = async () => {
            showPageLoading('جاري التحديث...');
            try {
                analyticsSuppressed = false;
                await set(ref(database, 'settings/analyticsControl'), { cleared: false, restoredAt: Date.now() });
                await updateAnalyticsCache(true);
                updateStats();
                showToast('🔄 تم التحديث');
            } catch (e) { showToast('❌ فشل: ' + e.message, 'error'); }
            finally { hidePageLoading(); }
        };

        // ============================================================
        // ===== Orders (FIXED - نظام 3 مؤقتات)
        // ============================================================
        // ✅ المؤقت 1: إخفاء الطلب من الصفحة بعد 5 دقائق (تسليم أو رفض)
        // ✅ المؤقت 2: حذف الطلب من قاعدة البيانات بعد 24 ساعة
        // ✅ النظام الجديد: الطلب يبقى في DB حتى يستطيع العميل عمل استرجاع
        
        function scheduleHideFromPage(oid, ct) {
            // إلغاء المؤقتات القديمة
            if (hideFromPageTimers[oid]) { clearTimeout(hideFromPageTimers[oid]); }
            if (hideFromPageCountdowns[oid]) { clearInterval(hideFromPageCountdowns[oid]); }
            
            const hideAt = (ct || Date.now()) + (DELETE_FROM_PAGE_MINUTES * 60 * 1000);
            const rem = Math.max(0, hideAt - Date.now());
            
            if (rem <= 0) {
                // إخفاء فوري
                hideOrderFromPage(oid);
                return;
            }
            
            // جدولة الإخفاء
            const tid = setTimeout(() => {
                hideOrderFromPage(oid);
                if (hideFromPageCountdowns[oid]) { 
                    clearInterval(hideFromPageCountdowns[oid]); 
                    delete hideFromPageCountdowns[oid]; 
                }
                delete hideFromPageTimers[oid];
            }, rem);
            
            // عداد تنازلي للعرض
            const iid = setInterval(() => {
                const r = Math.max(0, Math.ceil((hideAt - Date.now()) / 1000));
                const el = document.getElementById(`cd-${oid}`); 
                if (el) el.textContent = `⏱️ ${formatTime(r)}`;
                if (r <= 0) { 
                    clearInterval(iid); 
                    delete hideFromPageCountdowns[oid]; 
                }
            }, 1000);
            
            hideFromPageTimers[oid] = tid;
            hideFromPageCountdowns[oid] = iid;
        }
        
        function scheduleDeleteFromDB(oid, ct) {
            if (deleteFromDBTimers[oid]) { clearTimeout(deleteFromDBTimers[oid]); }
            const deleteAt = (ct || Date.now()) + (DELETE_FROM_DB_HOURS * 60 * 60 * 1000);
            const rem = Math.max(0, deleteAt - Date.now());
            
            if (rem <= 0) {
                deleteOrderFromDB(oid);
                return;
            }
            
            const tid = setTimeout(() => {
                deleteOrderFromDB(oid);
                delete deleteFromDBTimers[oid];
            }, rem);
            
            deleteFromDBTimers[oid] = tid;
        }
        
        function hideOrderFromPage(oid) {
            // إضافة الطلب لقائمة المخفية
            hiddenOrderIds.add(oid);
            
            // إعادة رسم الطلبات
            if (document.getElementById('panel-orders')?.classList.contains('active')) {
                renderOrders();
            }
            
            console.log(`👁️ تم إخفاء الطلب ${oid} من الصفحة بعد 5 دقائق`);
        }
        
        async function deleteOrderFromDB(oid) {
            // منع تشغيل أكثر من عملية حذف لنفس الطلب في نفس الوقت
            if (deletingOrderIds.has(oid)) return;
            deletingOrderIds.add(oid);
            try {
                await remove(ref(database, `orders/${oid}`));
                console.log(`🗑️ تم حذف الطلب ${oid} من قاعدة البيانات بعد 24 ساعة`);
                // حذف من الذاكرة
                allOrders = allOrders.filter(o => o.id !== oid);
                hiddenOrderIds.delete(oid);
                deductedOrders.delete(oid);
                if (deleteFromDBTimers[oid]) { clearTimeout(deleteFromDBTimers[oid]); delete deleteFromDBTimers[oid]; }
                if (hideFromPageTimers[oid]) { clearTimeout(hideFromPageTimers[oid]); delete hideFromPageTimers[oid]; }
                if (hideFromPageCountdowns[oid]) { clearInterval(hideFromPageCountdowns[oid]); delete hideFromPageCountdowns[oid]; }
                updateStats();
                updateAnalyticsCache();
                renderOrders();
            } catch (e) {
                console.error(`فشل حذف الطلب ${oid}:`, e);
            } finally {
                deletingOrderIds.delete(oid);
            }
        }
        
        function cancelTimers(oid) {
            if (hideFromPageTimers[oid]) { clearTimeout(hideFromPageTimers[oid]); delete hideFromPageTimers[oid]; }
            if (hideFromPageCountdowns[oid]) { clearInterval(hideFromPageCountdowns[oid]); delete hideFromPageCountdowns[oid]; }
            if (deleteFromDBTimers[oid]) { clearTimeout(deleteFromDBTimers[oid]); delete deleteFromDBTimers[oid]; }
        }
        
        function cleanupTimers() {
            // إلغاء جميع المؤقتات
            Object.keys(hideFromPageTimers).forEach(oid => clearTimeout(hideFromPageTimers[oid]));
            Object.keys(hideFromPageCountdowns).forEach(oid => clearInterval(hideFromPageCountdowns[oid]));
            Object.keys(deleteFromDBTimers).forEach(oid => clearTimeout(deleteFromDBTimers[oid]));
            hideFromPageTimers = {};
            hideFromPageCountdowns = {};
            deleteFromDBTimers = {};
        }

        // تحديد وقت اكتمال/رفض الطلب بشكل موثوق.
        // مهم: وقت الحذف يُحسب من وقت إكمال الطلب نفسه، وليس من وقت فتح لوحة التحكم.
        // يدعم الوقت المخزن كـ milliseconds أو seconds أو كتاريخ نصي.
        function normalizeOrderTimestamp(value) {
            if (value === null || value === undefined || value === '') return 0;

            if (typeof value === 'number') {
                if (!Number.isFinite(value) || value <= 0) return 0;
                // Firebase/JS timestamps قد تكون milliseconds أو seconds.
                return value < 100000000000 ? value * 1000 : value;
            }

            if (typeof value === 'string') {
                const raw = value.trim();
                if (!raw) return 0;
                const numeric = Number(raw);
                if (Number.isFinite(numeric) && numeric > 0) {
                    return numeric < 100000000000 ? numeric * 1000 : numeric;
                }

                const parsed = Date.parse(raw);
                if (Number.isFinite(parsed) && parsed > 0) return parsed;

                // دعم التاريخ الظاهر بصيغة مصرية مثل: 30/9/2026 2:28 ص
                const m = raw.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(ص|م|AM|PM)?)?$/i);
                if (m) {
                    let hour = Number(m[4] || 0);
                    const minute = Number(m[5] || 0);
                    const second = Number(m[6] || 0);
                    const period = (m[7] || '').toLowerCase();
                    if ((period === 'م' || period === 'pm') && hour < 12) hour += 12;
                    if ((period === 'ص' || period === 'am') && hour === 12) hour = 0;
                    const parsedEgypt = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), hour, minute, second).getTime();
                    if (Number.isFinite(parsedEgypt) && parsedEgypt > 0) return parsedEgypt;
                }
            }
            return 0;
        }

        function getOrderRetentionTime(o) {
            // للطلب المكتمل: deliveredAt هو وقت الإكمال الفعلي.
            // للمرتجع الكامل: returnedAt هو وقت تحويل الطلب إلى مرتجع فعلياً.
            // للطلبات المرفوضة: rejectedAt هو وقت الرفض الفعلي.
            // completedAt/createdAt بدائل للبيانات القديمة فقط.
            let values;
            if (o.status === 'delivered') {
                values = [o.deliveredAt, o.completedAt, o.createdAt];
            } else if (o.status === 'returned') {
                values = [o.returnedAt, o.completedAt, o.createdAt];
            } else {
                values = [o.rejectedAt, o.completedAt, o.createdAt];
            }
            for (const value of values) {
                const n = normalizeOrderTimestamp(value);
                if (n > 0) return n;
            }
            return 0;
        }

        function processOrderRetention(orders) {
            const now = Date.now();
            const hideThresholdMs = DELETE_FROM_PAGE_MINUTES * 60 * 1000;
            const dbDeleteThresholdMs = DELETE_FROM_DB_HOURS * 60 * 60 * 1000;

            for (const o of orders) {
                // الطلبات المكتملة والمرفوضة والمرتجعة بالكامل تخضع لنفس سياسة الاحتفاظ.
                if (o.status === 'delivered' || o.status === 'rejected' || o.status === 'returned') {
                    const relevantTime = getOrderRetentionTime(o);

                    // لا تستخدم Date.now() كوقت اكتمال؛ فهذا كان يعيد بدء عداد 24 ساعة
                    // للطلبات القديمة التي لا تحتوي على deliveredAt/rejectedAt.
                    if (!relevantTime) continue;

                    const elapsed = Math.max(0, now - relevantTime);

                    // إخفاء من صفحة الطلبات بعد 5 دقائق.
                    if (elapsed >= hideThresholdMs) {
                        hiddenOrderIds.add(o.id);
                        cancelTimers(o.id);
                    } else if (!hideFromPageTimers[o.id]) {
                        scheduleHideFromPage(o.id, relevantTime);
                    }

                    // حذف فعلي من Firebase بعد 24 ساعة، حتى لو أُعيد فتح الصفحة بعد مرور المدة.
                    if (elapsed >= dbDeleteThresholdMs) {
                        deleteOrderFromDB(o.id);
                    } else if (!deleteFromDBTimers[o.id]) {
                        scheduleDeleteFromDB(o.id, relevantTime);
                    }
                } else {
                    if (hiddenOrderIds.has(o.id)) hiddenOrderIds.delete(o.id);
                    cancelTimers(o.id);
                }
            }
        }

        function setupOrders() {
            onValue(ref(database, 'orders'), async (snap) => {
                const orders = [];
                if (snap.exists()) { 
                    const d = snap.val(); 
                    for (const k in d) if (d.hasOwnProperty(k)) orders.push({ id: k, ...d[k] }); 
                }
                orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                allOrders = orders;
                

                
                // إرسال رسائل WhatsApp عند تغير الحالة
                for (const o of orders) {
                    const ws = previousStatuses[o.id];
                    if (ws && ws !== o.status) {
                        setTimeout(async () => {
                            if (o.status === 'accepted') await sendWhatsApp(o.phone, msgAccept(o), 'قبول');
                            else if (o.status === 'delivering') await sendWhatsApp(o.phone, msgDelivering(o), 'توصيل');
                            else if (o.status === 'delivered') { 
                                await deductStock(o); 
                                await recordDeliveredSale(o); 
                                await sendWhatsApp(o.phone, msgDelivered(o), 'تسليم'); 
                                await updateMonthlySales(); 
                            }
                            else if (o.status === 'rejected') { await recordRejectedAnalytics(o); await sendWhatsApp(o.phone, msgRejected(o), 'رفض'); }
                            if (['accepted','delivering','delivered','rejected','returned'].includes(o.status)) reconcileVendorParts();
                        }, 300);
                    }
                    previousStatuses[o.id] = o.status;
                }
                
                // تطبيق سياسة الإخفاء والحذف في كل قراءة من Firebase، وليس فقط عند تغيير الحالة.
                // هذا يضمن تنظيف الطلبات القديمة فور فتح/تحديث لوحة التحكم.
                processOrderRetention(orders);
                
                updateStats();
                updateAnalyticsCache();
                if (document.getElementById('panel-orders')?.classList.contains('active')) renderOrders();
            });
        }

        // فحص دوري مستقل: حتى لو لم يحدث أي تغيير في Firebase، يتم حذف الطلب فور اكتمال 24 ساعة.
        let orderRetentionWatcher = null;
        async function runOrderRetentionSweep() {
            if (!database || !firebaseReady) return;
            try {
                const snap = await get(ref(database, 'orders'));
                const orders = [];
                if (snap.exists()) {
                    const d = snap.val();
                    for (const k in d) if (Object.prototype.hasOwnProperty.call(d, k)) orders.push({ id: k, ...d[k] });
                }
                orders.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
                allOrders = orders;
                processOrderRetention(orders);
                updateStats();
                updateAnalyticsCache();
                if (document.getElementById('panel-orders')?.classList.contains('active')) renderOrders();
            } catch (e) {
                console.error('فشل فحص مدة الاحتفاظ بالطلبات:', e);
            }
        }

        function startOrderRetentionWatcher() {
            if (orderRetentionWatcher) return;
            // 30 ثانية تكفي لضمان الحذف مباشرة بعد تجاوز الـ24 ساعة بدون انتظار تغيير آخر في الطلب.
            orderRetentionWatcher = setInterval(runOrderRetentionSweep, 30000);
            runOrderRetentionSweep();
        }

        window.deleteAllOrders = async function() {
            if (!database || !firebaseReady) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            if (!allOrders.length) { showToast('⚠️ لا توجد طلبات للحذف', 'warning'); return; }
            if (!await window.proConfirm(`⚠️ حذف جميع الطلبات (${allOrders.length}) نهائياً؟\n\nسيتم حذف الطلبات من صفحة الطلبات ومن Firebase فوراً، حتى لو لم تمر 24 ساعة.\nلا يمكن التراجع عن هذا الإجراء.`)) return;
            showPageLoading('جاري حذف جميع الطلبات من Firebase...');
            try {
                await remove(ref(database, 'orders'));
                Object.keys(hideFromPageTimers).forEach(oid => clearTimeout(hideFromPageTimers[oid]));
                Object.keys(hideFromPageCountdowns).forEach(oid => clearInterval(hideFromPageCountdowns[oid]));
                Object.keys(deleteFromDBTimers).forEach(oid => clearTimeout(deleteFromDBTimers[oid]));
                hideFromPageTimers = {};
                hideFromPageCountdowns = {};
                deleteFromDBTimers = {};
                allOrders = [];
                previousStatuses = {};
                hiddenOrderIds.clear();
                deductedOrders.clear();
                deletingOrderIds.clear();
                renderOrders();
                updateStats();
                await updateAnalyticsCache(true);
                showToast('🗑️ تم حذف جميع الطلبات من Firebase');
            } catch (e) {
                console.error('deleteAllOrders failed:', e);
                showToast('❌ فشل حذف جميع الطلبات: ' + (e?.message || ''), 'error');
            } finally { hidePageLoading(); }
        };

        window.forceRefreshOrders = async () => {
            const snap = await get(ref(database, 'orders'));
            const orders = [];
            if (snap.exists()) { const d = snap.val(); for (const k in d) if (d.hasOwnProperty(k)) orders.push({ id: k, ...d[k] }); }
            orders.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            allOrders = orders;
            // التحديث اليدوي ينفذ نفس تنظيف الـ5 دقائق والـ24 ساعة.
            processOrderRetention(orders);
            updateStats(); updateAnalyticsCache(); renderOrders();
            showToast(`✅ تم تحديث ${orders.length} طلب`);
        };

        function renderOrders() {
            const c = document.getElementById('ordersList');
            if (!c || !document.getElementById('panel-orders')?.classList.contains('active')) return;
            
            // ✅ فلترة الطلبات - استثناء المخفية من الصفحة
            let f = allOrders.filter(o => !hiddenOrderIds.has(o.id));
            // طلبات فيها منتجات تجار لم يجهزوها كلها: لا تظهر في القائمة العادية قبل جاهزية الجميع
            const heldOrders = f.filter(o => isOrderHeld(o));
            f = f.filter(o => !isOrderHeld(o));
            const heldHtml = buildHeldOrdersHtml(heldOrders);
            {
                const cnt = { all: f.length, pending: f.filter(o => o.status === 'pending').length, active: f.filter(o => o.status === 'accepted' || o.status === 'delivering').length, completed: f.filter(o => o.status === 'delivered').length };
                Object.keys(cnt).forEach(k => { const el = document.getElementById('fc-' + k); if (el) el.textContent = cnt[k]; });
                document.querySelectorAll('.order-filter-btn').forEach(b => b.classList.toggle('active-filter', b.dataset.filter === currentFilter));
            }
            if (currentFilter === 'pending') f = f.filter(o => o.status === 'pending');
            else if (currentFilter === 'active') f = f.filter(o => o.status === 'accepted' || o.status === 'delivering');
            else if (currentFilter === 'completed') f = f.filter(o => o.status === 'delivered');
            if (currentOrderQuery) {
                const q = normalizeBarcode(currentOrderQuery).toLowerCase();
                f = f.filter(o => normalizeBarcode([o.id, String(o.id || '').slice(-8), o.recipientName, o.phone, o.address, o.invoiceCode, getInvoiceBarcode(o)].join(' ')).toLowerCase().includes(q));
            }
            
            if (!f.length) { 
                c.innerHTML = heldHtml + '<div class="empty-state"><i class="fa-solid fa-inbox"></i><h3>لا توجد طلبات</h3><p style="font-size:12px;color:var(--text-muted);margin-top:8px;">الطلبات المكتملة/المرفوضة تختفي من هنا بعد 5 دقائق (لكنها محفوظة 24 ساعة للاسترجاع)</p></div>'; 
                return; 
            }
            
            c.innerHTML = heldHtml + f.map(o => {
                const date = o.createdAt ? new Date(o.createdAt).toLocaleString('ar-EG') : '';
                const isRej = o.status === 'rejected', isDone = o.status === 'delivered', isReturned = o.status === 'returned';
                const cIdx = STATUS_FLOW.indexOf(o.status);
                const labels = { pending: '⏳ معلق', accepted: '✅ مقبول', delivering: '🚚 توصيل', delivered: '📦 مكتمل', returned: '↩️ مرتجع' };
                const badgeCls = { pending: 'badge-pending', accepted: 'badge-accepted', delivering: 'badge-delivering', delivered: 'badge-delivered', rejected: 'badge-rejected', returned: 'badge-returned' };
                const pm = o.paymentMethod || 'cod';
                const it = (o.items || []).reduce((s, i) => s + (i.price * i.quantity), 0);
                const df = o.deliveryFee || 0, cf = o.codFee || 0, gt = o.total || 0;
                const coupon = o.coupon || null, discount = coupon ? (coupon.discount || 0) : 0;
                let btns = '';
                if (isRej) btns = '<span style="color:var(--status-rejected);font-weight:700;font-size:12px;">❌ مرفوض</span>';
                else if (isReturned) btns = '<span style="color:var(--status-returned);font-weight:700;font-size:12px;">↩️ مرتجع</span>';
                else if (isDone) {
                    btns = '<span style="color:var(--status-delivered);font-weight:700;font-size:12px;">📦 مكتمل ✓</span>';
                } else {
                    for (let i = 0; i < STATUS_FLOW.length; i++) {
                        const st = STATUS_FLOW[i], isCur = o.status === st, isNext = cIdx >= 0 && i === cIdx + 1;
                        let dis = true; if (isCur) dis = false; else if (isNext) dis = false;
                        if (o.status === 'pending' && st === 'accepted') dis = false;
                        let cls = `status-btn btn-${st}`; if (isCur) cls += ' current';
                        btns += `<button class="${cls}" onclick="window.advanceStatus('${o.id}','${st}')" ${dis ? 'disabled' : ''}>${labels[st]}${isCur ? ' ✓' : ''}</button>`;
                    }
                    if (o.status === 'pending') btns += `<button class="status-btn btn-reject" onclick="window.openRejectModal('${o.id}')">❌ رفض</button>`;
                    if (o.status === 'pending') btns += `<button class="btn btn-gold btn-sm" onclick="window.openAddItemModal('${o.id}')"><i class="fa-solid fa-plus"></i> إضافة منتج</button>`;
                }
                if (o.status === 'accepted' || o.status === 'delivering') {
                    btns += `<button class="btn btn-gold btn-sm btn-discount" onclick="window.openOrderDiscountModal('${o.id}')"><i class="fa-solid fa-tags"></i> ${getAdminDiscount(o) > 0 ? 'تعديل الخصم' : 'خصم'}</button>`;
                }
                if (o.status !== 'rejected') {
                    btns += `<button class="btn btn-info btn-sm" onclick="window.printReceiptForOrder('${o.id}')">🖨️ فاتورة</button>`;
                    btns += `<button class="btn btn-warning btn-sm" onclick="window.shareInvoiceImage('${o.id}')">🖼️ صورة</button>`;
                    btns += `<button class="btn btn-whatsapp btn-sm" onclick="window.sendWAtoClient('${o.id}')"><i class="fa-brands fa-whatsapp"></i> واتساب</button>`;
                }
                
                // عداد تنازلي للإخفاء من الصفحة
                let cd = '';
                if ((isDone || isRej) && hideFromPageTimers[o.id]) {
                    const relevantTime = getOrderRetentionTime(o);
                    const hideAt = relevantTime + (DELETE_FROM_PAGE_MINUTES * 60 * 1000);
                    const rem = Math.max(0, Math.ceil((hideAt - Date.now()) / 1000));
                    cd = `<div style="margin-top:8px;text-align:center;background:rgba(245,158,11,0.1);border:1px dashed rgba(245,158,11,0.3);padding:6px 12px;border-radius:var(--radius-sm);font-size:11px;color:var(--status-pending);font-weight:700;">
                        ⏱️ <span id="cd-${o.id}">${formatTime(rem)}</span> حتى يختفي من الصفحة (محفوظ 24 ساعة للاسترجاع)
                    </div>`;
                }
                
                let couponLine = '';
                if (discount > 0) couponLine = `<div class="breakdown-row discount-row"><span>🎫 خصم (${coupon.code || ''}):</span><span>-${discount.toFixed(2)} ج</span></div>`;
                const adminDisc = getAdminDiscount(o);
                if (adminDisc > 0) couponLine += `<div class="breakdown-row discount-row"><span>🎁 خصم خاص${o.orderDiscount.type === 'percent' ? ' (' + Number(o.orderDiscount.value) + '%)' : ''}:</span><span>-${adminDisc.toFixed(2)} ج</span></div>`;
                return `<div class="order-card st-${escapeHtml(o.status || '')} ${o.status === 'pending' && !o._seen ? 'new-order' : ''}">
                    <div class="order-header">
                        <span class="order-id">📋 #${(o.id || '').slice(-8)}</span>
                        <span class="order-status-badge ${badgeCls[o.status] || ''}">${labels[o.status] || o.status}</span>
                        <span class="order-date">${date}</span>
                    </div>
                    <div style="font-size:11px;font-weight:800;color:var(--text-secondary);margin:-2px 0 8px;">🔢 EAN-13: <span style="letter-spacing:1px;color:var(--text-primary);">${getInvoiceBarcode(o)}</span></div>
                    <div class="order-info-grid">
                        <div class="order-info-item"><i class="fa-solid fa-user"></i><strong>${escapeHtml(o.recipientName || '---')}</strong></div>
                        <div class="order-info-item"><i class="fa-solid fa-phone"></i>${o.phone ? `<a href="tel:${escapeHtml(o.phone)}" style="color:inherit;text-decoration:none;">${escapeHtml(o.phone)}</a>` : '---'}</div>
                        <div class="order-info-item"><i class="fa-solid fa-credit-card"></i><span class="payment-badge ${getPaymentBadge(pm)}"><i class="fa-solid ${getPaymentMethodIcon(pm)}" style="color:${getPaymentMethodColor(pm)};"></i> ${getPaymentMethodName(pm)}</span></div>
                        <div class="order-info-item"><i class="fa-solid fa-location-dot"></i>${escapeHtml(o.address || '---')}</div>
                    </div>
                    <div class="order-detail-breakdown">
                        <div class="breakdown-row"><span>🛒 المنتجات:</span><span>${it.toFixed(2)} ج</span></div>
                        <div class="breakdown-row delivery"><span>🚚 التوصيل${o.shippingZoneName ? ' (' + escapeHtml(o.shippingZoneName) + ')' : ''}:</span><span>${df === 0 ? 'مجاناً 🎉' : df.toFixed(2) + ' ج'}</span></div>
                        ${cf > 0 ? `<div class="breakdown-row cod-fee"><span>💳 رسوم الدفع:</span><span>${cf.toFixed(2)} ج</span></div>` : ''}
                        ${couponLine}
                        <div class="breakdown-row total"><span>💰 الإجمالي:</span><span>${gt.toFixed(2)} ج</span></div>
                        ${o.requiresDeposit && o.depositPaid ? `<div class="breakdown-row"><span>✅ المدفوع (إثبات الجدية):</span><span>${Number(o.depositPaidAmount ?? o.depositAmount ?? 0).toFixed(2)} ج</span></div><div class="breakdown-row total"><span>🧾 المتبقي:</span><span>${Math.max(0, gt - Number(o.depositPaidAmount ?? o.depositAmount ?? 0)).toFixed(2)} ج</span></div>` : ''}
                    </div>
                    ${o.requiresDeposit ? `<div class="deposit-box ${o.depositPaid ? 'paid' : ''}">
                        <label class="deposit-check"><input type="checkbox" ${o.depositPaid ? 'checked' : ''} ${(isRej || isReturned) ? 'disabled' : ''} onchange="window.toggleDepositPaid('${o.id}', this.checked)"><span>🔒 تم إثبات الجدية — استلمت تحويل الشحن (${Number(o.depositAmount ?? df).toFixed(2)} ج)</span></label>
                        <small>${o.depositPaid ? 'سيظهر في الفاتورة: الإجمالي، المدفوع، والمتبقي.' : 'العميل مطلوب منه تحويل رسوم الشحن وإرسال لقطة الشاشة على واتساب. علّم الخانة بعد التأكد من وصول التحويل.'}</small>
                    </div>` : ''}
                    <div class="order-items-list">
                        ${(o.items || []).map(i => `<div class="order-item-row"><span>${escapeHtml(i.name)} ×${Number(i.quantity || 0)}${i.addedByAdmin ? ' <small style="color:var(--status-delivering);font-weight:800;">➕ مضاف</small>' : ''}${i.customNote ? `<br><small style="color:var(--gold-300);font-weight:700;">✍️ ${escapeHtml(i.customNote)}</small>` : ''}</span><span>${(i.price * i.quantity).toFixed(2)} ج</span></div>`).join('')}
                    </div>
                    ${o.rejectionReason ? `<div style="background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.3);border-radius:var(--radius-sm);padding:10px 14px;margin:10px 0;color:var(--status-rejected);font-size:12px;">❌ ${escapeHtml(o.rejectionReason)}</div>` : ''}
                    ${cd}
                    ${(isRej || isReturned) ? '' : window.proStepper(['معلق','مقبول','توصيل','مكتمل'], Math.max(0, cIdx), isDone)}
                    <div class="status-flow">${btns}</div>
                </div>`;
            }).join('');
        }

        async function deductStock(o) {
            if (!o || !o.id || !database || o.status !== 'delivered') return false;
            if (deductedOrders.has(o.id)) return true;
            if (deductingOrders.has(o.id)) return false;
            deductingOrders.add(o.id);
            let claimedMarker = false, deductionDone = false, partialDeduct = false;
            try {
                const markerRef = ref(database, `orders/${o.id}/inventoryDeductedAt`);
                // حجز ذري للعلامة: أول جهاز ينجح فقط هو من يخصم، فلا يتكرر الخصم من لوحتين مفتوحتين
                const claim = await runTransaction(markerRef, cur => (cur && Number(cur) > 0) ? undefined : Date.now());
                if (!claim.committed) {
                    deductedOrders.add(o.id);
                    return true;
                }
                claimedMarker = true;

                const items = Array.isArray(o.items) ? o.items : [];
                if (!items.length) return true;

                // نقرأ المنتجات من Firebase مباشرة حتى لا نعتمد على نسخة allProducts القديمة.
                const productsSnap = await get(ref(database, 'products'));
                const productsData = productsSnap.exists() ? (productsSnap.val() || {}) : {};
                const products = Object.entries(productsData).map(([id, value]) => ({ id, ...(value || {}) }));

                // نحدد المنتج لكل سطر أولاً قبل خصم أي كمية، حتى لا يحدث خصم جزئي.
                const resolved = [];
                for (const item of items) {
                    const qty = Math.max(0, Number(item?.quantity || 0));
                    if (qty <= 0) continue;
                    const pid = String(item?.productId || '');
                    let product = pid ? products.find(p => String(p.id) === pid) : null;
                    if (!product && item?.barcode) {
                        const b = normalizeBarcode(item.barcode);
                        product = products.find(p => normalizeBarcode(p.barcode) === b);
                    }
                    if (!product && item?.sku) {
                        const sku = String(item.sku).trim().toLowerCase();
                        product = products.find(p => String(p.sku || '').trim().toLowerCase() === sku);
                    }
                    if (!product && item?.name) {
                        const name = String(item.name).trim().toLowerCase();
                        product = products.find(p => String(p.name || '').trim().toLowerCase() === name);
                    }
                    if (!product) throw new Error(`المنتج غير موجود في المخزون: ${item?.name || item?.productId || 'غير معروف'}`);
                    resolved.push({ product, qty });
                }

                // خصم كل الكميات المطلوبة من القيم الحالية في Firebase.
                for (const { product, qty } of resolved) {
                    partialDeduct = true;
                    const quantityRef = ref(database, `products/${product.id}/quantity`);
                    await runTransaction(quantityRef, current => {
                        const currentQty = Math.max(0, Number(current || 0));
                        return Math.max(0, currentQty - qty);
                    });
                    await update(ref(database, `products/${product.id}`), { lastUpdated: Date.now() });
                }

                deductionDone = true;
                deductedOrders.add(o.id);
                return true;
            } catch (e) {
                console.error('deductStock failed:', e);
                // فشل قبل اكتمال الخصم: نحرر العلامة لتتاح إعادة المحاولة (إن لم يبدأ خصم جزئي)
                if (claimedMarker && !deductionDone && !partialDeduct) { try { await set(ref(database, `orders/${o.id}/inventoryDeductedAt`), null); } catch (_) {} }
                showToast(`⚠️ لم يتم خصم المخزون: ${e.message || 'تعذر تحديد المنتج'}`, 'error');
                return false;
            } finally {
                deductingOrders.delete(o.id);
            }
        }

        window.manualAcceptOrder = async (oid) => {
            const o = allOrders.find(x => x.id === oid); if (!o) return;
            if (vxHeldBlock(o)) return;
            try {
                await update(ref(database, `orders/${oid}`), { status: 'accepted', acceptedAt: Date.now() });
                const sent = await sendWhatsApp(o.phone, msgAccept(o), 'قبول يدوي', { manual: true });
                showToast(sent ? '✅ تم القبول' : '✅ تم القبول (فشل واتساب)', sent ? 'success' : 'warning');
            } catch (e) { showToast('❌ فشل', 'error'); }
        };


        // ===== خصم على الطلب بعد القبول (BEGIN) =====
        let odState = { oid: null, busy: false };
        function odCalcBase(o) {
            const items = Array.isArray(o.items) ? o.items : Object.values(o.items || {});
            const subtotal = items.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
            const couponDisc = Number(o.coupon?.discount || 0);
            const base = Math.max(0, subtotal + Number(o.deliveryFee || 0) + Number(o.codFee || 0) - couponDisc);
            return { subtotal, base };
        }
        // دالة نقية: تحسب الخصم والإجمالي الجديد
        function applyOrderDiscount(cur, type, value) {
            if (!cur || typeof cur !== 'object') return { error: 'الطلب غير موجود' };
            if (cur.status !== 'accepted' && cur.status !== 'delivering') return { error: 'الخصم متاح للطلبات المقبولة أو قيد التوصيل فقط' };
            const { subtotal, base } = odCalcBase(cur);
            value = Number(value);
            let amount = 0;
            if (type === 'percent') {
                if (!(value > 0 && value <= 100)) return { error: 'النسبة يجب أن تكون بين 0 و 100' };
                amount = subtotal * value / 100;
            } else if (type === 'amount') {
                if (!(value > 0)) return { error: 'أدخل مبلغ خصم صحيح' };
                amount = value;
            } else if (type !== 'none') return { error: 'نوع الخصم غير صحيح' };
            amount = Math.round(amount * 100) / 100;
            if (amount > base) return { error: `الخصم (${amount.toFixed(2)}) أكبر من إجمالي الطلب (${base.toFixed(2)})` };
            const total = Math.round((base - amount) * 100) / 100;
            const order = { ...cur, total };
            if (type === 'none') order.orderDiscount = null;
            else order.orderDiscount = { type, value, amount, appliedAt: Date.now() };
            return { order, amount, total, base };
        }
        function odRead() {
            const type = document.querySelector('input[name="odType"]:checked')?.value || 'none';
            const value = document.getElementById('odValue')?.value;
            return { type, value };
        }
        function odRefresh() {
            const o = allOrders.find(x => x.id === odState.oid); if (!o) return;
            const { type, value } = odRead();
            const wrap = document.getElementById('odValueWrap'), lbl = document.getElementById('odValueLabel'), inp = document.getElementById('odValue');
            wrap.style.display = type === 'none' ? 'none' : '';
            lbl.textContent = type === 'percent' ? 'نسبة الخصم (%)' : 'مبلغ الخصم (ج)';
            inp.max = type === 'percent' ? 100 : '';
            const r = applyOrderDiscount(o, type, value);
            const pv = document.getElementById('odPreview'), btn = document.getElementById('odSaveBtn');
            if (r.error) {
                pv.innerHTML = (type !== 'none' && value === '') ? '' : `<span class="od-err">⚠️ ${escapeHtml(r.error)}</span>`;
                btn.disabled = type !== 'none' || !(o.orderDiscount && o.orderDiscount.amount);
                if (type === 'none') btn.disabled = false;
                else btn.disabled = true;
                return;
            }
            btn.disabled = false;
            pv.innerHTML = `الخصم: <b>${r.amount.toFixed(2)} ج</b><br>الإجمالي بعد الخصم: <span class="od-total">${r.total.toFixed(2)} ج</span>`;
        }
        window.openOrderDiscountModal = function(oid) {
            const o = allOrders.find(x => x.id === oid);
            if (!o) { showToast('❌ الطلب غير موجود', 'error'); return; }
            if (o.status !== 'accepted' && o.status !== 'delivering') { showToast('⚠️ الخصم متاح بعد قبول الطلب فقط', 'error'); return; }
            odState = { oid, busy: false };
            const { subtotal, base } = odCalcBase(o);
            const cur = o.orderDiscount && o.orderDiscount.amount > 0 ? o.orderDiscount : null;
            document.getElementById('odInfo').innerHTML = `📋 طلب #${escapeHtml(String(o.id).slice(-8))} — ${escapeHtml(o.recipientName || '---')}<br>إجمالي المنتجات: <b>${subtotal.toFixed(2)} ج</b><br>الإجمالي قبل الخصم الخاص: <b>${base.toFixed(2)} ج</b>${cur ? `<br>الخصم الحالي: <b>${Number(cur.amount).toFixed(2)} ج</b>` : ''}`;
            const t = cur ? cur.type : 'none';
            document.querySelectorAll('input[name="odType"]').forEach(r => { r.checked = r.value === t; });
            document.getElementById('odValue').value = cur ? cur.value : '';
            odRefresh();
            document.getElementById('orderDiscountModal').classList.add('active');
        };
        window.closeOrderDiscountModal = function() {
            document.getElementById('orderDiscountModal')?.classList.remove('active');
            odState = { oid: null, busy: false };
        };
        window.saveOrderDiscount = async function() {
            if (odState.busy || !odState.oid) return;
            const oid = odState.oid, { type, value } = odRead();
            const local = allOrders.find(x => x.id === oid);
            const pre = applyOrderDiscount(local, type, value);
            if (pre.error) { showToast('⚠️ ' + pre.error, 'error'); return; }
            odState.busy = true;
            const btn = document.getElementById('odSaveBtn'); if (btn) btn.disabled = true;
            let failMsg = null;
            try {
                const res = await runTransaction(ref(database, `orders/${oid}`), cur => {
                    if (cur === null) return cur;
                    const r = applyOrderDiscount(cur, type, value);
                    if (r.error) { failMsg = r.error; return; }
                    return { ...cur, total: r.total, orderDiscount: r.order.orderDiscount };
                });
                if (!res.committed) { showToast('❌ ' + (failMsg || 'تعذر حفظ الخصم'), 'error'); }
                else {
                    showToast(type === 'none' ? '✅ تم إلغاء الخصم' : `✅ تم تطبيق خصم ${pre.amount.toFixed(2)} ج — الإجمالي ${pre.total.toFixed(2)} ج`, 'success');
                    window.closeOrderDiscountModal();
                    return;
                }
            } catch (e) { showToast('❌ فشل حفظ الخصم', 'error'); }
            odState.busy = false; if (btn) btn.disabled = false;
        };
        document.addEventListener('change', e => { if (e.target.name === 'odType') { odRefresh(); document.getElementById('odValue')?.focus(); } });
        document.addEventListener('input', e => { if (e.target.id === 'odValue') odRefresh(); });
        // ===== خصم على الطلب بعد القبول (END) =====

        // إغلاق النوافذ بزر Esc أو بالنقر على الخلفية
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return;
            const m = [...document.querySelectorAll('.modal-overlay.active')].pop();
            if (!m) return;
            const x = m.querySelector('[onclick*="lose"]');
            if (x) x.click(); else m.classList.remove('active');
        });
        document.addEventListener('mousedown', e => {
            const t = e.target;
            if (t.classList && t.classList.contains('modal-overlay') && (t.id === 'orderDiscountModal' || t.id === 'addItemModal')) {
                const x = t.querySelector('[onclick*="lose"]'); if (x) x.click();
            }
        });

        // ===== إضافة منتج لطلب معلّق (BEGIN) =====
        // إعادة حساب الطلب بعد إضافة منتج. دالة نقية: لا تلمس Firebase ولا الصفحة.
        function applyAddItemToOrder(cur, p, qty, note, ctx) {
            qty = Math.floor(Number(qty) || 0);
            if (!cur || typeof cur !== 'object') return { error: 'الطلب غير موجود' };
            if (cur.status !== 'pending') return { error: 'لا يمكن تعديل الطلب بعد قبوله أو رفضه', code: 'STATUS' };
            if (qty < 1) return { error: 'الكمية غير صحيحة' };
            const items = (Array.isArray(cur.items) ? cur.items : Object.values(cur.items || {})).map(i => ({ ...i }));
            const pid = String(p.id);
            const inOrder = items.filter(i => String(i.productId || '') === pid).reduce((s, i) => s + Number(i.quantity || 0), 0);
            const stock = Number(ctx.stock);
            if (!(stock > 0)) return { error: `"${p.name}" غير متوفر في المخزون` };
            if (inOrder + qty > stock) return { error: `المتاح في المخزون ${stock} فقط (في الطلب ${inOrder})` };

            const price = Number(calculateFinalPrice(Number(p.price) || 0, p.discountType || 'none', parseFloat(p.discountValue) || 0)) || 0;
            note = String(note || '').trim().slice(0, 120);
            const idx = items.findIndex(i => String(i.productId || '') === pid && String(i.customNote || '') === note && Number(i.price) === price);
            if (idx >= 0) items[idx].quantity = Number(items[idx].quantity || 0) + qty;
            else items.push({ productId: pid, name: p.name || '', price, quantity: qty, image: p.image || '', ...(note ? { customNote: note } : {}), addedByAdmin: true });

            const subtotal = items.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
            let deliveryFee = Number(cur.deliveryFee || 0);
            let deliveryBecameFree = false;
            if (deliveryFee > 0 && ctx.freeShippingEnabled && Number(ctx.freeShippingThreshold) > 0 && subtotal >= Number(ctx.freeShippingThreshold)) {
                deliveryFee = 0; deliveryBecameFree = true;
            }
            const codFee = Number(cur.codFee || 0);
            let coupon = cur.coupon || null;
            let discount = coupon ? Number(coupon.discount || 0) : 0;
            if (coupon && coupon.code) {
                const def = (ctx.coupons || []).find(c => String(c.code || '').toUpperCase() === String(coupon.code).toUpperCase());
                if (def) {
                    if (def.type === 'percent') discount = subtotal * (Number(def.value || 0) / 100);
                    else if (def.type === 'fixed') discount = Math.min(Number(def.value || 0), subtotal);
                    else if (def.type === 'free_shipping') discount = 0;
                }
                coupon = { ...coupon, discount };
            }
            const total = Math.max(0, subtotal + deliveryFee + codFee - discount);
            const order = { ...cur, items, subtotal, deliveryFee, total, itemsEditedAt: Date.now() };
            if (coupon) order.coupon = coupon;
            return { order, price, deliveryBecameFree, oldTotal: Number(cur.total || 0), newTotal: total };
        }

        let addItemState = { oid: null, order: null, busy: false };
        const addItemQtyInputs = {};

        function addItemCurrentOrder() {
            return addItemState.order || allOrders.find(x => x.id === addItemState.oid) || null;
        }

        function renderAddItemInfo() {
            const el = document.getElementById('addItemOrderInfo'); const o = addItemCurrentOrder();
            if (!el || !o) return;
            const n = (Array.isArray(o.items) ? o.items : Object.values(o.items || {})).reduce((s, i) => s + Number(i.quantity || 0), 0);
            el.innerHTML = `<span>📋 <b>#${escapeHtml(String(o.id || addItemState.oid || '').slice(-8))}</b></span>
                <span>👤 ${escapeHtml(o.recipientName || '---')}</span>
                <span>📦 ${n} قطعة</span>
                <span>🚚 ${Number(o.deliveryFee || 0) === 0 ? 'مجاني' : Number(o.deliveryFee).toFixed(2) + ' ج'}</span>
                <span>💰 الإجمالي الحالي: <b>${Number(o.total || 0).toFixed(2)} ج</b></span>`;
        }

        function renderAddItemList() {
            const box = document.getElementById('addItemList'); if (!box) return;
            const o = addItemCurrentOrder();
            const orderItems = o ? (Array.isArray(o.items) ? o.items : Object.values(o.items || {})) : [];
            const q = String(document.getElementById('addItemSearch')?.value || '').trim().toLowerCase();
            let list = allProducts.filter(p => !p.vendorId).filter(p => !q || [p.name, p.category, p.barcode, p.description].some(v => String(v || '').toLowerCase().includes(q)));
            list.sort((a, b) => ((Number(b.quantity) > 0) - (Number(a.quantity) > 0)) || String(a.name || '').localeCompare(String(b.name || ''), 'ar'));
            const total = list.length; list = list.slice(0, 50);
            if (!list.length) { box.innerHTML = '<div class="ai-empty">لا توجد منتجات مطابقة للبحث</div>'; return; }
            box.innerHTML = list.map(p => {
                const stock = Number(p.quantity || 0);
                const inOrder = orderItems.filter(i => String(i.productId || '') === String(p.id)).reduce((s, i) => s + Number(i.quantity || 0), 0);
                const room = Math.max(0, stock - inOrder);
                const bp = Number(p.price) || 0, fp = Number(calculateFinalPrice(bp, p.discountType || 'none', parseFloat(p.discountValue) || 0));
                const hasD = fp < bp;
                const cur = Math.min(Math.max(1, Number(addItemQtyInputs[p.id]) || 1), Math.max(1, room));
                const out = room < 1;
                return `<div class="ai-row ${out ? 'out' : ''}" data-pid="${escapeHtml(String(p.id))}">
                    <img src="${escapeHtml(p.image || '')}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
                    <div>
                        <div class="ai-name">${escapeHtml(p.name || '---')}</div>
                        <div class="ai-meta">
                            ${hasD ? `<span class="old">${bp.toFixed(2)} ج</span>` : ''}<span class="now">${fp.toFixed(2)} ج</span>
                            <span>📦 ${stock <= 0 ? 'نفذ' : 'المخزون ' + stock}</span>
                            ${p.needsDetails ? '<span class="ai-tag">✍️ يطلب تفاصيل</span>' : ''}
                            ${inOrder > 0 ? `<span class="ai-tag in">في الطلب ×${inOrder}</span>` : ''}
                        </div>
                    </div>
                    <div class="ai-act">
                        <div class="ai-qty">
                            <button type="button" data-act="inc" ${out ? 'disabled' : ''} aria-label="زيادة">+</button>
                            <input type="number" inputmode="numeric" min="1" max="${room}" value="${cur}" data-act="qty" ${out ? 'disabled' : ''} aria-label="الكمية">
                            <button type="button" data-act="dec" ${out ? 'disabled' : ''} aria-label="نقص">−</button>
                        </div>
                        <button type="button" class="ai-add" data-act="add" ${out ? 'disabled' : ''}><i class="fa-solid fa-plus"></i> ${out ? 'غير متاح' : 'إضافة'}</button>
                    </div>
                </div>`;
            }).join('') + (total > 50 ? `<div class="ai-empty">يظهر أول 50 منتجًا من ${total} — استخدم البحث لتضييق النتائج</div>` : '');
        }

        window.openAddItemModal = function(oid) {
            const o = allOrders.find(x => x.id === oid);
            if (!o) { showToast('❌ الطلب غير موجود', 'error'); return; }
            if (o.status !== 'pending') { showToast('⚠️ الإضافة متاحة للطلبات المعلقة فقط (قبل القبول)', 'error'); return; }
            addItemState = { oid, order: null, busy: false };
            Object.keys(addItemQtyInputs).forEach(k => delete addItemQtyInputs[k]);
            const s = document.getElementById('addItemSearch'); if (s) s.value = '';
            renderAddItemInfo(); renderAddItemList();
            document.getElementById('addItemModal')?.classList.add('active');
            setTimeout(() => s?.focus(), 150);
        };
        window.closeAddItemModal = function() {
            document.getElementById('addItemModal')?.classList.remove('active');
            addItemState = { oid: null, order: null, busy: false };
        };

        async function addProductToOrder(pid, qty) {
            if (addItemState.busy) return;
            const oid = addItemState.oid;
            const p = allProducts.find(x => String(x.id) === String(pid));
            if (!oid || !p) { showToast('❌ المنتج غير موجود', 'error'); return; }
            qty = Math.floor(Number(qty) || 0);
            if (qty < 1) { showToast('⚠️ اكتب كمية صحيحة', 'error'); return; }

            let note = '';
            if (p.needsDetails) {
                const opts = Array.isArray(p.detailsOptions) ? p.detailsOptions : Object.values(p.detailsOptions || {});
                const ans = await window.proPrompt(p.detailsLabel || 'اكتب التفاصيل المطلوبة للمنتج', '', { type: 'info', title: 'تفاصيل المنتج', okText: 'إضافة للطلب', placeholder: 'اكتب هنا...', chips: opts });
                if (ans === null) return;
                note = String(ans).trim();
                if (!note) { showToast('⚠️ هذا المنتج يحتاج تفاصيل (رقم / لون ...)', 'error'); return; }
            }

            addItemState.busy = true;
            showPageLoading('جاري إضافة المنتج للطلب...');
            try {
                // أحدث مخزون وإعدادات الشحن من Firebase قبل الحساب
                const [stockSnap, feeSnap] = await Promise.all([
                    get(ref(database, `products/${p.id}/quantity`)),
                    get(ref(database, 'settings/deliveryFee'))
                ]);
                const fee = feeSnap.exists() ? (feeSnap.val() || {}) : {};
                const ctx = {
                    stock: stockSnap.exists() ? Number(stockSnap.val()) : Number(p.quantity || 0),
                    freeShippingEnabled: fee.freeShippingEnabled === true,
                    freeShippingThreshold: Number(fee.freeShippingThreshold) || 0,
                    coupons: allCoupons
                };
                let outcome = null;
                const res = await runTransaction(ref(database, `orders/${oid}`), cur => {
                    if (cur === null) return cur;                // سيعيد Firebase المحاولة بالبيانات الفعلية
                    outcome = applyAddItemToOrder(cur, p, qty, note, ctx);
                    return outcome.error ? undefined : outcome.order;   // undefined = إلغاء العملية
                });
                if (!res.committed || !outcome || outcome.error) {
                    showToast('⚠️ ' + (outcome?.error || 'لم تتم الإضافة'), 'error');
                    if (outcome?.code === 'STATUS') window.closeAddItemModal();
                    return;
                }
                addItemState.order = { id: oid, ...res.snapshot.val() };
                delete addItemQtyInputs[p.id];
                renderAddItemInfo(); renderAddItemList();
                showToast(`✅ تمت إضافة ${qty} × ${p.name}${note ? ' (' + note + ')' : ''} — الإجمالي ${outcome.newTotal.toFixed(2)} ج${outcome.deliveryBecameFree ? ' — أصبح الشحن مجانيًا 🎉' : ''}`);
            } catch (e) {
                console.error(e);
                showToast('❌ فشلت الإضافة: ' + (e.message || ''), 'error');
            } finally { addItemState.busy = false; hidePageLoading(); }
        }

        (function bindAddItemModal() {
            const list = document.getElementById('addItemList');
            const search = document.getElementById('addItemSearch');
            const modal = document.getElementById('addItemModal');
            let t;
            search?.addEventListener('input', () => { clearTimeout(t); t = setTimeout(renderAddItemList, 120); });
            modal?.addEventListener('click', e => { if (e.target === modal) window.closeAddItemModal(); });
            document.addEventListener('keydown', e => { if (e.key === 'Escape' && modal?.classList.contains('active') && !document.querySelector('.pro-dlg-overlay')) window.closeAddItemModal(); });
            list?.addEventListener('click', e => {
                const b = e.target.closest('[data-act]'); const row = e.target.closest('.ai-row'); if (!b || !row) return;
                const pid = row.dataset.pid, input = row.querySelector('input[data-act="qty"]');
                const max = Number(input?.max) || 1;
                if (b.dataset.act === 'inc') { input.value = Math.min(max, (parseInt(input.value) || 1) + 1); addItemQtyInputs[pid] = input.value; }
                else if (b.dataset.act === 'dec') { input.value = Math.max(1, (parseInt(input.value) || 1) - 1); addItemQtyInputs[pid] = input.value; }
                else if (b.dataset.act === 'add') addProductToOrder(pid, parseInt(input?.value) || 1);
            });
            list?.addEventListener('input', e => {
                const input = e.target.closest('input[data-act="qty"]'); const row = e.target.closest('.ai-row'); if (!input || !row) return;
                const max = Number(input.max) || 1;
                let v = parseInt(input.value); if (!Number.isFinite(v)) return;
                if (v > max) { v = max; input.value = v; }
                if (v < 1) { v = 1; input.value = v; }
                addItemQtyInputs[row.dataset.pid] = v;
            });
        })();
        // ===== إضافة منتج لطلب معلّق (END) =====

        const statusBusy = new Set();
        window.toggleDepositPaid = async (oid, checked) => {
            const o = allOrders.find(x => x.id === oid); if (!o) return;
            const amt = Number(o.depositAmount ?? o.deliveryFee ?? 0);
            const msg = checked
                ? `تأكيد استلام تحويل إثبات الجدية (${amt.toFixed(2)} ج) من ${o.recipientName || 'العميل'}؟\nسيظهر في الفاتورة: المدفوع والمتبقي.`
                : 'إلغاء تأكيد إثبات الجدية لهذا الطلب؟';
            if (!await window.proConfirm(msg)) { renderOrders(); return; }
            const d = checked ? { depositPaid: true, depositPaidAmount: amt, depositPaidAt: Date.now() } : { depositPaid: false, depositPaidAmount: null, depositPaidAt: null };
            try {
                await update(ref(database, `orders/${oid}`), d);
                const idx = allOrders.findIndex(x => x.id === oid);
                if (idx >= 0) { const n = { ...allOrders[idx], ...d }; if (!checked) { delete n.depositPaidAmount; delete n.depositPaidAt; } allOrders[idx] = n; }
                showToast(checked ? '✅ تم تسجيل إثبات الجدية' : 'تم إلغاء إثبات الجدية');
            } catch (e) { console.error(e); showToast('❌ تعذر الحفظ', 'error'); }
            renderOrders();
        };

        window.advanceStatus = async (oid, ns) => {
            const o = allOrders.find(x => x.id === oid); if (!o) return;
            if (ns !== 'rejected' && vxHeldBlock(o)) return;
            const busyKey = oid + ':' + ns;
            if (statusBusy.has(busyKey) || o.status === ns) return;
            statusBusy.add(busyKey);
            setTimeout(() => statusBusy.delete(busyKey), 4000);
            const d = { status: ns };
            if (ns === 'delivered') d.deliveredAt = Date.now();
            if (ns === 'accepted') d.acceptedAt = Date.now();
            try {
                await update(ref(database, `orders/${oid}`), d);
                const updatedOrder = { ...o, ...d };
                const existingIndex = allOrders.findIndex(x => x.id === oid);
                if (existingIndex >= 0) allOrders[existingIndex] = updatedOrder;
                else allOrders.push(updatedOrder);
                if (ns === 'accepted') await sendWhatsApp(updatedOrder.phone, msgAccept(updatedOrder), 'قبول');
                else if (ns === 'delivering') await sendWhatsApp(updatedOrder.phone, msgDelivering(updatedOrder), 'توصيل');
                else if (ns === 'rejected') { await recordRejectedAnalytics(updatedOrder); await sendWhatsApp(updatedOrder.phone, msgRejected(updatedOrder), 'رفض'); }
                else if (ns === 'delivered') {
                    await deductStock(updatedOrder);
                    await recordDeliveredSale(updatedOrder);
                    await updateMonthlySales();
                    await updateAnalyticsCache(true);
                    updateStats();
                    if (document.getElementById('panel-orders')?.classList.contains('active')) renderOrders();
                    await sendWhatsApp(updatedOrder.phone, msgDelivered(updatedOrder), 'تسليم');
                }
                showToast('✅ تم التحديث');
            } catch (e) { showToast('❌ فشل', 'error'); }
        };

        window.sendWAtoClient = (oid) => {
            const o = allOrders.find(x => x.id === oid);
            if (o) {
                let msg; if (o.status === 'accepted') msg = msgAccept(o);
                else if (o.status === 'delivering') msg = msgDelivering(o);
                else if (o.status === 'delivered') msg = msgDelivered(o);
                else msg = msgAccept(o);
                sendWhatsApp(o.phone, msg, 'يدوي', { manual: true });
            }
        };

        window.openRejectModal = (oid) => {
            document.getElementById('rejectOrderId').value = oid;
            document.getElementById('rejectReason').value = '';
            document.getElementById('rejectDetails').value = '';
            document.getElementById('rejectModal').classList.add('active');
        };
        window.closeRejectModal = () => document.getElementById('rejectModal')?.classList.remove('active');

        window.confirmRejectOrder = async () => {
            const oid = document.getElementById('rejectOrderId')?.value;
            const reason = document.getElementById('rejectReason')?.value;
            const details = document.getElementById('rejectDetails')?.value?.trim();
            if (!oid || !reason) { showToast('⚠️ اختر السبب', 'error'); return; }
            const o = allOrders.find(x => x.id === oid);
            const restore = setButtonLoading(document.querySelector('#rejectModal .btn-danger'), 'جاري الرفض...');
            showPageLoading('جاري رفض الطلب...');
            try {
                await update(ref(database, `orders/${oid}`), { status: 'rejected', rejectionReason: reason, rejectionDetails: details, rejectedAt: Date.now() });
                if (o) await sendWhatsApp(o.phone, msgRejected({ ...o, rejectionReason: reason }), 'رفض');
                window.closeRejectModal();
                showToast('❌ تم الرفض');
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        // ============================================================
        // ===== Print Receipt =====
        // ============================================================
        function getInvoiceSettingsSnapshot() {
            return { ...invoiceSettings };
        }

        function getInvoiceTaxData(o) {
            const s = getInvoiceSettingsSnapshot();
            const items = o?.items || [];
            const productsBase = items.reduce((sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 0), 0);
            const deliveryFee = Number(o?.deliveryFee || 0), codFee = Number(o?.codFee || 0);
            const discount = Number(o?.coupon?.discount || 0) + getAdminDiscount(o);
            const invoiceBase = Math.max(0, productsBase + deliveryFee + codFee - discount);
            const rate = Math.min(100, Math.max(0, Number(s.taxRate || 0)));
            if (!s.taxEnabled || rate <= 0) return { base: 0, amount: 0, rate, mode: s.taxMode || 'invoice' };
            const base = s.taxMode === 'products' ? productsBase : invoiceBase;
            return { base, amount: base * rate / 100, rate, mode: s.taxMode || 'invoice' };
        }

        function getInvoiceQRValue(o) {
            const s = getInvoiceSettingsSnapshot();
            const items = (o?.items || []).map(i => ({
                product: String(i?.name || i?.productName || i?.productId || 'منتج'),
                quantity: Number(i?.quantity || 0),
                price: Number(i?.price || 0),
                total: Number(i?.price || 0) * Number(i?.quantity || 0)
            }));
            const subtotal = items.reduce((sum, i) => sum + i.total, 0);
            const deliveryFee = Number(o?.deliveryFee || 0);
            const codFee = Number(o?.codFee || 0);
            const discount = Number(o?.coupon?.discount || 0);
            const tax = getInvoiceTaxData(o);
            const invoiceTotal = Number(o?.total || 0) + tax.amount;
            const payload = {
                orderNumber: String(o?.id || '').slice(-8),
                products: items,
                total: Number(invoiceTotal.toFixed(2)),
                storeName: String(s.storeName || 'بروفيشنال'),
                storePhone: String(s.storePhone || '01103127696')
            };
            return JSON.stringify(payload);
        }

        function getInvoiceQRImage(o) {
            if (!invoiceSettings.showQR) return '';
            const value = encodeURIComponent(getInvoiceQRValue(o));
            return `<div class="qr-wrap" dir="ltr"><div class="qr-title" dir="rtl">QR Code</div><img src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&margin=8&data=${value}" crossorigin="anonymous" alt="QR Code"></div>`;
        }

        function buildInvoiceBody(o) {
            const s = getInvoiceSettingsSnapshot();
            const date = new Date(o.createdAt || Date.now()).toLocaleString('ar-EG');
            const subtotal = (o.items || []).reduce((sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 0), 0);
            const deliveryFee = Number(o.deliveryFee || 0), codFee = Number(o.codFee || 0), orderTotal = Number(o.total || 0);
            const pmName = getPaymentMethodName(o.paymentMethod || 'cod');
            const coupon = o.coupon || null, discount = Number(coupon?.discount || 0);
            const tax = getInvoiceTaxData(o);
            const invoiceTotal = orderTotal + tax.amount;
            const barcode = getInvoiceBarcode(o);
            const stLabel = o.manualInvoice ? 'بيع مباشر' : ({ pending: 'قيد المراجعة', accepted: 'تم القبول', delivering: 'قيد التوصيل', delivered: 'تم التسليم', returned: 'مرتجع', rejected: 'مرفوض' })[o.status] || '';
            const itemsHtml = (o.items || []).map(i => `<tr><td class="item-name">${escapeHtml(i.name || '---')}${i.customNote ? `<small style="display:block;font-weight:700;margin-top:2px;">✍️ ${escapeHtml(i.customNote)}</small>` : ''}</td><td class="item-qty">${Number(i.quantity || 0)}</td><td class="item-price">${Number(i.price || 0).toFixed(2)} ج</td><td class="item-total">${(Number(i.price || 0) * Number(i.quantity || 0)).toFixed(2)} ج</td></tr>`).join('');
            const storeName = s.showStoreName ? escapeHtml(s.storeName || 'بروفيشنال') : '';
            const storePhone = s.showStorePhone && s.storePhone ? `<div class="store-contact-line">${escapeHtml(s.storePhone)}</div>` : '';
            const storeAddress = s.showStoreAddress && s.storeAddress ? `<div class="store-contact-line">${escapeHtml(s.storeAddress)}</div>` : '';
            const barcodeHtml = s.showBarcode ? `<div class="barcode-title">باركود الفاتورة EAN-13</div><div class="barcode-wrap">${buildEAN13Svg(barcode)}</div><div class="barcode-number">${barcode}</div>` : '';
            return `<div class="invoice-sheet" dir="rtl">
                <div class="invoice-head">${storeName ? `<div class="store-name">🏪 ${storeName}</div>` : ''}${storePhone}${storeAddress}<div class="invoice-title">${o.manualInvoice ? 'فاتورة بيع' : 'فاتورة طلب إلكترونية'}</div>${stLabel ? `<div class="inv-chip">${stLabel}</div>` : ''}</div>
                <div class="invoice-meta">
                    <div class="meta-row"><span>${o.manualInvoice ? 'رقم الفاتورة' : 'رقم الطلب'}</span><b>#${escapeHtml(String(o.id || '').slice(-8))}</b></div>
                    <div class="meta-row"><span>التاريخ</span><b>${escapeHtml(date)}</b></div>
                    ${o.manualInvoice && !o.recipientName ? '' : `<div class="meta-row"><span>${o.manualInvoice ? 'العميل' : 'المستلم'}</span><b>${escapeHtml(o.recipientName || '---')}</b></div>`}
                    ${o.manualInvoice && !o.phone ? '' : `<div class="meta-row"><span>الهاتف</span><b dir="ltr">${escapeHtml(o.phone || '---')}</b></div>`}
                    ${o.manualInvoice && !o.address ? '' : `<div class="meta-row"><span>العنوان</span><b>${escapeHtml(o.address || '---')}</b></div>`}
                    <div class="meta-row"><span>الدفع</span><b>${escapeHtml(o.manualInvoice ? (o.paymentLabel || 'نقدي') : pmName)}</b></div>
                    ${coupon && !o.manualInvoice ? `<div class="meta-row"><span>الكوبون</span><b>${escapeHtml(coupon.code || '')} — ${escapeHtml(getOrderCouponText(o))}</b></div>` : ''}
                </div>
                <div class="invoice-section-title">🛒 المنتجات</div>
                <table class="invoice-items"><thead><tr><th>المنتج</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr></thead><tbody>${itemsHtml || '<tr><td colspan="4">لا توجد منتجات</td></tr>'}</tbody></table>
                <div class="invoice-totals">
                    <div><span>إجمالي المنتجات</span><strong>${subtotal.toFixed(2)} ج</strong></div>
                    ${o.manualInvoice && deliveryFee <= 0 ? '' : `<div><span>الشحن${o.shippingZoneName ? ' (' + escapeHtml(o.shippingZoneName) + ')' : ''}</span><strong>${deliveryFee <= 0 ? 'مجاني 🎉' : deliveryFee.toFixed(2) + ' ج'}</strong></div>`}
                    ${codFee > 0 ? `<div><span>رسوم الدفع</span><strong>${codFee.toFixed(2)} ج</strong></div>` : ''}
                    ${discount > 0 ? `<div class="discount"><span>الخصم</span><strong>-${discount.toFixed(2)} ج</strong></div>` : ''}
                    ${getAdminDiscount(o) > 0 ? `<div class="discount"><span>خصم خاص${o.orderDiscount?.type === 'percent' ? ' (' + Number(o.orderDiscount.value) + '%)' : ''}</span><strong>-${getAdminDiscount(o).toFixed(2)} ج</strong></div>` : ''}
                    ${tax.amount > 0 ? `<div><span>الضريبة (${tax.rate.toFixed(2)}%${tax.mode === 'products' ? ' على المنتجات' : ' على الفاتورة'})</span><strong>+${tax.amount.toFixed(2)} ج</strong></div>` : ''}
                    <div class="grand-total"><span>الإجمالي النهائي</span><strong>${invoiceTotal.toFixed(2)} ج</strong></div>
                    ${o.requiresDeposit && o.depositPaid ? `<div><span>المدفوع (إثبات الجدية)</span><strong>-${Number(o.depositPaidAmount ?? o.depositAmount ?? 0).toFixed(2)} ج</strong></div><div style="border-top:1px dashed #777;margin-top:4px;padding-top:6px;font-weight:900"><span>المتبقي عند الاستلام</span><strong>${Math.max(0, invoiceTotal - Number(o.depositPaidAmount ?? o.depositAmount ?? 0)).toFixed(2)} ج</strong></div>` : ''}
                </div>
                ${barcodeHtml}
                ${getInvoiceQRImage(o)}
                <div class="invoice-footer">شكراً لاختياركم ${storeName ? escapeHtml(s.storeName || 'بروفيشنال') : 'متجرنا'} 🏪<br><small>احتفظ بالفاتورة لاستخدامها عند الحاجة إلى المرتجعات</small></div>
            </div>`;
        }

        function buildInvoiceHtml(o) {
            if (o && o.vendorInvoice) return viBuildHtml(o);
            return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>فاتورة #${escapeHtml(String(o.id || '').slice(-8))}</title><style>
                *{box-sizing:border-box}html,body{margin:0!important;padding:0!important;background:#f3f4f6!important;color:#111!important;font-family:Tahoma,Arial,sans-serif!important;opacity:1!important;filter:none!important;-webkit-text-fill-color:#111!important}.invoice-sheet,.invoice-sheet *{opacity:1!important;filter:none!important}body{padding:16px}.invoice-sheet{width:420px;max-width:100%;margin:0 auto;background:#fff;padding:22px;border-radius:12px;box-shadow:0 3px 18px rgba(0,0,0,.08);color:#111}.invoice-head{text-align:center;border-bottom:2px solid #111;padding-bottom:14px;margin-bottom:14px}.store-name{font-size:27px;font-weight:900;color:#111}.invoice-title{font-size:16px;font-weight:800;margin-top:6px;color:#333}.invoice-meta{font-size:13px;line-height:1.9;border-bottom:1px solid #bbb;padding-bottom:12px}.invoice-meta b{color:#111}.invoice-section-title{font-size:16px;font-weight:900;margin:14px 0 8px;color:#111}.invoice-items{width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px;color:#111}.invoice-items th{background:#e9ecef;color:#111;font-weight:900;padding:9px 5px;border:1px solid #555}.invoice-items td{padding:9px 5px;border:1px solid #777;font-weight:700;color:#111;vertical-align:middle}.invoice-items .item-name{width:42%;word-break:break-word}.invoice-items .item-qty{width:15%;text-align:center}.invoice-items .item-price{width:21%;text-align:center}.invoice-items .item-total{width:22%;text-align:center;font-weight:900}.invoice-totals{margin-top:12px;border:1px solid #777;border-radius:8px;padding:9px 11px;font-size:13px;color:#111}.invoice-totals>div{display:flex;justify-content:space-between;gap:10px;padding:5px 0;font-weight:700}.invoice-totals strong{font-weight:900;color:#111}.invoice-totals .discount{color:#b91c1c}.invoice-totals .grand-total{border-top:2px solid #111;margin-top:5px;padding-top:9px;font-size:17px;font-weight:900}.barcode-title{text-align:center;font-weight:900;font-size:13px;margin-top:15px;color:#111}.barcode-wrap{display:block;margin:8px auto 0;width:100%;max-width:360px;text-align:center}.barcode-wrap svg{display:block;width:100%;height:auto;margin:0 auto}.barcode-number{text-align:center;font-family:Arial,sans-serif;font-size:17px;font-weight:900;letter-spacing:2px;margin-top:-5px;color:#111}.qr-wrap{display:block;width:100%;max-width:100%;margin:14px auto 0!important;text-align:center!important;direction:ltr!important}.qr-wrap .qr-title{display:block;text-align:center!important;direction:rtl!important;font-weight:900;font-size:13px;margin-bottom:6px;color:#111}.qr-wrap img{display:block!important;width:180px!important;height:180px!important;max-width:180px!important;max-height:180px!important;margin:0 auto!important;position:static!important;float:none!important}.invoice-footer{text-align:center;border-top:1px dashed #777;margin-top:15px;padding-top:12px;font-size:13px;font-weight:800;line-height:1.8;color:#222}.invoice-footer small{font-weight:600;color:#333}.print-btn{display:block;margin:15px auto 0;padding:11px 25px;border:0;border-radius:8px;background:#111;color:#fff;font-size:15px;font-weight:800}@media print{html,body{background:#fff}body{padding:0}.invoice-sheet{width:80mm;box-shadow:none;border-radius:0;padding:10px}.print-btn{display:none}}
            .invoice-sheet{border-top:7px solid #111}.inv-chip{display:inline-block;margin-top:9px;padding:4px 16px;border:2px solid #111;border-radius:50px;font-size:12px;font-weight:900;letter-spacing:0}.invoice-meta{background:#f6f6f6;border:1px solid #ddd!important;border-radius:10px;padding:6px 12px!important}.meta-row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px dashed #cfcfcf;font-size:12.5px;line-height:1.7}.meta-row:last-child{border-bottom:0}.meta-row span{color:#555;font-weight:700;flex:none}.meta-row b{text-align:left;word-break:break-word;color:#111;font-weight:800}.invoice-items thead th{background:#111!important;color:#fff!important;-webkit-text-fill-color:#fff!important;border-color:#111!important}.invoice-items tbody tr:nth-child(even) td{background:#f4f4f4}.invoice-totals .grand-total{background:#111;color:#fff;-webkit-text-fill-color:#fff;border-radius:9px;padding:10px 12px!important;border-top:0!important;margin-top:8px}.invoice-totals .grand-total strong,.invoice-totals .grand-total span{color:#fff!important;-webkit-text-fill-color:#fff!important}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}@media(max-width:400px){.invoice-sheet{padding:14px 10px!important;border-radius:0}.store-name{font-size:22px}.invoice-title{font-size:14px}.invoice-section-title{font-size:14px}.invoice-items{font-size:11px}.invoice-items th,.invoice-items td{padding:7px 3px}.meta-row{flex-wrap:wrap;gap:2px 10px}.invoice-totals{font-size:12px;padding:7px 8px}.invoice-totals .grand-total{font-size:15px}.barcode-number{font-size:14px;letter-spacing:1px}.qr-wrap img{width:150px!important;height:150px!important;max-width:150px!important;max-height:150px!important}}</style></head><body>${buildInvoiceBody(o)}<button class="print-btn" onclick="window.print()">🖨️ طباعة</button><script>window.onload=function(){setTimeout(function(){try{window.print()}catch(e){}},400)};<\/script><!-- Professional unified latest: preserves exclusive offers, analytics, Cloudinary cleanup, and barcode camera/image search. -->
</body></html>`;
        }

        window.printReceiptForOrder = (oid) => {
            const o = allOrders.find(x => x.id === oid);
            if (!o) { showToast('❌ الطلب غير موجود', 'error'); return; }
            try {
                showToast('⏳ جاري تجهيز الفاتورة...', 'info');
                const html = buildInvoiceHtml(o);
                const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const pw = window.open(url, '_blank', 'width=480,height=800,scrollbars=yes');
                if (!pw || pw.closed || typeof pw.closed === 'undefined') {
                    showToast('⚠️ اسمح بالنوافذ المنبثقة', 'warning');
                    URL.revokeObjectURL(url);
                    const iframe = document.createElement('iframe');
                    iframe.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;border:0;opacity:0';
                    document.body.appendChild(iframe);
                    const doc = iframe.contentDocument || iframe.contentWindow.document;
                    doc.open(); doc.write(html); doc.close();
                    setTimeout(() => { try { iframe.contentWindow.print(); } finally { setTimeout(() => iframe.remove(), 3000); } }, 500);
                } else {
                    setTimeout(() => URL.revokeObjectURL(url), 5000);
                    showToast('🖨️ تم فتح الفاتورة', 'success');
                }
            } catch (error) { showToast('❌ فشل تجهيز الفاتورة', 'error'); }
        };

        let html2CanvasPromise = null;
        function ensureHtml2Canvas() {
            if (window.html2canvas) return Promise.resolve(window.html2canvas);
            if (html2CanvasPromise) return html2CanvasPromise;
            html2CanvasPromise = new Promise((resolve, reject) => {
                const script = document.createElement('script');
                script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
                script.onload = () => window.html2canvas ? resolve(window.html2canvas) : reject(new Error('تعذر تحميل أداة الصورة'));
                script.onerror = () => reject(new Error('تعذر تحميل أداة مشاركة الفاتورة كصورة'));
                document.head.appendChild(script);
            });
            return html2CanvasPromise;
        }

        function showInvoiceImageModal(o, blob, file, waPhone) {
            document.getElementById('invImgModal')?.remove();
            const imgUrl = URL.createObjectURL(blob);
            const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
            const shortId = String(o.id || '').slice(-8);
            const waText = `فاتورة طلبك #${shortId}`;
            const wrap = document.createElement('div');
            wrap.id = 'invImgModal';
            wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.78);display:flex;align-items:center;justify-content:center;padding:14px;direction:rtl;font-family:inherit';
            wrap.innerHTML = `
                <div style="background:#fff;color:#111;border-radius:16px;max-width:420px;width:100%;max-height:94vh;display:flex;flex-direction:column;overflow:hidden">
                    <div style="padding:12px 14px;font-weight:900;border-bottom:1px solid #eee;display:flex;justify-content:space-between;align-items:center">
                        <span>🖼️ فاتورة #${escapeHtml(shortId)}</span>
                        <button type="button" data-act="close" style="border:0;background:none;font-size:22px;cursor:pointer;color:#111">✕</button>
                    </div>
                    <div style="padding:10px;overflow:auto;flex:1;background:#f3f4f6;text-align:center">
                        <img src="${imgUrl}" alt="invoice" style="max-width:100%;border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.15)">
                    </div>
                    <div style="padding:12px;display:flex;flex-direction:column;gap:8px;border-top:1px solid #eee">
                        <button type="button" data-act="wa" style="border:0;border-radius:12px;padding:13px;font-weight:900;font-size:15px;background:#25d366;color:#fff;cursor:pointer">💬 فتح واتساب العميل (${escapeHtml(String(o.phone || ''))})</button>
                        <div style="display:flex;gap:8px">
                            <button type="button" data-act="save" style="flex:1;border:1px solid #ccc;border-radius:12px;padding:11px;font-weight:800;background:#fff;color:#111;cursor:pointer">📥 حفظ الصورة</button>
                            ${navigator.share ? '<button type="button" data-act="share" style="flex:1;border:1px solid #ccc;border-radius:12px;padding:11px;font-weight:800;background:#fff;color:#111;cursor:pointer">📤 مشاركة</button>' : ''}
                        </div>
                        <div style="font-size:12px;color:#555;text-align:center">${isMobile ? 'بعد فتح المحادثة اضغط 📎 واختر صورة الفاتورة من المعرض' : 'بعد فتح المحادثة اضغط Ctrl+V للصق الصورة'}</div>
                    </div>
                </div>`;
            const close = () => { wrap.remove(); setTimeout(() => URL.revokeObjectURL(imgUrl), 1000); };
            const saveFile = () => {
                const a = document.createElement('a');
                a.href = imgUrl; a.download = file.name;
                document.body.appendChild(a); a.click(); a.remove();
            };
            wrap.addEventListener('click', async (ev) => {
                if (ev.target === wrap) return close();
                const act = ev.target.closest('[data-act]')?.dataset.act;
                if (!act) return;
                if (act === 'close') return close();
                if (act === 'save') { saveFile(); showToast('✅ تم حفظ الصورة', 'success'); return; }
                if (act === 'share') {
                    try { await navigator.share({ files: [file], title: 'فاتورة', text: waText }); } catch (_) {}
                    return;
                }
                if (act === 'wa') {
                    // كله داخل الضغطة نفسها: نسخ الصورة + حفظها + فتح المحادثة مباشرة
                    let copied = false;
                    try {
                        if (navigator.clipboard && window.ClipboardItem) {
                            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                            copied = true;
                        }
                    } catch (_) {}
                    saveFile();
                    addToMessageLog(waPhone, 'صورة فاتورة', true, isMobile ? 'whatsapp://' : 'web.whatsapp');
                    showToast(copied ? '✅ تم نسخ الصورة — الصقها في المحادثة' : '✅ تم حفظ الصورة — أرفقها من 📎', 'success');
                    if (isMobile) {
                        // رابط التطبيق المباشر: يفتح محادثة الرقم فوراً بدون صفحة "فتح التطبيق"
                        setTimeout(() => { window.location.href = `whatsapp://send?phone=${waPhone}&text=${encodeURIComponent(waText)}`; }, 500);
                    } else {
                        window.open(`https://web.whatsapp.com/send?phone=${waPhone}&text=${encodeURIComponent(waText)}`, '_blank', 'noopener');
                    }
                }
            });
            document.body.appendChild(wrap);
        }

        window.shareInvoiceImage = async (oid) => {
            const o = (oid && typeof oid === 'object') ? oid : allOrders.find(x => x.id === oid);
            if (!o) { showToast('❌ الطلب غير موجود', 'error'); return; }

            const waPhone = formatPhoneNumber(o.phone);

            let frame;
            try {
                showToast('⏳ جاري تجهيز صورة الفاتورة...', 'info');
                const html2canvas = await ensureHtml2Canvas();

                /*
                 * المشاركة يجب أن تُرسم داخل مستند معزول تماماً عن CSS الموقع.
                 * السبب: html2canvas عندما يرسم العنصر داخل صفحة لوحة التحكم
                 * قد يرث بعض قواعد الـ CSS العامة، فتظهر نصوص الفاتورة باهتة.
                 */
                frame = document.createElement('iframe');
                frame.setAttribute('aria-hidden', 'true');
                frame.style.cssText = [
                    'position:fixed',
                    'left:-10000px',
                    'top:0',
                    'width:460px',
                    'height:1400px',
                    'border:0',
                    'margin:0',
                    'padding:0',
                    'opacity:1',
                    'visibility:visible',
                    'z-index:2147483647',
                    'background:#fff'
                ].join(';');

                document.body.appendChild(frame);

                const isolatedHtml = buildInvoiceHtml(o)
                    .replace(/<button class="print-btn"[\s\S]*?<\/button>/i, '')
                    .replace(/<script[\s\S]*?<\/script>/gi, '');

                frame.srcdoc = isolatedHtml;

                await new Promise((resolve, reject) => {
                    let settled = false;
                    const finish = (fn) => {
                        if (settled) return;
                        settled = true;
                        fn();
                    };
                    frame.addEventListener('load', () => finish(resolve), { once: true });
                    setTimeout(() => finish(() => reject(new Error('انتهى وقت تجهيز الفاتورة'))), 5000);
                });

                const frameDoc = frame.contentDocument || frame.contentWindow?.document;
                if (!frameDoc) throw new Error('تعذر تجهيز مستند الفاتورة');

                if (frameDoc.fonts?.ready) {
                    try { await frameDoc.fonts.ready; } catch (_) {}
                }

                const sheet = frameDoc.querySelector('.invoice-sheet');
                if (!sheet) throw new Error('تعذر العثور على الفاتورة');

                // تأكيد أن كل عناصر الفاتورة مرئية بالكامل أثناء الالتقاط.
                sheet.style.setProperty('opacity', '1', 'important');
                sheet.style.setProperty('color', '#111', 'important');
                sheet.style.setProperty('-webkit-text-fill-color', '#111', 'important');
                sheet.style.setProperty('filter', 'none', 'important');

                // letter-spacing يكسر اتصال الحروف العربية في html2canvas فتتداخل الكلمات
                const lsFix = frameDoc.createElement('style');
                lsFix.textContent = '.invoice-sheet *:not(.barcode-number){letter-spacing:normal!important;font-kerning:none}';
                frameDoc.head.appendChild(lsFix);

                frameDoc.querySelectorAll('.invoice-sheet *').forEach(el => {
                    el.style.setProperty('opacity', '1', 'important');
                    el.style.setProperty('filter', 'none', 'important');
                    if (!el.matches('svg, rect, path, line, polyline, polygon, circle, text')) {
                        el.style.setProperty('-webkit-text-fill-color', 'currentColor', 'important');
                    }
                });

                // ننتظر دورة رسم إضافية حتى تكون الخطوط والنصوص جاهزة قبل التصوير.
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

                const canvas = await html2canvas(sheet, {
                    backgroundColor: '#ffffff',
                    scale: Math.min(3, Math.max(2, window.devicePixelRatio || 2)),
                    useCORS: true,
                    allowTaint: false,
                    logging: false,
                    imageTimeout: 15000,
                    removeContainer: true
                });

                const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png', 1));
                if (!blob) throw new Error('تعذر إنشاء صورة الفاتورة');

                const file = new File(
                    [blob],
                    `invoice-${String(o.id || '').slice(-8)}.png`,
                    { type: 'image/png' }
                );

                const downloadFile = () => {
                    const objectUrl = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = objectUrl;
                    a.download = file.name;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => URL.revokeObjectURL(objectUrl), 5000);
                };

                if (waPhone) {
                    showInvoiceImageModal(o, blob, file, waPhone);
                } else {
                    // لا يوجد رقم للعميل: مشاركة عادية
                    const shareData = {
                        title: 'فاتورة بروفيشنال',
                        text: `فاتورة الطلب #${String(o.id || '').slice(-8)}\nباركود EAN-13: ${getInvoiceBarcode(o)}`,
                        files: [file]
                    };
                    if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
                        await navigator.share(shareData);
                        showToast('✅ تم فتح المشاركة', 'success');
                    } else {
                        downloadFile();
                        showToast('⚠️ لا يوجد رقم للعميل — تم حفظ الصورة فقط', 'warning');
                    }
                }
            } catch (e) {
                if (e?.name !== 'AbortError') {
                    showToast(`❌ تعذر مشاركة الفاتورة: ${e.message || 'خطأ غير معروف'}`, 'error');
                }
            } finally {
                try { frame?.remove(); } catch (_) {}
            }
        };

        // ============================================================
        // ===== Message Automation + Invoice Settings =====
        // ============================================================
        function loadMessageAutomationSettings() {
            return get(ref(database, 'settings/messageAutomation')).then(s => {
                if (s.exists()) messageAutomationSettings = { ...messageAutomationSettings, ...(s.val() || {}) };
                const el = document.getElementById('orderMessagesEnabled');
                if (el) el.checked = messageAutomationSettings.enabled !== false;
                return messageAutomationSettings;
            }).catch(() => messageAutomationSettings);
        }

        window.toggleOrderMessages = async function(enabled) {
            messageAutomationSettings.enabled = !!enabled;
            try {
                await set(ref(database, 'settings/messageAutomation'), { enabled: messageAutomationSettings.enabled, updatedAt: Date.now() });
                showToast(messageAutomationSettings.enabled ? '✅ تم تفعيل رسائل حالة الطلب' : '⏸️ تم إيقاف رسائل حالة الطلب', messageAutomationSettings.enabled ? 'success' : 'warning');
                renderOrders();
            } catch (e) {
                messageAutomationSettings.enabled = !messageAutomationSettings.enabled;
                const el = document.getElementById('orderMessagesEnabled'); if (el) el.checked = messageAutomationSettings.enabled;
                showToast('❌ تعذر حفظ حالة الرسائل', 'error');
            }
        };

        function loadInvoiceSettings() {
            return get(ref(database, 'settings/invoice')).then(s => {
                if (s.exists()) invoiceSettings = { ...invoiceSettings, ...(s.val() || {}) };
                const map = {
                    invoiceStoreName: invoiceSettings.storeName,
                    invoiceStorePhone: invoiceSettings.storePhone,
                    invoiceStoreAddress: invoiceSettings.storeAddress,
                    invoiceQRContent: invoiceSettings.qrContent,
                    invoiceTaxRate: invoiceSettings.taxRate
                };
                Object.keys(map).forEach(id => { const el = document.getElementById(id); if (el) el.value = map[id] ?? ''; });
                ['invoiceShowStoreName','invoiceShowStorePhone','invoiceShowStoreAddress','invoiceShowBarcode','invoiceShowQR','invoiceTaxEnabled'].forEach(id => {
                    const key = id.replace(/^invoice/, '').replace(/^./, c => c.toLowerCase());
                    const el = document.getElementById(id); if (el) el.checked = invoiceSettings[key] !== false;
                });
                const mode = document.getElementById('invoiceTaxMode'); if (mode) mode.value = invoiceSettings.taxMode || 'invoice';
                updateInvoicePreview();
                return invoiceSettings;
            }).catch(() => invoiceSettings);
        }

        function getInvoicePreviewOrder() {
            return allOrders[0] || {
                id: 'PREVIEW1234', createdAt: Date.now(), recipientName: 'عميل تجريبي', phone: '01000000000', address: 'عنوان تجريبي', paymentMethod: 'cod',
                deliveryFee: 30, codFee: 0, total: 230, items: [{ name: 'منتج تجريبي', price: 200, quantity: 1 }]
            };
        }

        window.updateInvoicePreview = function() {
            const ids = {
                storeName:'invoiceStoreName', storePhone:'invoiceStorePhone', storeAddress:'invoiceStoreAddress', qrContent:'invoiceQRContent', taxRate:'invoiceTaxRate'
            };
            Object.entries(ids).forEach(([key,id]) => { const el=document.getElementById(id); if(el) invoiceSettings[key] = el.value; });
            ['showStoreName','showStorePhone','showStoreAddress','showBarcode','showQR','taxEnabled'].forEach(key => { const el=document.getElementById('invoice'+key.charAt(0).toUpperCase()+key.slice(1)); if(el) invoiceSettings[key]=el.checked; });
            const mode=document.getElementById('invoiceTaxMode'); if(mode) invoiceSettings.taxMode=mode.value;
            const target=document.getElementById('invoicePreviewContent');
            if (target) target.innerHTML = buildInvoiceBody(getInvoicePreviewOrder());
        };

        window.saveInvoiceSettings = async function() {
            window.updateInvoicePreview();
            invoiceSettings.taxRate = Math.min(100, Math.max(0, Number(invoiceSettings.taxRate || 0)));
            const restore = setButtonLoading(document.activeElement, 'جاري الحفظ...');
            showPageLoading('جاري حفظ إعدادات الفاتورة...');
            try {
                await set(ref(database, 'settings/invoice'), { ...invoiceSettings, updatedAt: Date.now() });
                showToast('✅ تم حفظ إعدادات الفاتورة');
            } catch (e) { showToast('❌ فشل حفظ إعدادات الفاتورة', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        // ============================================================
        // ===== Flash Sale =====
        // ============================================================
        function loadFlashSaleSettings() {
            get(ref(database, 'settings/flashSale')).then(s => {
                if (s.exists()) {
                    const d = s.val();
                    flashSaleSettings = { ...flashSaleSettings, ...d };
                    flashSaleEndTime = flashSaleSettings.endTime || Date.now() + flashSaleSettings.duration * 60 * 60 * 1000;
                    updateFlashSaleUI();
                    updateFlashSalePreview();
                }
            }).catch(() => {});
        }
        function updateFlashSaleUI() {
            const ss = document.getElementById('flashSaleStatus'); if (ss) ss.value = flashSaleSettings.status;
            const sb = document.getElementById('flashSaleStatusBadge');
            if (sb) { const ia = flashSaleSettings.status === 'active'; sb.className = `flash-sale-status ${ia ? 'active' : 'inactive'}`; sb.innerHTML = `<span class="dot"></span> ${ia ? 'مفعل' : 'غير مفعل'}`; }
            document.getElementById('flashSaleDuration').value = flashSaleSettings.duration;
            document.getElementById('flashSaleCount').value = flashSaleSettings.count;
            document.getElementById('flashSaleAutoReset').checked = flashSaleSettings.autoReset !== false;
            document.getElementById('flashSaleMinDiscount').value = flashSaleSettings.minDiscount || 5;
            document.getElementById('flashSaleSortOrder').value = flashSaleSettings.sortOrder || 'highest-discount';
            document.getElementById('flashSaleShowOutOfStock').checked = flashSaleSettings.showOutOfStock || false;
        }
        // عرض متكرر: لما الوقت ينتهي بتبدأ دورة جديدة بنفس المدة وبنفس التوقيت (نفس حساب المتجر بالظبط)،
        // فالمتجر واللوحة بيعرضوا نفس الوقت حتى لو اللوحة كانت مقفولة.
        function flashRolledEnd() {
            const per = (Number(flashSaleSettings.duration) || 0) * 3600000;
            if (flashSaleSettings.autoReset !== false && per >= 60000 && Number.isFinite(flashSaleEndTime) && Date.now() > flashSaleEndTime) {
                return flashSaleEndTime + Math.ceil((Date.now() - flashSaleEndTime) / per) * per;
            }
            return flashSaleEndTime;
        }
        function updateFlashSalePreview() {
            const t = document.getElementById('flashSalePreviewTimer');
            if (t) {
                const diff = Math.max(0, flashRolledEnd() - Date.now());
                const h = Math.floor(diff / 3600000), m = Math.floor((diff % 3600000) / 60000), s = Math.floor((diff % 60000) / 1000);
                t.textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            }
            const c = document.getElementById('flashSalePreviewCount');
            if (c) c.textContent = `${getFlashSaleProducts().length} منتج`;
        }
        function getFlashSaleProducts() {
            let p = allProducts.filter(x => {
                const hd = x.discountType && x.discountType !== 'none' && parseFloat(x.discountValue) > 0;
                const dp = x.discountType === 'percent' ? parseFloat(x.discountValue) : (x.discountType === 'amount' ? (parseFloat(x.discountValue) / (x.price || 1) * 100) : 0);
                const mm = dp >= (flashSaleSettings.minDiscount || 5);
                const ins = (x.quantity || 0) > 0;
                return hd && mm && (flashSaleSettings.showOutOfStock || ins);
            });
            switch (flashSaleSettings.sortOrder) {
                case 'highest-discount': p.sort((a, b) => { const da = a.discountType === 'percent' ? parseFloat(a.discountValue) : (a.discountType === 'amount' ? (parseFloat(a.discountValue) / (a.price || 1) * 100) : 0); const db = b.discountType === 'percent' ? parseFloat(b.discountValue) : (b.discountType === 'amount' ? (parseFloat(b.discountValue) / (b.price || 1) * 100) : 0); return db - da; }); break;
                case 'lowest-price': p.sort((a, b) => (a.price || 0) - (b.price || 0)); break;
                case 'newest': p.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); break;
                case 'random': p.sort(() => Math.random() - 0.5); break;
            }
            return p.slice(0, flashSaleSettings.count || 4);
        }
        window.saveFlashSaleSettings = async function() {
            const status = document.getElementById('flashSaleStatus').value;
            const duration = parseInt(document.getElementById('flashSaleDuration').value) || 24;
            const count = parseInt(document.getElementById('flashSaleCount').value) || 4;
            const autoReset = document.getElementById('flashSaleAutoReset').checked;
            const minDiscount = parseInt(document.getElementById('flashSaleMinDiscount').value) || 5;
            const sortOrder = document.getElementById('flashSaleSortOrder').value;
            const showOutOfStock = document.getElementById('flashSaleShowOutOfStock').checked;
            if (duration !== flashSaleSettings.duration) flashSaleEndTime = Date.now() + duration * 60 * 60 * 1000;
            const s = { status, duration, count, autoReset, minDiscount, sortOrder, showOutOfStock, endTime: flashSaleEndTime, updatedAt: Date.now() };
            const restore = setButtonLoading(document.activeElement, 'جاري الحفظ...');
            showPageLoading('جاري حفظ إعدادات الخصومات...');
            try {
                await set(ref(database, 'settings/flashSale'), s);
                flashSaleSettings = s;
                updateFlashSaleUI(); updateFlashSalePreview();
                showToast('✅ تم الحفظ');
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };
        window.resetFlashSaleTimer = function() { flashSaleEndTime = Date.now() + flashSaleSettings.duration * 60 * 60 * 1000; updateFlashSalePreview(); saveFlashSaleSettings(); showToast('🔄 تم إعادة التعيين'); };
        window.stopFlashSale = function() { document.getElementById('flashSaleStatus').value = 'inactive'; saveFlashSaleSettings(); showToast('⏸️ تم الإيقاف'); };
        window.startFlashSale = function() { document.getElementById('flashSaleStatus').value = 'active'; flashSaleEndTime = Date.now() + flashSaleSettings.duration * 60 * 60 * 1000; saveFlashSaleSettings(); showToast('▶️ تم التشغيل'); };
        window.resetFlashSaleToDefault = async function() {
            if (!await window.proConfirm('استعادة الافتراضي؟')) return;
            flashSaleSettings = { status: 'active', duration: 24, count: 4, autoReset: true, minDiscount: 5, sortOrder: 'highest-discount', showOutOfStock: false, endTime: Date.now() + 24 * 60 * 60 * 1000 };
            flashSaleEndTime = flashSaleSettings.endTime;
            updateFlashSaleUI(); updateFlashSalePreview(); saveFlashSaleSettings();
            showToast('🔄 تم');
        };
        setInterval(() => {
            if (flashSaleSettings.status === 'active') {
                if (Date.now() >= flashSaleEndTime) {
                    if (flashSaleSettings.autoReset) { flashSaleEndTime = flashRolledEnd(); updateFlashSalePreview(); saveFlashSaleSettings(); }
                    else { document.getElementById('flashSaleStatus').value = 'inactive'; saveFlashSaleSettings(); }
                }
                updateFlashSalePreview();
            }
        }, 1000);

        // ============================================================
        // ===== Coupons =====
        // ============================================================
        function loadCoupons() {
            if (!database) return;
            onValue(ref(database, 'coupons'), async (snap) => {
                const coupons = [];
                if (snap.exists()) {
                    const d = snap.val();
                    for (const k in d) {
                        if (d.hasOwnProperty(k) && k !== '_init') {
                            coupons.push({ id: k, code: d[k].code || '', description: d[k].description || '', type: d[k].type || 'percent', value: d[k].value || 0, maxUses: d[k].maxUses !== undefined ? d[k].maxUses : null, usedCount: d[k].usedCount || 0, active: d[k].active !== false, expiry: d[k].expiry || d[k].expiryDate || null, createdAt: d[k].createdAt || Date.now() });
                        }
                    }
                }
                allCoupons = coupons;
                renderCoupons();
                await checkCouponStatus();
            });
        }
        async function checkCouponStatus() {
            let updated = false;
            const now = new Date();
            for (const c of allCoupons) {
                let sd = false;
                if (c.expiry && new Date(c.expiry) < now && c.active !== false) sd = true;
                if (c.maxUses !== null && c.maxUses !== undefined && (c.usedCount || 0) >= c.maxUses && c.active !== false) sd = true;
                if (sd && c.id) { try { await update(ref(database, `coupons/${c.id}`), { active: false, deactivatedAt: Date.now() }); updated = true; } catch (e) {} }
            }
            if (updated) await loadCoupons();
        }
        function renderCoupons() {
            const el = document.getElementById('couponsList');
            if (!el) return;
            if (!allCoupons.length) { el.innerHTML = `<div class="empty-state"><i class="fa-solid fa-ticket"></i><h3>لا توجد كوبونات</h3></div>`; return; }
            el.innerHTML = `<div class="coupons-grid">${allCoupons.map(c => {
                const typeLabels = { percent: 'نسبة %', fixed: 'ثابت', free_shipping: 'شحن مجاني' };
                const now = new Date();
                const isExpired = c.expiry && new Date(c.expiry) < now;
                const usedCount = c.usedCount || 0;
                const maxUses = c.maxUses === null || c.maxUses === undefined ? '∞' : c.maxUses;
                const isMaxedOut = maxUses !== '∞' && usedCount >= maxUses;
                const isDeactivated = c.active === false;
                const isInactive = isDeactivated || isMaxedOut || isExpired;
                let st, sc;
                if (isExpired) { st = '⏰ منتهي'; sc = 'badge-rejected'; }
                else if (isMaxedOut) { st = '⛔ مستنفذ'; sc = 'badge-pending'; }
                else if (isDeactivated) { st = '⛔ غير مفعل'; sc = 'badge-rejected'; }
                else { st = '✅ مفعل'; sc = 'badge-delivering'; }
                return `<div class="coupon-card" style="${isInactive ? 'opacity:0.6;border-color:var(--status-rejected);' : ''}">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:6px;">
                        <span class="coupon-code">${escapeHtml(c.code || '---')}</span>
                        <span class="order-status-badge ${sc}">${st}</span>
                    </div>
                    <div class="coupon-desc">${escapeHtml(c.description || 'لا يوجد وصف')}</div>
                    <div class="coupon-value">${c.type === 'percent' ? c.value + '%' : c.type === 'free_shipping' ? '🚚 شحن مجاني' : c.value + ' ج'}</div>
                    <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:6px;flex-wrap:wrap;gap:4px;">
                        <span>📊 ${typeLabels[c.type] || c.type}</span>
                        <span>🔄 ${usedCount}/${maxUses}</span>
                        <span>📅 ${c.expiry ? new Date(c.expiry).toLocaleDateString('ar-EG') : 'غير محدد'}</span>
                    </div>
                    <div class="product-actions" style="margin-top:10px;">
                        <button class="btn btn-gold btn-sm" onclick="window.openEditCouponModal('${c.id}')"><i class="fa-solid fa-pen"></i></button>
                        <button class="btn ${isDeactivated || isMaxedOut || isExpired ? 'btn-success' : 'btn-outline'} btn-sm" onclick="window.toggleCouponStatus('${c.id}')">
                            <i class="fa-solid ${isDeactivated || isMaxedOut || isExpired ? 'fa-play' : 'fa-pause'}"></i>
                        </button>
                        <button class="btn btn-danger btn-sm" onclick="window.deleteCoupon('${c.id}')"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </div>`;
            }).join('')}</div>`;
        }
        window.openEditCouponModal = function(id) {
            const c = allCoupons.find(x => x.id === id);
            if (!c) return;
            document.getElementById('editCouponId').value = id;
            document.getElementById('editCouponCode').value = c.code || '';
            document.getElementById('editCouponDesc').value = c.description || '';
            document.getElementById('editCouponType').value = c.type || 'percent';
            document.getElementById('editCouponValue').value = c.value || 0;
            document.getElementById('editCouponMaxUses').value = c.maxUses !== null && c.maxUses !== undefined ? c.maxUses : '';
            document.getElementById('editCouponUsedCount').value = c.usedCount || 0;
            document.getElementById('editCouponExpiry').value = c.expiry || '';
            document.getElementById('editCouponStatus').value = c.active !== false ? 'true' : 'false';
            document.getElementById('editCouponModal').classList.add('active');
        };
        window.closeEditCouponModal = () => document.getElementById('editCouponModal')?.classList.remove('active');
        window.saveCouponEdit = async function() {
            const id = document.getElementById('editCouponId').value;
            if (!id) return;
            const code = document.getElementById('editCouponCode').value?.trim().toUpperCase();
            const description = document.getElementById('editCouponDesc').value?.trim();
            const type = document.getElementById('editCouponType').value;
            const value = parseFloat(document.getElementById('editCouponValue').value);
            const maxUses = parseInt(document.getElementById('editCouponMaxUses').value);
            const expiry = document.getElementById('editCouponExpiry').value || null;
            const status = document.getElementById('editCouponStatus').value === 'true';
            if (!code || !value || value <= 0) { showToast('⚠️ بيانات ناقصة', 'error'); return; }
            if (type === 'percent' && value > 100) { showToast('⚠️ نسبة > 100%', 'error'); return; }
            if (allCoupons.some(c => c.code === code && c.id !== id)) { showToast('⚠️ الكود مستخدم', 'error'); return; }
            const restore = setButtonLoading(document.querySelector('#editCouponModal .btn-gold'), 'جاري الحفظ...');
            showPageLoading('جاري تحديث الكوبون...');
            try {
                await update(ref(database, `coupons/${id}`), { code, description: description || '', type, value, maxUses: isNaN(maxUses) ? null : maxUses, expiry, active: status, updatedAt: Date.now() });
                window.closeEditCouponModal();
                showToast(`✅ تم التحديث`);
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };
        window.openAddCouponModal = function() {
            ['couponCodeInput','couponDescInput','couponValueInput','couponMaxUsesInput','couponExpiryInput'].forEach(id => document.getElementById(id).value = '');
            document.getElementById('couponTypeInput').value = 'percent';
            document.getElementById('addCouponModal').classList.add('active');
        };
        window.closeAddCouponModal = () => document.getElementById('addCouponModal')?.classList.remove('active');
        window.saveCoupon = async function() {
            const code = document.getElementById('couponCodeInput').value?.trim().toUpperCase();
            const description = document.getElementById('couponDescInput').value?.trim();
            const type = document.getElementById('couponTypeInput').value;
            const value = parseFloat(document.getElementById('couponValueInput').value);
            const maxUses = parseInt(document.getElementById('couponMaxUsesInput').value);
            const expiry = document.getElementById('couponExpiryInput').value || null;
            if (!code || !value || value <= 0) { showToast('⚠️ بيانات ناقصة', 'error'); return; }
            if (type === 'percent' && value > 100) { showToast('⚠️ نسبة > 100%', 'error'); return; }
            if (allCoupons.some(c => c.code === code)) { showToast('⚠️ الكود موجود', 'error'); return; }
            const restore = setButtonLoading(document.querySelector('#addCouponModal .btn-gold'), 'جاري الإضافة...');
            showPageLoading('جاري إضافة الكوبون...');
            try {
                const r = push(ref(database, 'coupons'));
                await set(r, { code, description: description || '', type, value, maxUses: isNaN(maxUses) ? null : maxUses, usedCount: 0, active: true, expiry, createdAt: Date.now() });
                window.closeAddCouponModal();
                showToast(`🎫 تم إضافة ${code}`);
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };
        window.toggleCouponStatus = async function(id) {
            const c = allCoupons.find(x => x.id === id);
            if (!c) return;
            try {
                if (c.active !== false) await update(ref(database, `coupons/${id}`), { active: false, deactivatedAt: Date.now() });
                else {
                    if (c.expiry && new Date(c.expiry) < new Date()) { showToast('⚠️ منتهي', 'error'); return; }
                    if (c.maxUses !== null && c.maxUses !== undefined && (c.usedCount || 0) >= c.maxUses) { showToast('⚠️ مستنفذ', 'error'); return; }
                    await update(ref(database, `coupons/${id}`), { active: true, deactivatedAt: null });
                }
                showToast('✅ تم');
            } catch (e) { showToast('❌ فشل', 'error'); }
        };
        window.deleteCoupon = async function(id) {
            const c = allCoupons.find(x => x.id === id);
            if (!await window.proConfirm(`حذف "${c?.code || ''}"؟`)) return;
            try { await remove(ref(database, `coupons/${id}`)); showToast('🗑️ تم الحذف'); }
            catch (e) { showToast('❌ فشل', 'error'); }
        };

        // ============================================================
        // ===== Wallets =====
        // ============================================================
        function loadWalletSettings() {
            if (!database) return;
            get(ref(database, 'settings/wallets')).then(s => {
                if (s.exists()) {
                    walletNumbers = { ...defaultWalletNumbers, ...s.val() };
                    document.getElementById('walletVodafone').value = walletNumbers.vodafone || '';
                    document.getElementById('walletEtisalat').value = walletNumbers.etisalat || '';
                    document.getElementById('walletOrange').value = walletNumbers.orange || '';
                    document.getElementById('walletWe').value = walletNumbers.we || '';
                    document.getElementById('walletInstapay').value = walletNumbers.instapay || '';
                    document.getElementById('walletBank').value = walletNumbers.bank || '';
                    document.getElementById('walletVisa').value = walletNumbers.visa || '';
                }
            }).catch(() => {});
            get(ref(database, 'settings/codFee')).then(s => { if (s.exists()) document.getElementById('codFee').value = s.val().fee || 0; }).catch(() => {});
            get(ref(database, 'settings/deliveryFee')).then(s => {
                if (s.exists()) {
                    const d = s.val() || {};
                    document.getElementById('deliveryFee').value = d.fee ?? 5;
                    document.getElementById('firstOrderFreeDelivery').checked = d.firstOrderFree !== false;
                    document.getElementById('freeShipEnabled').checked = d.freeShippingEnabled === true;
                    document.getElementById('freeShipThreshold').value = Number(d.freeShippingThreshold) > 0 ? Number(d.freeShippingThreshold) : '';
                } else {
                    document.getElementById('deliveryFee').value = 5;
                    document.getElementById('firstOrderFreeDelivery').checked = true;
                    document.getElementById('freeShipEnabled').checked = false;
                    document.getElementById('freeShipThreshold').value = '';
                }
                window.updateFreeShipUI();
            }).catch(() => {});
            get(ref(database, 'settings/shippingRates')).then(s => {
                const d = s.exists() ? (s.val() || {}) : {};
                const edfu = document.getElementById('edfuFee');
                if (edfu) edfu.value = d.edfu ?? '';
                document.querySelectorAll('.shipx-field[data-gov]').forEach(inp => {
                    const v = d.governorates && d.governorates[inp.dataset.gov];
                    inp.value = v ?? '';
                });
            }).catch(() => {});
        }
        window.updateFreeShipUI = function() {
            const on = document.getElementById('freeShipEnabled')?.checked === true;
            const input = document.getElementById('freeShipThreshold');
            const fields = document.getElementById('freeShipFields');
            const box = document.getElementById('freeShipBox');
            const prev = document.getElementById('freeShipPreview');
            if (!input || !fields) return;
            input.disabled = !on;
            fields.style.opacity = on ? '1' : '.45';
            fields.style.pointerEvents = on ? '' : 'none';
            if (box) box.style.borderColor = on ? 'var(--gold-500)' : 'var(--border-color)';
            const th = parseFloat(input.value) || 0;
            const fee = parseFloat(document.getElementById('deliveryFee')?.value) || 0;
            if (prev) {
                prev.innerHTML = !on
                    ? 'الخيار متوقف: الشحن يُحسب دائمًا حسب رسوم التوصيل.'
                    : th > 0
                        ? `✅ إذا كان إجمالي <b>المنتجات فقط</b> (بدون الشحن) <b>${th} ج</b> أو أكثر ← الشحن مجاني.<br>أقل من ذلك ← الشحن ${fee} ج. (الطلب الأول والكوبونات تعمل كما هي).`
                        : '⚠️ اكتب المبلغ الذي يصبح عنده الشحن مجانيًا.';
            }
        };
        window.setFreeShipThreshold = function(v) {
            const i = document.getElementById('freeShipThreshold');
            if (i) { i.value = v; window.updateFreeShipUI(); }
        };
        window.saveAllWalletSettings = async function() {
            const wallets = {
                vodafone: document.getElementById('walletVodafone')?.value?.trim() || '',
                etisalat: document.getElementById('walletEtisalat')?.value?.trim() || '',
                orange: document.getElementById('walletOrange')?.value?.trim() || '',
                we: document.getElementById('walletWe')?.value?.trim() || '',
                instapay: document.getElementById('walletInstapay')?.value?.trim() || '',
                bank: document.getElementById('walletBank')?.value?.trim() || '',
                visa: document.getElementById('walletVisa')?.value?.trim() || ''
            };
            const codFee = parseFloat(document.getElementById('codFee')?.value) || 0;
            const deliveryFee = parseFloat(document.getElementById('deliveryFee')?.value) || 5;
            const firstOrderFree = document.getElementById('firstOrderFreeDelivery')?.checked !== false;
            const freeShippingEnabled = document.getElementById('freeShipEnabled')?.checked === true;
            const freeShippingThreshold = Math.max(0, parseFloat(document.getElementById('freeShipThreshold')?.value) || 0);
            if (freeShippingEnabled && freeShippingThreshold <= 0) {
                showToast('⚠️ اكتب مبلغ الشحن المجاني أولاً أو أوقف الخيار', 'error');
                document.getElementById('freeShipThreshold')?.focus();
                return;
            }
            const readRate = el => { const raw = el?.value?.trim(); if (raw === '' || raw == null) return null; const n = parseFloat(raw); return Number.isFinite(n) && n >= 0 ? n : null; };
            const shippingRates = { governorates: {} };
            const edfuRate = readRate(document.getElementById('edfuFee'));
            if (edfuRate !== null) shippingRates.edfu = edfuRate;
            document.querySelectorAll('.shipx-field[data-gov]').forEach(inp => {
                const r = readRate(inp);
                if (r !== null) shippingRates.governorates[inp.dataset.gov] = r;
            });
            const restore = setButtonLoading(document.activeElement, 'جاري الحفظ...');
            showPageLoading('جاري حفظ إعدادات الدفع...');
            try {
                await set(ref(database, 'settings/wallets'), wallets);
                await set(ref(database, 'settings/codFee'), { fee: codFee });
                await set(ref(database, 'settings/deliveryFee'), { fee: deliveryFee, firstOrderFree, freeShippingEnabled, freeShippingThreshold });
                await set(ref(database, 'settings/shippingRates'), shippingRates);
                showToast('✅ تم الحفظ');
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };

        // ============================================================
        // ===== Logo =====
        // ============================================================
        // شاشة الدخول بتعرض لوجو المتجر نفسه (login-mark.png = brand-badge.png من المتجر)،
        // زي هيدر المتجر بالظبط اللي بيستخدم لوجو المشروع دايماً؛ الصورة اللي يرفعها من الإعدادات
        // بتظهر في لوحة التحكم نفسها ومش بتستبدل علامة شاشة الدخول.
        function updateLogo(url) {
            ['adminLogoDisplay','logoPreviewLarge'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.innerHTML = `<img src="${url}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" alt="Logo" onerror="this.parentElement.innerHTML='🏪'">`;
            });
        }
        function loadLogo() { get(ref(database, 'settings/logo')).then(s => { if (s.exists() && s.val().url) updateLogo(s.val().url); }).catch(() => {}); }
        onValue(ref(database, 'settings/logo'), s => { if (s.exists() && s.val().url) updateLogo(s.val().url); });

        // ============================================================
        // ===== Promo Slides =====
        // ============================================================
        let isEditPromo = false;
        function loadPromoSlides() {
            if (!database) return;
            onValue(ref(database, 'settings/promotionalSlides'), (snap) => {
                const slides = [];
                if (snap.exists()) { const d = snap.val(); for (const k in d) if (d.hasOwnProperty(k)) slides.push({ id: k, ...d[k] }); }
                slides.sort((a, b) => (a.order || 0) - (b.order || 0));
                allPromoSlides = slides;
                renderPromoSlides();
            });
        }
        function renderPromoSlides() {
            const c = document.getElementById('promoSlidesList');
            if (!c) return;
            if (!allPromoSlides.length) {
                c.innerHTML = `<div class="promo-empty"><i class="fa-solid fa-image"></i><h3 style="font-size:15px;">لا توجد عروض حصرية</h3><p style="font-size:12px;">أضف عرضاً جديداً</p><button class="btn btn-gold btn-sm" onclick="window.openAddPromoModal()"><i class="fa-solid fa-plus"></i> إضافة عرض</button></div>`;
                return;
            }
            const globalToggle = document.getElementById('promoGlobalToggleBtn');
            const hasActivePromo = allPromoSlides.some(s => s.active !== false);
            if (globalToggle) {
                globalToggle.className = `btn ${hasActivePromo ? 'btn-outline' : 'btn-success'} btn-sm`;
                globalToggle.innerHTML = `<i class="fa-solid ${hasActivePromo ? 'fa-pause' : 'fa-play'}"></i> ${hasActivePromo ? 'إلغاء تنشيط الكل' : 'تنشيط الكل'}`;
                globalToggle.title = hasActivePromo ? 'إلغاء تنشيط جميع العروض الحصرية' : 'تنشيط جميع العروض الحصرية';
            }
            c.innerHTML = allPromoSlides.map((s, i) => {
                const ia = s.active !== false;
                const linkedIds = Array.isArray(s.linkedProductIds)
                    ? s.linkedProductIds.map(String)
                    : (s.linkedProductId ? [String(s.linkedProductId)] : []);
                const linkedNames = linkedIds.map(pid => allProducts.find(p => String(p.id) === pid)?.name).filter(Boolean);
                return `<div class="promo-slide-card ${!ia ? 'inactive' : ''}">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
                        <span style="font-weight:800;color:var(--gold-300);font-size:13px;">#${i + 1} - ${escapeHtml(s.title || 'عرض')}</span>
                        <span class="order-status-badge ${ia ? 'badge-delivering' : 'badge-rejected'}">${ia ? '✅' : '❌'}</span>
                    </div>
                    <img class="promo-slide-preview" src="${s.image || ''}" alt="${escapeHtml(s.title || '')}" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';">
                    <div style="display:none;height:110px;background:var(--bg-primary);border-radius:var(--radius-sm);border:1px solid var(--border-color);align-items:center;justify-content:center;color:var(--text-muted);font-size:36px;">🖼️</div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;font-size:11px;color:var(--text-secondary);">
                        <span><i class="fa-solid fa-tag"></i> ${s.category || 'الكل'}</span>
                        <span><i class="fa-solid fa-clock"></i> ${s.interval || 5}ث</span>
                        ${linkedNames.length ? `<span style="background:var(--discount-bg);color:var(--discount-color);padding:2px 8px;border-radius:50px;font-weight:700;"><i class="fa-solid fa-link"></i> ${linkedNames.length} منتج مرتبط</span>` : ''}
                    </div>
                    <div class="promo-actions">
                        <button class="btn btn-gold btn-sm" onclick="window.editPromoSlide('${s.id}')"><i class="fa-solid fa-pen"></i> تعديل</button>
                        <button class="btn btn-danger btn-sm" onclick="window.deletePromoSlide('${s.id}')"><i class="fa-solid fa-trash"></i> حذف</button>
                    </div>
                </div>`;
            }).join('');
        }
        window.updatePromoProductsList = function(selectedIds = null) {
            const cat = document.getElementById('promoCategory')?.value || 'all';
            const box = document.getElementById('promoLinkedProducts');
            const searchEl = document.getElementById('promoProductsSearch');
            if (!box) return;
            const current = selectedIds !== null
                ? new Set((Array.isArray(selectedIds) ? selectedIds : [selectedIds]).filter(Boolean).map(String))
                : new Set(Array.from(box.querySelectorAll('input[type="checkbox"]:checked')).map(x => x.value).filter(Boolean).map(String));
            const q = String(searchEl?.value || '').trim().toLowerCase();
            let products = allProducts.slice();
            const matchesCategory = p => cat === 'all' || String(p.category || '') === cat;
            const matchesSearch = p => !q || String(p.name || '').toLowerCase().includes(q) || String(p.barcode || '').toLowerCase().includes(q);
            const filtered = products.filter(p => matchesCategory(p) && matchesSearch(p));
            const selectedHidden = products.filter(p => current.has(String(p.id)) && !filtered.some(x => String(x.id) === String(p.id)));
            products = [...selectedHidden, ...filtered.filter(p => !selectedHidden.some(x => String(x.id) === String(p.id)))];
            products.sort((a,b) => (current.has(String(a.id)) ? 0 : 1) - (current.has(String(b.id)) ? 0 : 1) || String(a.name || '').localeCompare(String(b.name || ''), 'ar'));
            if (!products.length) {
                box.innerHTML = '<div class="promo-empty-search">لا توجد منتجات مطابقة للبحث</div>';
            } else {
                box.innerHTML = products.map(p => {
                    const id = String(p.id), checked = current.has(id);
                    const safeName = String(p.name || 'منتج').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
                    const barcode = String(p.barcode || '');
                    return `<label class="promo-product-option ${checked ? 'is-selected' : ''}">
                        <input type="checkbox" value="${id}" ${checked ? 'checked' : ''}>
                        <span class="promo-product-name">${safeName}</span>
                        <span class="promo-product-meta">${barcode ? `باركود: ${barcode} · ` : ''}${moneyText(Number(p.price || 0))} ج</span>
                    </label>`;
                }).join('');
            }
            box.querySelectorAll('input[type="checkbox"]').forEach(cb => cb.addEventListener('change', function() {
                this.closest('.promo-product-option')?.classList.toggle('is-selected', this.checked);
                window.updatePromoProductsSummary();
            }));
            window.updatePromoProductsSummary();
        };
        window.updatePromoProductsSummary = function() {
            const box = document.getElementById('promoLinkedProducts');
            const summary = document.getElementById('promoSelectedProductsSummary');
            if (!box || !summary) return;
            const checked = Array.from(box.querySelectorAll('input[type="checkbox"]:checked'));
            if (!checked.length) { summary.textContent = 'لم يتم اختيار منتجات'; return; }
            const names = checked.map(cb => cb.closest('.promo-product-option')?.querySelector('.promo-product-name')?.textContent?.trim()).filter(Boolean);
            summary.textContent = `✓ تم اختيار ${checked.length} منتج${checked.length > 1 ? 'ات' : ''}${names.length ? `: ${names.join('، ')}` : ''}`;
        };

        window.openAddPromoModal = async function() {
            isEditPromo = false;
            document.getElementById('editPromoId').value = '';
            document.getElementById('promoModalTitle').textContent = '🎯 إضافة عرض حصري';
            document.getElementById('promoTitle').value = '';
            document.getElementById('promoDescription').value = '';
            document.getElementById('promoCategory').value = 'all';
            document.getElementById('promoInterval').value = '5';
            let mo = 0;
            allPromoSlides.forEach(s => { if (s.order && s.order > mo) mo = s.order; });
            document.getElementById('promoOrder').value = mo + 1;
            document.getElementById('promoStatus').value = 'true';
            document.getElementById('promoImageUrl').value = '';
            document.getElementById('promoImagePreview').classList.remove('show');
            document.getElementById('promoImagePreview').src = '';
            document.getElementById('promoUploadArea').classList.remove('has-file');
            selectedPromoImage = null;
            document.getElementById('promoImageInput').value = '';
            hideUploadProgress('promo'); resetUploadProgress('promo');
            const promoSearch = document.getElementById('promoProductsSearch');
            if (promoSearch) promoSearch.value = '';
            window.updatePromoProductsList([]);
            document.getElementById('promoModal').classList.add('active');
        };
        window.editPromoSlide = function(id) {
            const s = allPromoSlides.find(x => x.id === id);
            if (!s) { showToast('❌ غير موجود', 'error'); return; }
            isEditPromo = true;
            document.getElementById('editPromoId').value = id;
            document.getElementById('promoModalTitle').textContent = '✏️ تعديل العرض';
            document.getElementById('promoTitle').value = s.title || '';
            document.getElementById('promoDescription').value = s.description || '';
            document.getElementById('promoCategory').value = s.category || 'all';
            document.getElementById('promoInterval').value = parseInt(s.interval) || 5;
            document.getElementById('promoOrder').value = s.order || 0;
            document.getElementById('promoStatus').value = s.active !== false ? 'true' : 'false';
            const editLinkedIds = Array.isArray(s.linkedProductIds)
                ? s.linkedProductIds
                : (s.linkedProductId ? [s.linkedProductId] : []);
            window.updatePromoProductsList(editLinkedIds);
            if (s.image) {
                document.getElementById('promoImageUrl').value = s.image;
                document.getElementById('promoImagePreview').src = s.image;
                document.getElementById('promoImagePreview').classList.add('show');
                document.getElementById('promoUploadArea').classList.add('has-file');
            }
            hideUploadProgress('promo'); resetUploadProgress('promo');
            document.getElementById('promoModal').classList.add('active');
        };
        window.closePromoModal = function() {
            document.getElementById('promoModal').classList.remove('active');
            hideUploadProgress('promo'); resetUploadProgress('promo');
        };
        document.getElementById('promoImageInput')?.addEventListener('change', async function(e) {
            const f = e.target.files[0];
            if (!f || !f.type.startsWith('image/')) { showToast('⚠️ ملف غير صالح', 'error'); return; }
            if (f.size > 5 * 1024 * 1024) { showToast('⚠️ حجم كبير', 'error'); return; }
            const btn = document.getElementById('savePromoBtn');
            btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الرفع...';
            try {
                resetUploadProgress('promo');
                const r = await uploadToCloudinaryWithProgress(f, 'rashfa-promo', 'promo');
                selectedPromoImage = r.url;
                document.getElementById('promoImageUrl').value = r.url;
                document.getElementById('promoImagePreview').src = r.url;
                document.getElementById('promoImagePreview').classList.add('show');
                document.getElementById('promoUploadArea').classList.add('has-file');
                showToast('✅ تم الرفع');
            } catch (err) {
                showToast(`❌ ${err.message}`, 'error');
                this.value = ''; selectedPromoImage = null;
                document.getElementById('promoImagePreview').classList.remove('show');
                document.getElementById('promoUploadArea').classList.remove('has-file');
            } finally { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-check"></i> حفظ'; }
        });
        window.savePromoSlide = async function() {
            const id = document.getElementById('editPromoId').value;
            const title = document.getElementById('promoTitle').value?.trim() || 'عرض مميز';
            const description = document.getElementById('promoDescription').value?.trim() || '';
            const category = document.getElementById('promoCategory').value || 'all';
            const linkedProductIds = Array.from(document.querySelectorAll('#promoLinkedProducts input[type="checkbox"]:checked'))
                .map(o => o.value).filter(Boolean);
            const linkedProductId = linkedProductIds[0] || null;
            let interval = parseInt(document.getElementById('promoInterval').value);
            if (isNaN(interval) || interval < 1) interval = 5;
            const order = parseInt(document.getElementById('promoOrder').value) || 0;
            const active = document.getElementById('promoStatus').value === 'true';
            const image = document.getElementById('promoImageUrl').value || selectedPromoImage;
            if (!image) { showToast('⚠️ ارفع صورة', 'error'); return; }
            if (interval < 1 || interval > 60) { showToast('⚠️ 1-60 ثانية', 'error'); return; }
            const linkedProductNames = linkedProductIds
                .map(pid => allProducts.find(x => String(x.id) === String(pid))?.name)
                .filter(Boolean);
            // Keep the old single-product fields for backward compatibility while adding the multi-product list.
            const linkedProductName = linkedProductNames[0] || null;
            const data = { title, description, category, interval, order, active, image, linkedProductId, linkedProductName, linkedProductIds, linkedProductNames, updatedAt: Date.now() };
            const btn = document.getElementById('savePromoBtn');
            const restore = setButtonLoading(btn, 'جاري الحفظ...');
            showPageLoading('جاري حفظ العرض...');
            try {
                if (id) { await update(ref(database, `settings/promotionalSlides/${id}`), data); showToast(`✅ تم التحديث`); }
                else { const r = push(ref(database, 'settings/promotionalSlides')); await set(r, { ...data, createdAt: Date.now() }); showToast(`✅ تم الإضافة`); }
                window.closePromoModal();
            } catch (e) { showToast('❌ فشل', 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };
        async function setAllPromoSlidesActive(active) {
            if (!allPromoSlides.length) { showToast('⚠️ لا توجد عروض حصرية', 'warning'); return; }
            if (!firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            const actionText = active ? 'تنشيط' : 'إلغاء تنشيط';
            if (!await window.proConfirm(`هل تريد ${actionText} جميع العروض الحصرية (${allPromoSlides.length} عرض)؟`)) return;
            showPageLoading(`جاري ${actionText} جميع العروض...`);
            try {
                const updates = {};
                const now = Date.now();
                allPromoSlides.forEach(s => {
                    updates[`settings/promotionalSlides/${s.id}/active`] = active;
                    updates[`settings/promotionalSlides/${s.id}/updatedAt`] = now;
                });
                await update(ref(database), updates);
                allPromoSlides = allPromoSlides.map(s => ({ ...s, active, updatedAt: now }));
                renderPromoSlides();
                showToast(active ? '✅ تم تنشيط جميع العروض الحصرية وستظهر في المتجر' : '⏸️ تم إلغاء تنشيط جميع العروض الحصرية وستختفي من المتجر', 'success');
            } catch (e) {
                console.error('setAllPromoSlidesActive failed:', e);
                showToast('❌ فشل تغيير حالة جميع العروض: ' + (e?.message || 'تحقق من الصلاحيات'), 'error');
            } finally {
                hidePageLoading();
            }
        }
        window.activateAllPromoSlides = async function() { await setAllPromoSlidesActive(true); };
        window.deactivateAllPromoSlides = async function() { await setAllPromoSlidesActive(false); };
        window.deletePromoSlide = async function(id) {
            const s = allPromoSlides.find(x => x.id === id);
            if (!s || !firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            if (!await window.proConfirm(`حذف العرض "${s?.title || ''}" نهائياً؟`)) return;
            try {
                await remove(ref(database, `settings/promotionalSlides/${id}`));
                const verify = await get(ref(database, `settings/promotionalSlides/${id}`));
                if (verify.exists()) throw new Error('العرض ما زال موجوداً في Firebase');
                allPromoSlides = allPromoSlides.filter(x => x.id !== id);
                renderPromoSlides();
                showToast('🗑️ تم حذف العرض نهائياً', 'success');
            } catch (e) {
                console.error('deletePromoSlide failed:', e);
                showToast('❌ فشل حذف العرض: ' + (e?.message || 'تحقق من الصلاحيات'), 'error');
            }
        };
        window.deleteAllPromoSlides = async function() {
            if (!allPromoSlides.length) { showToast('ℹ️ لا توجد عروض حصرية للحذف', 'info'); return; }
            if (!firebaseReady || !database) { showToast('❌ قاعدة البيانات غير متصلة', 'error'); return; }
            const count = allPromoSlides.length;
            if (!await window.proConfirm(`⚠️ حذف جميع العروض الحصرية نهائياً؟\n\nسيتم حذف ${count} عرض من Firebase ولا يمكن التراجع عن العملية.`)) return;
            showPageLoading('جاري حذف جميع العروض الحصرية...', 'يرجى الانتظار');
            try {
                await remove(ref(database, 'settings/promotionalSlides'));
                const verify = await get(ref(database, 'settings/promotionalSlides'));
                if (verify.exists()) throw new Error('بيانات العروض ما زالت موجودة في Firebase');
                allPromoSlides = [];
                renderPromoSlides();
                showToast(`🗑️ تم حذف جميع العروض الحصرية (${count})`, 'success');
            } catch (e) {
                console.error('deleteAllPromoSlides failed:', e);
                showToast('❌ فشل حذف جميع العروض: ' + (e?.message || 'تحقق من صلاحيات Firebase'), 'error');
            } finally { hidePageLoading(); }
        };
        document.getElementById('promoModal')?.addEventListener('click', function(e) { if (e.target === this) window.closePromoModal(); });
        document.getElementById('promoCategory')?.addEventListener('change', function() { window.updatePromoProductsList(); });
        document.getElementById('promoProductsSearch')?.addEventListener('input', function() { window.updatePromoProductsList(); });
        document.addEventListener('visibilitychange', function() { if (document.hidden) window.stopBarcodeCamera?.(); });

        // ============================================================
        // ===== Returns Management (نظام 3 مراحل)
        // ============================================================
        // المرحلة 1: طلب استرجاع (pending) - العميل يطلب
        // المرحلة 2: اعتماد (approved) - المدير يوافق ويستلم المرتجع
        // المرحلة 3: تم التسليم (completed) - المدير سلّم الأموال واستلم المرتجع
        // ✅ بعد المرحلة 3: الطلب يختفي من الصفحة بعد 5 دقائق (ويُحذف من DB بعد 24 ساعة)
        // ============================================================
        
        // ✅ مؤقتات إخفاء المرتجعات المكتملة
        let hiddenReturnRequestIds = new Set();
        let hideReturnFromPageTimers = {};
        let hideReturnFromPageCountdowns = {};
        let deleteReturnFromDBTimers = {};
        
        async function loadReturns() {
            try {
                const snap = await get(ref(database, 'returns'));
                returnsCache = [];
                if (snap.exists()) { const d = snap.val() || {}; Object.keys(d).forEach(id => returnsCache.push({ id, ...d[id] })); }
                returnsCache.sort((a, b) => (b.returnedAt || 0) - (a.returnedAt || 0));
            } catch (e) { returnsCache = []; }
            return returnsCache;
        }
        
        async function loadReturnRequests() {
            try {
                const snap = await get(ref(database, 'returnRequests'));
                returnRequestsCache = [];
                if (snap.exists()) { const d = snap.val() || {}; Object.keys(d).forEach(id => returnRequestsCache.push({ id, ...d[id] })); }
                returnRequestsCache.sort((a, b) => (b.requestedAt || 0) - (a.requestedAt || 0));
            } catch (e) { returnRequestsCache = []; }
            return returnRequestsCache;
        }
        
        function orderQtyMap(o) {
            const m = {};
            (o?.items || []).forEach(i => { const k = String(i.productId || ''); if (k) m[k] = (m[k] || 0) + Number(i.quantity || 0); });
            return m;
        }
        function returnedQtyMap(orderId) {
            const m = {};
            returnsCache.filter(r => r.orderId === orderId && r.status !== 'cancelled').forEach(r => {
                (r.items || []).forEach(i => { const k = String(i.productId || ''); if (k) m[k] = (m[k] || 0) + Number(i.quantity || 0); });
            });
            return m;
        }
        
        function updateReturnsBadge() {
            const pc = returnRequestsCache.filter(r => r.status === 'pending').length;
            const b = document.getElementById('pendingReturnsBadge');
            const tb = document.getElementById('returnsBadge');
            if (b) { b.textContent = pc; b.style.display = pc > 0 ? 'inline-block' : 'none'; }
            if (tb) { tb.textContent = pc; tb.classList.toggle('hidden', pc === 0); }
        }
        
        window.switchReturnsTab = function(tab) {
            currentReturnsTab = tab;
            document.getElementById('tabReturnRequests')?.classList.toggle('active', tab === 'requests');
            document.getElementById('tabCompletedReturns')?.classList.toggle('active', tab === 'completed');
            const rs = document.getElementById('returnRequestsSection');
            const cs = document.getElementById('completedReturnsSection');
            const bar = document.getElementById('completedReturnsActionsBar');
            if (rs) rs.style.display = tab === 'requests' ? 'block' : 'none';
            if (cs) cs.style.display = tab === 'completed' ? 'block' : 'none';
            if (bar) bar.style.display = tab === 'completed' ? 'flex' : 'none';
            window.renderReturnsContent();
        };
        
        function updateReturnsStats() {
            const el = document.getElementById('returnsStatsBar'); if (!el) return;
            const st = s => returnRequestsCache.filter(r => String(r.status || '').toLowerCase() === s).length;
            const done = returnsCache.filter(r => String(r.status || '').toLowerCase() === 'completed');
            const sum = done.reduce((a, r) => a + money(r.refundTotal ?? r.total ?? 0), 0);
            el.innerHTML = `
                <div class="rs-card rs-pending"><i class="fa-solid fa-hourglass-half"></i><div><b>${st('pending')}</b><span>بانتظار الاعتماد</span></div></div>
                <div class="rs-card rs-approved"><i class="fa-solid fa-box-open"></i><div><b>${st('approved')}</b><span>جاري الاستلام</span></div></div>
                <div class="rs-card rs-done"><i class="fa-solid fa-circle-check"></i><div><b>${done.length}</b><span>مرتجعات مكتملة</span></div></div>
                <div class="rs-card rs-money"><i class="fa-solid fa-coins"></i><div><b>${moneyText(sum)} ج</b><span>إجمالي المسترجع</span></div></div>`;
        }
        window.renderReturnsContent = function() {
            updateReturnsStats();
            setupRejectedReturnTimers();
            const q = String(document.getElementById('returnsSearch')?.value || '').trim().toLowerCase();
            if (currentReturnsTab === 'requests') renderReturnRequests(q);
            else renderCompletedReturns(q);
        };
        
        // 🔎 نص البحث الموحد للمرتجعات: يدعم رقم الطلب، باركود الفاتورة،
        // وباركود المنتج المرتبط بالمرتجع، بالإضافة إلى اسم العميل والهاتف والسبب.
        function getReturnSearchText(r) {
            const productBarcodes = (Array.isArray(r?.items) ? r.items : []).flatMap(item => {
                const p = Array.isArray(allProducts) ? allProducts.find(x => String(x.id) === String(item?.productId || '')) : null;
                return [item?.barcode, p?.barcode].filter(Boolean);
            });
            return [
                r?.invoiceCode, r?.orderId, r?.customerName, r?.phone, r?.reason,
                r?.invoiceBarcode, getInvoiceBarcode(r), ...productBarcodes
            ].map(v => normalizeBarcode(v || '').toLowerCase()).join(' ');
        }

        // ✅ عرض طلبات الاسترجاع (3 مراحل)
        function renderReturnRequests(searchQuery = '') {
            const c = document.getElementById('returnRequestsList');
            if (!c) return;
            
            // ✅ فلترة الطلبات المخفية من الصفحة
            let list = returnRequestsCache.filter(r => {
                if (hiddenReturnRequestIds.has(r.id)) return false;
                const status = String(r.status || '').toLowerCase();
                if (status === 'rejected' && r.rejectedAt) {
                    return (Date.now() - Number(r.rejectedAt)) < REJECTED_RETURN_HIDE_MINUTES * 60 * 1000;
                }
                return true;
            });
            
            if (searchQuery) list = list.filter(r => getReturnSearchText(r).includes(searchQuery));
            
            if (!list.length) { 
                c.innerHTML = `<div class="empty-state"><i class="fa-solid fa-inbox"></i><h3>لا توجد طلبات استرجاع</h3><p>ستظهر هنا طلبات العملاء</p></div>`; 
                return; 
            }
            
            let html = '';
            html += list.map(r => {
                const status = String(r.status || 'pending').toLowerCase();
                const sl = { 
                    pending: '⏳ بانتظار الاعتماد', 
                    approved: '📦 جاري استلام المرتجع', 
                    completed: '✅ تم استلام المرتجع والأموال', 
                    rejected: '❌ مرفوض' 
                };
                const sc = { 
                    pending: 'badge-pending', 
                    approved: 'badge-accepted', 
                    completed: 'badge-delivering', 
                    rejected: 'badge-rejected' 
                };
                const rd = r.requestedAt ? new Date(r.requestedAt).toLocaleString('ar-EG') : '';
                const pd = r.approvedAt || r.completedAt || r.rejectedAt ? new Date(r.approvedAt || r.completedAt || r.rejectedAt).toLocaleString('ar-EG') : '';
                
                // زر الحذف يظهر فقط للطلبات المكتملة/المرفوضة
                const isFinished = status === 'completed' || status === 'rejected';
                const deleteBtn = isFinished 
                    ? `<button class="btn btn-danger btn-sm" onclick="window.deleteReturnRequest('${r.id}')" title="حذف نهائياً"><i class="fa-solid fa-trash"></i> حذف</button>` 
                    : '';
                
                // ✅ الأزرار بناءً على الحالة (3 مراحل)
                let actionButtons = '';
                if (status === 'pending') {
                    // المرحلة 1: بانتظار الاعتماد
                    actionButtons = `
                        <button class="btn btn-success btn-sm" onclick="window.approveReturnRequest('${r.id}')"><i class="fa-solid fa-check"></i> اعتماد الاسترجاع</button>
                        <button class="btn btn-danger btn-sm" onclick="window.rejectReturnRequest('${r.id}')"><i class="fa-solid fa-times"></i> رفض</button>
                    `;
                } else if (status === 'approved') {
                    // المرحلة 2: جاري استلام المرتجع - المدير يستلم من العميل ويعطيه الأموال
                    actionButtons = `
                        <div style="width:100%;font-size:11px;font-weight:700;color:var(--status-pending);background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.25);border-radius:var(--radius-sm);padding:8px 10px;margin-bottom:8px;line-height:1.7;">
                            🔍 افحص المنتج عند استلامه. إن وجدته تالفًا أو مستخدمًا فارفض المرتجع <u>قبل</u> تسليم الأموال.
                        </div>
                        <div style="display:flex;gap:8px;width:100%;flex-wrap:wrap;">
                            <button class="btn btn-gold btn-sm" style="flex:2;min-width:200px;justify-content:center;padding:12px;font-size:14px;font-weight:900;" onclick="window.completeReturnRequest('${r.id}')">
                                <i class="fa-solid fa-money-bill-wave"></i> ✅ تم استلام المرتجع وتسليم الأموال
                            </button>
                            <button class="btn btn-danger btn-sm" style="flex:1;min-width:140px;justify-content:center;padding:12px;font-size:13px;font-weight:900;" onclick="window.rejectReturnRequest('${r.id}')">
                                <i class="fa-solid fa-ban"></i> رفض المرتجع
                            </button>
                        </div>
                    `;
                } else if (status === 'completed') {
                    // المرحلة 3: تم استلام المرتجع والأموال
                    actionButtons = `
                        <div style="width:100%;text-align:center;padding:10px;background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.3);border-radius:var(--radius-sm);font-size:12px;color:var(--status-delivering);font-weight:700;margin-bottom:8px;">
                            <i class="fa-solid fa-check-circle"></i> تم استلام المرتجع وتسليم الأموال بنجاح
                        </div>
                        ${deleteBtn}
                    `;
                } else if (status === 'rejected') {
                    const rejectedAt = Number(r.rejectedAt || r.requestedAt || Date.now());
                    const rem = Math.max(0, Math.ceil((rejectedAt + REJECTED_RETURN_HIDE_MINUTES * 60 * 1000 - Date.now()) / 1000));
                    actionButtons = `
                        <div style="width:100%;text-align:center;padding:9px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.25);border-radius:var(--radius-sm);font-size:12px;color:var(--status-rejected);font-weight:700;margin-bottom:8px;">
                            ❌ تم رفض طلب الاسترجاع
                        </div>
                        <div style="display:flex;align-items:center;gap:8px;justify-content:center;flex-wrap:wrap;width:100%;">
                            <span style="font-size:11px;color:var(--text-muted);">⏱️ يختفي من الصفحة بعد: <strong id="rejected-cd-${r.id}">${formatTime(rem)}</strong></span>
                            ${deleteBtn}
                        </div>
                    `;
                }
                
                return `<div class="return-request-card ${status}">
                    <div class="order-header">
                        <span class="order-id">📥 #${escapeHtml(r.invoiceCode || r.orderId || '---')}</span>
                        <span class="order-status-badge ${sc[status] || 'badge-pending'}">${sl[status] || status}</span>
                        <span class="order-date">${rd}</span>
                    </div>
                    <div style="font-size:11px;font-weight:800;color:var(--text-secondary);margin:-2px 0 8px;">🔢 EAN-13: <span style="letter-spacing:1px;color:var(--text-primary);">${getInvoiceBarcode(r)}</span></div>
                    <div class="order-info-grid">
                        <div class="order-info-item"><i class="fa-solid fa-user"></i>${escapeHtml(r.customerName || '---')}</div>
                        <div class="order-info-item"><i class="fa-solid fa-phone"></i>${escapeHtml(r.phone || '---')}</div>
                        <div class="order-info-item"><i class="fa-solid fa-money-bill"></i>${moneyText(r.total || 0)} ج</div>
                    </div>
                    ${status === 'rejected' ? '' : window.proStepper(['طلب الاسترجاع','الاعتماد','التسليم'], status === 'approved' ? 1 : 0, status === 'completed')}
                    <div class="return-reason-box"><strong>📋 السبب:</strong> ${escapeHtml(r.reason || '---')}${r.details ? `<br><small style="color:var(--text-muted);">${escapeHtml(r.details)}</small>` : ''}</div>
                    ${r.rejectionReason ? `<div class="return-reason-box" style="background:rgba(239,68,68,0.1);border-color:rgba(239,68,68,0.3);"><strong style="color:var(--status-rejected);">❌ سبب الرفض:</strong> ${escapeHtml(r.rejectionReason)}</div>` : ''}
                    <div class="return-items-preview">
                        <div style="font-weight:700;color:var(--gold-300);margin-bottom:6px;font-size:12px;">🛒 المنتجات:</div>
                        ${(r.items || []).map(i => `<div class="return-item-line"><span>${escapeHtml(i.name || '---')} × ${Number(i.quantity || 0)}</span><span style="font-weight:700;">${moneyText(money(i.price) * Number(i.quantity || 0))} ج</span></div>`).join('')}
                    </div>
                    <div class="return-summary"><span>💰 المبلغ المطلوب إرجاعه:</span><span class="amount">${moneyText(r.total || 0)} ج</span></div>
                    ${actionButtons ? `<div class="return-card-actions">${actionButtons}</div>` : ''}
                    ${pd && isFinished ? `<div style="font-size:11px;color:var(--text-muted);margin-top:8px;text-align:center;">
                        ${status === 'rejected' ? '❌ تم الرفض' : '✅ تم الإكمال'}: ${pd}
                    </div>` : ''}
                </div>`;
            }).join('');
            
            c.innerHTML = html;
        }
        
        function scheduleRejectedReturnHide(requestId, rejectedAt) {
            if (rejectedReturnHideTimers[requestId]) clearTimeout(rejectedReturnHideTimers[requestId]);
            if (rejectedReturnHideCountdowns[requestId]) clearInterval(rejectedReturnHideCountdowns[requestId]);
            const hideAt = Number(rejectedAt || Date.now()) + REJECTED_RETURN_HIDE_MINUTES * 60 * 1000;
            const updateCountdown = () => {
                const rem = Math.max(0, Math.ceil((hideAt - Date.now()) / 1000));
                const el = document.getElementById(`rejected-cd-${requestId}`);
                if (el) el.textContent = formatTime(rem);
                if (rem <= 0) {
                    clearInterval(rejectedReturnHideCountdowns[requestId]);
                    delete rejectedReturnHideCountdowns[requestId];
                }
            };
            updateCountdown();
            rejectedReturnHideCountdowns[requestId] = setInterval(updateCountdown, 1000);
            const remMs = Math.max(0, hideAt - Date.now());
            rejectedReturnHideTimers[requestId] = setTimeout(() => {
                hiddenReturnRequestIds.add(requestId);
                delete rejectedReturnHideTimers[requestId];
                if (rejectedReturnHideCountdowns[requestId]) clearInterval(rejectedReturnHideCountdowns[requestId]);
                delete rejectedReturnHideCountdowns[requestId];
                window.renderReturnsContent();
            }, remMs);
        }

        function setupRejectedReturnTimers() {
            Object.keys(rejectedReturnHideTimers).forEach(id => clearTimeout(rejectedReturnHideTimers[id]));
            Object.keys(rejectedReturnHideCountdowns).forEach(id => clearInterval(rejectedReturnHideCountdowns[id]));
            rejectedReturnHideTimers = {};
            rejectedReturnHideCountdowns = {};
            returnRequestsCache.filter(r => String(r.status || '').toLowerCase() === 'rejected' && r.rejectedAt).forEach(r => {
                if (Date.now() - Number(r.rejectedAt) >= REJECTED_RETURN_HIDE_MINUTES * 60 * 1000) hiddenReturnRequestIds.add(r.id);
                else scheduleRejectedReturnHide(r.id, r.rejectedAt);
            });
        }

        function renderCompletedReturns(searchQuery = '') {
            const c = document.getElementById('returnsList');
            if (!c) return;
            let list = returnsCache.filter(r => r.status === 'completed');
            if (searchQuery) list = list.filter(r => getReturnSearchText(r).includes(searchQuery));
            if (!list.length) { c.innerHTML = `<div class="empty-state"><i class="fa-solid fa-rotate-left"></i><h3>لا توجد مرتجعات مكتملة</h3><p>سيظهر هنا سجل المرتجعات</p></div>`; return; }
            c.innerHTML = list.map(r => {
                const items = Array.isArray(r.items) ? r.items : [];
                const rd = r.returnedAt ? new Date(r.returnedAt).toLocaleString('ar-EG') : '';
                return `<div class="order-card">
                    <div class="order-header">
                        <span class="order-id">↩️ #${escapeHtml(r.invoiceCode || r.orderId || '---')}</span>
                        <span class="order-status-badge badge-returned">✅ مكتمل</span>
                        <span class="order-date">${rd}</span>
                    </div>
                    <div style="font-size:11px;font-weight:800;color:var(--text-secondary);margin:-2px 0 8px;">🔢 EAN-13: <span style="letter-spacing:1px;color:var(--text-primary);">${getInvoiceBarcode(r)}</span></div>
                    <div class="order-info-grid">
                        <div class="order-info-item"><i class="fa-solid fa-user"></i>${escapeHtml(r.customerName || '---')}</div>
                        <div class="order-info-item"><i class="fa-solid fa-phone"></i>${escapeHtml(r.phone || '---')}</div>
                        <div class="order-info-item"><i class="fa-solid fa-receipt"></i>${moneyText(r.refundTotal ?? r.total ?? 0)} ج</div>
                    </div>
                    <div class="return-reason-box" style="background:rgba(139,92,246,0.1);border-color:rgba(139,92,246,0.3);">
                        <strong style="color:var(--status-returned);">📋 السبب:</strong> ${escapeHtml(r.reason || '---')}
                    </div>
                    <div class="order-items-list">
                        <div style="font-weight:700;color:var(--gold-300);margin-bottom:6px;font-size:12px;">📦 المنتجات المسترجعة:</div>
                        ${items.map(i => `<div class="order-item-row"><span>${escapeHtml(i.name || '---')} × ${Number(i.quantity || 0)}</span><span>${moneyText(money(i.price) * Number(i.quantity || 0))} ج</span></div>`).join('')}
                    </div>
                    <div class="return-summary"><span>💰 إجمالي المسترجع:</span><span class="amount">${moneyText(r.refundTotal ?? r.total ?? 0)} ج</span></div>
                    ${r.isFullReturn ? '<div style="text-align:center;color:var(--status-returned);font-weight:700;font-size:11px;margin-top:6px;">↩️ إرجاع كامل</div>' : '<div style="text-align:center;color:var(--text-muted);font-size:11px;margin-top:6px;">📦 إرجاع جزئي</div>'}
                    <div class="return-card-actions">
                        <button class="btn btn-danger btn-sm" onclick="window.deleteReturn('${r.id}')"><i class="fa-solid fa-trash"></i> حذف المرتجع</button>
                    </div>
                </div>`;
            }).join('');
        }
        
        // ✅ المرحلة 2: اعتماد طلب الاسترجاع (يبدأ جاري استلام المرتجع)
        window.approveReturnRequest = async function(requestId) {
            const r = returnRequestsCache.find(x => x.id === requestId);
            if (!r || r.status !== 'pending') { showToast('⚠️ تمت المعالجة', 'error'); return; }
            
            const o = allOrders.find(x => x.id === r.orderId);
            if (!o) { showToast('❌ الطلب غير موجود', 'error'); return; }
            
            const deliveredAt = Number(o.deliveredAt || 0);
            if (!deliveredAt || Date.now() - deliveredAt > RETURN_WINDOW_HOURS * 60 * 60 * 1000) { 
                showToast(`⏰ انتهت المهلة (${RETURN_WINDOW_HOURS} ساعة)`, 'error'); 
                return; 
            }
            
            if (!await window.proConfirm(`اعتماد طلب استرجاع بقيمة ${moneyText(r.total || 0)} ج؟\n\n✅ سيتم تحويل الطلب إلى "جاري استلام المرتجع"\n✅ ستحتاج لتسليم الأموال للعميل واستلام المرتجع`)) return;
            
            showPageLoading('جاري اعتماد الاسترجاع...');
            try {
                await loadReturns();
                const prev = returnedQtyMap(o.id);
                const su = {}, items = [];
                
                for (const ri of (r.items || [])) {
                    const oi = (o.items || []).find(x => String(x.productId || '') === String(ri.productId || ''));
                    if (!oi) throw new Error(`المنتج ${ri.name || ''} غير موجود`);
                    const orig = Number(orderQtyMap(o)[String(ri.productId || '')] || 0);
                    const alr = prev[String(ri.productId || '')] || 0;
                    const qty = Math.floor(Number(ri.quantity || 0));
                    if (qty < 1 || qty > orig - alr) throw new Error(`كمية ${ri.name || 'المنتج'} غير صالحة. المتاح: ${Math.max(0, orig - alr)}`);
                    items.push({ productId: ri.productId || '', name: ri.name || oi.name || '', quantity: qty, price: money(ri.price ?? oi.price) });
                    
                    // ✅ إرجاع الكميات للمخزون عند الاعتماد
                    const p = allProducts.find(x => String(x.id) === String(ri.productId || ''));
                    if (p) su[`products/${ri.productId}/quantity`] = Number(p.quantity || 0) + qty;
                }
                
                const total = items.reduce((x, i) => x + i.price * i.quantity, 0);
                const returnId = push(ref(database, 'returns')).key;
                const now = Date.now();
                
                const full = (o.items || []).every(oi => {
                    const pq = prev[String(oi.productId || '')] || 0;
                    const rn = items.filter(i => String(i.productId) === String(oi.productId)).reduce((x, i) => x + i.quantity, 0);
                    return Number(orderQtyMap(o)[String(oi.productId || '')] || 0) <= (pq + rn);
                });
                
              // ✅ إنشاء سجل في returns
su[`returns/${returnId}`] = { 
    orderId: o.id, 
    invoiceCode: String(o.invoiceCode || o.invoiceNumber || o.id || '').slice(-8), 
    customerName: o.recipientName || r.customerName || '', 
    phone: o.phone || r.phone || '', 
    phoneHash: r.phoneHash || '', 
    items, total, 
    returnedProductsTotal: total, 
    deliveryRefund: 0, 
    refundTotal: total, 
    customerRefund: total, 
    cashboxImpact: -total, 
    financialType: 'customer_refund', 
    reason: r.reason || '', 
    originalStatus: o.status || '', 
    returnedAt: now, 
    requestedAt: r.requestedAt || now, 
    isFullReturn: full, 
    status: 'approved', // ✅ المرحلة 2
    sourceRequestId: requestId 
};

// ✅ تحديث حالة الطلب
su[`returnRequests/${requestId}/status`] = 'approved';
su[`returnRequests/${requestId}/approvedAt`] = now;
su[`returnRequests/${requestId}/returnId`] = returnId; // ✅ ربط مهم
                if (r.phoneHash) {
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/status`] = 'approved';
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/approvedAt`] = now;
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/returnId`] = returnId;
                }
                // ✅ سجل دائم للكميات المسترجعة داخل الطلب نفسه.
                // هذا السجل لا يُحذف عند حذف سجل المرتجع من لوحة الإدارة،
                // وبالتالي تظل الكمية المتبقية صحيحة في متجر العميل.
                for (const ri of items) {
                    const pid = String(ri.productId || '');
                    if (!pid) continue;
                    const prevQty = Number(o.returnedQuantities?.[pid] || prev[pid] || 0);
                    su[`orders/${o.id}/returnedQuantities/${pid}`] = prevQty + Number(ri.quantity || 0);
                }

                // إذا كان إرجاع كامل - تحديث حالة الطلب الأصلي.
                if (full) { 
                    su[`orders/${o.id}/status`] = 'returned'; 
                    su[`orders/${o.id}/returnedAt`] = now; 
                }
                
                await update(ref(database), su);
                await loadReturns();
                await refreshReturns();
                
                showToast(`✅ تم الاعتماد - جاري استلام المرتجع من العميل`);
            } catch (e) { 
                console.error(e); 
                showToast('❌ فشل: ' + (e.message || ''), 'error'); 
            }
            finally { hidePageLoading(); }
        };
        
        // ✅ المرحلة 3: إكمال الاسترجاع (استلام المرتجع + تسليم الأموال)
        window.completeReturnRequest = async function(requestId) {
            const r = returnRequestsCache.find(x => x.id === requestId);
            if (!r || r.status !== 'approved') { 
                showToast('⚠️ يجب اعتماد الطلب أولاً', 'error'); 
                return; 
            }
            
            if (!await window.proConfirm(`✅ تم استلام المرتجع من العميل وتسليمه مبلغ ${moneyText(r.total || 0)} ج؟\n\n🔍 تأكد أن المنتج سليم وغير تالف قبل التأكيد.\n\n⚠️ بعد التأكيد: سيختفي الطلب من هذه القائمة بعد 5 دقائق (محفوظ 24 ساعة)`)) return;
            
            showPageLoading('جاري إكمال الاسترجاع...');
            try {
                const su = {};
                const now = Date.now();
                
                // ✅ تحديث حالة الطلب إلى completed
                su[`returnRequests/${requestId}/status`] = 'completed';
                su[`returnRequests/${requestId}/completedAt`] = now;
                su[`returnRequests/${requestId}/completedBy`] = currentUser?.uid || 'admin';
                if (r.phoneHash) {
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/status`] = 'completed';
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/completedAt`] = now;
                    su[`returnRequestIndex/${r.phoneHash}/${requestId}/completedBy`] = currentUser?.uid || 'admin';
                }
                
                // ✅ تحديث سجل returns أيضاً
                if (r.returnId) {
                    su[`returns/${r.returnId}/status`] = 'completed';
                    su[`returns/${r.returnId}/completedAt`] = now;
                }
                
                await update(ref(database), su);

                // ✅ الآن فقط: تم استلام المرتجع وتسليم الأموال، لذلك تُخصم قيمته من المبيعات الشهرية.
                await recordReturnFinancialImpact(r.returnId || requestId, Number(r.total || 0), now, r.orderId || '');
                await updateMonthlySales();
                await refreshReturns();
                
                // ✅ جدولة الإخفاء من الصفحة بعد 5 دقائق
                scheduleHideReturnFromPage(requestId, now);
                
                // ✅ جدولة الحذف من DB بعد 24 ساعة
                scheduleDeleteReturnFromDB(requestId, now);
                
                showToast(`✅ تم استلام المرتجع وتسليم الأموال - سيختفي الطلب بعد 5 دقائق`);
            } catch (e) { 
                console.error(e); 
                showToast('❌ فشل: ' + (e.message || ''), 'error'); 
            }
            finally { hidePageLoading(); }
        };
        
        // ✅ جدولة إخفاء طلب الاسترجاع من الصفحة بعد 5 دقائق
        function scheduleHideReturnFromPage(requestId, ct) {
            if (hideReturnFromPageTimers[requestId]) { clearTimeout(hideReturnFromPageTimers[requestId]); }
            if (hideReturnFromPageCountdowns[requestId]) { clearInterval(hideReturnFromPageCountdowns[requestId]); }
            
            const hideAt = (ct || Date.now()) + (DELETE_FROM_PAGE_MINUTES * 60 * 1000);
            const rem = Math.max(0, hideAt - Date.now());
            
            if (rem <= 0) {
                hiddenReturnRequestIds.add(requestId);
                window.renderReturnsContent();
                return;
            }
            
            const tid = setTimeout(() => {
                hiddenReturnRequestIds.add(requestId);
                window.renderReturnsContent();
                if (hideReturnFromPageCountdowns[requestId]) { 
                    clearInterval(hideReturnFromPageCountdowns[requestId]); 
                    delete hideReturnFromPageCountdowns[requestId]; 
                }
                delete hideReturnFromPageTimers[requestId];
                console.log(`👁️ تم إخفاء طلب الاسترجاع ${requestId} من الصفحة`);
            }, rem);
            
            hideReturnFromPageTimers[requestId] = tid;
        }
        
        // ✅ جدولة حذف طلب الاسترجاع من DB بعد 24 ساعة
        function scheduleDeleteReturnFromDB(requestId, ct) {
            if (deleteReturnFromDBTimers[requestId]) { clearTimeout(deleteReturnFromDBTimers[requestId]); }
            
            const deleteAt = (ct || Date.now()) + (DELETE_FROM_DB_HOURS * 60 * 60 * 1000);
            const rem = Math.max(0, deleteAt - Date.now());
            
            if (rem <= 0) {
                deleteReturnRequestFromDB(requestId);
                return;
            }
            
            const tid = setTimeout(() => {
                deleteReturnRequestFromDB(requestId);
                delete deleteReturnFromDBTimers[requestId];
            }, rem);
            
            deleteReturnFromDBTimers[requestId] = tid;
        }
        
        async function deleteReturnRequestFromDB(requestId) {
            try {
                const r = returnRequestsCache.find(x => x.id === requestId);
                const updates = {};
                updates[`returnRequests/${requestId}`] = null;
                if (r?.phoneHash) {
                    updates[`returnRequestIndex/${r.phoneHash}/${requestId}`] = null;
                }
                await update(ref(database), updates);
                returnRequestsCache = returnRequestsCache.filter(x => x.id !== requestId);
                hiddenReturnRequestIds.delete(requestId);
                console.log(`🗑️ تم حذف طلب الاسترجاع ${requestId} من DB`);
                window.renderReturnsContent();
            } catch (e) {
                console.error(`فشل حذف طلب الاسترجاع ${requestId}:`, e);
            }
        }
        
        // ✅ دالة حذف طلب استرجاع يدوياً (من الموقع + قاعدة البيانات)
        window.deleteReturnRequest = async function(requestId) {
            const r = returnRequestsCache.find(x => x.id === requestId);
            if (!r) { showToast('⚠️ الطلب غير موجود', 'error'); return; }
            
            const status = String(r.status || '').toLowerCase();
            if (status !== 'completed' && status !== 'rejected') {
                showToast('⚠️ يمكن حذف الطلبات المنتهية فقط (مكتملة أو مرفوضة)', 'warning');
                return;
            }
            
            const invoiceCode = r.invoiceCode || r.orderId || '';
            if (!await window.proConfirm(`⚠️ حذف طلب الاسترجاع #${invoiceCode} نهائياً؟\n\n✅ سيتم الحذف من الموقع\n✅ سيتم الحذف من قاعدة البيانات\n\n⚠️ لا يمكن التراجع!`)) return;
            
            showPageLoading('جاري الحذف...');
            try {
                const updates = {};
                updates[`returnRequests/${requestId}`] = null;
                
                if (r.phoneHash) {
                    updates[`returnRequestIndex/${r.phoneHash}/${requestId}`] = null;
                }
                if (status === 'completed' && r.returnId) {
                    updates[`returns/${r.returnId}`] = null;
                }
                
                await update(ref(database), updates);
                
                returnRequestsCache = returnRequestsCache.filter(x => x.id !== requestId);
                hiddenReturnRequestIds.delete(requestId);
                
                showToast('🗑️ تم حذف طلب الاسترجاع من الموقع وقاعدة البيانات');
                
                window.renderReturnsContent();
                updateReturnsBadge();
            } catch (e) {
                console.error('Delete return request failed:', e);
                showToast('❌ فشل الحذف: ' + (e.message || ''), 'error');
            } finally {
                hidePageLoading();
            }
        };
        
        // ✅ دالة حذف كل الطلبات المكتملة
        window.deleteAllCompletedReturns = async function() {
            // تبويب «المرتجعات المكتملة» يعرض السجلات من returns، لذلك يجب حذفها من returns فعلياً.
            // ونحذف أيضاً طلب الاسترجاع المرتبط وفهرسه حتى لا تبقى نسخة من السجل في Firebase.
            const completedReturns = returnsCache.filter(r => String(r.status || '').toLowerCase() === 'completed');
            if (!completedReturns.length) {
                showToast('⚠️ لا توجد مرتجعات مكتملة للحذف', 'warning');
                return;
            }

            if (!await window.proConfirm(`⚠️ حذف ${completedReturns.length} مرتجع مكتمل نهائياً؟\n\n✅ سيتم حذف سجلات المرتجعات من Firebase\n✅ سيتم حذف طلبات الاسترجاع المرتبطة وفهارسها\n\n⚠️ لا يمكن التراجع!`)) return;

            showPageLoading(`جاري حذف ${completedReturns.length} مرتجع...`);
            try {
                if (!returnRequestsCache.length) await loadReturnRequests();

                const updates = {};
                const removedReturnIds = new Set();
                const removedRequestIds = new Set();

                for (const ret of completedReturns) {
                    const returnId = String(ret.id);
                    updates[`returns/${returnId}`] = null;
                    removedReturnIds.add(returnId);

                    const request = returnRequestsCache.find(req =>
                        String(req.returnId || '') === returnId ||
                        String(req.id || '') === String(ret.sourceRequestId || '')
                    );

                    if (request) {
                        const requestId = String(request.id);
                        updates[`returnRequests/${requestId}`] = null;
                        removedRequestIds.add(requestId);
                        if (request.phoneHash) {
                            updates[`returnRequestIndex/${request.phoneHash}/${requestId}`] = null;
                        }
                    }
                }

                await update(ref(database), updates);

                // التحقق من الحذف الفعلي لسجلات returns من قاعدة البيانات.
                const verify = await get(ref(database, 'returns'));
                const remaining = verify.exists() ? (verify.val() || {}) : {};
                const stillExists = [...removedReturnIds].filter(id => Object.prototype.hasOwnProperty.call(remaining, id));
                if (stillExists.length) throw new Error(`تعذر حذف ${stillExists.length} سجل مرتجع من Firebase`);

                returnsCache = returnsCache.filter(r => !removedReturnIds.has(String(r.id)));
                returnRequestsCache = returnRequestsCache.filter(r => !removedRequestIds.has(String(r.id)));

                removedRequestIds.forEach(id => {
                    hiddenReturnRequestIds.delete(id);
                    if (hideReturnFromPageTimers[id]) { clearTimeout(hideReturnFromPageTimers[id]); delete hideReturnFromPageTimers[id]; }
                    if (hideReturnFromPageCountdowns[id]) { clearInterval(hideReturnFromPageCountdowns[id]); delete hideReturnFromPageCountdowns[id]; }
                    if (deleteReturnFromDBTimers[id]) { clearTimeout(deleteReturnFromDBTimers[id]); delete deleteReturnFromDBTimers[id]; }
                });

                window.renderReturnsContent();
                updateReturnsBadge();
                showToast(`🗑️ تم حذف ${completedReturns.length} مرتجع مكتمل نهائياً من قاعدة البيانات`, 'success');
            } catch (e) {
                console.error('Delete all completed returns failed:', e);
                showToast('❌ فشل حذف المرتجعات المكتملة: ' + (e?.message || 'تحقق من صلاحيات Firebase'), 'error');
            } finally {
                hidePageLoading();
            }
        };

        window.renderReturns = function() { window.renderReturnsContent(); };
        
        window.refreshReturns = async function() {
            await Promise.all([loadReturns(), loadReturnRequests()]);
            
            // ✅ التحقق من الطلبات المكتملة وحذفها إذا مرت 24 ساعة
            const now = Date.now();
            const dbDeleteMs = DELETE_FROM_DB_HOURS * 60 * 60 * 1000;
            const hideMs = DELETE_FROM_PAGE_MINUTES * 60 * 1000;
            
            for (const r of returnRequestsCache) {
                if (r.status === 'completed' && r.completedAt) {
                    const elapsed = now - r.completedAt;
                    
                    // إخفاء بعد 5 دقائق
                    if (elapsed > hideMs) {
                        hiddenReturnRequestIds.add(r.id);
                    } else if (!hideReturnFromPageTimers[r.id]) {
                        scheduleHideReturnFromPage(r.id, r.completedAt);
                    }
                    
                    // حذف من DB بعد 24 ساعة
                    if (elapsed > dbDeleteMs) {
                        deleteReturnRequestFromDB(r.id);
                    } else if (!deleteReturnFromDBTimers[r.id]) {
                        scheduleDeleteReturnFromDB(r.id, r.completedAt);
                    }
                }
            }
            
            window.renderReturnsContent();
            updateReturnsBadge();
            showToast('🔄 تم التحديث');
        };
        
        window.rejectReturnRequest = async function(requestId) {
            const r = returnRequestsCache.find(x => x.id === requestId);
            if (!r) return;
            const status = String(r.status || 'pending').toLowerCase();
            if (status !== 'pending' && status !== 'approved') { showToast('⚠️ تمت معالجة هذا الطلب بالفعل', 'error'); return; }
            const afterApproval = status === 'approved';

            const reason = await window.proPrompt(
                afterApproval
                    ? 'اكتب سبب رفض المرتجع (سيظهر للعميل).\n\n↩️ سيتم التراجع عن الاعتماد: خصم الكميات التي رجعت للمخزون، وإلغاء سجل المرتجع، وإعادة الطلب لحالته الأصلية.\n💰 لن تُسلَّم أي أموال للعميل.'
                    : 'اكتب سبب رفض طلب الاسترجاع ليظهر للعميل',
                afterApproval ? 'المنتج تالف أو مستخدم' : 'لم تتم الموافقة',
                {
                    title: afterApproval ? 'رفض المرتجع بعد الاعتماد' : 'رفض طلب الاسترجاع',
                    okText: 'تأكيد الرفض',
                    placeholder: 'سبب الرفض',
                    chips: afterApproval
                        ? ['المنتج تالف أو مستخدم', 'المنتج غير مطابق للحالة المسلّمة', 'ناقص مكونات أو ملحقات', 'العبوة مفتوحة أو متضررة']
                        : ['لم تتم الموافقة', 'انتهت مهلة الاسترجاع', 'المنتج مستخدم', 'المنتج غير مطابق للشروط']
                }
            );
            if (reason === null) return;
            const cleanReason = String(reason).trim() || (afterApproval ? 'المنتج غير صالح للاسترجاع' : 'لم تتم الموافقة');

            if (afterApproval) showPageLoading('جاري رفض المرتجع والتراجع عن الاعتماد...');
            try {
                const u = {};
                const rejectedAt = Date.now();

                if (afterApproval) {
                    await loadReturns();
                    const rec = returnsCache.find(x => x.id === r.returnId) || returnsCache.find(x => x.sourceRequestId === requestId);
                    if (rec && String(rec.status || '').toLowerCase() === 'completed') throw new Error('تم إكمال هذا المرتجع بالفعل');

                    // الكميات التي أضافها الاعتماد
                    const qtyByProduct = {};
                    ((rec?.items && rec.items.length) ? rec.items : (r.items || [])).forEach(i => {
                        const pid = String(i.productId || '');
                        if (pid) qtyByProduct[pid] = (qtyByProduct[pid] || 0) + Math.max(0, Math.floor(Number(i.quantity || 0)));
                    });

                    // 1) خصم الكميات من المخزون (كانت أُضيفت عند الاعتماد) دون النزول تحت الصفر
                    Object.keys(qtyByProduct).forEach(pid => {
                        const p = allProducts.find(x => String(x.id) === pid);
                        if (p) u[`products/${pid}/quantity`] = Math.max(0, Number(p.quantity || 0) - qtyByProduct[pid]);
                    });

                    // 2) إلغاء سجل المرتجع المرتبط
                    if (rec?.id) u[`returns/${rec.id}`] = null;

                    // 3) إرجاع كميات الطلب المسترجعة لما قبل الاعتماد وإعادة حالة الطلب
                    const o = allOrders.find(x => x.id === r.orderId);
                    if (o) {
                        Object.keys(qtyByProduct).forEach(pid => {
                            const cur = Number(o.returnedQuantities?.[pid] || 0);
                            const next = Math.max(0, cur - qtyByProduct[pid]);
                            u[`orders/${o.id}/returnedQuantities/${pid}`] = next > 0 ? next : null;
                        });
                        if (o.status === 'returned') {
                            const others = {};
                            returnsCache.filter(x => x.orderId === o.id && x.id !== rec?.id && x.status !== 'cancelled')
                                .forEach(x => (x.items || []).forEach(i => { const k = String(i.productId || ''); if (k) others[k] = (others[k] || 0) + Number(i.quantity || 0); }));
                            const stillFull = (o.items || []).every(oi => Number(orderQtyMap(o)[String(oi.productId || '')] || 0) <= (others[String(oi.productId || '')] || 0));
                            if (!stillFull) {
                                u[`orders/${o.id}/status`] = (rec?.originalStatus && rec.originalStatus !== 'returned') ? rec.originalStatus : 'delivered';
                                u[`orders/${o.id}/returnedAt`] = null;
                            }
                        }
                    }
                    u[`returnRequests/${requestId}/rejectedAfterApproval`] = true;
                    u[`returnRequests/${requestId}/returnId`] = null;
                    u[`returnRequests/${requestId}/approvedAt`] = null;
                }

                u[`returnRequests/${requestId}/status`] = 'rejected';
                u[`returnRequests/${requestId}/rejectionReason`] = cleanReason;
                u[`returnRequests/${requestId}/rejectedAt`] = rejectedAt;
                if (r.phoneHash) {
                    u[`returnRequestIndex/${r.phoneHash}/${requestId}/status`] = 'rejected';
                    u[`returnRequestIndex/${r.phoneHash}/${requestId}/rejectionReason`] = cleanReason;
                    u[`returnRequestIndex/${r.phoneHash}/${requestId}/rejectedAt`] = rejectedAt;
                    if (afterApproval) {
                        u[`returnRequestIndex/${r.phoneHash}/${requestId}/returnId`] = null;
                        u[`returnRequestIndex/${r.phoneHash}/${requestId}/approvedAt`] = null;
                    }
                }
                await update(ref(database), u);
                await loadReturns();
                await refreshReturns();
                showToast(afterApproval ? '❌ تم رفض المرتجع والتراجع عن الاعتماد - لم تُسلَّم أي أموال' : '❌ تم الرفض - الطلب محفوظ 24 ساعة');
            } catch (e) {
                console.error(e);
                showToast('❌ فشل: ' + (e.message || ''), 'error');
            } finally { if (afterApproval) hidePageLoading(); }
        };
        
        // ============================================================
        // ===== Record Return Manually =====
        // ============================================================
        window.openReturnModal = async function(orderId) {
            const o = allOrders.find(x => x.id === orderId);
            if (!o) { showToast('❌ غير موجود', 'error'); return; }
            if (o.status !== 'delivered') { showToast('⚠️ يمكن إرجاع المسلّمة فقط', 'error'); return; }
            const deliveredAt = Number(o.deliveredAt || 0);
            if (!deliveredAt || Date.now() - deliveredAt > RETURN_WINDOW_HOURS * 60 * 60 * 1000) { 
                showToast(`⏰ انتهت المهلة (${RETURN_WINDOW_HOURS} ساعة)`, 'error'); 
                return; 
            }
            await loadReturns();
            const prev = returnedQtyMap(orderId);
            document.getElementById('returnOrderId').value = orderId;
            document.getElementById('returnInvoiceCode').textContent = String(o.invoiceCode || o.invoiceNumber || o.id || '').slice(-8);
            document.getElementById('returnReason').value = '';
            document.getElementById('returnDetails').value = '';
            document.getElementById('returnItemsList').innerHTML = (o.items || []).map((item, index) => {
                const max = Math.max(0, Number(item.quantity || 0) - (prev[String(item.productId || '')] || 0));
                return `<label style="display:flex;align-items:center;gap:8px;background:var(--bg-primary);padding:8px;border-radius:var(--radius);flex-wrap:wrap;">
                    <input type="checkbox" class="return-item-checkbox" data-index="${index}" ${max < 1 ? 'disabled' : ''} style="width:16px;height:16px;accent-color:var(--gold-500);">
                    <span style="flex:1;min-width:130px;font-size:12px;">${escapeHtml(item.name)}<br><small style="color:var(--text-muted);font-size:10px;">المتاح: ${max} من ${Number(item.quantity || 0)}</small></span>
                    <input type="number" class="return-item-qty" data-index="${index}" min="1" max="${max}" value="${max > 0 ? 1 : 0}" ${max < 1 ? 'disabled' : ''} style="width:70px;padding:6px;text-align:center;border-radius:6px;border:1px solid var(--border-color);background:var(--bg-tertiary);color:var(--text-primary);font-size:12px;">
                    <span style="font-weight:700;color:var(--gold-300);font-size:12px;">${moneyText(money(item.price) * max)} ج</span>
                </label>`;
            }).join('');
            document.getElementById('returnModal').classList.add('active');
        };
        window.closeReturnModal = () => document.getElementById('returnModal')?.classList.remove('active');
        window.confirmReturn = async function() {
            const orderId = document.getElementById('returnOrderId').value;
            const reason = document.getElementById('returnReason').value;
            const details = document.getElementById('returnDetails').value.trim();
            if (!reason) { showToast('⚠️ اختر السبب', 'error'); return; }
            const o = allOrders.find(x => x.id === orderId);
            if (!o) { showToast('❌ غير موجود', 'error'); return; }
            const selected = [];
            document.querySelectorAll('.return-item-checkbox:checked').forEach(cb => {
                const idx = Number(cb.dataset.index);
                const item = o.items[idx];
                const q = Math.floor(Number(document.querySelector(`.return-item-qty[data-index="${idx}"]`)?.value || 0));
                if (item && q > 0) selected.push({ productId: item.productId, name: item.name, quantity: q, price: money(item.price) });
            });
            if (!selected.length) { showToast('⚠️ اختر منتجاً', 'error'); return; }
            const ta = selected.reduce((s, i) => s + i.price * i.quantity, 0);
            if (!await window.proConfirm(`تسجيل مرتجع بقيمة ${moneyText(ta)} ج؟\n⚠️ لا يتم استرداد رسوم التوصيل.`)) return;
            const btn = document.querySelector('#returnModal .btn-danger');
            const restore = setButtonLoading(btn, 'جاري التسجيل...');
            showPageLoading('جاري تسجيل المرتجع...');
            try {
                await loadReturns();
                const prev = returnedQtyMap(orderId);
                const su = {}, vi = [];
                for (const item of selected) {
                    const orig = (o.items || []).find(x => String(x.productId || '') === String(item.productId || ''));
                    const alr = prev[String(item.productId || '')] || 0;
                    if (!orig || item.quantity > Number(orderQtyMap(o)[String(item.productId || '')] || 0) - alr) throw new Error(`الكمية غير كافية لـ ${item.name}`);
                    vi.push(item);
                    const p = allProducts.find(x => String(x.id) === String(item.productId));
                    if (p) su[`products/${item.productId}/quantity`] = Number(p.quantity || 0) + item.quantity;
                }
                const total = vi.reduce((x, i) => x + i.price * i.quantity, 0);
                const full = (o.items || []).every(oi => {
                    const pq = prev[String(oi.productId || '')] || 0;
                    const rn = vi.filter(i => String(i.productId) === String(oi.productId)).reduce((x, i) => x + i.quantity, 0);
                    return Number(orderQtyMap(o)[String(oi.productId || '')] || 0) <= (pq + rn);
                });
                const now = Date.now();
                // سجل دائم للكميات المسترجعة داخل الطلب نفسه.
                for (const item of vi) {
                    const pid = String(item.productId || '');
                    if (!pid) continue;
                    const prevQty = Number(o.returnedQuantities?.[pid] || prev[pid] || 0);
                    su[`orders/${o.id}/returnedQuantities/${pid}`] = prevQty + Number(item.quantity || 0);
                }
                const returnId = push(ref(database, 'returns')).key;
                su[`returns/${returnId}`] = { orderId: o.id, invoiceCode: String(o.invoiceCode || o.invoiceNumber || o.id || '').slice(-8), customerName: o.recipientName || '', phone: o.phone || '', items: vi, total, returnedProductsTotal: total, deliveryRefund: 0, refundTotal: total, customerRefund: total, cashboxImpact: -total, financialType: 'customer_refund', reason: reason + (details ? ` - ${details}` : ''), originalStatus: o.status || '', returnedAt: now, isFullReturn: full, status: 'completed' };
                if (full) { su[`orders/${o.id}/status`] = 'returned'; su[`orders/${o.id}/returnedAt`] = now; }
                await update(ref(database), su);
                await loadReturns();
                await recordReturnFinancialImpact(returnId, total, now, o.id || '');
                await updateMonthlySales();
                window.closeReturnModal();
                await refreshReturns();
                showToast(`✅ تم التسجيل ورد ${moneyText(total)} ج`);
            } catch (e) { console.error(e); showToast('❌ فشل: ' + (e.message || ''), 'error'); }
            finally { restore?.(); hidePageLoading(); }
        };
        window.deleteReturn = async function(returnId) {
            if (!await window.proConfirm('حذف هذا المرتجع؟\n⚠️ سيتم حذف السجل فقط (المخزون والمبيعات محفوظة).')) return;
            try {
                await remove(ref(database, `returns/${returnId}`));
                showToast('🗑️ تم حذف المرتجع');
                await loadReturns();
                window.renderReturnsContent();
            } catch (e) { showToast('❌ فشل الحذف', 'error'); }
        };
        window.recordReturn = window.openReturnModal;

        // ============================================================
        // ===== Tab Switching =====
        // ============================================================

        // ============================================================
        // ===== التجار (Marketplace) =====
        // ============================================================
        let vxVendors = {}, vxInvites = {}, vxParts = {}, vxPayouts = {}, vxListening = false;
        const vxFinalizing = new Set();
        const vxR2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
        const vxFmt = n => { const v = vxR2(n); return (v % 1 === 0 ? String(v) : v.toFixed(2)); };
        // ===== نسبة المتجر: القيمة المخزنة commission  (موجبة = خصم من سعر التاجر | سالبة = زيادة فوق سعر التاجر) =====
        function vxParseRate(raw) {
            let t = String(raw ?? '').trim().replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[٫،,]/g, '.').replace(/[%٪\s]/g, '').replace(/[−–—]/g, '-');
            const m = t.match(/^([+-]?)(\d+(?:\.\d+)?)$/);
            if (!m) return null;
            const v = parseFloat(m[2]);
            if (!(v >= 0 && v <= 100)) return null;
            return m[1] === '+' && v > 0 ? -v : v;
        }
        const vxIsPlus = c => (Number(c) || 0) < 0;
        const vxRateLabel = c => { c = Number(c) || 0; return c < 0 ? `+${vxFmt(-c)}%` : (c > 0 ? `-${vxFmt(c)}%` : '0%'); };
        const vxRateInput = c => { c = Number(c) || 0; return c < 0 ? `+${vxFmt(-c)}` : (c > 0 ? `-${vxFmt(c)}` : '0'); };
        const vxItems = p => Array.isArray(p?.items) ? p.items : Object.values(p?.items || {});
        const vxSub = p => vxR2(vxItems(p).reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0));
        const vxPartsOf = oid => vxParts[oid] || [];
        const vxVendorName = vid => vxVendors[vid]?.name || 'تاجر';

        const vxVendorIdsOf = o => [...new Set(vxItems({ items: o?.items }).map(i => i.vendorId).filter(Boolean))];
        // الطلب محجوز إذا فيه أي تاجر (من أصناف الطلب نفسها) لم يؤكد جاهزيته — حتى لو جزء التاجر لم يصل بعد.
        function isOrderHeld(o) {
            if (!o || o.status !== 'pending') return false;
            const ps = vxPartsOf(o.id), need = vxVendorIdsOf(o);
            if (!need.length && !ps.length) return false;
            const byV = {}; ps.forEach(p => { byV[p.vendorId] = p; });
            if (need.some(v => !byV[v] || byV[v].status !== 'ready')) return true;
            return ps.some(p => p.status !== 'ready');
        }
        function vxHeldBlock(o) {
            if (!isOrderHeld(o)) return false;
            showToast('⛔ لا يمكن قبول الطلب: التجار لم يجهّزوا منتجاتهم بعد', 'error');
            return true;
        }
        const VX_ST = { pending: ['🆕 لم يبدأ', 'wait'], preparing: ['🛠️ قيد التجهيز', 'wait'], ready: ['✅ جاهز', ''], unavailable: ['⚠️ غير متوفر', 'bad'], cancelled: ['🚫 ملغي', 'bad'], delivered: ['📦 مسلَّم', ''], returned: ['↩️ مرتجع', 'bad'] };
        function buildHeldOrdersHtml(list) {
            if (!list.length) return '';
            return `<div class="vx-held"><h4>⏳ بانتظار جاهزية التجار (${list.length}) — سيظهر الطلب في القائمة بعد أن يجهز كل التجار منتجاتهم</h4>` + list.map(o => `
                <div class="vx-ho"><div class="vx-ho-h"><span class="id">#${escapeHtml(String(o.id).slice(-8))}</span><span>${escapeHtml(o.recipientName || '')}</span><span style="color:var(--text-muted);font-weight:600">${o.createdAt ? new Date(o.createdAt).toLocaleString('ar-EG') : ''}</span>
                    <button class="btn btn-danger btn-sm" style="margin-inline-start:auto" onclick="window.openRejectModal('${o.id}')">❌ رفض الطلب</button></div>
                    ${vxPartsOf(o.id).map(p => { const [l, c] = VX_ST[p.status] || [p.status, '']; return `<div class="vx-part"><b style="color:var(--text-primary)">🏪 ${escapeHtml(vxVendorName(p.vendorId))}</b><span class="vx-pill ${c}">${l}</span><span>${vxItems(p).length} صنف — ${vxFmt(vxSub(p))} ج</span>${p.status === 'unavailable' ? `<span style="color:#fca5a5">${escapeHtml(p.unavailableNote || 'بدون سبب')}</span>` : ''}</div>`; }).join('')}
                    ${vxVendorIdsOf(o).filter(v => !vxPartsOf(o.id).some(p => p.vendorId === v)).map(v => `<div class="vx-part"><b style="color:var(--text-primary)">🏪 ${escapeHtml(vxVendorName(v))}</b><span class="vx-pill wait">⏳ لم يصل الطلب للتاجر بعد</span></div>`).join('')}
                    ${vxItems({ items: o.items }).some(i => !i.vendorId) && vxVendorIdsOf(o).length ? '<div class="vx-part">🏬 منتجات المتجر نفسه جاهزة دائماً</div>' : ''}
                </div>`).join('') + '</div>';
        }

        // مصدر واحد حي للخزنة والتحليلات: أي تغيير في analytics/الشهر الحالي يحدّث الاثنين معاً فوراً
        let vxAnalyticsLive = false;
        function setupLiveAnalytics() {
            if (vxAnalyticsLive || !database) return; vxAnalyticsLive = true;
            const now = new Date(), mk = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            onValue(ref(database, `analytics/${mk}`), snap => {
                if (analyticsSuppressed) return;
                const stat = document.getElementById('statTotalSales');
                if (!snap.exists()) { if (stat) stat.textContent = '0.00 ج'; return; }
                const d = rebuildAnalyticsSnapshot(snap.val() || {}, mk);
                saveAnalyticsLocal(d);
                if (stat) stat.textContent = moneyText(cashboxOf(d)) + ' ج';
                if (document.getElementById('panel-analytics')?.classList.contains('active')) renderAnalyticsHTML(d);
            }, e => console.warn('live analytics', e));
        }

        // ===== تحليلات التجار (تُحسب لحظياً من vendorOrders + vendorPayouts) =====
        function vxAnalyticsHtml(d) {
            try {
                const mk = d?.monthKey || '';
                const inMonth = t => { if (!t) return false; const x = new Date(Number(t)); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}` === mk; };
                const all = []; Object.values(vxParts || {}).forEach(a => a.forEach(p => all.push(p)));
                if (!all.length && !Object.keys(vxVendors || {}).length) return '';
                const per = {};
                const row = vid => (per[vid] = per[vid] || { vid, gross: 0, comm: 0, net: 0, delivered: 0, open: 0, ready: 0, cancelled: 0, prods: {}, allNet: 0, paid: 0 });
                Object.keys(vxVendors || {}).forEach(row);
                all.forEach(p => {
                    const r = row(p.vendorId);
                    if (p.status === 'delivered') {
                        r.allNet += Number(p.netAmount || 0);
                        if (inMonth(p.deliveredAt)) {
                            r.gross += vxSub(p); r.comm += Number(p.commissionAmount || 0); r.net += Number(p.netAmount || 0); r.delivered++;
                            vxItems(p).forEach(i => { const k = i.name || 'منتج'; const o = r.prods[k] || { q: 0, r: 0 }; o.q += Number(i.quantity || 0); o.r += Number(i.price || 0) * Number(i.quantity || 0); r.prods[k] = o; });
                        }
                    } else if (['pending', 'preparing'].includes(p.status)) r.open++;
                    else if (p.status === 'ready') r.ready++;
                    else if (['cancelled', 'unavailable', 'returned'].includes(p.status)) r.cancelled++;
                });
                let paidMonth = 0;
                Object.keys(vxPayouts || {}).forEach(vid => Object.values(vxPayouts[vid] || {}).forEach(x => { const a = Number(x.amount || 0); row(vid).paid += a; if (inMonth(x.createdAt)) paidMonth += a; }));
                const rows = Object.values(per);
                const T = rows.reduce((a, r) => ({ gross: a.gross + r.gross, comm: a.comm + r.comm, net: a.net + r.net, del: a.del + r.delivered, bal: a.bal + (r.allNet - r.paid) }), { gross: 0, comm: 0, net: 0, del: 0, bal: 0 });
                const sales = money(d.monthlySales || 0);
                const storeOwn = vxR2(Math.max(0, sales - T.net));
                const card = (v, l, c) => `<div class="analytics-stat"${c ? ` style="border-color:${c}"` : ''}><div class="stat-value">${vxFmt(v)} ج</div><div class="stat-label">${l}</div></div>`;
                const cnt = `<div class="analytics-stat"><div class="stat-value">${T.del}</div><div class="stat-label">أجزاء تجار مسلَّمة (الشهر)</div></div>`;
                const vrows = rows.sort((a, b) => b.gross - a.gross).map(r => {
                    const top = Object.entries(r.prods).sort((a, b) => b[1].q - a[1].q).slice(0, 3).map(([n, o]) => `${escapeHtml(n)} (${o.q})`).join('، ') || '—';
                    return `<div style="background:var(--bg-tertiary);border:1px solid var(--border-color);border-radius:var(--radius);padding:12px 14px;">
                        <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:center"><b style="color:var(--gold-300)">🏪 ${escapeHtml(vxVendorName(r.vid))}</b><span style="font-size:11px;color:var(--text-muted)">نسبة ${vxRateLabel(vxVendors[r.vid]?.commission)}${vxIsPlus(vxVendors[r.vid]?.commission) ? ' (جملة)' : ''}</span></div>
                        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:6px;margin-top:8px;font-size:12px">
                            <div>مبيعات الشهر<br><b>${vxFmt(r.gross)} ج</b></div><div>عمولة المتجر<br><b style="color:#6ee7b7">${vxFmt(r.comm)} ج</b></div>
                            <div>صافي التاجر<br><b>${vxFmt(r.net)} ج</b></div><div>رصيده المستحق<br><b style="color:var(--gold-300)">${vxFmt(r.allNet - r.paid)} ج</b></div>
                            <div>مسلَّم<br><b>${r.delivered}</b></div><div>قيد التجهيز<br><b>${r.open}</b></div><div>جاهز للشحن<br><b>${r.ready}</b></div><div>ملغي/مرتجع<br><b>${r.cancelled}</b></div>
                        </div><div style="margin-top:6px;font-size:11px;color:var(--text-muted)">الأكثر مبيعاً: ${top}</div></div>`;
                }).join('');
                return `<div style="margin-top:20px;"><h3 style="color:var(--gold-300);margin-bottom:12px;font-size:15px;">🏪 تحليلات التجار (شهر ${escapeHtml(mk)})</h3>
                    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:12px;">
                        ${card(T.gross, 'مبيعات منتجات التجار', '')}${card(T.comm, '💼 عمولات المتجر من التجار', 'var(--gold-500)')}${card(T.net, 'صافي التجار (حصتهم)', '')}
                        ${card(storeOwn, '🏬 حصة المتجر من المبيعات (منتجاته + شحن + عمولات)', 'var(--gold-500)')}${card(paidMonth, 'دفعات سُلّمت للتجار هذا الشهر', '')}${card(T.bal, 'مستحقات التجار غير المدفوعة (إجمالي)', 'var(--status-pending)')}${cnt}
                    </div>
                    <div style="display:flex;flex-direction:column;gap:8px;">${vrows || '<div class="empty-state"><span>لا توجد حركة تجار</span></div>'}</div></div>`;
            } catch (e) { console.warn('vxAnalyticsHtml', e); return ''; }
        }

        // ===== زيادة أسعار منتجات تجار الجملة (+%) تلقائياً — وتُرجَع لو التاجر بقى (-%) =====
        let vxVendorsLoaded = false; const vxMkBusy = new Set();
        async function vxSyncMarkup() {
            if (!database || !vxVendorsLoaded || !allProducts.length) return;
            const up = {};
            allProducts.forEach(p => {
                if (!p.vendorId || p.approval !== 'approved' || !vxVendors[p.vendorId]) return;
                const c = Number(vxVendors[p.vendorId].commission) || 0, rate = c < 0 ? -c : 0;
                const price = Number(p.price) || 0, fin = Number(p.finalPrice ?? p.price) || 0, mk = p.mk;
                const intact = !!mk && vxR2(price) === vxR2(mk.price) && vxR2(fin) === vxR2(mk.final);
                const base = intact ? { price: Number(mk.basePrice), final: Number(mk.baseFinal) } : { price, final: fin };
                const k = `products/${p.id}`;
                if (rate > 0) {
                    if (intact && Number(mk.rate) === rate) return;
                    const np = vxR2(base.price * (1 + rate / 100)), nf = vxR2(base.final * (1 + rate / 100));
                    up[k + '/price'] = np; up[k + '/finalPrice'] = nf;
                    up[k + '/mk'] = { rate, price: np, final: nf, basePrice: base.price, baseFinal: base.final };
                } else if (mk) {
                    if (intact) { up[k + '/price'] = base.price; up[k + '/finalPrice'] = base.final; }
                    up[k + '/mk'] = null;
                }
            });
            const keys = Object.keys(up); if (!keys.length) return;
            const sig = JSON.stringify(up); if (vxMkBusy.has(sig)) return; vxMkBusy.add(sig);
            try { await update(ref(database), up); } catch (e) { console.warn('markup sync', e); } finally { setTimeout(() => vxMkBusy.delete(sig), 4000); }
        }

        let vxLive = {}, vxArchive = {};
        // ===== إشعار: تاجر جهّز طلبه / الطلب جاهز للشحن بالكامل =====
        let vxPrevStatus = null;
        function vxNotifyReady() {
            const cur = new Map();
            Object.keys(vxLive).forEach(oid => vxLive[oid].forEach(p => cur.set(oid + '|' + p.vendorId, p.status)));
            const prev = vxPrevStatus; vxPrevStatus = cur;
            if (!prev) return;                                   // أول تحميل: لا إشعارات قديمة
            const readyNow = {};                                 // orderId -> [vendorId,...] جهّزوا الآن
            cur.forEach((st, k) => {
                if (st === 'ready' && prev.has(k) && prev.get(k) !== 'ready') { const [oid, vid] = k.split('|'); (readyNow[oid] = readyNow[oid] || []).push(vid); }
            });
            Object.keys(readyNow).forEach(oid => {
                const parts = vxLive[oid] || [], o = allOrders.find(x => x.id === oid) || {};
                const label = `#${notificationText(o.invoiceCode || o.invoiceNumber, String(oid).slice(-8))}`, who = notificationText(o.recipientName, 'العميل');
                const active = parts.filter(p => !['cancelled', 'returned'].includes(p.status));
                const allReady = active.length > 0 && active.every(p => ['ready', 'delivered'].includes(p.status));
                const hasOwn = (o.items || []).some(i => { const pr = allProducts.find(x => x.id === i.productId); return pr && !pr.vendorId; });
                const names = readyNow[oid].map(v => notificationText(vxVendors[v]?.name, 'تاجر'));
                const push = (title, body, tag) => { try { window.playNewOrderSound?.(); } catch (_) {} showToast(`${title} — ${body}`, 'success'); showLocalNotification(title, body, { type: 'order', id: oid, tag }); };
                if (allReady) {
                    const names2 = [...new Set(active.map(p => notificationText(vxVendors[p.vendorId]?.name, 'تاجر')))];
                    if (parts.length > 1) names.forEach((n, i) => push('✅ تاجر جهّز طلبه', `${n} جهّز منتجاته في الطلب ${label} (${who}) وهو قابل للشحن الآن`, `ready-${oid}-${readyNow[oid][i]}`));
                    push('📦 الطلب جاهز للشحن', `${label} (${who}) — ${names2.length > 1 ? 'جهّز جميع التجار (' + names2.join('، ') + ')' : 'جهّز التاجر ' + names2[0]} ${hasOwn ? 'منتجاتهم، وبقيت منتجات المتجر لتجهيزها ثم الشحن' : 'وأصبح الطلب جاهزاً للشحن للعميل الآن'}`, `ready-all-${oid}`);
                } else {
                    names.forEach((n, i) => push('✅ تاجر جهّز طلبه', `${n} جهّز منتجاته في الطلب ${label} (${who}) وهو قابل للشحن الآن — بانتظار باقي التجار`, `ready-${oid}-${readyNow[oid][i]}`));
                }
            });
        }
        function vxMergeParts() {
            const by = {}; Object.keys(vxLive).forEach(oid => { by[oid] = vxLive[oid].slice(); });
            Object.keys(vxArchive).forEach(vid => Object.keys(vxArchive[vid] || {}).forEach(oid => {
                if ((by[oid] || []).some(p => p.vendorId === vid)) return;
                (by[oid] = by[oid] || []).push({ ...vxArchive[vid][oid], vendorId: vid, id: oid, archived: true });
            }));
            vxParts = by;
            if (document.getElementById('panel-orders')?.classList.contains('active')) renderOrders();
            try { if (document.getElementById('panel-analytics')?.classList.contains('active') && analyticsCache) renderAnalyticsHTML(analyticsCache); } catch (_) {}
            renderVendorsPanel(); reconcileVendorParts(); vxPurgeOld(); try { renderActionCenter(); } catch (_) {}
        }
        // حذف الطلبات المكتملة من قاعدة البيانات بعد 24 ساعة (المسلَّم يُؤرشف أولاً فتبقى الحسابات سليمة)
        let vxPurging = false;
        async function vxPurgeOld() {
            if (vxPurging || !database) return;
            const up = {}; let n = 0, now = Date.now();
            Object.keys(vxLive).forEach(oid => vxLive[oid].forEach(p => {
                if (!['delivered', 'returned', 'cancelled'].includes(p.status)) return;
                const t = Number(p.deliveredAt || p.returnedAt || p.cancelledAt || p.orderStatusAt || p.createdAt) || 0;
                if (!t || now - t < 24 * 3600 * 1000) return;
                up[`vendorOrders/${p.vendorId}/${p.id}`] = null; n++;
                if (p.status === 'delivered') up[`vendorArchive/${p.vendorId}/${p.id}`] = {
                    status: 'delivered', shortId: p.shortId || '', createdAt: p.createdAt || 0, deliveredAt: p.deliveredAt || 0,
                    commissionRate: Number(p.commissionRate) || 0, commissionMode: p.commissionMode || 'minus',
                    commissionAmount: Number(p.commissionAmount) || 0, netAmount: Number(p.netAmount) || 0, grossAmount: Number(p.grossAmount) || vxSub(p),
                    items: vxItems(p).map(i => ({ name: String(i.name || '').slice(0, 120), price: Number(i.price) || 0, quantity: Number(i.quantity) || 0 })), archivedAt: now };
            }));
            if (!n) return; vxPurging = true;
            try { await update(ref(database), up); } catch (e) { console.warn('purge old vendor orders', e); } finally { setTimeout(() => { vxPurging = false; }, 60000); }
        }
        setInterval(() => { try { vxPurgeOld(); } catch (_) {} }, 10 * 60 * 1000);

        function setupVendorListeners() {
            setupLiveAnalytics();
            if (vxListening || !database) return; vxListening = true;
            onValue(ref(database, 'vendors'), s => { vxVendors = s.val() || {}; vxVendorsLoaded = true; renderVendorsPanel(); renderApprovals(); reconcileVendorParts(); vxSyncMarkup(); }, e => console.warn('vendors', e));
            onValue(ref(database, 'vendorInvites'), s => { vxInvites = s.val() || {}; renderVendorsPanel(); }, e => console.warn('invites', e));
            onValue(ref(database, 'vendorPayouts'), s => { vxPayouts = s.val() || {}; renderVendorsPanel(); try { if (document.getElementById('panel-analytics')?.classList.contains('active') && analyticsCache) renderAnalyticsHTML(analyticsCache); } catch (_) {} }, e => console.warn('payouts', e));
            onValue(ref(database, 'vendorOrders'), s => {
                const by = {}, d = s.val() || {};
                Object.keys(d).forEach(vid => Object.keys(d[vid] || {}).forEach(oid => { (by[oid] = by[oid] || []).push({ ...d[vid][oid], vendorId: vid, id: oid }); }));
                vxLive = by; vxMergeParts();
                try { vxNotifyReady(); } catch (e) { console.warn('ready notify', e); }
            }, e => console.warn('vendorOrders', e));
            // طلبات مسلَّمة حذفها التاجر من قائمته: تبقى هنا لحساب الرصيد والعمولة والتحليلات
            onValue(ref(database, 'vendorArchive'), s => { vxArchive = s.val() || {}; vxMergeParts(); }, e => console.warn('vendorArchive', e));
        }

        // مطابقة حالة الطلب الرئيسي مع أجزاء التجار (تسليم ← عمولة | رفض ← إلغاء | مرتجع)
        async function reconcileVendorParts() {
            if (!database || !allOrders?.length || !Object.keys(vxVendors).length) return;
            for (const o of allOrders) {
                const ps = vxPartsOf(o.id); if (!ps.length) continue;
                for (const p of ps) {
                    if (p.archived) continue;
                    const key = o.id + '|' + p.vendorId + '|' + o.status;
                    const path = `vendorOrders/${p.vendorId}/${o.id}`;
                    // مرآة حالة الطلب الرئيسي (مقبول/توصيل/...) داخل جزء التاجر ليراها في صفحته
                    const osKey = 'os|' + key;
                    if (o.status && p.orderStatus !== o.status && !vxFinalizing.has(osKey)) {
                        vxFinalizing.add(osKey);
                        try { await update(ref(database, path), { orderStatus: o.status, orderStatusAt: Date.now() }); } catch (e) { vxFinalizing.delete(osKey); console.warn('mirror status', e); }
                    }
                    if (vxFinalizing.has(key)) continue;
                    try {
                        if (o.status === 'delivered' && p.status !== 'delivered' && !['cancelled', 'returned'].includes(p.status)) {
                            vxFinalizing.add(key);
                            const cv = Number(vxVendors[p.vendorId]?.commission) || 0, rate = Math.abs(cv), gross = vxSub(p);
                            // زيادة (+): السعر عند العميل = سعر التاجر × (1+نسبة) ← التاجر ياخد سعره الأصلي والباقي عمولة
                            // خصم (-): السعر يشمل النسبة ← العمولة = السعر × النسبة
                            const commission = cv < 0 ? vxR2(gross - gross / (1 + rate / 100)) : vxR2(gross * rate / 100);
                            await update(ref(database, path), { status: 'delivered', deliveredAt: o.deliveredAt || Date.now(), commissionRate: rate, commissionMode: cv < 0 ? 'plus' : 'minus', commissionAmount: commission, netAmount: vxR2(gross - commission), grossAmount: gross });
                        } else if (o.status === 'rejected' && !['cancelled', 'delivered'].includes(p.status)) {
                            vxFinalizing.add(key);
                            await update(ref(database, path), { status: 'cancelled', cancelledAt: Date.now() });
                        } else if (o.status === 'returned' && p.status !== 'returned') {
                            vxFinalizing.add(key);
                            await update(ref(database, path), { status: 'returned', returnedAt: Date.now(), netAmount: 0, commissionAmount: 0 });
                        }
                    } catch (e) { vxFinalizing.delete(key); console.warn('vendor part sync', e); }
                }
            }
        }

        // ---- نافذة إدخال صغيرة ----
        function vxAsk(title, fields) {
            return new Promise(res => {
                const ov = document.getElementById('vxAskOv');
                document.getElementById('vxAskTitle').textContent = title;
                document.getElementById('vxAskFields').innerHTML = fields.map((f, i) => f.type === 'textarea'
                    ? `<textarea class="form-input" id="vxF${i}" placeholder="${escapeHtml(f.ph || '')}" style="min-height:80px">${escapeHtml(f.value || '')}</textarea>`
                    : `<input class="form-input" id="vxF${i}" type="${f.type || 'text'}" placeholder="${escapeHtml(f.ph || '')}" value="${escapeHtml(f.value ?? '')}" ${f.step ? `step="${f.step}"` : ''} ${f.min != null ? `min="${f.min}"` : ''}>`).join('');
                ov.classList.add('show');
                const done = v => { ov.classList.remove('show'); document.getElementById('vxAskYes').onclick = document.getElementById('vxAskNo').onclick = null; res(v); };
                document.getElementById('vxAskYes').onclick = () => done(fields.map((_, i) => document.getElementById('vxF' + i).value));
                document.getElementById('vxAskNo').onclick = () => done(null);
                setTimeout(() => document.getElementById('vxF0')?.focus(), 50);
            });
        }

        // ---- الدعوات ----
        function vxBaseUrl() {
            let b = ''; try { b = localStorage.getItem('vx_base_url') || ''; } catch (_) {}
            return b || (location.origin + location.pathname.replace(/[^/]*$/, '') + 'vendor.html');
        }
        window.vxCreateInvite = async function() {
            const note = document.getElementById('vxInvNote').value.trim();
            const rate = vxParseRate(document.getElementById('vxInvRate').value);
            const base = document.getElementById('vxInvBase').value.trim() || vxBaseUrl();
            if (rate === null) { showToast('⚠️ اكتب النسبة مثل +15 أو -15 (من 0 إلى 100)', 'error'); return; }
            try { localStorage.setItem('vx_base_url', base); } catch (_) {}
            const bytes = new Uint8Array(16); crypto.getRandomValues(bytes);
            const token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
            try {
                await set(ref(database, 'vendorInvites/' + token), { note, commission: rate, createdAt: Date.now() });
                document.getElementById('vxInvNote').value = '';
                const link = base + (base.includes('?') ? '&' : '?') + 'invite=' + token;
                try { await navigator.clipboard.writeText(link); showToast('✅ تم إنشاء الرابط ونسخه'); } catch (_) { showToast('✅ تم إنشاء الرابط'); }
            } catch (e) { console.error(e); showToast('❌ تعذر إنشاء الدعوة (راجع قواعد Firebase)', 'error'); }
        };
        window.vxCopyInvite = async function(token) {
            const base = document.getElementById('vxInvBase').value.trim() || vxBaseUrl();
            const link = base + (base.includes('?') ? '&' : '?') + 'invite=' + token;
            try { await navigator.clipboard.writeText(link); showToast('✅ تم نسخ الرابط'); } catch (_) { prompt('انسخ الرابط:', link); }
        };
        window.vxShareInvite = function(token) {
            const base = document.getElementById('vxInvBase').value.trim() || vxBaseUrl();
            const link = base + (base.includes('?') ? '&' : '?') + 'invite=' + token;
            window.open('https://wa.me/?text=' + encodeURIComponent('أهلاً بك! هذا رابط تسجيلك كتاجر في متجرنا:\n' + link), '_blank', 'noopener');
        };
        window.vxDeleteInvite = async function(token) {
            if (!await window.proConfirm('حذف رابط الدعوة؟ لن يعمل بعد الحذف.')) return;
            try { await remove(ref(database, 'vendorInvites/' + token)); showToast('تم الحذف'); } catch (e) { showToast('❌ تعذر الحذف', 'error'); }
        };

        // ---- التجار ----
        function vxAccount(vid) {
            let gross = 0, comm = 0, net = 0, active = 0, ready = 0, waiting = 0;
            Object.values(vxParts).forEach(ps => ps.forEach(p => {
                if (p.vendorId !== vid) return;
                if (p.status === 'delivered') { gross += vxSub(p); comm += Number(p.commissionAmount || 0); net += Number(p.netAmount || 0); }
                else if (p.status === 'ready') ready++; else if (['pending', 'preparing'].includes(p.status)) waiting++;
            }));
            const paid = Object.values(vxPayouts[vid] || {}).reduce((s, p) => s + Number(p.amount || 0), 0);
            return { gross: vxR2(gross), comm: vxR2(comm), net: vxR2(net), paid: vxR2(paid), bal: vxR2(net - paid), ready, waiting };
        }
        function renderVendorsPanel() {
            const baseEl = document.getElementById('vxInvBase');
            if (baseEl && !baseEl.value) baseEl.value = vxBaseUrl();
            const invBox = document.getElementById('vxInvites'), list = document.getElementById('vxList');
            if (!invBox || !list) return;
            const invs = Object.entries(vxInvites).sort((x, y) => (y[1].createdAt || 0) - (x[1].createdAt || 0));
            const open = invs.filter(([, v]) => !v.usedBy);
            invBox.innerHTML = open.length ? `<h4 class="vx-h">📨 دعوات لم تُستخدم (${open.length})</h4>` + open.map(([t, v]) => `
                <div class="vx-inv"><span>${escapeHtml(v.note || 'بدون اسم')}</span><span class="vx-pill wait">نسبة ${vxRateLabel(v.commission)}</span><span class="lnk">…${t.slice(-10)}</span>
                <button class="btn btn-outline btn-sm" onclick="window.vxCopyInvite('${t}')"><i class="fa-solid fa-copy"></i> نسخ</button>
                <button class="btn btn-whatsapp btn-sm" onclick="window.vxShareInvite('${t}')"><i class="fa-brands fa-whatsapp"></i></button>
                <button class="btn btn-danger btn-sm" onclick="window.vxDeleteInvite('${t}')"><i class="fa-solid fa-trash"></i></button></div>`).join('') : '';
            const vs = Object.entries(vxVendors).sort((x, y) => (y[1].createdAt || 0) - (x[1].createdAt || 0));
            const cnt = document.getElementById('vxCount'); if (cnt) cnt.textContent = vs.length ? `(${vs.length})` : '';
            if (!vs.length) { list.innerHTML = '<div class="empty-state"><i class="fa-solid fa-store"></i><h3>لا يوجد تجار بعد</h3><p style="font-size:12px;color:var(--text-muted);margin-top:8px">أنشئ رابط دعوة وأرسله للتاجر ليسجل حسابه.</p></div>'; return; }
            list.innerHTML = vs.map(([vid, v]) => {
                const mine = (allProducts || []).filter(p => p.vendorId === vid);
                const pend = mine.filter(p => (p.approval || 'pending') === 'pending').length, appr = mine.filter(p => p.approval === 'approved').length;
                const ac = vxAccount(vid), susp = v.status === 'suspended';
                const oc = { total: 0, rejected: 0, returned: 0 };
                Object.values(vxParts || {}).forEach(a => a.forEach(pt => { if (pt.vendorId !== vid) return; oc.total++; if (pt.status === 'returned') oc.returned++; else if (['cancelled', 'unavailable'].includes(pt.status)) oc.rejected++; }));
                return `<div class="vx-card ${susp ? 'susp' : ''}">
                    <div class="vx-top"><span class="vx-name">🏪 ${escapeHtml(v.name || '—')}</span><span class="vx-pill ${susp ? 'bad' : ''}">${susp ? 'موقوف' : 'نشط'}</span>
                        <span class="vx-sub">@${escapeHtml(v.username || '')} — ${v.phone ? `<a href="tel:${escapeHtml(v.phone)}" style="color:inherit">${escapeHtml(v.phone)}</a>` : ''}</span></div>
                    <div class="vx-stats">
                        <div class="vx-stat key"><small>الرصيد المستحق له</small><b>${vxFmt(ac.bal)} ج</b></div>
                        <div class="vx-stat"><small>مبيعات مسلَّمة</small><b>${vxFmt(ac.gross)} ج</b></div>
                        <div class="vx-stat"><small>عمولتك</small><b>${vxFmt(ac.comm)} ج</b></div>
                        <div class="vx-stat"><small>تم دفعه له</small><b>${vxFmt(ac.paid)} ج</b></div>
                        <div class="vx-stat"><small>المنتجات</small><b>${mine.length} <span style="font-size:11px;color:var(--text-muted)">(${appr} معتمد / ${pend} معلق)</span></b></div>
                        <div class="vx-stat"><small>الطلبات</small><b>${oc.total} <span style="font-size:11px;color:var(--text-muted)">(${ac.waiting} قيد التجهيز / ${ac.ready} جاهز)</span></b></div>
                        <div class="vx-stat"><small>المرفوضة</small><b style="color:#fca5a5">${oc.rejected}</b></div>
                        <div class="vx-stat"><small>المرتجعة</small><b style="color:#c4b5fd">${oc.returned}</b></div>
                    </div>
                    <div class="vx-act">
                        <span style="font-size:12px;font-weight:800;color:var(--text-secondary)">النسبة % (+ / -)</span>
                        <input class="form-input" type="text" dir="ltr" style="max-width:90px" placeholder="+15 / -15" id="vxRate-${vid}" value="${vxRateInput(v.commission)}">
                        <button class="btn btn-outline btn-sm" onclick="window.vxSaveRate('${vid}')">حفظ</button>
                        <button class="btn btn-gold btn-sm" onclick="window.vxPayout('${vid}')"><i class="fa-solid fa-money-bill-transfer"></i> تسجيل دفعة</button>
                        <button class="btn btn-sm ${susp ? 'btn-gold' : 'btn-danger'}" onclick="window.vxToggle('${vid}')">${susp ? '▶️ تفعيل' : '⏸️ إيقاف'}</button>
                        <button class="btn btn-danger btn-sm" onclick="window.vxDeleteVendor('${vid}')"><i class="fa-solid fa-trash"></i> حذف التاجر</button>
                    </div></div>`;
            }).join('');
        }
        window.vxSaveRate = async function(vid) {
            const r = vxParseRate(document.getElementById('vxRate-' + vid)?.value);
            if (r === null) { showToast('⚠️ اكتب النسبة مثل +15 أو -15 (من 0 إلى 100)', 'error'); return; }
            try { await update(ref(database, 'vendors/' + vid), { commission: r }); showToast(r < 0 ? '✅ تم الحفظ — أسعار منتجات التاجر ستُزاد تلقائياً' : '✅ تم حفظ النسبة (تسري على الطلبات القادمة)'); } catch (e) { showToast('❌ تعذر الحفظ', 'error'); }
        };
        window.vxPayout = async function(vid) {
            const ac = vxAccount(vid);
            const v = await vxAsk(`تسجيل دفعة لـ ${vxVendorName(vid)} (المستحق ${vxFmt(ac.bal)} ج)`, [{ type: 'number', ph: 'المبلغ (ج)', value: ac.bal > 0 ? ac.bal : '', step: '0.01', min: 0 }, { type: 'text', ph: 'ملاحظة (مثال: تحويل فودافون كاش)' }]);
            if (!v) return;
            const amount = parseFloat(v[0]);
            if (!(amount > 0)) { showToast('⚠️ اكتب مبلغاً صحيحاً', 'error'); return; }
            try { await set(push(ref(database, 'vendorPayouts/' + vid)), { amount: vxR2(amount), note: (v[1] || '').trim().slice(0, 120), createdAt: Date.now() }); showToast('✅ تم تسجيل الدفعة'); } catch (e) { showToast('❌ تعذر الحفظ', 'error'); }
        };
        function vxPrintStatement(vid) {
            const v = vxVendors[vid] || {}, ac = vxAccount(vid), E = escapeHtml;
            const del = []; Object.values(vxParts).forEach(ps => ps.forEach(p => { if (p.vendorId === vid && p.status === 'delivered') del.push(p); }));
            del.sort((a, b) => (b.deliveredAt || 0) - (a.deliveredAt || 0));
            const pays = Object.values(vxPayouts[vid] || {}).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            const d = t => t ? new Date(t).toLocaleString('ar-EG', { dateStyle: 'medium', timeStyle: 'short' }) : '';
            const w = window.open('', '_blank'); if (!w) { showToast('اسمح بالنوافذ المنبثقة للطباعة', 'error'); return false; }
            const tr = del.map(p => `<tr><td>#${E(p.shortId || String(p.id).slice(-8))}</td><td>${d(p.deliveredAt)}</td><td>${vxFmt(vxSub(p))}</td><td>${vxFmt(p.commissionAmount || 0)}</td><td>${vxFmt(p.netAmount || 0)}</td></tr>`).join('');
            const pr = pays.map(p => `<tr><td>${d(p.createdAt)}</td><td>${E(p.note || '')}</td><td>${vxFmt(p.amount)} ج</td></tr>`).join('');
            w.document.write(`<html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>كشف حساب ${E(v.name || '')}</title><style>body{font-family:Tahoma,Arial,sans-serif;padding:24px;color:#111}table{width:100%;border-collapse:collapse;margin:10px 0}td,th{border:1px solid #bbb;padding:6px 8px;font-size:13px;text-align:right}th{background:#f1f1f1}.s{display:flex;gap:10px;flex-wrap:wrap}.s div{border:1px solid #bbb;border-radius:8px;padding:8px 14px;font-size:13px}</style></head><body>
                <h2>كشف حساب التاجر: ${E(v.name || '')} ${v.username ? '(@' + E(v.username) + ')' : ''}</h2><p>تاريخ الكشف: ${d(Date.now())} — نسبة المتجر: ${vxRateLabel(v.commission)}</p>
                <div class="s"><div>المبيعات: <b>${vxFmt(ac.gross)} ج</b></div><div>عمولة المتجر: <b>${vxFmt(ac.comm)} ج</b></div><div>صافي التاجر: <b>${vxFmt(ac.net)} ج</b></div><div>المدفوع: <b>${vxFmt(ac.paid)} ج</b></div><div>المتبقي: <b>${vxFmt(ac.bal)} ج</b></div></div>
                <h3>الطلبات المسلَّمة (${del.length})</h3><table><tr><th>الطلب</th><th>التاريخ</th><th>المبيعات</th><th>العمولة</th><th>الصافي</th></tr>${tr || '<tr><td colspan="5">لا توجد طلبات</td></tr>'}</table>
                <h3>الدفعات (${pays.length})</h3><table><tr><th>التاريخ</th><th>ملاحظة</th><th>المبلغ</th></tr>${pr || '<tr><td colspan="3">لا توجد دفعات</td></tr>'}</table>
                <script>onload=()=>setTimeout(()=>print(),300)<\/script></body></html>`);
            w.document.close(); return true;
        }
        window.vxDeleteVendor = async function(vid) {
            const v = vxVendors[vid]; if (!v) return;
            const mine = (allProducts || []).filter(p => p.vendorId === vid);
            const ac = vxAccount(vid);
            const debt = ac.bal > 0 ? `\n⚠️ للتاجر رصيد مستحق ${vxFmt(ac.bal)} ج لم يُدفع بعد!` : '';
            if (!await window.proConfirm(`⚠️ حذف التاجر "${v.name}" وكل بياناته نهائياً؟\n\nسيتم حذف: حسابه، ${mine.length} منتج، كل طلباته وأرشيفه، دفعاته، سجل تصفيره، ورابط دعوته.\nلا يمكن التراجع.${debt}`)) return;
            if (await window.proConfirm('🖨️ هل تريد طباعة كشف حساب التاجر قبل الحذف؟ (اختياري)', { type: 'warning', title: 'كشف الحساب', okText: 'نعم، اطبع الكشف', cancelText: 'لا، احذف بدون طباعة' })) vxPrintStatement(vid);
            try {
                const up = {};
                ['vendors', 'vendorOrders', 'vendorArchive', 'vendorPayouts', 'vendorReset'].forEach(n => { up[`${n}/${vid}`] = null; });
                mine.forEach(p => { up[`products/${p.id}`] = null; });
                Object.keys(vxInvites || {}).forEach(t => { if (vxInvites[t]?.usedBy === vid) up[`vendorInvites/${t}`] = null; });
                await update(ref(database), up);
                showToast('🗑️ تم حذف التاجر وكل بياناته');
            } catch (e) { console.error(e); showToast('❌ تعذر حذف التاجر', 'error'); }
        };
        window.vxToggle = async function(vid) {
            const v = vxVendors[vid]; if (!v) return; const susp = v.status !== 'suspended';
            if (!await window.proConfirm(susp ? `إيقاف "${v.name}"؟ ستختفي منتجاته من المتجر ولن يستطيع الدخول.` : `إعادة تفعيل "${v.name}"؟`)) return;
            try {
                const up = { [`vendors/${vid}/status`]: susp ? 'suspended' : 'active' };
                (allProducts || []).filter(p => p.vendorId === vid).forEach(p => { up[`products/${p.id}/vendorSuspended`] = susp ? true : null; });
                await update(ref(database), up); showToast(susp ? 'تم إيقاف التاجر' : 'تم تفعيل التاجر');
            } catch (e) { console.error(e); showToast('❌ تعذر التنفيذ', 'error'); }
        };

        // ---- موافقات المنتجات ----
        function renderApprovals() {
            const box = document.getElementById('vxApprovals'); if (!box) return;
            const vp = (allProducts || []).filter(p => p.vendorId && p.approval !== 'approved');
            const pend = vp.filter(p => (p.approval || 'pending') === 'pending'), rej = vp.filter(p => p.approval === 'rejected');
            const bd = document.getElementById('vxApprBadge'); if (bd) { bd.textContent = pend.length; bd.classList.toggle('hidden', !pend.length); }
            if (!document.getElementById('panel-approvals')?.classList.contains('active')) return;
            if (!vp.length) { box.innerHTML = '<div class="empty-state"><i class="fa-solid fa-circle-check"></i><h3>لا توجد منتجات بانتظار المراجعة</h3></div>'; return; }
            const card = (p, rejected) => {
                const bp = Number(p.price || 0), fp = Number(p.finalPrice ?? bp);
                return `<div class="vx-ap"><img src="${escapeHtml(p.image || '')}" alt="" loading="lazy">
                    <div><h5>${escapeHtml(p.name || '—')}</h5>
                    <div class="meta"><span class="vx-pill">🏪 ${escapeHtml(p.vendorName || vxVendorName(p.vendorId))}</span><span class="vx-pill wait">${escapeHtml(p.category || '')}</span><span class="vx-pill">${vxFmt(fp)} ج${fp < bp ? ` (بدل ${vxFmt(bp)})` : ''}</span><span class="vx-pill">الكمية ${Number(p.quantity) || 0}</span>${p.needsDetails ? '<span class="vx-pill wait">يطلب تفاصيل</span>' : ''}</div>
                    <p>${escapeHtml(p.description || '')}</p>
                    ${rejected ? `<p style="color:#fca5a5">سبب الرفض: ${escapeHtml(p.approvalNote || '—')}</p>` : ''}
                    <div class="vx-act" style="margin-top:8px"><button class="btn btn-gold btn-sm" onclick="window.vxApprove('${p.id}')">✅ اعتماد</button>
                    ${rejected ? '' : `<button class="btn btn-danger btn-sm" onclick="window.vxReject('${p.id}')">❌ رفض</button>`}
                    <button class="btn btn-outline btn-sm" onclick="window.openEditModal('${p.id}')"><i class="fa-solid fa-pen"></i> تعديل</button></div></div></div>`;
            };
            box.innerHTML = (pend.length ? `<h4 class="vx-h">⏳ بانتظار الموافقة (${pend.length})</h4>` + pend.map(p => card(p, false)).join('') : '')
                + (rej.length ? `<h4 class="vx-h">❌ مرفوضة (${rej.length})</h4>` + rej.map(p => card(p, true)).join('') : '');
        }
        window.vxApprove = async function(pid) {
            try { await update(ref(database, 'products/' + pid), { approval: 'approved', approvalNote: '', approvedAt: Date.now() }); showToast('✅ تم اعتماد المنتج وظهر في المتجر'); } catch (e) { showToast('❌ تعذر الاعتماد', 'error'); }
        };
        window.vxReject = async function(pid) {
            const v = await vxAsk('سبب رفض المنتج (سيراه التاجر)', [{ type: 'textarea', ph: 'مثال: الصورة غير واضحة / الوصف ناقص' }]);
            if (!v) return;
            try { await update(ref(database, 'products/' + pid), { approval: 'rejected', approvalNote: (v[0] || '').trim().slice(0, 200) }); showToast('تم رفض المنتج'); } catch (e) { showToast('❌ تعذر الرفض', 'error'); }
        };

        // ============================================================
        // ===== فاتورة بيع مباشر (POS) =====
        // تعيد استخدام buildInvoiceHtml نفسها (نفس إعدادات الفاتورة والباركود والضريبة)
        // ============================================================
        const POS_HISTORY_KEY = 'pro_pos_history_v1';
        const POS_DEDUCT_KEY = 'pro_pos_deduct_v1';
        let posItems = [], posBusy = false, posReady = false;
        const posEl = id => document.getElementById(id);
        const posNorm = s => String(s || '').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').trim();
        const posNum = v => { const n = Number(String(v ?? '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace('٫', '.').replace(',', '.')); return Number.isFinite(n) ? n : 0; };
        const posPrice = p => money(Number(p.finalPrice ?? p.price) || 0);
        const posSellable = p => !p.approval || p.approval === 'approved';
        const posProduct = id => allProducts.find(p => p.id === id);
        const posStock = it => { const p = it.productId ? posProduct(it.productId) : null; return p ? Math.max(0, Math.floor(Number(p.quantity) || 0)) : 0; };
        const posDeductOn = () => !!posEl('posDeduct')?.checked;
        function posCap(it) { return (it.productId && posDeductOn()) ? posStock(it) : Infinity; }

        function posStorageGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } }
        function posStorageSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }

        function posInit() {
            if (!posReady) {
                posReady = true;
                posEl('posDeduct').checked = !!posStorageGet(POS_DEDUCT_KEY, false);
                posEl('posDeduct').addEventListener('change', () => { posStorageSet(POS_DEDUCT_KEY, posDeductOn()); posSaveDeductOnly(); posItems.forEach(it => { const c = posCap(it); if (it.qty > c) it.qty = Math.max(1, c); }); posRenderItems(); });
                posEl('posSearch').addEventListener('input', posSearchRender);
                posEl('posSearchClear').addEventListener('click', () => { posEl('posSearch').value = ''; posSearchRender(); posEl('posSearch').focus(); });
                ['posResults', 'posItems'].forEach(id => posEl(id).addEventListener('error', e => { if (e.target && e.target.tagName === 'IMG') e.target.remove(); }, true));
                posEl('posSearch').addEventListener('keydown', e => {
                    if (e.key !== 'Enter') return; e.preventDefault();
                    const q = posNorm(posEl('posSearch').value); if (!q) return;
                    const exact = allProducts.filter(p => posSellable(p) && posNorm(p.barcode) === q);
                    const pick = exact.length === 1 ? exact[0] : null;
                    if (pick) { posAddProduct(pick.id); posEl('posSearch').value = ''; posSearchRender(); }
                    else { const first = posEl('posResults').querySelector('.pos-res:not([disabled])'); if (first) first.click(); }
                });
                posEl('posResults').addEventListener('click', e => { const b = e.target.closest('[data-pid]'); if (b && !b.disabled) posAddProduct(b.dataset.pid); });
                posEl('posAddCustom').addEventListener('click', posAddCustom);
                posEl('posItems').addEventListener('click', e => {
                    const b = e.target.closest('[data-act]'); if (!b) return;
                    const it = posItems.find(x => x.key === b.dataset.k); if (!it) return;
                    if (b.dataset.act === 'rm') posItems = posItems.filter(x => x !== it);
                    else if (b.dataset.act === 'inc') { if (it.qty + 1 > posCap(it)) { showToast('⚠️ الكمية المتاحة في المخزون ' + posStock(it), 'warning'); return; } it.qty += 1; }
                    else if (b.dataset.act === 'dec') it.qty = Math.max(1, it.qty - 1);
                    posRenderItems();
                });
                posEl('posItems').addEventListener('input', e => {
                    const inp = e.target.closest('[data-f]'); if (!inp) return;
                    const it = posItems.find(x => x.key === inp.dataset.k); if (!it) return;
                    if (inp.dataset.f === 'price') it.price = Math.max(0, posNum(inp.value));
                    else it.qty = Math.max(1, Math.floor(posNum(inp.value)) || 1);
                    const line = posEl('posItems').querySelector('[data-line="' + it.key + '"]'); if (line) line.textContent = moneyText(it.price * it.qty) + ' ج';
                    posRenderTotals();
                });
                posEl('posItems').addEventListener('change', e => {
                    const inp = e.target.closest('[data-f="qty"]'); if (!inp) return;
                    const it = posItems.find(x => x.key === inp.dataset.k); if (!it) return;
                    const c = posCap(it); if (it.qty > c) { it.qty = Math.max(1, c); showToast('⚠️ الكمية المتاحة في المخزون ' + posStock(it), 'warning'); }
                    posRenderItems();
                });
                ['posShip', 'posDiscount', 'posDiscType'].forEach(id => posEl(id).addEventListener('input', () => { posMarkChips(); posRenderTotals(); }));
                posEl('posShipChips').addEventListener('click', e => { const b = e.target.closest('[data-ship]'); if (!b) return; posEl('posShip').value = b.dataset.ship; posMarkChips(); posRenderTotals(); });
                posEl('posResetBtn').addEventListener('click', async () => { if (posItems.length && !await window.proConfirm('مسح الفاتورة الحالية والبدء من جديد؟', { title: 'فاتورة جديدة', okText: 'نعم' })) return; posReset(); });
                posEl('posIssueBtn').addEventListener('click', () => posIssue(false));
                posEl('posSaveDefaults').addEventListener('click', posSaveSettings);
                posEl('posPreviewBtn').addEventListener('click', () => posIssue(true));
                posEl('posHistory').addEventListener('click', async e => {
                    const b = e.target.closest('[data-hact]'); if (!b) return;
                    const list = posStorageGet(POS_HISTORY_KEY, []); const rec = list.find(r => r.id === b.dataset.hid); if (!rec) return;
                    if (b.dataset.hact === 'print') posShowInvoice(rec.order);
                    else if (b.dataset.hact === 'sync') {
                        b.disabled = true;
                        const r = await posPersist(rec.order);
                        rec.dbOk = r.db; rec.salesOk = r.sales; posStorageSet(POS_HISTORY_KEY, list); posRenderHistory();
                        showToast(r.db && r.sales ? '✅ اتسجلت الفاتورة في الخزنة والتحليلات' : '⚠️ لسه فيه جزء مش اتسجل — جرّب تاني', r.db && r.sales ? 'success' : 'warning');
                    }
                    else if (await window.proConfirm('حذف هذه الفاتورة من السجل المحلي؟ (لن يتأثر المخزون)', { type: 'danger', title: 'حذف من السجل', okText: 'احذف' })) { posStorageSet(POS_HISTORY_KEY, list.filter(r => r.id !== rec.id)); posRenderHistory(); }
                });
                posEl('posClearHistory').addEventListener('click', async () => { if (await window.proConfirm('مسح سجل الفواتير المحفوظ على هذا الجهاز؟ (لن يتأثر المخزون)', { type: 'danger', title: 'مسح السجل', okText: 'امسح' })) { posStorageSet(POS_HISTORY_KEY, []); posRenderHistory(); } });
            }
            try { if (typeof loadInvoiceSettings === 'function') loadInvoiceSettings(); } catch (_) {}
            posLoadSettings();
            posSearchRender(); posRenderItems(); posRenderHistory(); posMarkChips();
        }

        function posThumb(p, big) {
            const src = p && (p.image || (Array.isArray(p.images) && p.images[0]) || '');
            return `<span class="pos-thumb">${p ? '📦' : '✍️'}${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy">` : ''}</span>`;
        }

        function posSearchRender() {
            const box = posEl('posResults'); const raw = posEl('posSearch').value; const q = posNorm(raw);
            const clr = posEl('posSearchClear'); if (clr) clr.hidden = !raw;
            const keep = box.scrollTop;
            if (!q) { box.innerHTML = '<div class="pos-hint"><i class="fa-solid fa-barcode"></i><span>اكتب اسم المنتج، أو امسح الباركود ثم اضغط Enter</span></div>'; return; }
            const words = q.split(/\s+/).filter(Boolean);
            const found = allProducts.filter(p => posSellable(p) && (() => { const hay = posNorm([p.name, p.barcode, p.category].join(' ')); return words.every(w => hay.includes(w)); })()).slice(0, 15);
            if (!found.length) { box.innerHTML = '<div class="pos-hint"><i class="fa-regular fa-face-frown"></i><span>مفيش نتائج. ضيف المنتج يدويًا من الأسفل.</span></div>'; return; }
            const inv = {}; posItems.forEach(i => { if (i.productId) inv[i.productId] = i.qty; });
            box.innerHTML = found.map(p => {
                const st = Math.max(0, Math.floor(Number(p.quantity) || 0));
                const stock = st <= 0 ? '<span class="pos-pill out">نفد</span>' : `<span class="pos-pill${st <= 3 ? ' low' : ''}">متوفر ${st}</span>`;
                const inB = inv[p.id] ? `<span class="pos-pill in">في الفاتورة ×${inv[p.id]}</span>` : '';
                return `<button type="button" class="pos-res" data-pid="${escapeHtml(p.id)}" ${st <= 0 && posDeductOn() ? 'disabled' : ''}>${posThumb(p)}<span><span class="n">${escapeHtml(p.name || '---')}</span><span class="sub">${stock}${inB}</span></span><span class="p">${moneyText(posPrice(p))} ج</span></button>`;
            }).join('');
            box.scrollTop = keep;
        }

        function posAddProduct(id) {
            const p = posProduct(id); if (!p) { showToast('❌ المنتج غير موجود', 'error'); return; }
            const ex = posItems.find(i => i.productId === id);
            if (ex) { if (ex.qty + 1 > posCap(ex)) { showToast('⚠️ الكمية المتاحة في المخزون ' + posStock(ex), 'warning'); return; } ex.qty += 1; }
            else { if (posDeductOn() && (Number(p.quantity) || 0) <= 0) { showToast('⚠️ المنتج نفد من المخزون', 'warning'); return; } posItems.push({ key: 'p' + id, productId: id, name: String(p.name || 'منتج'), price: posPrice(p), qty: 1 }); }
            posRenderItems();
        }

        function posAddCustom() {
            const name = posEl('posCustomName').value.trim(); const price = posNum(posEl('posCustomPrice').value); const qty = Math.floor(posNum(posEl('posCustomQty').value)) || 1;
            if (!name) { showToast('⚠️ اكتب اسم المنتج', 'warning'); posEl('posCustomName').focus(); return; }
            if (!(price >= 0) || posEl('posCustomPrice').value === '') { showToast('⚠️ اكتب السعر', 'warning'); posEl('posCustomPrice').focus(); return; }
            posItems.push({ key: 'c' + Date.now() + Math.floor(Math.random() * 1000), productId: null, name: name.slice(0, 120), price: money(price), qty: Math.max(1, qty) });
            posEl('posCustomName').value = ''; posEl('posCustomPrice').value = ''; posEl('posCustomQty').value = '1';
            posRenderItems();
        }

        function posRenderItems() {
            const box = posEl('posItems'); const k = escapeHtml;
            const cnt = posEl('posCount'); if (cnt) { cnt.textContent = posItems.length; cnt.classList.toggle('has', posItems.length > 0); }
            if (!posItems.length) box.innerHTML = '<div class="pos-empty">لسه مفيش منتجات في الفاتورة.<br>ابحث عن منتج أو أضفه يدويًا.</div>';
            else box.innerHTML = posItems.map(it => `<div class="pos-item"><div class="pos-item-head">${posThumb(it.productId ? posProduct(it.productId) : null)}<div class="pos-item-name">${k(it.name)}${it.productId ? '' : ' <small>(يدوي)</small>'}</div><button type="button" class="pos-rm" data-act="rm" data-k="${k(it.key)}" aria-label="حذف البند"><i class="fa-solid fa-trash-can"></i></button></div><div class="pos-item-row"><label class="pos-mini"><span>السعر</span><input type="number" data-f="price" data-k="${k(it.key)}" value="${it.price}" min="0" step="0.01" inputmode="decimal"></label><div class="pos-mini"><span>الكمية</span><div class="pos-step"><button type="button" data-act="dec" data-k="${k(it.key)}" aria-label="إنقاص">−</button><input type="number" data-f="qty" data-k="${k(it.key)}" value="${it.qty}" min="1" step="1" inputmode="numeric" aria-label="الكمية"><button type="button" data-act="inc" data-k="${k(it.key)}" aria-label="زيادة">+</button></div></div><span class="pos-line" data-line="${k(it.key)}">${moneyText(it.price * it.qty)} ج</span></div></div>`).join('');
            posRenderTotals();
            posSearchRender();
        }

        function posMarkChips() { const v = posNum(posEl('posShip').value); posEl('posShipChips').querySelectorAll('[data-ship]').forEach(b => b.classList.toggle('on', Number(b.dataset.ship) === v && posEl('posShip').value !== '')); }

        function posCalc() {
            const subtotal = money(posItems.reduce((s, i) => s + i.price * i.qty, 0));
            const ship = money(Math.max(0, posNum(posEl('posShip').value)));
            const raw = Math.max(0, posNum(posEl('posDiscount').value));
            let disc = posEl('posDiscType').value === 'pct' ? subtotal * Math.min(100, raw) / 100 : raw;
            disc = money(Math.min(disc, subtotal));
            return { subtotal, ship, disc, total: money(Math.max(0, subtotal + ship - disc)) };
        }

        function posBuildOrder() {
            const c = posCalc();
            return {
                id: String(Date.now()), manualInvoice: true, createdAt: Date.now(), deliveredAt: Date.now(), status: 'delivered',
                recipientName: posEl('posCustName').value.trim().slice(0, 80), phone: posEl('posCustPhone').value.trim().slice(0, 20), address: posEl('posCustAddr').value.trim().slice(0, 160),
                paymentMethod: 'manual', paymentLabel: posEl('posPayment').value,
                items: posItems.map(i => ({ productId: i.productId || null, name: i.name, price: i.price, quantity: i.qty })),
                deliveryFee: c.ship, codFee: 0, coupon: c.disc > 0 ? { code: 'خصم', discount: c.disc } : null, total: c.total
            };
        }

        function posRenderTotals() {
            const c = posCalc(); const o = posBuildOrder(); const tax = getInvoiceTaxData(o);
            posEl('posTotals').innerHTML = `<div><span>إجمالي المنتجات</span><b>${moneyText(c.subtotal)} ج</b></div><div><span>الشحن</span><b>${moneyText(c.ship)} ج</b></div>${c.disc > 0 ? `<div><span>الخصم</span><b>-${moneyText(c.disc)} ج</b></div>` : ''}${tax.amount > 0 ? `<div><span>الضريبة (${tax.rate.toFixed(2)}%)</span><b>+${moneyText(tax.amount)} ج</b></div>` : ''}<div class="g"><span>الإجمالي النهائي</span><b>${moneyText(c.total + tax.amount)} ج</b></div>`;
        }

        function posValidate() {
            if (!posItems.length) return 'أضف منتجًا واحدًا على الأقل';
            for (const it of posItems) {
                if (!it.name.trim()) return 'يوجد بند بدون اسم';
                if (!(it.price >= 0) || !Number.isFinite(it.price)) return 'سعر غير صحيح في: ' + it.name;
                if (!Number.isInteger(it.qty) || it.qty < 1) return 'كمية غير صحيحة في: ' + it.name;
                if (it.qty > posCap(it)) return 'الكمية المطلوبة من "' + it.name + '" أكبر من المتاح (' + posStock(it) + ')';
            }
            if (posNum(posEl('posShip').value) < 0) return 'الشحن لا يمكن أن يكون سالبًا';
            return '';
        }

        let posModalKeyHandler = null;
        function posCloseInvoice() {
            const m = document.getElementById('posInvModal'); if (m) m.remove();
            document.body.style.overflow = '';
            if (posModalKeyHandler) { document.removeEventListener('keydown', posModalKeyHandler); posModalKeyHandler = null; }
        }

        // يعرض الفاتورة داخل الصفحة نفسها (بدون نافذة منبثقة) — يعمل على الموبايل وفي التطبيقات المثبتة
        function posShowInvoice(o, isPreview) {
            posCloseInvoice();
            const html = buildInvoiceHtml(o)
                .replace(/<button class="print-btn"[\s\S]*?<\/button>/i, '')
                .replace(/<script[\s\S]*?<\/script>/gi, '');
            const wrap = document.createElement('div');
            wrap.id = 'posInvModal'; wrap.className = 'pos-modal';
            wrap.innerHTML = `<div class="pos-modal-box" role="dialog" aria-modal="true" aria-label="الفاتورة">
                <div class="pos-modal-head"><span>🧾 فاتورة #${escapeHtml(String(o.id || '').slice(-8))}</span>${isPreview ? '<span class="tag">معاينة — لم تُحفظ</span>' : ''}<button type="button" class="pos-modal-x" data-m="close" aria-label="إغلاق"><i class="fa-solid fa-xmark"></i></button></div>
                <div class="pos-modal-body"><iframe class="pos-modal-frame" title="الفاتورة"></iframe></div>
                <div class="pos-modal-foot">
                    <button type="button" class="btn btn-gold" data-m="print"><i class="fa-solid fa-print"></i> طباعة</button>
                    <button type="button" class="btn btn-outline" data-m="image"><i class="fa-solid fa-image"></i> صورة</button>
                    <button type="button" class="btn btn-outline" data-m="close">إغلاق</button>
                </div></div>`;
            document.body.appendChild(wrap);
            document.body.style.overflow = 'hidden';
            const fr = wrap.querySelector('iframe');
            fr.addEventListener('load', () => { try { const d = fr.contentDocument; fr.style.height = Math.max(460, d.documentElement.scrollHeight, d.body.scrollHeight) + 'px'; } catch (_) {} });
            fr.srcdoc = html;
            wrap.addEventListener('click', e => {
                if (e.target === wrap) { posCloseInvoice(); return; }
                const b = e.target.closest('[data-m]'); if (!b) return;
                if (b.dataset.m === 'close') posCloseInvoice();
                else if (b.dataset.m === 'print') { try { fr.contentWindow.focus(); fr.contentWindow.print(); } catch (_) { showToast('⚠️ الطباعة غير متاحة هنا — استخدم زر "صورة"', 'warning'); } }
                else if (b.dataset.m === 'image') window.shareInvoiceImage(o);
            });
            posModalKeyHandler = e => { if (e.key === 'Escape') posCloseInvoice(); };
            document.addEventListener('keydown', posModalKeyHandler);
        }

        // ===== إعدادات الفاتورة الافتراضية (الشحن / الخصم / الدفع / خصم المخزون) =====
        const POS_SETTINGS_KEY = 'pro_pos_settings_v1';
        let posSavedSettings = null, posSettingsLoaded = false;

        function posCollectSettings() {
            return { ship: money(Math.max(0, posNum(posEl('posShip').value))), discount: Math.max(0, posNum(posEl('posDiscount').value)), discType: posEl('posDiscType').value, payment: posEl('posPayment').value, deduct: posDeductOn() };
        }
        function posResetValues() { return Object.assign({ ship: 0, discount: 0, discType: 'amt' }, posSavedSettings || {}); }
        function posApplySettings(s) {
            if (!s) return;
            if (s.ship !== undefined) posEl('posShip').value = s.ship;
            if (s.discount !== undefined) posEl('posDiscount').value = s.discount;
            if (s.discType === 'amt' || s.discType === 'pct') posEl('posDiscType').value = s.discType;
            if (s.payment && [...posEl('posPayment').options].some(op => op.value === s.payment)) posEl('posPayment').value = s.payment;
            if (typeof s.deduct === 'boolean') posEl('posDeduct').checked = s.deduct;
            posMarkChips(); posRenderTotals(); posRenderSavedNote();
        }
        function posRenderSavedNote() {
            const el = posEl('posSavedNote'); if (!el) return;
            const s = posSavedSettings;
            if (!s) { el.textContent = 'لسه ما حفظتش إعدادات — اضبط الشحن والخصم وبعدها اضغط الزر.'; return; }
            const disc = Number(s.discount) > 0 ? (s.discType === 'pct' ? s.discount + '%' : s.discount + ' ج') : 'بدون';
            el.textContent = `المحفوظ: شحن ${s.ship ?? 0} ج · خصم ${disc}${s.payment ? ' · دفع ' + s.payment : ''} · خصم المخزون ${s.deduct ? 'مفعّل' : 'متوقف'}`;
        }
        function posLoadSettings() {
            if (posSettingsLoaded) { posRenderSavedNote(); return; }
            posSettingsLoaded = true;
            posSavedSettings = posStorageGet(POS_SETTINGS_KEY, null);
            if (posSavedSettings) posApplySettings(posSavedSettings); else posRenderSavedNote();
            if (!database) return;
            get(ref(database, 'settings/pos')).then(snap => {
                if (!snap.exists()) return;
                const s = { ...(snap.val() || {}) }; delete s.updatedAt;
                posSavedSettings = { ...(posSavedSettings || {}), ...s };
                posStorageSet(POS_SETTINGS_KEY, posSavedSettings);
                if (!posItems.length) posApplySettings(posSavedSettings); else posRenderSavedNote();
            }).catch(() => {});
        }
        async function posSaveSettings() {
            const s = posCollectSettings();
            posSavedSettings = s; posStorageSet(POS_SETTINGS_KEY, s); posStorageSet(POS_DEDUCT_KEY, s.deduct); posRenderSavedNote();
            const btn = posEl('posSaveDefaults'); btn.disabled = true;
            try { await set(ref(database, 'settings/pos'), { ...s, updatedAt: Date.now() }); showToast('✅ تم حفظ الإعدادات — هتفضل في كل فاتورة جديدة', 'success'); }
            catch (e) { console.error(e); showToast('⚠️ اتحفظت على الجهاز بس — تعذر الحفظ على السيرفر', 'warning'); }
            finally { btn.disabled = false; }
        }
        function posSaveDeductOnly() {
            posSavedSettings = { ...(posSavedSettings || {}), deduct: posDeductOn() };
            posStorageSet(POS_SETTINGS_KEY, posSavedSettings); posRenderSavedNote();
            try { update(ref(database, 'settings/pos'), { deduct: posDeductOn(), updatedAt: Date.now() }).catch(() => {}); } catch (_) {}
        }

        // ===== حفظ الفاتورة في قاعدة البيانات + تسجيلها في الخزنة والتحليلات =====
        async function posPersist(o) {
            const res = { db: false, sales: false };
            try { await set(ref(database, `posInvoices/${o.id}`), { ...o, source: 'pos', savedAt: Date.now() }); res.db = true; }
            catch (e) { console.error('pos invoice save failed:', e); }
            try { res.sales = !!(await recordDeliveredSale(o)); }
            catch (e) { console.error('pos sale record failed:', e); }
            if (res.sales) {
                try { await updateMonthlySales(); await updateAnalyticsCache(true); updateStats(); }
                catch (e) { console.error('pos analytics refresh failed:', e); }
            }
            return res;
        }

        async function posIssue(preview) {
            if (posBusy) return;
            const err = posValidate(); if (err) { showToast('⚠️ ' + err, 'warning'); return; }
            const o = posBuildOrder();
            if (preview) { posShowInvoice(o, true); return; }
            posBusy = true;
            const btn = posEl('posIssueBtn'); btn.disabled = true;
            const deduct = posDeductOn(), done = [];
            try {
                if (deduct) {
                    for (const it of posItems.filter(i => i.productId)) {
                        const r = await runTransaction(ref(database, `products/${it.productId}/quantity`), cur => { const c = Number(cur) || 0; return c >= it.qty ? c - it.qty : undefined; });
                        if (!r.committed) throw new Error('STOCK:' + it.name);
                        done.push(it);
                    }
                }
            } catch (e) {
                for (const it of done) { try { await runTransaction(ref(database, `products/${it.productId}/quantity`), cur => (Number(cur) || 0) + it.qty); } catch (_) {} }
                const msg = String(e && e.message || '');
                showToast(msg.startsWith('STOCK:') ? '❌ الكمية غير كافية: ' + msg.slice(6) : '❌ تعذر خصم المخزون — لم تُصدر الفاتورة', 'error');
                posBusy = false; btn.disabled = false; return;
            }
            try {
                showToast('⏳ جاري حفظ الفاتورة...', 'info');
                const res = await posPersist(o);
                const list = posStorageGet(POS_HISTORY_KEY, []);
                list.unshift({ id: o.id, createdAt: o.createdAt, total: o.total, customer: o.recipientName, count: o.items.length, deducted: deduct, dbOk: res.db, salesOk: res.sales, order: o });
                posStorageSet(POS_HISTORY_KEY, list.slice(0, 30));
                posShowInvoice(o);
                if (res.db && res.sales) showToast('✅ تم إصدار الفاتورة وإضافتها للخزنة والتحليلات' + (deduct ? ' وخصم المخزون' : ''), 'success');
                else showToast('⚠️ اتصدرت الفاتورة لكن ' + (!res.sales ? 'تعذر تسجيلها في الخزنة' : 'تعذر حفظها على السيرفر') + ' — اضغط "تسجيل" من سجل الفواتير', 'warning');
                posReset();
            } catch (e) {
                console.error(e);
                showToast('❌ تعذر إكمال الفاتورة: ' + (e && e.message || 'خطأ غير معروف'), 'error');
            } finally { posBusy = false; btn.disabled = false; }
        }

        function posReset() {
            posItems = [];
            ['posSearch', 'posCustomName', 'posCustomPrice', 'posCustName', 'posCustPhone', 'posCustAddr'].forEach(id => { posEl(id).value = ''; });
            posEl('posCustomQty').value = '1'; posApplySettings(posResetValues());
            posSearchRender(); posRenderItems(); posRenderHistory(); posMarkChips();
        }

        function posRenderHistory() {
            const list = posStorageGet(POS_HISTORY_KEY, []); const box = posEl('posHistory');
            if (!list.length) { box.innerHTML = '<div class="pos-empty">لا توجد فواتير صادرة بعد</div>'; return; }
            box.innerHTML = list.map(r => {
                const ok = r.dbOk === true && r.salesOk === true;
                const state = ok ? '<span class="pos-pill">في الخزنة ✓</span>' : '<span class="pos-pill low">لم تُسجل في الخزنة</span>';
                const sync = ok ? '' : `<button class="btn btn-gold btn-sm" type="button" data-hact="sync" data-hid="${escapeHtml(r.id)}">🔄 تسجيل</button>`;
                return `<div class="pos-hist"><div class="t"><b>#${escapeHtml(String(r.id).slice(-8))}</b> — ${moneyText(r.total)} ج<small>${escapeHtml(new Date(r.createdAt).toLocaleString('ar-EG'))} · ${r.count} بند${r.customer ? ' · ' + escapeHtml(r.customer) : ''}${r.deducted ? ' · خُصم من المخزون' : ''}</small><div style="margin-top:6px">${state}</div></div><div class="a">${sync}<button class="btn btn-outline btn-sm" type="button" data-hact="print" data-hid="${escapeHtml(r.id)}">🖨️ عرض</button><button class="btn btn-outline btn-sm" type="button" data-hact="del" data-hid="${escapeHtml(r.id)}" style="color:#fca5a5">🗑️</button></div></div>`;
            }).join('');
        }

        // ================= فاتورة طلب من التاجر =================
        const viEl = id => document.getElementById(id);
        const viNum = v => { const n = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(n) ? n : 0; };
        const VI_SETTINGS_KEY = 'pro_vi_settings_v1', VI_HISTORY_KEY = 'pro_vi_history_v1';
        let viItems = [], viInited = false, viEditingId = null, viEditingCreated = 0, viCat = 'all', viLimit = 12, viBusy = false;
        const viKey = () => 'v' + Math.random().toString(36).slice(2, 9);

        function viVendorId() { return viEl('viVendor') ? viEl('viVendor').value : ''; }
        function viProducts() { return (typeof allProducts !== 'undefined' ? allProducts : []).filter(p => p && p.name && p.approval !== 'rejected'); }
        // سعر التكلفة (اللي بتاخده من التاجر):
        //  • منتج تاجر بنسبة +: سعر التاجر الأصلي (قبل الزيادة).
        //  • منتج تاجر بنسبة -: سعر البيع بعد خصم نسبة التاجر.
        //  • منتج المتجر نفسه: costPrice المسجّل عند الإضافة.
        function costOf(p) {
            if (!p) return 0;
            const v = p.vendorId && typeof vxVendors !== 'undefined' ? vxVendors[p.vendorId] : null;
            if (v) {
                const c = Number(v.commission) || 0, mk = p.mk;
                const price = Number(p.price) || 0, fin = Number(p.finalPrice ?? p.price) || 0;
                if (c < 0) {
                    const intact = !!mk && vxR2(price) === vxR2(mk.price) && vxR2(fin) === vxR2(mk.final);
                    return vxR2(intact ? Number(mk.baseFinal) : fin);
                }
                return vxR2(fin * (1 - c / 100));
            }
            return vxR2(Number(p.costPrice) || 0);
        }
        function viStorePrice(p) { return costOf(p); }
        // معاينة الربح أثناء إضافة منتج
        (function () {
            const box = () => document.getElementById('prodProfit');
            function render() {
                const b = box(); if (!b) return;
                const cost = parseFloat(document.getElementById('prodCost')?.value) || 0;
                const base = parseFloat(document.getElementById('prodPrice')?.value) || 0;
                if (!(cost > 0) || !(base > 0)) { b.hidden = true; return; }
                const sell = window.paApply ? window.paApply(base) : base;
                const dv = parseFloat(document.getElementById('prodDiscountValue')?.value) || 0;
                const fin = calculateFinalPrice(sell, currentDiscountType, dv);
                const pr = vxR2(fin - cost), pct = vxR2(pr / cost * 100);
                b.hidden = false; b.className = 'cp-profit ' + (pr < 0 ? 'neg' : 'pos');
                b.innerHTML = pr < 0
                    ? `⚠️ سعر البيع (${vxFmt(fin)} ج) أقل من التكلفة (${vxFmt(cost)} ج) — خسارة <b>${vxFmt(-pr)} ج</b>`
                    : `✅ الربح للقطعة: <b>${vxFmt(pr)} ج</b> (${vxFmt(pct)}% فوق التكلفة) — سعر البيع النهائي <b>${vxFmt(fin)} ج</b>`;
            }
            const panel = document.getElementById('panel-add');
            if (panel) ['input', 'click'].forEach(ev => panel.addEventListener(ev, () => setTimeout(render, 0)));
        })();

        function viFillVendors() {
            const sel = viEl('viVendor'), cur = sel.value;
            const list = Object.entries(vxVendors || {}).map(([id, v]) => ({ id, name: (v && (v.name || v.username)) || 'تاجر' })).sort((a, b) => a.name.localeCompare(b.name, 'ar'));
            sel.innerHTML = '<option value="">— اختر التاجر —</option>' + list.map(v => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`).join('') + '<option value="__manual">✍️ تاجر آخر (اكتب الاسم)</option>';
            if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
            viVendorUi();
        }
        function viVendorUi() {
            const vid = viVendorId(), manual = vid === '__manual';
            viEl('viVendorName').hidden = !manual;
            const v = vxVendors && vxVendors[vid];
            const info = viEl('viVendorInfo');
            if (v) { const c = Number(v.commission) || 0; info.textContent = c ? `الأسعار في الفاتورة = سعر التكلفة (نسبة التاجر ${c < 0 ? '+' + (-c) : '−' + c}% محسوبة فيها تلقائيًا) — خانة النسبة تحت اختيارية.` : 'الأسعار في الفاتورة = سعر التكلفة.'; }
            else info.textContent = '';
        }
        function viOnVendorChange() {
            const vid = viVendorId(), v = vxVendors && vxVendors[vid];
            viEl('viPct').value = 0; viSaveSettings();
            viCat = (vid && viProducts().some(p => p.vendorId === vid)) ? 'vendor' : 'all';
            viLimit = 12; viVendorUi(); viRenderCats(); viRenderGrid(); viRenderItems();
        }
        function viSaveSettings() {
            posStorageSet(VI_SETTINGS_KEY, { pct: viEl('viPct').value, mode: viEl('viMode').value, showPrices: viEl('viShowPrices').checked, autoPrice: viEl('viAutoPrice').checked });
        }

        // ----- حساب الفاتورة -----
        function viCalc() {
            const g = Math.max(0, viNum(viEl('viPct').value)), mode = viEl('viMode').value === 'plus' ? 'plus' : 'minus';
            let base = 0, adj = 0, net = 0;
            const lines = viItems.map(it => {
                const price = Math.max(0, viNum(it.price)), qty = Math.max(1, Math.floor(viNum(it.qty)) || 1);
                const custom = !(it.pct === '' || it.pct == null);
                const pct = custom ? Math.max(0, viNum(it.pct)) : g;
                const b = money(price * qty), a = money(b * pct / 100), n = mode === 'plus' ? money(b + a) : money(Math.max(0, b - a));
                base += b; adj += a; net += n;
                return { key: it.key, productId: it.productId || '', name: it.name, qty, price, pct, custom, base: b, adj: a, net: n };
            });
            return { lines, base: money(base), adj: money(adj), net: money(net), pct: g, mode };
        }
        function viLineHtml(l, mode) {
            if (!(l.price > 0)) return '<span class="vi-nop">بدون سعر</span>';
            return `${moneyText(l.net)} ج<small>${moneyText(l.base)} ${mode === 'plus' ? '+' : '−'} ${moneyText(l.adj)} (${l.pct}%)</small>`;
        }
        function viRenderTotals() {
            const c = viCalc(), box = viEl('viTotals'), minus = c.mode === 'minus';
            const priced = c.lines.some(l => l.price > 0);
            box.innerHTML = priced
                ? `<div><span>إجمالي سعر التاجر</span><b>${moneyText(c.base)} ج</b></div><div><span>${minus ? 'خصم النسبة' : 'زيادة النسبة'}</span><b>${minus ? '−' : '+'}${moneyText(c.adj)} ج</b></div><div class="g"><span>الصافي المستحق للتاجر</span><b>${moneyText(c.net)} ج</b></div>`
                : '<div style="justify-content:center;color:var(--text-muted)">لسه مفيش أسعار — اكتب سعر كل بند أو استخدم "املأ الأسعار".</div>';
            viEl('viQuick').querySelectorAll('button').forEach(b => b.classList.toggle('on', Number(b.dataset.pct) === c.pct));
            c.lines.forEach(l => { const el = document.querySelector(`#viItems [data-line="${l.key}"]`); if (el) el.innerHTML = viLineHtml(l, c.mode); });
        }

        // ----- المنتجات -----
        function viRenderCats() {
            const vid = viVendorId(), prods = viProducts();
            const cats = [...new Set(prods.map(p => String(p.category || '').trim()).filter(Boolean))].slice(0, 14);
            const hasV = vid && vid !== '__manual' && prods.some(p => p.vendorId === vid);
            if (viCat === 'vendor' && !hasV) viCat = 'all';
            const chip = (k, label) => `<button type="button" data-cat="${escapeHtml(k)}" class="${viCat === k ? 'on' : ''}">${escapeHtml(label)}</button>`;
            viEl('viCats').innerHTML = chip('all', 'الكل') + (hasV ? chip('vendor', '🏪 منتجات هذا التاجر') : '') + cats.map(c => chip(c, c)).join('');
        }
        function viFiltered() {
            const words = posNorm(viEl('viSearch').value).split(/\s+/).filter(Boolean), vid = viVendorId();
            return viProducts().filter(p => {
                if (viCat === 'vendor') { if (p.vendorId !== vid) return false; }
                else if (viCat !== 'all' && String(p.category || '').trim() !== viCat) return false;
                if (!words.length) return true;
                const hay = posNorm([p.name, p.barcode, p.category].join(' '));
                return words.every(w => hay.includes(w));
            });
        }
        function viRenderGrid(keepScroll) {
            const box = viEl('viGrid'), keep = box.scrollTop, raw = viEl('viSearch').value;
            viEl('viSearchClear').hidden = !raw;
            if (!posNorm(raw).trim()) {
                viEl('viCount').textContent = '';
                box.innerHTML = '<div class="pos-hint" style="grid-column:1/-1"><i class="fa-solid fa-magnifying-glass"></i><span>ابحث باسم المنتج أو الباركود عشان تظهر المنتجات هنا.</span></div>';
                return;
            }
            const all = viFiltered(), shown = all.slice(0, viLimit);
            viEl('viCount').textContent = all.length ? `${all.length} منتج` : '';
            if (!all.length) { box.innerHTML = '<div class="pos-hint" style="grid-column:1/-1"><i class="fa-regular fa-face-frown"></i><span>مفيش منتجات مطابقة. جرّب كلمة تانية أو أضفه يدويًا.</span></div>'; return; }
            const inv = {}; viItems.forEach(i => { if (i.productId) inv[i.productId] = (inv[i.productId] || 0) + Math.max(1, Math.floor(viNum(i.qty)) || 1); });
            box.innerHTML = shown.map(p => {
                const st = Math.max(0, Math.floor(Number(p.quantity) || 0));
                const src = p.image || (Array.isArray(p.images) && p.images[0]) || '';
                const stock = st <= 0 ? '<span class="pos-pill out">نفد</span>' : `<span class="pos-pill${st <= 3 ? ' low' : ''}">${st}</span>`;
                const n = inv[p.id];
                return `<button type="button" class="vi-card${n ? ' in' : ''}" data-pid="${escapeHtml(p.id)}"><span class="vi-img">📦${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy">` : ''}</span>${n ? `<span class="vi-badge">×${n}</span>` : '<span class="vi-add"><i class="fa-solid fa-plus"></i></span>'}<span class="vi-name">${escapeHtml(p.name)}</span><span class="vi-meta"><span class="vi-price">${viStorePrice(p) > 0 ? 'تكلفة ' + moneyText(viStorePrice(p)) + ' ج' : 'التكلفة غير مسجلة'}</span>${stock}</span>${p.vendorId && vxVendors && vxVendors[p.vendorId] ? `<span class="vi-vend">🏪 ${escapeHtml(vxVendors[p.vendorId].name || '')}</span>` : ''}</button>`;
            }).join('') + (all.length > shown.length ? `<button type="button" class="btn btn-outline vi-more" data-more="1">عرض المزيد (${all.length - shown.length})</button>` : '');
            if (keepScroll) box.scrollTop = keep;
        }
        function viAddProduct(pid) {
            const p = viProducts().find(x => x.id === pid); if (!p) return;
            const ex = viItems.find(i => i.productId === pid);
            if (ex) ex.qty = Math.max(1, Math.floor(viNum(ex.qty)) || 1) + 1;
            else viItems.push({ key: viKey(), productId: pid, name: p.name, qty: 1, price: viEl('viAutoPrice').checked ? viStorePrice(p) : '', pct: '' });
            viRenderItems(true);
        }
        function viRenderItems(keepGridScroll) {
            const box = viEl('viItems'), c = viCalc();
            const cnt = viEl('viCountBadge'); cnt.textContent = viItems.length; cnt.classList.toggle('has', viItems.length > 0);
            if (!viItems.length) box.innerHTML = '<div class="pos-empty">لسه مفيش بنود.<br>اختار منتجات من القائمة أو أضفها يدويًا.</div>';
            else box.innerHTML = viItems.map(it => {
                const p = it.productId ? viProducts().find(x => x.id === it.productId) : null;
                const src = p && (p.image || (Array.isArray(p.images) && p.images[0]) || '');
                const k = escapeHtml(it.key), l = c.lines.find(x => x.key === it.key);
                return `<div class="pos-item"><div class="pos-item-head"><span class="pos-thumb">${p ? '📦' : '✍️'}${src ? `<img src="${escapeHtml(src)}" alt="" loading="lazy">` : ''}</span><div class="pos-item-name">${escapeHtml(it.name)}${it.productId ? '' : ' <small>(يدوي)</small>'}</div><button type="button" class="pos-rm" data-act="rm" data-k="${k}" aria-label="حذف البند"><i class="fa-solid fa-trash-can"></i></button></div><div class="pos-item-row"><label class="pos-mini"><span>سعر التاجر</span><input type="number" data-f="price" data-k="${k}" value="${it.price === '' ? '' : escapeHtml(String(it.price))}" placeholder="0" min="0" step="0.01" inputmode="decimal"></label><div class="pos-mini"><span>الكمية</span><div class="pos-step"><button type="button" data-act="dec" data-k="${k}" aria-label="إنقاص">−</button><input type="number" data-f="qty" data-k="${k}" value="${it.qty}" min="1" step="1" inputmode="numeric" aria-label="الكمية"><button type="button" data-act="inc" data-k="${k}" aria-label="زيادة">+</button></div></div><label class="pos-mini"><span>نسبة خاصة %</span><input type="number" data-f="pct" data-k="${k}" value="${it.pct === '' ? '' : escapeHtml(String(it.pct))}" placeholder="${c.pct}" min="0" step="0.5" inputmode="decimal" style="width:84px"></label><div class="pos-line" data-line="${k}">${l ? viLineHtml(l, c.mode) : ''}</div></div></div>`;
            }).join('');
            viRenderTotals();
            viRenderGrid(keepGridScroll);
        }

        // ----- إصدار الفاتورة -----
        function viValidate() {
            if (!viItems.length) return 'أضف منتجًا واحدًا على الأقل';
            const vid = viVendorId();
            if (!vid) return 'اختر التاجر أو اكتب اسمه';
            if (vid === '__manual' && !viEl('viVendorName').value.trim()) return 'اكتب اسم التاجر';
            const g = viNum(viEl('viPct').value), minus = viEl('viMode').value !== 'plus';
            if (g < 0 || (minus && g > 100)) return 'النسبة غير صحيحة';
            const bad = viItems.find(i => i.pct !== '' && (viNum(i.pct) < 0 || (minus && viNum(i.pct) > 100)));
            if (bad) return 'النسبة الخاصة غير صحيحة: ' + bad.name;
            if (viEl('viShowPrices').checked) { const miss = viItems.find(i => !(viNum(i.price) > 0)); if (miss) return 'حدد سعر: ' + miss.name + ' (أو اقفل "إظهار الأسعار")'; }
            return '';
        }
        function viBuildOrder() {
            const c = viCalc(), vid = viVendorId(), v = (vxVendors && vxVendors[vid]) || {};
            const name = vid === '__manual' ? viEl('viVendorName').value.trim() : (v.name || v.username || 'تاجر');
            return {
                id: viEditingId || String(Date.now()), vendorInvoice: true, status: 'vendor-invoice',
                createdAt: viEditingCreated || Date.now(), updatedAt: Date.now(),
                vendorId: vid === '__manual' ? '' : vid, vendorName: name, phone: String(v.phone || ''),
                note: viEl('viNote').value.trim(), showPrices: viEl('viShowPrices').checked, pct: c.pct, mode: c.mode,
                items: c.lines.map(l => ({ productId: l.productId, name: l.name, quantity: l.qty, price: l.price, pct: l.pct, pctCustom: l.custom, base: l.base, adj: l.adj, net: l.net })),
                baseTotal: c.base, adjTotal: c.adj, netTotal: c.net, total: c.net
            };
        }
        // سبب فشل الحفظ بشكل مفهوم (بدل رسالة عامة)
        function viDbErrText(e) {
            const code = String(e?.code || e?.message || '');
            if (/permission|PERMISSION_DENIED/i.test(code)) return 'قواعد Firebase مش مسموحة لمسار vendorInvoices (PERMISSION_DENIED) — أضف له قاعدة للأدمن';
            if (/network|unavailable|offline|timeout/i.test(code)) return 'مشكلة اتصال بالإنترنت — جرّب تاني';
            return code || 'سبب غير معروف';
        }
        async function viIssue(preview) {
            if (viBusy) return;
            const err = viValidate(); if (err) { showToast('⚠️ ' + err, 'warning'); return; }
            const o = viBuildOrder();
            if (preview) { posShowInvoice(o, true); return; }
            viBusy = true; const btn = viEl('viIssueBtn'); btn.disabled = true;
            let dbOk = false, dbErr = '';
            try { await set(ref(database, `vendorInvoices/${o.id}`), JSON.parse(JSON.stringify(o))); dbOk = true; }
            catch (e) { console.error('vendor invoice save failed:', e); dbErr = viDbErrText(e); }
            let costOk = null;
            if (dbOk) costOk = await recordVendorInvoiceCost(o);
            try {
                const list = posStorageGet(VI_HISTORY_KEY, []).filter(r => r.id !== o.id);
                list.unshift({ id: o.id, createdAt: o.createdAt, vendorName: o.vendorName, netTotal: o.netTotal, count: o.items.length, showPrices: o.showPrices, dbOk, costOk, order: o });
                posStorageSet(VI_HISTORY_KEY, list.slice(0, 40));
                posShowInvoice(o);
                showToast(!dbOk ? '⚠️ اتصدرت الفاتورة لكن فشل حفظها على السيرفر: ' + dbErr : (costOk ? '✅ تم إصدار الفاتورة وخصم التكلفة (' + moneyText(o.netTotal) + ' ج) من الخزنة' : '⚠️ اتحفظت الفاتورة لكن تعذر خصمها من الخزنة — اضغط "حفظ" من السجل'), dbOk && costOk ? 'success' : 'warning');
                viReset(true);
            } finally { viBusy = false; btn.disabled = false; }
        }
        function viReset(keepVendor) {
            viItems = []; viEditingId = null; viEditingCreated = 0;
            viEl('viNote').value = ''; viEl('viSearch').value = ''; viEl('viCustomName').value = ''; viEl('viCustomQty').value = '1'; viEl('viCustomPrice').value = '';
            if (!keepVendor) { viEl('viVendor').value = ''; viEl('viVendorName').value = ''; viVendorUi(); }
            viEl('viEditBanner').hidden = true; viEl('viIssueBtn').innerHTML = '<i class="fa-solid fa-file-invoice"></i> إصدار الفاتورة';
            viLimit = 12; viRenderCats(); viRenderItems();
        }
        function viLoadInvoice(o) {
            viReset(true);
            viEditingId = o.id; viEditingCreated = o.createdAt || Date.now();
            const sel = viEl('viVendor');
            if (o.vendorId && [...sel.options].some(op => op.value === o.vendorId)) sel.value = o.vendorId;
            else { sel.value = '__manual'; viEl('viVendorName').value = o.vendorName || ''; }
            viVendorUi();
            viEl('viNote').value = o.note || ''; viEl('viPct').value = o.pct ?? 0; viEl('viMode').value = o.mode === 'plus' ? 'plus' : 'minus'; viEl('viShowPrices').checked = o.showPrices !== false;
            viItems = (o.items || []).map(i => ({ key: viKey(), productId: i.productId || '', name: i.name, qty: i.quantity, price: Number(i.price) > 0 ? i.price : '', pct: i.pctCustom ? i.pct : '' }));
            viEl('viEditText').textContent = `✏️ تعديل فاتورة #${String(o.id).slice(-8)} — هتتحدّث بنفس الرقم`;
            viEl('viEditBanner').hidden = false; viEl('viIssueBtn').innerHTML = '<i class="fa-solid fa-floppy-disk"></i> حفظ التعديلات';
            viRenderCats(); viRenderItems();
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }

        // ----- السجل -----
        function viRenderHistory() {
            const list = posStorageGet(VI_HISTORY_KEY, []), box = viEl('viHistory');
            if (!list.length) { box.innerHTML = '<div class="pos-empty">لا توجد فواتير تجار بعد</div>'; return; }
            box.innerHTML = list.map(r => {
                const id = escapeHtml(r.id);
                const full = r.dbOk === true && r.costOk !== false;
                const state = full ? '<span class="pos-pill">محفوظة ✓' + (r.costOk === true && Number(r.netTotal) > 0 ? ' · خُصمت من الخزنة' : '') + '</span>' : (r.dbOk === true ? '<span class="pos-pill low">لم تُخصم من الخزنة</span>' : '<span class="pos-pill low">لم تُحفظ على السيرفر</span>');
                const sync = full ? '' : `<button class="btn btn-gold btn-sm" type="button" data-vact="sync" data-vid="${id}">🔄 حفظ</button>`;
                return `<div class="pos-hist"><div class="t"><b>#${escapeHtml(String(r.id).slice(-8))}</b> — ${escapeHtml(r.vendorName || 'تاجر')}${r.showPrices ? ' — ' + moneyText(r.netTotal) + ' ج' : ' — بدون أسعار'}<small>${escapeHtml(new Date(r.createdAt).toLocaleString('ar-EG'))} · ${r.count} بند</small><div style="margin-top:6px">${state}</div></div><div class="a">${sync}<button class="btn btn-outline btn-sm" type="button" data-vact="view" data-vid="${id}">🖨️ عرض</button><button class="btn btn-outline btn-sm" type="button" data-vact="edit" data-vid="${id}">✏️ تعديل</button><button class="btn btn-outline btn-sm" type="button" data-vact="del" data-vid="${id}" style="color:#fca5a5">🗑️</button></div></div>`;
            }).join('');
        }

        function viInit() {
            if (!viInited) {
                viInited = true;
                const st = posStorageGet(VI_SETTINGS_KEY, null) || {};
                if (st.pct !== undefined) viEl('viPct').value = st.pct;
                if (st.mode) viEl('viMode').value = st.mode;
                if (typeof st.showPrices === 'boolean') viEl('viShowPrices').checked = st.showPrices;
                if (typeof st.autoPrice === 'boolean') viEl('viAutoPrice').checked = st.autoPrice;
                viEl('viVendor').addEventListener('change', viOnVendorChange);
                viEl('viSearch').addEventListener('input', () => { viLimit = 12; viRenderGrid(); });
                viEl('viSearchClear').addEventListener('click', () => { viEl('viSearch').value = ''; viLimit = 12; viRenderGrid(); viEl('viSearch').focus(); });
                viEl('viCats').addEventListener('click', e => { const b = e.target.closest('[data-cat]'); if (!b) return; viCat = b.dataset.cat; viLimit = 12; viRenderCats(); viRenderGrid(); });
                viEl('viGrid').addEventListener('click', e => {
                    if (e.target.closest('[data-more]')) { viLimit += 12; viRenderGrid(true); return; }
                    const c = e.target.closest('[data-pid]'); if (c) viAddProduct(c.dataset.pid);
                });
                viEl('viGrid').addEventListener('error', e => { if (e.target && e.target.tagName === 'IMG') e.target.remove(); }, true);
                viEl('viItems').addEventListener('error', e => { if (e.target && e.target.tagName === 'IMG') e.target.remove(); }, true);
                viEl('viItems').addEventListener('input', e => {
                    const f = e.target.dataset && e.target.dataset.f; if (!f) return;
                    const it = viItems.find(x => x.key === e.target.dataset.k); if (!it) return;
                    it[f] = e.target.value; viRenderTotals(); viRenderGrid(true);
                });
                viEl('viItems').addEventListener('click', e => {
                    const b = e.target.closest('[data-act]'); if (!b) return;
                    const it = viItems.find(x => x.key === b.dataset.k); if (!it) return;
                    const q = Math.max(1, Math.floor(viNum(it.qty)) || 1);
                    if (b.dataset.act === 'rm') viItems = viItems.filter(x => x !== it);
                    else if (b.dataset.act === 'inc') it.qty = q + 1;
                    else if (b.dataset.act === 'dec') it.qty = Math.max(1, q - 1);
                    viRenderItems(true);
                });
                viEl('viPct').addEventListener('input', () => { viSaveSettings(); viRenderItems(true); });
                viEl('viMode').addEventListener('change', () => { viSaveSettings(); viRenderItems(true); });
                viEl('viShowPrices').addEventListener('change', viSaveSettings);
                viEl('viAutoPrice').addEventListener('change', viSaveSettings);
                viEl('viQuick').addEventListener('click', e => { const b = e.target.closest('[data-pct]'); if (!b) return; viEl('viPct').value = b.dataset.pct; viSaveSettings(); viRenderItems(true); });
                viEl('viFillPrices').addEventListener('click', () => {
                    let n = 0;
                    viItems.forEach(it => { if (it.productId && !(viNum(it.price) > 0)) { const p = viProducts().find(x => x.id === it.productId); if (p && viStorePrice(p) > 0) { it.price = viStorePrice(p); n++; } } });
                    viRenderItems(true);
                    showToast(n ? `✅ اتملى سعر التكلفة لـ ${n} بند` : 'مفيش بنود فاضية تتملى (أو التكلفة غير مسجلة)', n ? 'success' : 'info');
                });
                viEl('viAddCustom').addEventListener('click', () => {
                    const name = viEl('viCustomName').value.trim(); if (!name) { showToast('⚠️ اكتب اسم المنتج', 'warning'); return; }
                    const qty = Math.max(1, Math.floor(viNum(viEl('viCustomQty').value)) || 1), price = viNum(viEl('viCustomPrice').value);
                    viItems.push({ key: viKey(), productId: '', name, qty, price: price > 0 ? price : '', pct: '' });
                    viEl('viCustomName').value = ''; viEl('viCustomQty').value = '1'; viEl('viCustomPrice').value = '';
                    viRenderItems(true);
                });
                viEl('viIssueBtn').addEventListener('click', () => viIssue(false));
                viEl('viPreviewBtn').addEventListener('click', () => viIssue(true));
                viEl('viResetBtn').addEventListener('click', () => viReset(false));
                viEl('viCancelEdit').addEventListener('click', () => viReset(false));
                viEl('viClearHistory').addEventListener('click', async () => {
                    if (await window.proConfirm('مسح سجل فواتير التجار من هذا الجهاز؟ (الفواتير المحفوظة في قاعدة البيانات لن تتأثر)', { type: 'danger', title: 'مسح السجل', okText: 'امسح' })) { posStorageSet(VI_HISTORY_KEY, []); viRenderHistory(); }
                });
                viEl('viHistory').addEventListener('click', async e => {
                    const b = e.target.closest('[data-vact]'); if (!b) return;
                    const list = posStorageGet(VI_HISTORY_KEY, []), rec = list.find(r => String(r.id) === b.dataset.vid); if (!rec) return;
                    const a = b.dataset.vact;
                    if (a === 'view') posShowInvoice(rec.order);
                    else if (a === 'edit') viLoadInvoice(rec.order);
                    else if (a === 'sync') {
                        b.disabled = true;
                        try { await set(ref(database, `vendorInvoices/${rec.id}`), JSON.parse(JSON.stringify(rec.order))); rec.dbOk = true; rec.costOk = await recordVendorInvoiceCost(rec.order); showToast(rec.costOk ? '✅ اتحفظت الفاتورة وخُصمت من الخزنة' : '⚠️ اتحفظت لكن تعذر الخصم من الخزنة', rec.costOk ? 'success' : 'warning'); }
                        catch (err) { console.error(err); showToast('⚠️ تعذر الحفظ: ' + viDbErrText(err), 'warning'); }
                        posStorageSet(VI_HISTORY_KEY, list); viRenderHistory();
                    }
                    else if (await window.proConfirm('حذف هذه الفاتورة من السجل المحلي؟', { type: 'danger', title: 'حذف من السجل', okText: 'احذف' })) { posStorageSet(VI_HISTORY_KEY, list.filter(r => r.id !== rec.id)); viRenderHistory(); }
                });
                if (!Object.keys(vxVendors || {}).length) setTimeout(() => { viFillVendors(); viRenderCats(); }, 1500);
            }
            viFillVendors(); viRenderCats(); viRenderGrid(); viRenderItems(); viRenderHistory();
        }

        // قالب الفاتورة المطبوعة/المصوّرة (مستقل، ويعمل مع الطباعة وحفظ الصورة)
        function viBuildHtml(o) {
            const s = getInvoiceSettingsSnapshot(), k = escapeHtml, sp = o.showPrices !== false, minus = o.mode !== 'plus';
            const date = new Date(o.createdAt || Date.now()).toLocaleString('ar-EG');
            const rows = (o.items || []).map(i => {
                const hint = sp && Number(i.pct) > 0 && Number(i.price) > 0 ? `<small>${minus ? 'خصم' : 'زيادة'} ${Number(i.pct)}% (${minus ? '−' : '+'}${moneyText(i.adj)} ج)</small>` : '';
                return `<tr><td class="n">${k(i.name || '---')}${hint}</td><td>${Number(i.quantity || 0)}</td>${sp ? `<td>${Number(i.price) > 0 ? moneyText(i.price) : '—'}</td><td>${Number(i.price) > 0 ? moneyText(i.net) : '—'}</td>` : ''}</tr>`;
            }).join('');
            const totals = sp ? `<div class="tot"><div><span>إجمالي سعر التاجر</span><b>${moneyText(o.baseTotal)} ج</b></div><div><span>${minus ? 'خصم النسبة' : 'زيادة النسبة'}</span><b>${minus ? '−' : '+'}${moneyText(o.adjTotal)} ج</b></div><div class="g"><span>الصافي المستحق للتاجر</span><b>${moneyText(o.netTotal)} ج</b></div></div>` : '<div class="nop">الأسعار تُحدد لاحقًا</div>';
            return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>فاتورة تاجر #${k(String(o.id || '').slice(-8))}</title><style>
*{box-sizing:border-box}html,body{margin:0;padding:0;background:#f3f4f6;color:#111;font-family:Tahoma,Arial,sans-serif}
.invoice-sheet{max-width:440px;margin:0 auto;background:#fff;padding:20px 18px 24px;border-top:7px solid #111;color:#111}
.hd{text-align:center;padding-bottom:12px;border-bottom:2px dashed #999}.sn{font-size:22px;font-weight:900}.tt{margin-top:6px;font-size:15px;font-weight:800}
.chip{display:inline-block;margin-top:8px;padding:3px 14px;border:2px solid #111;border-radius:50px;font-size:12px;font-weight:900}
.meta{background:#f6f6f6;border:1px solid #ddd;border-radius:10px;padding:6px 12px;margin:14px 0}.meta div{display:flex;justify-content:space-between;gap:10px;padding:5px 0;font-size:13px;border-bottom:1px dotted #ccc}.meta div:last-child{border-bottom:0}
table{width:100%;border-collapse:collapse;font-size:13px}th{background:#111;color:#fff;padding:8px 6px;font-size:12px}td{padding:8px 6px;border-bottom:1px solid #ddd;text-align:center}td.n{text-align:right;font-weight:700}td small{display:block;font-weight:600;color:#555;font-size:11px;margin-top:2px}
.tot{margin-top:14px;border:2px solid #111;border-radius:10px;padding:8px 12px}.tot div{display:flex;justify-content:space-between;padding:5px 0;font-size:14px}.tot .g{border-top:2px dashed #111;margin-top:4px;padding-top:9px;font-size:17px;font-weight:900}
.nop{margin-top:14px;text-align:center;border:2px dashed #999;border-radius:10px;padding:12px;font-weight:800;color:#444}
.sig{display:flex;justify-content:space-between;gap:16px;margin-top:30px;font-size:12px;color:#444}.sig div{flex:1;text-align:center;border-top:1px solid #111;padding-top:6px}
td,th,.meta b{overflow-wrap:anywhere}.meta div b{text-align:end}.sig div{min-width:0}
@media(max-width:400px){.invoice-sheet{padding:14px 10px 18px;border-top-width:6px}.sn{font-size:19px}.tt{font-size:14px}table{font-size:12px}th,td{padding:7px 3px}th{font-size:11px}td small{font-size:10px}.meta{padding:4px 9px}.meta div{flex-wrap:wrap;gap:2px 10px;font-size:12px}.tot{padding:6px 9px}.tot div{font-size:13px;gap:8px}.tot .g{font-size:15px}.sig{gap:8px;font-size:11px}}
@media print{html,body{background:#fff}.invoice-sheet{max-width:none}}
</style></head><body><div class="invoice-sheet" dir="rtl">
<div class="hd">${s.showStoreName ? `<div class="sn">🏪 ${k(s.storeName || 'بروفيشنال')}</div>` : ''}<div class="tt">فاتورة طلب من التاجر</div><div class="chip">${sp ? 'بالأسعار' : 'بدون أسعار'}</div></div>
<div class="meta"><div><span>رقم الفاتورة</span><b>#${k(String(o.id || '').slice(-8))}</b></div><div><span>التاريخ</span><b>${k(date)}</b></div><div><span>التاجر</span><b>${k(o.vendorName || '---')}</b></div>${o.note ? `<div><span>ملاحظة</span><b>${k(o.note)}</b></div>` : ''}</div>
<table><thead><tr><th style="text-align:right">المنتج</th><th>الكمية</th>${sp ? '<th>السعر</th><th>الصافي</th>' : ''}</tr></thead><tbody>${rows || '<tr><td colspan="4">لا توجد بنود</td></tr>'}</tbody></table>
${totals}
<div class="sig"><div>توقيع التاجر</div><div>توقيع المتجر</div></div>
</div></body></html>`;
        }

        window.switchTab = function(n) {
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
            const tabs = ['orders','invoice','pos','products','add','coupons','wallets','about','contact','messages','logo','flashsale','promo','analytics','returns','vendors','approvals','vinvoice'];
            const idx = tabs.indexOf(n);
            const at = document.querySelectorAll('.tab');
            if (idx >= 0 && at[idx]) at[idx].classList.add('active');
            const pn = document.getElementById('panel-' + n);
            if (pn) pn.classList.add('active');
            if (n === 'orders') renderOrders();
            if (n === 'vendors') renderVendorsPanel();
            if (n === 'approvals') renderApprovals();
            if (n === 'invoice') { loadInvoiceSettings(); updateInvoicePreview(); }
            if (n === 'pos') posInit();
            if (n === 'vinvoice') viInit();
            if (n === 'add') paInit();
            if (n === 'products') renderProducts();
            if (n === 'coupons') renderCoupons();
            if (n === 'wallets') loadWalletSettings();
            if (n === 'about') loadAboutSettings();
            if (n === 'contact') loadContactSettings();
            if (n === 'messages') renderMessages();
            if (n === 'flashsale') { loadFlashSaleSettings(); updateFlashSalePreview(); }
            if (n === 'promo') loadPromoSlides();
            if (n === 'analytics') {
                updateStats();
                loadStoredAnalytics().then(async () => {
                    if (analyticsSuppressed) { renderAnalyticsHTML(null); return; }
                    if (analyticsCache) { renderAnalyticsHTML(analyticsCache); await updateAnalyticsCache(); }
                    else await updateAnalyticsCache();
                }).catch(e => { console.warn(e); renderAnalyticsHTML(analyticsCache); });
            }
            if (n === 'returns') {
                Promise.all([loadReturns(), loadReturnRequests()]).then(() => {
                    window.renderReturnsContent();
                    updateReturnsBadge();
                }).catch(e => { console.warn(e); window.renderReturnsContent(); });
            }
        };

        window.filterOrders = (f) => { currentFilter = f; renderOrders(); };
        window.searchOrders = (v) => { currentOrderQuery = String(v || '').trim(); renderOrders(); };
        // تسريع البحث: ننتظر 180ms بعد آخر حرف قبل إعادة رسم القائمة (يمنع التقطيع مع القوائم الطويلة)
        (function () {
            const deb = (fn, ms) => { let t; return function () { const a = arguments, th = this; clearTimeout(t); t = setTimeout(() => fn.apply(th, a), ms); }; };
            const fp = window.filterProducts, so = window.searchOrders;
            if (typeof fp === 'function') window.filterProducts = deb(fp, 180);
            if (typeof so === 'function') window.searchOrders = deb(so, 180);
        })();
        window.exportOrders = () => {
            if (!allOrders.length) { showToast('لا توجد طلبات', 'error'); return; }
            let csv = '\uFEFFرقم,تاريخ,مستلم,هاتف,عنوان,حالة,إجمالي,منتجات,توصيل,رسوم دفع,كوبون,طريقة دفع\n';
            allOrders.forEach(o => {
                const coupon = o.coupon ? `${o.coupon.code} (${o.coupon.discount || 0})` : '';
                const pm = getPaymentMethodName(o.paymentMethod || 'cod');
                csv += `#${(o.id || '').slice(-8)},"${new Date(o.createdAt || 0).toLocaleString('ar-EG')}","${o.recipientName || ''}","${o.phone || ''}","${o.address || ''}","${o.status || ''}","${o.total || 0}","${(o.items || []).map(i => i.name + '×' + i.quantity).join(' | ')}","${o.deliveryFee || 0}","${o.codFee || 0}","${coupon}","${pm}"\n`;
            });
            const b = new Blob([csv], { type: 'text/csv' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(b);
            a.download = `orders-${new Date().toISOString().slice(0, 10)}.csv`;
            a.click();
            showToast('📥 تم التصدير');
        };

        // ============================================================
        // ===== Event Listeners =====
        // ============================================================
        document.getElementById('prodPrice')?.addEventListener('input', updateDiscountPreview);
        document.getElementById('prodDiscountValue')?.addEventListener('input', updateDiscountPreview);
        document.getElementById('aboutTitle')?.addEventListener('input', updateAboutPreview);
        document.getElementById('aboutContent')?.addEventListener('input', updateAboutPreview);
        document.getElementById('aboutExtra')?.addEventListener('input', updateAboutPreview);
        document.getElementById('contactPhone')?.addEventListener('input', updateContactPreview);
        document.getElementById('contactWhatsapp')?.addEventListener('input', updateContactPreview);
        document.getElementById('contactFacebook')?.addEventListener('input', updateContactPreview);
        document.getElementById('contactInstagram')?.addEventListener('input', updateContactPreview);
        document.getElementById('contactEmail')?.addEventListener('input', updateContactPreview);

        document.getElementById('prodImageInput')?.addEventListener('change', async function(e) {
            const f = e.target.files[0];
            if (!f || !f.type.startsWith('image/')) { showToast('⚠️ ملف غير صالح', 'error'); return; }
            if (f.size > 10 * 1024 * 1024) { showToast('⚠️ حجم كبير', 'error'); return; }
            resetUploadProgress('');
            const btn = document.getElementById('addProductBtn');
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الرفع...';
            try {
                const r = await uploadToCloudinaryWithProgress(f, 'rashfa-products', '');
                selectedProductImage = r.url;
                window.selectedProductImageMeta = { url: r.url, public_id: r.public_id || '', delete_token: r.delete_token || '' };
                document.getElementById('imgPreview').src = r.url;
                document.getElementById('imgPreview').classList.add('show');
                document.getElementById('imgUploadArea')?.classList.add('has-file');
                showToast('✅ تم الرفع');
            } catch (err) {
                showToast(`❌ ${err.message}`, 'error');
                this.value = '';
                selectedProductImage = null;
                document.getElementById('imgPreview').classList.remove('show');
                document.getElementById('imgUploadArea').classList.remove('has-file');
                hideUploadProgress('');
            } finally { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-plus"></i> إضافة المنتج'; }
        });

        document.getElementById('prodBarcodeImageInput')?.addEventListener('change', async function(e) { await decodeBarcodeFromImageFile(e.target.files?.[0], 'add'); this.value = ''; });
        document.getElementById('editProdBarcodeImageInput')?.addEventListener('change', async function(e) { await decodeBarcodeFromImageFile(e.target.files?.[0], 'edit'); this.value = ''; });
        document.getElementById('returnsBarcodeImageInput')?.addEventListener('change', async function(e) { await decodeBarcodeFromImageFile(e.target.files?.[0], 'returns'); this.value = ''; });
        document.getElementById('prodBarcode')?.addEventListener('input', function() {
            const v = normalizeBarcode(this.value);
            if (v && hasDuplicateBarcode(v)) setBarcodeStatus('add', '⚠️ مكرر', 'error');
            else setBarcodeStatus('add', v ? '✓ جاهز' : '', 'success');
        });
        document.getElementById('editProdBarcode')?.addEventListener('input', function() {
            const v = normalizeBarcode(this.value);
            const pid = document.getElementById('editProductId')?.value || '';
            if (v && hasDuplicateBarcode(v, pid)) setBarcodeStatus('edit', '⚠️ مكرر', 'error');
            else setBarcodeStatus('edit', v ? '✓ جاهز' : '', 'success');
        });
        document.getElementById('barcodeScannerModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeBarcodeCamera(); });

        document.getElementById('logoFileInput')?.addEventListener('change', function(e) {
            const f = e.target.files[0];
            if (!f?.type?.startsWith('image/')) return;
            if (f.size > 5 * 1024 * 1024) { showToast('⚠️ حجم كبير', 'error'); return; }
            selectedLogoImage = f;
            const r = new FileReader();
            r.onload = ev => { document.getElementById('logoPreviewLarge').innerHTML = `<img src="${ev.target.result}" style="width:100%;height:100%;object-fit:cover;border-radius:50%;" alt="Logo">`; };
            r.readAsDataURL(f);
        });
        document.getElementById('uploadLogoBtn')?.addEventListener('click', async function() {
            const f = selectedLogoImage;
            if (!f) { showToast('⚠️ اختر صورة', 'error'); return; }
            const btn = this, orig = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الرفع...';
            try {
                const ld = await uploadToCloudinaryWithProgress(f, 'rashfa-logo', '');
                await set(ref(database, 'settings/logo'), { url: ld.url, cloudinary_public_id: ld.public_id, updatedAt: Date.now() });
                updateLogo(ld.url);
                selectedLogoImage = null;
                document.getElementById('logoFileInput').value = '';
                showToast('✅ تم الحفظ');
            } catch (e) { showToast('❌ ' + e.message, 'error'); }
            finally { btn.disabled = false; btn.innerHTML = orig; }
        });

        document.getElementById('addProductBtn')?.addEventListener('click', async function() {
            const name = document.getElementById('prodName')?.value?.trim();
            const category = document.getElementById('prodCategory')?.value || 'أجهزة شخصية';
            const basePrice = parseFloat(document.getElementById('prodPrice')?.value);
            const price = isNaN(basePrice) ? basePrice : window.paApply(basePrice);
            const cost = parseFloat(document.getElementById('prodCost')?.value);
            const qty = parseInt(document.getElementById('prodQty')?.value);
            const barcode = normalizeBarcode(document.getElementById('prodBarcode')?.value);
            const desc = document.getElementById('prodDesc')?.value?.trim();
            const img = selectedProductImage;
            const dv = parseFloat(document.getElementById('prodDiscountValue')?.value) || 0;
            if (!name) { showToast('⚠️ أدخل الاسم', 'error'); return; }
            if (paState.mode === 'down' && paNum(paState.pct) > 100) { showToast('⚠️ نسبة الخصم من 0 إلى 100', 'error'); return; }
            if (isNaN(price) || price < 0) { showToast('⚠️ سعر صحيح', 'error'); return; }
            if (isNaN(qty) || qty < 0) { showToast('⚠️ كمية صحيحة', 'error'); return; }
            if (!desc) { showToast('⚠️ أدخل وصف', 'error'); return; }
            if (barcode && hasDuplicateBarcode(barcode)) { showToast('⚠️ باركود مكرر', 'error'); return; }
            if (!img) { showToast('⚠️ ارفع صورة', 'error'); return; }
            if (cost > 0 && calculateFinalPrice(price, currentDiscountType, dv) < cost && !(await window.proConfirm('سعر البيع أقل من سعر التكلفة. متأكد إنك عايز تكمل؟'))) return;
            if (currentDiscountType === 'percent' && (dv > 100 || dv < 0)) { showToast('⚠️ نسبة 0-100%', 'error'); return; }
            if (currentDiscountType === 'amount' && dv >= price) { showToast('⚠️ الخصم أكبر من السعر', 'error'); return; }
            const btn = this;
            const restore = setButtonLoading(btn, 'جاري الإضافة...');
            showPageLoading('جاري إضافة المنتج...');
            try {
                const r = push(ref(database, 'products'));
                const imageMeta = window.selectedProductImageMeta || {};
                await set(r, { name, price, ...(cost > 0 ? { costPrice: cost } : {}), finalPrice: calculateFinalPrice(price, currentDiscountType, dv), category, quantity: qty, initialStock: qty, barcode: barcode || '', description: desc, image: img, cloudinary_public_id: imageMeta.public_id || '', cloudinary_delete_token: imageMeta.delete_token || '', discountType: currentDiscountType, discountValue: dv, createdAt: Date.now(), ...window.readDetailsFields('prod') });
                window.resetAddProductForm();
                window.switchTab('products');
                showToast(`🎉 تم إضافة "${name}"` + (price !== basePrice ? ` بسعر ${price.toFixed(2)} ج (الأساسي ${basePrice.toFixed(2)})` : ''));
            } catch (e) {
                try {
                    const token = window.selectedProductImageMeta?.delete_token;
                    if (token) await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/delete_by_token`, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ token }) });
                } catch (_) {}
                showToast(`❌ ${e.message}`, 'error');
            }
            finally { restore?.(); hidePageLoading(); }
        });

        document.getElementById('editProductModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeEditModal(); });
        document.getElementById('rejectModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeRejectModal(); });
        document.getElementById('addCouponModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeAddCouponModal(); });
        document.getElementById('editCouponModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeEditCouponModal(); });
        document.getElementById('returnModal')?.addEventListener('click', function(e) { if (e.target === this) window.closeReturnModal(); });
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape') {
                window.closeEditModal(); window.closeRejectModal(); window.closeAddCouponModal();
                window.closeEditCouponModal(); window.closePromoModal(); window.closeReturnModal(); window.closeBarcodeCamera();
            }
        });
        document.getElementById('loginPassword')?.addEventListener('keydown', function(e) { if (e.key === 'Enter') window.loginAdmin(); });
        document.getElementById('loginBtn')?.addEventListener('click', function(e) { e.preventDefault(); window.loginAdmin(); });

        const ua = document.getElementById('imgUploadArea');
        if (ua) {
            ['dragenter','dragover','dragleave','drop'].forEach(en => ua.addEventListener(en, (e) => { e.preventDefault(); e.stopPropagation(); }));
            ['dragenter','dragover'].forEach(en => ua.addEventListener(en, () => ua.classList.add('drag-over')));
            ['dragleave','drop'].forEach(en => ua.addEventListener(en, () => ua.classList.remove('drag-over')));
            ua.addEventListener('drop', (e) => {
                const f = e.dataTransfer.files[0];
                if (f && f.type.startsWith('image/')) {
                    if (f.size > 10 * 1024 * 1024) { showToast('⚠️ حجم كبير', 'error'); return; }
                    const inp = document.getElementById('prodImageInput');
                    const dt = new DataTransfer();
                    dt.items.add(f);
                    inp.files = dt.files;
                    inp.dispatchEvent(new Event('change'));
                }
            });
        }
        const pu = document.getElementById('promoUploadArea');
        if (pu) {
            ['dragenter','dragover','dragleave','drop'].forEach(en => pu.addEventListener(en, (e) => { e.preventDefault(); e.stopPropagation(); }));
            ['dragenter','dragover'].forEach(en => pu.addEventListener(en, () => pu.classList.add('drag-over')));
            ['dragleave','drop'].forEach(en => pu.addEventListener(en, () => pu.classList.remove('drag-over')));
            pu.addEventListener('drop', (e) => {
                const f = e.dataTransfer.files[0];
                if (f && f.type.startsWith('image/')) {
                    if (f.size > 5 * 1024 * 1024) { showToast('⚠️ حجم كبير', 'error'); return; }
                    const inp = document.getElementById('promoImageInput');
                    const dt = new DataTransfer();
                    dt.items.add(f);
                    inp.files = dt.files;
                    inp.dispatchEvent(new Event('change'));
                }
            });
        }

        // ============================================================
        // ===== Auth =====
        // ============================================================
        async function showAdmin() {
            document.getElementById('loginFullscreen')?.classList.add('hidden');
            document.getElementById('adminBar').style.display = 'flex';
            document.getElementById('mainContent').style.display = 'block';
            if (!firebaseReady) { showLogin(); return; }
            if (!productsListener) setupProducts();
            // تحميل إعداد الرسائل أولاً حتى لا تُرسل رسالة تلقائية قبل معرفة حالة زر التفعيل/الإيقاف.
            await Promise.allSettled([loadMessageAutomationSettings(), loadInvoiceSettings()]);
            if (!window._ordersSetup) { setupOrders(); window._ordersSetup = true; }
            setupVendorListeners();
            setupPushDatabaseNotifications();
            updateNotificationButton();
            if ('Notification' in window && Notification.permission === 'granted') {
                // تأكيد صف pushSubs عند كل فتح للوحة (لو المستخدم مسح بيانات الموقع أو غيّر الجهاز)
                getPushServiceWorkerRegistration()
                    .then(sw => { if (sw) return ensureOrderAlertSubscription(sw); })
                    .catch(e => console.warn('Order alert re-subscribe failed:', e));
                initFirebaseMessaging().then(async (ok) => {
                    if (!ok) return;
                    const sw = await getPushServiceWorkerRegistration();
                    if (!sw) return;
                    try {
                        const options = { serviceWorkerRegistration: sw };
                        if (FCM_VAPID_KEY) options.vapidKey = FCM_VAPID_KEY;
                        const token = await getToken(messaging, options);
                        if (token) await savePushToken(token);
                        updateNotificationButton();
                    } catch (e) {
                        console.warn('Silent FCM token refresh failed:', e);
                    }
                });
            }
            startOrderRetentionWatcher();
            Promise.allSettled([
                loadLogo(), loadStoredAnalytics(), loadMessageLog(), loadWalletSettings(), loadInvoiceSettings(), loadMessageAutomationSettings(),
                loadCoupons(), loadFlashSaleSettings(), loadAboutSettings(), loadContactSettings(),
                loadClientMessages(), loadPromoSlides(), loadReturns(), loadReturnRequests()
            ]).then(() => { 
                updateReturnsBadge();
                
                // ✅ استئناف المؤقتات للطلبات المكتملة
                const now = Date.now();
                returnRequestsCache.forEach(r => {
                    if (r.status === 'completed' && r.completedAt) {
                        const elapsed = now - r.completedAt;
                        if (elapsed > DELETE_FROM_PAGE_MINUTES * 60 * 1000) {
                            hiddenReturnRequestIds.add(r.id);
                        } else if (!hideReturnFromPageTimers[r.id]) {
                            scheduleHideReturnFromPage(r.id, r.completedAt);
                        }
                        if (elapsed > DELETE_FROM_DB_HOURS * 60 * 60 * 1000) {
                            deleteReturnRequestFromDB(r.id);
                        } else if (!deleteReturnFromDBTimers[r.id]) {
                            scheduleDeleteReturnFromDB(r.id, r.completedAt);
                        }
                    }
                });
                window.renderReturnsContent();
            });
            renderOrders(); renderProducts(); updateStats();
            updateMonthlySales().then(() => setTimeout(() => updateAnalyticsCache(), 800));
            if (!window._couponInterval) window._couponInterval = setInterval(() => checkCouponStatus(), 60000);
        }
        function showLogin() {
            document.getElementById('loginFullscreen')?.classList.remove('hidden');
            document.getElementById('adminBar').style.display = 'none';
            document.getElementById('mainContent').style.display = 'none';
        }
        window.loginAdmin = async () => {
            const e = document.getElementById('loginEmail')?.value.trim() || '';
            const p = document.getElementById('loginPassword')?.value || '';
            const er = document.getElementById('loginError');
            const b = document.getElementById('loginBtn');
            if (er) { er.textContent = ''; er.style.display = 'none'; }
            if (!e || !p) { if (er) { er.textContent = '❌ أدخل البريد وكلمة المرور'; er.style.display = 'block'; } return; }
            if (!firebaseReady || !auth) { if (er) { er.textContent = '❌ تعذر تشغيل Firebase'; er.style.display = 'block'; } return; }
            if (b) { b.disabled = true; b.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> جاري الدخول...'; }
            try {
                await setPersistence(auth, browserSessionPersistence);
                const cred = await signInWithEmailAndPassword(auth, e, p);
                const uid = cred?.user?.uid || '';
                if (!ADMIN_UIDS.includes(uid)) { await signOut(auth).catch(() => {}); throw new Error('غير مصرح'); }
                if (er) { er.textContent = ''; er.style.display = 'none'; }
                showToast('✅ تم الدخول');
            } catch (ex) {
                if (er) { er.textContent = ex?.message === 'غير مصرح' ? '❌ ليس لديك صلاحية' : firebaseErrorMessage(ex, '❌ فشل الدخول'); er.style.display = 'block'; }
            } finally { if (b) { b.disabled = false; b.innerHTML = '<i class="fa-solid fa-lock"></i> تسجيل الدخول'; } }
        };
        window.logoutAdmin = async () => { if (await window.proConfirm('هل تريد تسجيل الخروج من لوحة التحكم؟', { title: 'تسجيل الخروج', okText: 'خروج' })) { await signOut(auth); showToast('👋 تم الخروج', 'info'); } };

        // عين إظهار / إخفاء كلمة المرور في شاشة الدخول
        (function () {
            const toggle = document.getElementById('loginPasswordToggle');
            const field = document.getElementById('loginPassword');
            if (!toggle || !field) return;
            toggle.addEventListener('click', () => {
                const show = field.type === 'password';
                field.type = show ? 'text' : 'password';
                toggle.innerHTML = `<i class="fa-solid fa-eye${show ? '-slash' : ''}"></i>`;
                const label = show ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور';
                toggle.setAttribute('aria-label', label);
                toggle.setAttribute('title', label);
                field.focus({ preventScroll: true });
            });
        })();

        // ===== الجلسة: اللوحة تطلب البريد وكلمة المرور كل مرة تُفتح =====
        // الجلسة تتخزن في sessionStorage بدل التخزين الدائم، فبتنتهي مع قفل التطبيق/المتصفح.
        // الإشعارات مش متأثرة: اشتراك Push محفوظ في المتصفح وصفه في pushSubs على السيرفر،
        // ومش مربوط بجلسة الدخول، فالطلبات بتوصل عادي واللوحة مقفولة.
        const ADMIN_SESSION_FLAG = 'pro_admin_session_v1';
        function applyAuthState(u) {
            currentUser = u;
            if (ADMIN_UIDS.includes(u?.uid)) showAdmin();
            else showLogin();
        }
        if (auth) {
            (async () => {
                let newSession = true;
                try {
                    newSession = !sessionStorage.getItem(ADMIN_SESSION_FLAG);
                    sessionStorage.setItem(ADMIN_SESSION_FLAG, '1');
                } catch (_) {}
                try { if (typeof auth.authStateReady === 'function') await auth.authStateReady(); } catch (_) {}
                // أول فتح بعد التحديث: نلغي الجلسة القديمة اللي كانت محفوظة بشكل دائم
                if (newSession && auth.currentUser) { try { await signOut(auth); } catch (_) {} }
                if (!auth.currentUser) { try { await setPersistence(auth, browserSessionPersistence); } catch (_) {} }
                applyAuthState(auth.currentUser);
                onAuthStateChanged(auth, (u) => applyAuthState(u), (error) => {
                    currentUser = null; showLogin();
                    const er = document.getElementById('loginError');
                    if (er) { er.textContent = firebaseErrorMessage(error, '❌ تعذر التحقق'); er.style.display = 'block'; }
                });
            })();
        } else showLogin();

        // ============================================================
        // ===== Initialization =====
        // ============================================================
        window.updateCategoryEmoji();
        window.selectDiscountType('none');

        const origSwitch = window.switchTab;
        window.switchTab = function(n) {
            origSwitch(n);
            if (n === 'products') {
                currentCategoryFilter = 'all'; currentSearchQuery = '';
                const si = document.getElementById('productSearchInput'); if (si) si.value = '';
                document.querySelectorAll('.filter-tag').forEach(b => b.classList.toggle('active', b.dataset.category === 'all'));
                renderProducts();
            }
        };

        // تنظيف المؤقتات عند الخروج
        window.addEventListener('beforeunload', () => {
            cleanupTimers();
            Object.values(hideReturnFromPageTimers).forEach(t => clearTimeout(t));
            Object.values(hideReturnFromPageCountdowns).forEach(i => clearInterval(i));
            Object.values(deleteReturnFromDBTimers).forEach(t => clearTimeout(t));
        });

        console.log('✅ لوحة التحكم بروفيشنال جاهزة');
        console.log('✅ نظام 3 مؤقتات:');
        console.log(`   ⏱️ إخفاء من الصفحة بعد ${DELETE_FROM_PAGE_MINUTES} دقائق`);
        console.log(`   💾 حذف من قاعدة البيانات بعد ${DELETE_FROM_DB_HOURS} ساعة`);
        console.log(`   ↩️ نافذة الاسترجاع للعميل: ${RETURN_WINDOW_HOURS} ساعة`);
        console.log('✅ نظام استرجاع 3 مراحل: pending → approved → completed');
    