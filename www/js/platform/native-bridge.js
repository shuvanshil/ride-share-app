// native-bridge.js
// Runs ONLY inside the Capacitor Android app (no-op on the regular website/PWA).
// Patches window.fetch to redirect relative API calls to the production server.
(function () {
    'use strict';

    if (window.LIPHTUP_NATIVE_BRIDGE_INITIALIZED) return;
    window.LIPHTUP_NATIVE_BRIDGE_INITIALIZED = true;

    // Default to false. Injected interface or evaluateJavascript will override.
    window.LIPHTUP_NATIVE_FIREBASE_READY = window.LIPHTUP_NATIVE_FIREBASE_READY || false;

    var Cap = window.Capacitor;
    // Robust detection for Capacitor environment
    var isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform())
        || window.location.protocol === 'capacitor:'
        || navigator.userAgent.includes('Capacitor');

    window.LIPHTUP_IS_NATIVE = isNative;

    /**
     * Robust check for current page name, handling Capacitor's various path formats.
     */
    window.isCurrentPage = function(pageName) {
        var path = window.location.pathname.toLowerCase();
        var search = pageName.toLowerCase();
        // Handle exact matches, matches with extensions, and Capacitor root-less paths
        return path.endsWith('/' + search) ||
               path.endsWith('/' + search + '.html') ||
               path === search ||
               path === '/' + search;
    };

    if (!isNative) {
        console.log('[native-bridge] standard web environment.');
        return;
    }

    console.log('[native-bridge] native environment detected.');

    // Production API origin.
    var API_BASE = 'https://liphtup.in';

    // --- Fetch Patch ----------------------------------------------------------
    // Redirects all /api/... calls to the production server.
    var originalFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        try {
            var url = typeof input === 'string' ? input : (input && input.url);
            var origin = window.location.origin;

            // Detect paths like "/api/..."
            if (typeof url === 'string' && url.charAt(0) === '/' && !url.startsWith('//')) {
                if (url.startsWith('/api/')) {
                    var targetUrl = API_BASE + url;
                    console.log('[native-bridge] redirecting API:', url, '->', targetUrl);
                    if (typeof input === 'string') {
                        return originalFetch(targetUrl, init);
                    } else {
                        return originalFetch(new Request(targetUrl, input), init);
                    }
                }
            }

            // Detect absolute paths to local origin that start with /api/
            if (typeof url === 'string' && url.startsWith(origin + '/api/')) {
                var path = url.substring(origin.length);
                var targetUrl = API_BASE + path;
                console.log('[native-bridge] redirecting absolute local API:', path, '->', targetUrl);
                if (typeof input === 'string') {
                    return originalFetch(targetUrl, init);
                } else {
                    return originalFetch(new Request(targetUrl, input), init);
                }
            }
        } catch (patchError) {
            console.error('[native-bridge] fetch patch error:', patchError);
        }
        return originalFetch(input, init);
    };

    document.addEventListener('DOMContentLoaded', function () {
        var Plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
        var Push = Plugins.PushNotifications;
        var AppPlugin = Plugins.App;
        var StatusBarPlugin = Plugins.StatusBar;
        var SplashPlugin = Plugins.SplashScreen;

        // --- Status Bar Configuration --------------------------------------------
        if (StatusBarPlugin) {
            try {
                if (typeof StatusBarPlugin.setBackgroundColor === 'function') {
                    StatusBarPlugin.setBackgroundColor({ color: '#1A7A2E' }).catch(function () {});
                }
                if (typeof StatusBarPlugin.setStyle === 'function') {
                    StatusBarPlugin.setStyle({ style: 'DARK' }).catch(function () {});
                }
                if (typeof StatusBarPlugin.setOverlaysWebView === 'function') {
                    StatusBarPlugin.setOverlaysWebView({ overlay: false }).catch(function () {});
                }
            } catch (sbErr) {
                console.warn('[native-bridge] StatusBar init warning:', sbErr);
            }
        }

        // --- Splash Screen Auto-Hide ---------------------------------------------
        if (SplashPlugin && typeof SplashPlugin.hide === 'function') {
            try {
                SplashPlugin.hide({ fadeOutDuration: 300 }).catch(function () {});
            } catch (spErr) {
                console.warn('[native-bridge] SplashScreen.hide warning:', spErr);
            }
        }

        // --- Hardware Back Button Handler ----------------------------------------
        if (AppPlugin && typeof AppPlugin.addListener === 'function') {
            AppPlugin.addListener('backButton', function (status) {
                console.log('[native-bridge] Hardware back button pressed, canGoBack:', status && status.canGoBack);

                // 1. Check for closable visible modals / dialogs / drawers
                var openModals = document.querySelectorAll('.modal.show, .modal-layer:not(.d-none), .py-modal-overlay:not(.d-none):not(.non-closable), .custom-flow-modal:not(.d-none), .history-detail-modal:not(.d-none), .driver-status-modal-overlay.closable:not(.d-none)');
                if (openModals && openModals.length > 0) {
                    var topModal = openModals[openModals.length - 1];
                    var closeBtn = topModal.querySelector('.btn-close, .modal-close-btn, .py-modal-close, #qr-modal-close-btn, #py-modal-close-btn, [data-bs-dismiss="modal"], .js-close-modal');
                    if (closeBtn) {
                        closeBtn.click();
                        return;
                    }
                    topModal.classList.add('d-none');
                    return;
                }

                // 2. Check if currently on a subpage that should navigate back
                var isRootPage = window.isCurrentPage('index.html') ||
                                 window.isCurrentPage('driver.html') ||
                                 window.isCurrentPage('') ||
                                 window.location.pathname === '/' ||
                                 window.location.pathname.endsWith('/index.html');

                if (!isRootPage) {
                    if (window.history.length > 1) {
                        window.history.back();
                    } else {
                        var role = (window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.getUserRole === 'function')
                            ? window.LiphtUpNativeStatus.getUserRole()
                            : '';
                        var fallbackHome = (role === 'driver') ? '/driver.html' : '/index.html';
                        window.location.href = fallbackHome;
                    }
                    return;
                }

                // 3. On root page: exit app gracefully
                if (typeof AppPlugin.exitApp === 'function') {
                    AppPlugin.exitApp();
                }
            });
        }

        function toPlatformNativeUrl(url) {
            if (!url || typeof url !== 'string') return url;
            if (window.getPlatformUrl) return window.getPlatformUrl(url);
            try {
                if (/^https?:\/\/(www\.)?liphtup\.in/i.test(url)) {
                    const parsed = new URL(url);
                    url = parsed.pathname + parsed.search + parsed.hash;
                }
            } catch (e) {}
            const match = url.match(/^([^?#]*)(.*)$/);
            let path = match ? match[1] : url;
            const rest = match ? match[2] : '';
            if ((path === '/driver' || path === 'driver' || path === '/driver.html' || path === 'driver.html') && rest.includes('rideId=')) {
                path = '/driver-service.html';
            } else if (path === '/driver-service' || path === 'driver-service') {
                path = '/driver-service.html';
            } else if (!path.endsWith('.html') && !/^https?:\/\//i.test(path)) {
                if (path === '' || path === '/') path = '/index.html';
                else path = path.replace(/\/$/, '') + '.html';
            }
            return path + rest;
        }

        var lastNavTarget = '';
        var lastNavTimestamp = 0;
        function safeNavigate(target) {
            if (!target) return;
            var now = Date.now();
            if (target === lastNavTarget && (now - lastNavTimestamp) < 2000) {
                return;
            }
            lastNavTarget = target;
            lastNavTimestamp = now;
            var current = window.location.pathname + window.location.search;
            if (current === target || (current + '.html') === target || current === (target + '.html')) {
                return;
            }
            if (window.navigateToPage) {
                window.navigateToPage(target);
            } else {
                window.location.href = target;
            }
        }

        // --- Pending Notification / Deep Link Dispatch --------------------------
        if (window.LiphtUpNativeStatus) {
            try {
                if (typeof window.LiphtUpNativeStatus.consumePendingNotificationUrl === 'function') {
                    var pendingUrl = window.LiphtUpNativeStatus.consumePendingNotificationUrl();
                    if (pendingUrl && pendingUrl.length > 0) {
                        console.log('[native-bridge] consuming pending notification url:', pendingUrl);
                        safeNavigate(toPlatformNativeUrl(pendingUrl));
                    }
                }
                if (typeof window.LiphtUpNativeStatus.consumePendingRideId === 'function') {
                    var pendingRide = window.LiphtUpNativeStatus.consumePendingRideId();
                    if (pendingRide && pendingRide.length > 0) {
                        console.log('[native-bridge] consuming pending ride id:', pendingRide);
                        safeNavigate(toPlatformNativeUrl('/driver-service.html?rideId=' + encodeURIComponent(pendingRide) + '&from=push'));
                    }
                }
            } catch (e) {
                console.warn('[native-bridge] pending url error:', e);
            }
        }

        // Auto-detect driver vs passenger pages and sync native role
        if (window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.setUserRole === 'function') {
            if (window.isCurrentPage && (window.isCurrentPage('driver.html') || window.isCurrentPage('driver-service.html') || window.isCurrentPage('driver-dashboard.html') || window.isCurrentPage('driver-payments.html'))) {
                window.LiphtUpNativeStatus.setUserRole('driver');
                console.log('[native-bridge] auto-set native user_role to driver');
            }
            // NOTE: never infer 'passenger' from the URL. Shared pages (profile, history,
            // login, index cold start) are used by drivers too; the authenticated profile
            // role is set explicitly by auth/login code.
        }

        // --- Push Notification Handlers (Global) ---------------------------------
        if (Push) {
            Push.addListener('pushNotificationReceived', function (notification) {
                console.log('[native-bridge] push received:', notification);
            });

            Push.addListener('pushNotificationActionPerformed', function (notification) {
                console.log('[native-bridge] push action:', notification);
                var data = (notification && notification.notification && notification.notification.data) || {};
                if (data.url) {
                    safeNavigate(toPlatformNativeUrl(data.url));
                } else if (data.rideId) {
                    safeNavigate(toPlatformNativeUrl('/driver-service.html?rideId=' + encodeURIComponent(data.rideId) + '&from=push'));
                }
            });
        }

        // --- Native Bridge for App Logic (Push Registration & Role Sync) ---------
        window.LiphtUpNative = {
            setUserRole: function (role) {
                if (window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.setUserRole === 'function') {
                    window.LiphtUpNativeStatus.setUserRole(role);
                }
            },
            registerPushNotifications: function () {
                if (!Push) return Promise.reject(new Error("push-unsupported"));

                return Push.checkPermissions().then(function (perm) {
                    if (perm.receive !== 'granted') {
                        return Push.requestPermissions();
                    }
                    return perm;
                }).then(function (perm) {
                    if (perm.receive !== 'granted') {
                        throw new Error("permission-denied");
                    }

                    return new Promise(function (resolve, reject) {
                        var settled = false;
                        // Start the registration timeout only AFTER the permission prompt has resolved
                        // so taking time to tap "Allow" never causes a premature timeout.
                        var timeoutTimer = setTimeout(function () {
                            if (settled) return;
                            settled = true;
                            console.warn('[native-bridge] push registration timed out (non-fatal)');
                            resolve(null);
                        }, 15000);

                        Push.removeAllListeners();

                        Push.addListener('pushNotificationReceived', function (notification) {
                            console.log('[native-bridge] push received:', notification);
                            try {
                                window.dispatchEvent(new CustomEvent('liphtup-native-push', { detail: notification }));
                            } catch (e) {}
                        });
                        Push.addListener('pushNotificationActionPerformed', function (notification) {
                            console.log('[native-bridge] push action:', notification);
                            var data = (notification && notification.notification && notification.notification.data) || {};
                            if (data.url) {
                                const target = toPlatformNativeUrl(data.url);
                                if (window.navigateToPage) {
                                    window.navigateToPage(target);
                                } else {
                                    window.location.href = target;
                                }
                            } else if (data.rideId) {
                                const targetUrl = toPlatformNativeUrl('/driver-service.html?rideId=' + encodeURIComponent(data.rideId) + '&from=push');
                                if (window.navigateToPage) {
                                    window.navigateToPage(targetUrl);
                                } else {
                                    window.location.href = targetUrl;
                                }
                            }
                        });

                        Push.addListener('registration', function (token) {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timeoutTimer);
                            console.log('[native-bridge] push registered:', token.value);
                            if (window.LiphtUpNativeStatus && typeof window.LiphtUpNativeStatus.clearPendingPushToken === 'function') {
                                try { window.LiphtUpNativeStatus.clearPendingPushToken(); } catch (e) {}
                            }
                            resolve(token.value);
                        });

                        Push.addListener('registrationError', function (error) {
                            if (settled) return;
                            settled = true;
                            clearTimeout(timeoutTimer);
                            console.error('[native-bridge] push error:', error.error);
                            reject(new Error(error.error));
                        });

                        console.log('[native-bridge] attempting native push registration...');
                        try {
                            Push.register();
                        } catch (e) {
                            if (!settled) {
                                settled = true;
                                clearTimeout(timeoutTimer);
                                console.error('[native-bridge] push.register exception:', e);
                                reject(e);
                            }
                        }
                    });
                });
            }
        };

        // --- Push Notification Channels (Android 8.0+) ---------------------------
        if (Plugins.PushNotifications && Plugins.PushNotifications.createChannel) {
            var channels = [
                { id: 'ride_requests', name: 'Ride Requests & Alerts', importance: 5 },
                { id: 'liphtup_wallet_channel', name: 'Wallet & Payments', importance: 3 },
                { id: 'liphtup_driver_channel', name: 'Driver Updates', importance: 3 },
                { id: 'default', name: 'LiphtUp Notifications', importance: 3 }
            ];
            channels.forEach(function(ch) {
                Plugins.PushNotifications.createChannel({
                    id: ch.id,
                    name: ch.name,
                    description: ch.name,
                    importance: ch.importance,
                    visibility: 1,
                    sound: 'default',
                    vibration: true,
                    lights: true
                }).catch(function () {});
            });
        }
    });

    // --- Extension Interceptor ------------------------------------------------
    // Ensures internal links without .html still work (e.g. <a href="/login">)
    document.addEventListener('click', function (event) {
        var anchor = event.target.closest('a');
        if (anchor && anchor.href) {
            try {
                var url = new URL(anchor.href);
                if (url.origin === window.location.origin) {
                    var path = url.pathname;
                    if (path.length > 1 && !path.includes('.') && !path.endsWith('.html')) {
                        event.preventDefault();
                        window.location.href = path + '.html' + url.search + url.hash;
                    }
                }
            } catch (e) {}
        }
    }, true);

    // Diagnostic logging for Logcat
    window.addEventListener('error', function (event) {
        console.error('[native-bridge] JS Error:', event.message, 'at', event.filename, ':', event.lineno);
    });
    window.addEventListener('unhandledrejection', function (event) {
        console.error('[native-bridge] Promise Rejection:', event.reason);
    });
})();
