
        (function () {
            if (!('serviceWorker' in navigator)) {
                console.warn('⚠️ Service Worker is not supported in this browser.');
                return;
            }
            if (location.protocol !== 'http:' && location.protocol !== 'https:') {
                console.info('ℹ️ PWA/notifications require HTTP(S); file:// is not supported.');
                return;
            }

            window.addEventListener('load', function () {
                navigator.serviceWorker.register('./sw.js', {
                    scope: './',
                    updateViaCache: 'none'
                }).then(function (registration) {
                    // Store the exact registration for Firebase Messaging.
                    window.pushServiceWorkerRegistration = registration;
                    registration.update().catch(function () {});
                    console.log('✅ PWA Service Worker registered');
                    try {
                        if (typeof pushRegistration !== 'undefined') pushRegistration = registration;
                    } catch (_) {}
                    try { updateNotificationButton(); } catch (_) {}
                }).catch(function (error) {
                    // Registration failure must never stop the admin panel.
                    console.warn('⚠️ PWA Service Worker registration failed:', error);
                    try {
                        const btn = document.getElementById('enableNotificationsBtn');
                        if (btn) btn.title = 'تأكد أن sw.js موجود على نفس مسار index.html وأن الموقع يعمل عبر HTTPS أو localhost';
                    } catch (_) {}
                });
            });
        })();
    