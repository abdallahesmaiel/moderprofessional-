
        // EmailJS اختياري: فشل تحميله لا يجب أن يوقف لوحة التحكم أو Firebase.
        window.emailjsReady = false;
        window.addEventListener('load', function () {
            try {
                if (window.emailjs && typeof window.emailjs.init === 'function') {
                    window.emailjs.init("WwsyznCAitoTGWICk");
                    window.emailjsReady = true;
                    console.log('✅ EmailJS initialized');
                } else {
                    console.warn('⚠️ EmailJS library was not loaded; email replies are disabled.');
                }
            } catch (e) {
                window.emailjsReady = false;
                console.warn('⚠️ EmailJS initialization failed:', e);
            }
        });
    