/**
 * Driver Account Status Modal & Lifecycle Manager
 * Handles: Pending Approval, Approved, Rejected, Suspended, Blocked
 * Features: Server persistence, live realtime sync, i18n support, state-themed modals.
 */

import { getAuthToken } from "../shared/auth.js";

function getI18nText(key, fallback) {
    if (window.LiphtUpI18n && typeof window.LiphtUpI18n.t === "function") {
        return window.LiphtUpI18n.t(key, fallback);
    }
    return fallback;
}

const STATE_PALETTES = {
    approved: {
        cloud: "#DCFCE7",
        sparkle: "#22C55E",
        cardStroke: "#16A34A",
        tab: "#16A34A",
        avatar: "#15803D",
        line1: "#15803D",
        line2: "#4ADE80",
        line3: "#16A34A",
        footerLine: "#BBF7D0",
    },
    rejected: {
        cloud: "#FEE2E2",
        sparkle: "#F87171",
        cardStroke: "#EF4444",
        tab: "#EF4444",
        avatar: "#B91C1C",
        line1: "#991B1B",
        line2: "#FCA5A5",
        line3: "#B91C1C",
        footerLine: "#FECACA",
    },
    suspended: {
        cloud: "#FFEDD5",
        sparkle: "#FB923C",
        cardStroke: "#F97316",
        tab: "#F97316",
        avatar: "#C2410C",
        line1: "#9A3412",
        line2: "#FDBA74",
        line3: "#C2410C",
        footerLine: "#FED7AA",
    },
    blocked: {
        cloud: "#FEE2E2",
        sparkle: "#EF4444",
        cardStroke: "#DC2626",
        tab: "#991B1B",
        avatar: "#7F1D1D",
        line1: "#7F1D1D",
        line2: "#F87171",
        line3: "#991B1B",
        footerLine: "#FECACA",
    },
    pending_review: {
        cloud: "#FEF3C7",
        sparkle: "#F59E0B",
        cardStroke: "#F59E0B",
        tab: "#F59E0B",
        avatar: "#B45309",
        line1: "#92400E",
        line2: "#FCD34D",
        line3: "#B45309",
        footerLine: "#FDE68A",
    },
};

export function buildDriverStatusSvg(state) {
    const p = STATE_PALETTES[state] || STATE_PALETTES.pending_review;
    let badgeSvg = "";
    let extraAccents = "";

    switch (state) {
        case "approved":
            extraAccents = `
                <circle cx="28" cy="34" r="3.5" fill="#22C55E"/>
                <circle cx="170" cy="30" r="3" fill="#FACC15"/>
                <rect x="158" y="18" width="6" height="6" rx="1.5" transform="rotate(20 158 18)" fill="#38BDF8"/>
                <rect x="30" y="92" width="5" height="5" rx="1.5" transform="rotate(-15 30 92)" fill="#F97316"/>
                <path d="M174 66 L174 74 M170 70 L178 70" stroke="#16A34A" stroke-width="2.2" stroke-linecap="round"/>
            `;
            badgeSvg = `
                <circle cx="138" cy="98" r="18" fill="#16A34A"/>
                <path d="M130 98 L135 103 L146 92" stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
            `;
            break;
        case "rejected":
            badgeSvg = `
                <circle cx="138" cy="98" r="18" fill="#EF4444"/>
                <path d="M131 91 L145 105 M145 91 L131 105" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/>
            `;
            break;
        case "suspended":
            badgeSvg = `
                <circle cx="138" cy="98" r="18" fill="#F97316"/>
                <path d="M134 91 V105 M142 91 V105" stroke="#FFFFFF" stroke-width="3.5" stroke-linecap="round"/>
            `;
            break;
        case "blocked":
            badgeSvg = `
                <circle cx="138" cy="98" r="18" fill="#DC2626"/>
                <circle cx="138" cy="98" r="10.5" fill="none" stroke="#FFFFFF" stroke-width="2.5"/>
                <path d="M130.5 90.5 L145.5 105.5" stroke="#FFFFFF" stroke-width="2.5" stroke-linecap="round"/>
            `;
            break;
        case "pending_review":
        default:
            badgeSvg = `
                <circle cx="138" cy="98" r="18" fill="#F59E0B"/>
                <circle cx="138" cy="98" r="1.5" fill="#FFFFFF"/>
                <path d="M138 89 V98 H144.5" stroke="#FFFFFF" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round"/>
            `;
            break;
    }

    return `
        <svg viewBox="0 0 195 130" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <defs>
                <filter id="lu-badge-shadow" x="110" y="70" width="60" height="60" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
                    <feDropShadow dx="0" dy="4" stdDeviation="3" flood-color="#0F172A" flood-opacity="0.14"/>
                </filter>
            </defs>
            <path d="M45,115 C20,115 10,95 15,70 C10,45 30,25 55,25 C75,10 115,10 135,25 C160,20 185,40 180,70 C188,95 175,115 150,115 Z" fill="${p.cloud}" opacity="0.95"/>

            <path d="M42 42 L42 48 M39 45 L45 45" stroke="${p.sparkle}" stroke-width="2.2" stroke-linecap="round"/>
            <path d="M165 46 L165 52 M162 49 L168 49" stroke="${p.sparkle}" stroke-width="2.2" stroke-linecap="round"/>
            ${extraAccents}

            <rect x="36" y="24" width="124" height="88" rx="14" fill="#FFFFFF" stroke="${p.cardStroke}" stroke-width="3"/>
            <path d="M38 38 C38 28 42 26 50 26 L66 26 C72 26 76 30 76 38 L38 38 Z" fill="${p.tab}"/>

            <circle cx="68" cy="56" r="13" fill="${p.avatar}"/>
            <path d="M52,84 C52,72 59,68 68,68 C77,68 84,72 84,84 Z" fill="${p.avatar}"/>

            <rect x="94" y="48" width="46" height="6" rx="3" fill="${p.line1}"/>
            <rect x="94" y="60" width="38" height="5" rx="2.5" fill="${p.line2}"/>
            <rect x="94" y="72" width="28" height="5" rx="2.5" fill="${p.line3}"/>
            <rect x="52" y="92" width="54" height="4" rx="2" fill="${p.footerLine}"/>

            <g filter="url(#lu-badge-shadow)">
                <circle cx="138" cy="98" r="22" fill="#FFFFFF"/>
                ${badgeSvg}
            </g>
        </svg>
    `;
}

class DriverStatusManager {
    constructor() {
        this.overlayEl = null;
        this.currentProfile = null;
        this.onAcknowledgedCallback = null;
        this.onReappliedCallback = null;
    }

    ensureOverlay() {
        if (this.overlayEl && document.body.contains(this.overlayEl)) {
            return this.overlayEl;
        }

        const existing = document.getElementById("driver-status-modal-overlay");
        if (existing) {
            this.overlayEl = existing;
            return this.overlayEl;
        }

        const overlay = document.createElement("div");
        overlay.id = "driver-status-modal-overlay";
        overlay.className = "driver-status-modal-overlay d-none";
        document.body.appendChild(overlay);
        this.overlayEl = overlay;
        return this.overlayEl;
    }

    hideModal() {
        if (this.overlayEl) {
            this.overlayEl.classList.add("d-none");
            this.overlayEl.innerHTML = "";
        }
    }

    /**
     * Evaluates the driver profile status and renders the appropriate modal.
     * Returns true if a blocking modal is active, false if driver is approved and ready.
     */
    evaluateStatus(profile, { onAcknowledged, onReapplied } = {}) {
        this.currentProfile = profile;
        this.onAcknowledgedCallback = onAcknowledged;
        this.onReappliedCallback = onReapplied;

        const status = profile?.verificationStatus || "pending_review";
        const isAcknowledged =
            profile?.approvalAcknowledged === true ||
            (profile?.approvalAcknowledged === undefined &&
                (Number(profile?.total_completed_trips || profile?.totalCompletedTrips || 0) > 0 ||
                    Number(profile?.lifetime_earnings || profile?.lifetimeEarnings || 0) > 0));

        if (status === "approved" && isAcknowledged) {
            this.hideModal();
            return false;
        }

        this.renderModal(status, profile);
        return true;
    }

    renderModal(status, profile) {
        const overlay = this.ensureOverlay();
        const t = (key, fallback) => getI18nText(key, fallback);
        const safeName = profile?.name ? this.escapeHtml(String(profile.name).split(" ")[0]) : "";

        let pillLabel = "";
        let pillClass = "is-pending";
        let title = "";
        let messageHtml = "";
        let actionsHtml = "";
        let footerHtml = "";

        switch (status) {
            case "approved":
                pillLabel = t("driver.status_pill_approved", "Verified Captain");
                pillClass = "is-approved";
                title = t("driver.status_approved_title", "Congratulations, You're Approved!");
                messageHtml = `
                    <p class="driver-status-message">
                        ${safeName ? `Welcome aboard, <strong>${safeName}</strong>! ` : ""}${this.escapeHtml(
                            t(
                                "driver.status_approved_msg",
                                "Your driver registration has been verified and approved. You can now go online and start accepting rides right away."
                            )
                        )}
                    </p>
                `;
                actionsHtml = `
                    <div class="driver-status-actions">
                        <button id="driver-status-ack-btn" type="button" class="driver-status-btn driver-status-btn-primary">
                            ${this.escapeHtml(t("driver.status_approved_btn", "Start Driving"))}
                        </button>
                    </div>
                `;
                break;

            case "rejected": {
                const reason =
                    profile?.rejectionReason ||
                    t("driver.default_rejection_reason", "Application requirements were not met.");
                pillLabel = t("driver.status_pill_rejected", "Action Needed");
                pillClass = "is-rejected";
                title = t("driver.status_rejected_title", "Registration Not Approved");
                messageHtml = `
                    <p class="driver-status-message">${this.escapeHtml(
                        t(
                            "driver.status_rejected_msg_intro",
                            "We couldn't approve your driver application this time. Please check the feedback below before re-applying."
                        )
                    )}</p>
                    <div class="driver-status-reason-box">
                        <div class="driver-status-reason-title">${this.escapeHtml(t("driver.status_reason_label", "Reason"))}</div>
                        <div class="driver-status-reason-text">${this.escapeHtml(reason)}</div>
                    </div>
                    <p class="driver-status-prompt">${this.escapeHtml(
                        t(
                            "driver.status_rejected_msg_outro",
                            "Once you've reviewed the reason above, tap Re-apply to submit your application again for review."
                        )
                    )}</p>
                `;
                actionsHtml = `
                    <div class="driver-status-actions">
                        <button id="driver-status-reapply-btn" type="button" class="driver-status-btn driver-status-btn-primary">
                            ${this.escapeHtml(t("driver.status_rejected_btn", "Re-apply"))}
                        </button>
                    </div>
                `;
                footerHtml = `
                    <div class="driver-status-footer-links">
                        <a href="/contact.html" class="driver-status-link">${this.escapeHtml(t("common.contact_support", "Contact Support"))}</a>
                        <span class="driver-status-dot">•</span>
                        <button type="button" id="driver-status-logout-btn" class="driver-status-link driver-status-link-btn">${this.escapeHtml(t("common.logout", "Log out"))}</button>
                    </div>
                `;
                break;
            }

            case "suspended": {
                const suspensionReason = profile?.suspensionReason;
                pillLabel = t("driver.status_pill_suspended", "Temporarily Suspended");
                pillClass = "is-suspended";
                title = t("driver.status_suspended_title", "Account Suspended");
                messageHtml = `
                    <p class="driver-status-message">${this.escapeHtml(
                        t(
                            "driver.status_suspended_msg",
                            "Your driver account is temporarily suspended by the LiphtUp team. You cannot accept rides until this is resolved."
                        )
                    )}</p>
                    ${suspensionReason ? `
                        <div class="driver-status-reason-box is-suspended">
                            <div class="driver-status-reason-title">${this.escapeHtml(t("driver.status_reason_label", "Reason"))}</div>
                            <div class="driver-status-reason-text">${this.escapeHtml(suspensionReason)}</div>
                        </div>
                    ` : ""}
                `;
                actionsHtml = `
                    <div class="driver-status-actions">
                        <a href="/contact.html" class="driver-status-btn driver-status-btn-secondary">
                            ${this.escapeHtml(t("common.contact_support", "Contact Support"))}
                        </a>
                    </div>
                `;
                footerHtml = `
                    <div class="driver-status-footer-links">
                        <button type="button" id="driver-status-logout-btn" class="driver-status-link driver-status-link-btn">${this.escapeHtml(t("common.logout", "Log out"))}</button>
                    </div>
                `;
                break;
            }

            case "blocked": {
                const blockingReason = profile?.blockingReason;
                pillLabel = t("driver.status_pill_blocked", "Access Restricted");
                pillClass = "is-blocked";
                title = t("driver.status_blocked_title", "Account Blocked");
                messageHtml = `
                    <p class="driver-status-message">${this.escapeHtml(
                        t(
                            "driver.status_blocked_msg",
                            "Your driver account has been blocked by the administration. Please reach out to support if you believe this is a mistake."
                        )
                    )}</p>
                    ${blockingReason ? `
                        <div class="driver-status-reason-box">
                            <div class="driver-status-reason-title">${this.escapeHtml(t("driver.status_reason_label", "Reason"))}</div>
                            <div class="driver-status-reason-text">${this.escapeHtml(blockingReason)}</div>
                        </div>
                    ` : ""}
                `;
                actionsHtml = `
                    <div class="driver-status-actions">
                        <a href="/contact.html" class="driver-status-btn driver-status-btn-secondary">
                            ${this.escapeHtml(t("common.contact_support", "Contact Support"))}
                        </a>
                    </div>
                `;
                footerHtml = `
                    <div class="driver-status-footer-links">
                        <button type="button" id="driver-status-logout-btn" class="driver-status-link driver-status-link-btn">${this.escapeHtml(t("common.logout", "Log out"))}</button>
                    </div>
                `;
                break;
            }

            case "pending_review":
            default:
                pillLabel = t("driver.status_pill_pending", "Under Review");
                pillClass = "is-pending";
                title = t("driver.status_pending_title", "Verification in Progress");
                messageHtml = `
                    <p class="driver-status-message">
                        ${safeName ? `Thanks for signing up, <strong>${safeName}</strong>! ` : ""}${this.escapeHtml(
                            t(
                                "driver.status_pending_msg",
                                "Our team is reviewing your vehicle and licence details. This screen updates automatically the moment your account is approved."
                            )
                        )}
                    </p>
                    <div class="driver-status-steps" role="list">
                        <div class="driver-status-step is-done" role="listitem">
                            <span class="driver-status-step-dot">✓</span>
                            <span>${this.escapeHtml(t("driver.step_submitted", "Application submitted"))}</span>
                        </div>
                        <div class="driver-status-step is-active" role="listitem">
                            <span class="driver-status-step-dot"></span>
                            <span>${this.escapeHtml(t("driver.step_reviewing", "Admin verification in progress"))}</span>
                        </div>
                        <div class="driver-status-step" role="listitem">
                            <span class="driver-status-step-dot"></span>
                            <span>${this.escapeHtml(t("driver.step_go_online", "Ready to accept rides"))}</span>
                        </div>
                    </div>
                `;
                footerHtml = `
                    <div class="driver-status-footer-links">
                        <a href="/contact.html" class="driver-status-link">${this.escapeHtml(t("common.contact_support", "Need help? Contact Support"))}</a>
                        <span class="driver-status-dot">•</span>
                        <button type="button" id="driver-status-logout-btn" class="driver-status-link driver-status-link-btn">${this.escapeHtml(t("common.logout", "Log out"))}</button>
                    </div>
                `;
                break;
        }

        const svgIllustration = buildDriverStatusSvg(status);

        overlay.innerHTML = `
            <div class="driver-status-modal-card is-state-${this.escapeHtml(status)}" role="dialog" aria-modal="true" aria-labelledby="driver-status-modal-title">
                <div class="driver-status-illustration-wrap">
                    ${svgIllustration}
                </div>
                <span class="driver-status-pill ${pillClass}">${this.escapeHtml(pillLabel)}</span>
                <h2 id="driver-status-modal-title" class="driver-status-title">${this.escapeHtml(title)}</h2>
                ${messageHtml}
                ${actionsHtml}
                ${footerHtml}
            </div>
        `;
        overlay.classList.remove("d-none");

        // Attach action handlers
        if (status === "approved") {
            const ackBtn = document.getElementById("driver-status-ack-btn");
            if (ackBtn) {
                ackBtn.addEventListener("click", () => this.handleAcknowledgeApproval(ackBtn));
            }
        } else if (status === "rejected") {
            const reapplyBtn = document.getElementById("driver-status-reapply-btn");
            if (reapplyBtn) {
                reapplyBtn.addEventListener("click", () => this.handleReapply(reapplyBtn));
            }
        }

        const logoutBtn = document.getElementById("driver-status-logout-btn");
        if (logoutBtn) {
            logoutBtn.addEventListener("click", () => {
                const reviewLogout = document.getElementById("logout-btn-review");
                if (reviewLogout) {
                    reviewLogout.click();
                    return;
                }
                try {
                    sessionStorage.removeItem("liphtup_user_profile");
                    localStorage.removeItem("liphtup_user_profile");
                } catch (_) {}
                window.location.href = "/login.html";
            });
        }
    }

    async handleAcknowledgeApproval(buttonEl) {
        if (buttonEl) {
            buttonEl.disabled = true;
            buttonEl.innerText = getI18nText("common.loading", "Loading...");
        }

        try {
            const token = await getAuthToken();
            const response = await fetch("/api/account/driver-acknowledge-approval", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                }
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(errorData.detail || errorData.message || errorData.error || "Failed to acknowledge approval.");
            }

            const data = await response.json();
            if (data.profile) {
                this.currentProfile = data.profile;
            }

            this.hideModal();
            if (typeof this.onAcknowledgedCallback === "function") {
                this.onAcknowledgedCallback(this.currentProfile);
            }
        } catch (error) {
            console.error("Error acknowledging approval:", error);
            if (buttonEl) {
                buttonEl.disabled = false;
                buttonEl.innerText = getI18nText("driver.status_approved_btn", "Start Driving");
            }
            alert(error.message || "Could not complete request. Please try again.");
        }
    }

    async handleReapply(buttonEl) {
        if (buttonEl) {
            buttonEl.disabled = true;
            buttonEl.innerText = getI18nText("driver.status_reapplying", "Re-applying...");
        }

        try {
            const token = await getAuthToken();
            const response = await fetch("/api/account/driver-reapply", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                }
            });

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(errorData.detail || errorData.message || errorData.error || "Failed to re-apply.");
            }

            const data = await response.json();
            if (data.profile) {
                this.currentProfile = data.profile;
            } else if (this.currentProfile) {
                this.currentProfile.verificationStatus = "pending_review";
                this.currentProfile.rejectionReason = null;
            }

            // Immediately switch UI to Pending Review
            this.renderModal("pending_review", this.currentProfile);

            if (typeof this.onReappliedCallback === "function") {
                this.onReappliedCallback(this.currentProfile);
            }
        } catch (error) {
            console.error("Error re-applying:", error);
            if (buttonEl) {
                buttonEl.disabled = false;
                buttonEl.innerText = getI18nText("driver.status_rejected_btn", "Re-apply");
            }
            alert(error.message || "Could not submit re-application. Please try again.");
        }
    }

    escapeHtml(str) {
        return String(str || "").replace(/[&<>"']/g, (c) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
        }[c]));
    }
}

export const driverStatusManager = new DriverStatusManager();
