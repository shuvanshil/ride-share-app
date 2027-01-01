importScripts("https://www.gstatic.com/firebasejs/10.8.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging-compat.js");

firebase.initializeApp({
    apiKey: "AIzaSyD_mNOtbXCYucI--drFUMtp40MIIADSDfU",
    authDomain: "tripura-rideshare.firebaseapp.com",
    projectId: "tripura-rideshare",
    storageBucket: "tripura-rideshare.firebasestorage.app",
    messagingSenderId: "678756320479",
    appId: "1:678756320479:web:3861739b218640bb3fd56a"
});

const messaging = firebase.messaging();
const CACHE_VERSION = "liphtup-v2.9.1-20270101";
const ROLE_CACHE_NAME = "liphtup-user-role-cache";
const IS_CAPACITOR_LOCAL_ORIGIN = self.location.protocol === "https:" && self.location.hostname === "localhost";
const BASE_URL = new URL("./", self.location.href);
const OFFLINE_URL = new URL("/offline.html", BASE_URL).href;
const APP_SHELL = [
    "/offline.html",
    "/index.html",
    "/driver.html",
    "/driver-service.html",
    "/driver-dashboard.html",
    "/driver-payments.html",
    "/services.html",
    "/profile.html",
    "/history.html",
    "/login.html",
    "/about.html",
    "/contact.html",
    "/privacy.html",
    "/terms.html",
    "/help.html",
    "/safety.html",
    "/track.html",
    "manifest.webmanifest",
    "fare-policy.config.json",
    "favicon.ico",
    "css/bootstrap.min.css",
    "css/style.css",
    "css/base/main.css",
    "css/passenger/booking.css",
    "css/passenger/feedback.css",
    "css/driver/driver.css",
    "css/driver/driver-status-modal.css",
    "css/driver-service.css",
    "css/driver-dashboard.css",
    "css/track.css",
    "css/shared/pages.css",
    "js/platform/firebase-init.js",
    "js/platform/routes.js",
    "js/platform/wake-lock.js",
    "js/platform/notifications.js",
    "js/platform/geolocation.js",
    "js/platform/share.js",
    "js/platform/storage.js",
    "js/platform/native-bridge.js",
    "js/bootstrap.bundle.min.js",
    "js/shared/auth.js",
    "js/passenger/passenger-app.js",
    "js/passenger/passenger-fare-summary.js",
    "js/passenger/passenger-feedback.js",
    "js/driver/driver-onboarding.js",
    "js/driver/driver-service.js",
    "js/driver/driver-dashboard.js",
    "js/shared/services.js",
    "js/shared/profile.js",
    "js/shared/history.js",
    "js/shared/login.js",
    "js/map/map-core.js",
    "js/shared/fare-policy.js",
    "js/shared/dialog.js",
    "js/shared/navigation.js",
    "js/shared/pwa.js",
    "js/shared/messaging.js",
    "assets/icons/liphtup-icon-180.png",
    "assets/icons/liphtup-icon-192.png",
    "assets/icons/liphtup-icon-512.png",
    "assets/icons/liphtup-icon-1024.png",
    "assets/icons/liphtup-icon-maskable-512.png",
    "assets/icons/favicon-32.png",
    "assets/icons/favicon-16.png",
    "assets/branding/liphtup-logo.jpeg",
    "assets/vehicle-markers/bike-marker.png",
    "assets/vehicle-markers/auto-marker.png",
    "assets/vehicle-markers/bike-card.png",
    "assets/vehicle-markers/auto-card.png",
    "assets/icons/info-icon.png",
    "assets/hero banner.png",
    "assets/backgrounds/unakoti background image.jpg",
    "assets/backgrounds/railway background.jpeg"
].map((path) => new URL(path, BASE_URL).href);

self.addEventListener("install", (event) => {
    self.skipWaiting();
    // Inside Capacitor Android (https://localhost), assets are already bundled locally in the APK;
    // do not duplicate them into CacheStorage where they can go stale across APK updates.
    if (IS_CAPACITOR_LOCAL_ORIGIN) {
        return;
    }
    // Pre-cache each app-shell file independently in the background so one slow
    // or missing asset never blocks serviceWorker.ready or push token registration.
    event.waitUntil(
        caches.open(CACHE_VERSION)
            .then((cache) => Promise.all(
                APP_SHELL.map((url) => cache.add(url).catch((error) => {
                    console.warn("Service worker: could not pre-cache", url, error);
                }))
            ))
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys
                    .filter((key) => key !== ROLE_CACHE_NAME && (IS_CAPACITOR_LOCAL_ORIGIN || key !== CACHE_VERSION))
                    .map((key) => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

async function networkFirst(request) {
    const cache = await caches.open(CACHE_VERSION);
    try {
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
    } catch {
        return await cache.match(request, { ignoreSearch: true }) || await cache.match(OFFLINE_URL);
    }
}

async function staleWhileRevalidate(request) {
    const cache = await caches.open(CACHE_VERSION);
    const cached = await cache.match(request);
    if (cached) {
        fetch(request).then((response) => {
            if (response && response.ok) cache.put(request, response.clone());
        }).catch(() => null);
        return cached;
    }
    try {
        const response = await fetch(request);
        if (response && response.ok) cache.put(request, response.clone());
        return response;
    } catch {
        return await cache.match(request, { ignoreSearch: true }) || Response.error();
    }
}

self.addEventListener("fetch", (event) => {
    // On Capacitor Android (https://localhost), always let WebViewAssetLoader serve bundled APK files directly
    if (IS_CAPACITOR_LOCAL_ORIGIN) return;

    const request = event.request;
    if (request.method !== "GET") return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.includes("/api/")) return;
    if (url.pathname.startsWith("/admin")) return;

    if (request.mode === "navigate") {
        event.respondWith(networkFirst(request));
        return;
    }

    // Use networkFirst for CSS/JS/manifest so website updates appear immediately on first load
    if (["style", "script"].includes(request.destination)
        || url.pathname.endsWith(".css")
        || url.pathname.endsWith(".js")
        || url.pathname.endsWith(".webmanifest")) {
        event.respondWith(networkFirst(request));
        return;
    }

    if (["image", "font"].includes(request.destination)) {
        event.respondWith(staleWhileRevalidate(request));
    }
});

let currentWorkerRole = "passenger";

async function getStoredUserRole() {
    try {
        // 1. Check open client windows
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
            if (client.url && (client.url.includes('/driver') || client.url.includes('/driver.html') || client.url.includes('/driver-service') || client.url.includes('/driver-dashboard') || client.url.includes('/driver-payments'))) {
                return 'driver';
            }
        }
        // 2. Check cached role record
        const cache = await caches.open('liphtup-user-role-cache');
        const match = await cache.match('/__liphtup_user_role__');
        if (match) {
            const role = (await match.text()).trim().toLowerCase();
            if (role) return role;
        }
    } catch (e) {
        console.warn('Failed to read stored role in SW:', e);
    }
    return currentWorkerRole || 'passenger';
}

async function setStoredUserRole(role) {
    currentWorkerRole = String(role || '').toLowerCase().trim();
    try {
        const cache = await caches.open('liphtup-user-role-cache');
        await cache.put('/__liphtup_user_role__', new Response(currentWorkerRole, {
            headers: { 'Content-Type': 'text/plain' }
        }));
    } catch (e) {
        console.warn('Failed to persist role in SW cache:', e);
    }
}

self.addEventListener("message", (event) => {
    if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
    if (event.data?.type === "SET_USER_ROLE") {
        event.waitUntil(setStoredUserRole(event.data.role));
    }
});

function getRideNotificationUrl(data = {}) {
    if (data.url) {
        try {
            return new URL(data.url, BASE_URL).href;
        } catch (e) {
            return data.url;
        }
    }
    const rideId = data.rideId || data.ride_id || "";
    if (rideId) {
        const url = new URL("/driver-service.html", BASE_URL);
        url.searchParams.set("rideId", rideId);
        url.searchParams.set("from", "push");
        return url.href;
    }
    return new URL("/index.html", BASE_URL).href;
}

const recentNotifications = new Map();
const SW_DEDUP_WINDOW_MS = 5000;

async function showRideNotification(payload = {}) {
    const data = payload.data || {};
    const notification = payload.notification || {};
    const title = notification.title || data.title || "LiphtUp Alert";
    const body = notification.body || data.body || "You have a new update in LiphtUp.";

    const targetUrl = getRideNotificationUrl(data);
    const tag = data.tag || (data.rideId ? `liphtup-ride-${data.rideId}` : (data.requestId ? `liphtup-req-${data.requestId}` : "liphtup-general"));

    // Prevent duplicate alerts from firing both onBackgroundMessage and raw push events
    const dedupKey = data.eventId || payload.messageId || (tag + "::" + title);
    const now = Date.now();
    if (dedupKey && recentNotifications.has(dedupKey)) {
        if (now - recentNotifications.get(dedupKey) < SW_DEDUP_WINDOW_MS) {
            console.log("SW: Suppressed duplicate notification for:", dedupKey);
            return;
        }
    }
    if (dedupKey) {
        recentNotifications.set(dedupKey, now);
        if (recentNotifications.size > 50) {
            for (const [k, v] of recentNotifications.entries()) {
                if (now - v > SW_DEDUP_WINDOW_MS * 2) recentNotifications.delete(k);
            }
        }
    }

    const isAdminBroadcast = data.source === "admin_broadcast" || Boolean(data.broadcastId);
    const isRideRequestPush = !isAdminBroadcast && (
        data.type === "ride_request"
        || data.type === "ride_offer"
        || data.type === "NEW_PASSENGER_AVAILABLE"
        || data.type === "ride_dispatch"
        || data.type === "share_ride"
        || data.type === "share_addon"
        || (targetUrl && targetUrl.includes("/driver-service"))
        || (title && (title.toLowerCase().includes("ride request") || title.toLowerCase().includes("new passenger") || title.toLowerCase().includes("share ride") || title.toLowerCase().includes("ride match")))
    );

    if (isRideRequestPush) {
        const role = await getStoredUserRole();
        if (role !== "driver") {
            console.log("Service Worker: Suppressing driver ride request push for passenger/guest account. Active role is:", role);
            return;
        }
    }

    if (data.type === "RIDE_CANCELLED") {
        const rId = data.rideId || data.ride_id;
        if (rId) {
            try {
                const notifications = await self.registration.getNotifications({ tag: `liphtup-ride-${rId}` });
                notifications.forEach((n) => n.close());
            } catch (e) {}
        }
        try {
            const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
            clientList.forEach((client) => {
                client.postMessage({ type: "RIDE_CANCELLED", rideId: rId, ...data });
            });
        } catch (e) {}
        const shouldShowAlert = data.wasAccepted === "true" || data.wasAccepted === true || data.showAlert === "true" || data.showAlert === true;
        if (!shouldShowAlert) {
            return;
        }
    }

    if (isAdminBroadcast) {
        try {
            const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
            clientList.forEach((client) => {
                client.postMessage({
                    type: "BROADCAST_NOTIFICATION",
                    payload: {
                        id: data.notificationId || "",
                        broadcastId: data.broadcastId || "",
                        eventId: data.eventId || "",
                        title,
                        body,
                        deepLink: targetUrl,
                        tag,
                    },
                });
            });
        } catch (e) {}
    }

    return self.registration.showNotification(title, {
        body,
        icon: new URL("assets/icons/liphtup-icon-192.png", BASE_URL).href,
        badge: new URL("assets/icons/liphtup-icon-192.png", BASE_URL).href,
        tag: tag,
        renotify: true,
        requireInteraction: true,
        vibrate: [350, 180, 350, 180, 700],
        data: {
            ...data,
            url: targetUrl
        },
        actions: [
            { action: "open", title: "Open" }
        ]
    });
}

messaging.onBackgroundMessage((payload) => {
    return showRideNotification(payload);
});

self.addEventListener("push", (event) => {
    if (!event.data) return;
    try {
        const payload = event.data.json();
        event.waitUntil(showRideNotification(payload));
    } catch (e) {
        try {
            const text = event.data.text();
            event.waitUntil(showRideNotification({ notification: { body: text } }));
        } catch (err) {
            console.warn("Service worker push event error:", err);
        }
    }
});

self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const targetUrl = event.notification.data?.url || new URL("/index.html", BASE_URL).href;

    event.waitUntil((async () => {
        const clientList = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const sameOriginClient = clientList.find((client) => new URL(client.url).origin === self.location.origin);
        if (sameOriginClient) {
            await sameOriginClient.focus();
            if (targetUrl && sameOriginClient.url !== targetUrl) {
                await sameOriginClient.navigate(targetUrl);
            }
            return;
        }
        await self.clients.openWindow(targetUrl);
    })());
});

