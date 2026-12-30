import { adminGet, adminPatch, adminPost, adminDelete } from "./admin-api.js?v=2.7.1";
import { showTablerConfirm } from "./admin-confirm.js?v=2.7.1";
import { toast } from "./admin-toast.js?v=2.7.1";

const $ = (id) => document.getElementById(id);

async function withButtonSpinner(btn, actionFn, loadingText = "Processing...") {
    if (!btn) return actionFn();
    const origHtml = btn.innerHTML;
    const origDisabled = btn.disabled;
    btn.disabled = true;
    btn.innerHTML = loadingText
        ? `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>${loadingText}`
        : `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>`;
    try {
        return await actionFn();
    } finally {
        if (btn.isConnected) {
            btn.disabled = origDisabled;
            btn.innerHTML = origHtml;
        }
    }
}

let reportsState = {
    reports: [],
    selectedIds: new Set(),
    statusFilter: "open",
    severityFilter: "",
    sortOrder: "desc",
    searchQuery: "",
    cursor: null,
    nextCursor: null,
    loading: false,
    currentReport: null,
};

export function initAdminReports() {
    $("reports-status-filter")?.addEventListener("change", (e) => {
        reportsState.statusFilter = e.target.value;
        loadAdminReports(true);
    });

    $("reports-severity-filter")?.addEventListener("change", (e) => {
        reportsState.severityFilter = e.target.value;
        loadAdminReports(true);
    });

    $("reports-sort-filter")?.addEventListener("change", (e) => {
        reportsState.sortOrder = e.target.value;
        loadAdminReports(true);
    });

    $("reports-search-input")?.addEventListener("input", (e) => {
        reportsState.searchQuery = e.target.value.trim().toLowerCase();
        renderReportsTable();
    });

    const refreshBtn = $("reports-refresh-btn");
    refreshBtn?.addEventListener("click", () => {
        withButtonSpinner(refreshBtn, () => loadAdminReports(true), "Refreshing...");
    });

    // Bulk actions
    $("reports-select-all")?.addEventListener("change", (e) => {
        const checked = e.target.checked;
        const visibleReports = getFilteredReports();
        if (checked) {
            visibleReports.forEach((r) => reportsState.selectedIds.add(r.id || r.failureId));
        } else {
            reportsState.selectedIds.clear();
        }
        updateBulkBar();
        renderReportsTable();
    });

    $("reports-bulk-resolve-btn")?.addEventListener("click", handleBulkResolve);
    $("reports-bulk-delete-btn")?.addEventListener("click", handleBulkDelete);

    // Detail Modal actions
    $("report-detail-resolve-btn")?.addEventListener("click", handleModalResolve);
    $("report-detail-delete-btn")?.addEventListener("click", handleModalDelete);
    $("report-detail-close-btn")?.addEventListener("click", closeReportModal);
    $("report-detail-modal-backdrop")?.addEventListener("click", closeReportModal);
    $("report-detail-copy-trace-btn")?.addEventListener("click", handleCopyTrace);
}

export async function loadAdminReports(resetCursor = false) {
    if (reportsState.loading) return;
    reportsState.loading = true;

    if (resetCursor) {
        reportsState.cursor = null;
        reportsState.selectedIds.clear();
        updateBulkBar();
    }

    const wrap = $("admin-reports-table-wrap");
    if (resetCursor && wrap) {
        wrap.innerHTML = `
            <div class="card shadow-xs border-0 text-center py-5">
                <div class="spinner-border text-primary mx-auto mb-2" role="status"></div>
                <div class="text-secondary small">Loading backend failure reports...</div>
            </div>
        `;
    }

    try {
        const params = {
            status: reportsState.statusFilter || undefined,
            severity: reportsState.severityFilter || undefined,
            sort_order: reportsState.sortOrder,
            cursor: reportsState.cursor || undefined,
            limit: 50,
        };

        const res = await adminGet("/failures", params);
        reportsState.reports = res.reports || [];
        reportsState.nextCursor = res.nextCursor || null;

        // Update navigation badge
        const badge = $("admin-reports-nav-badge");
        if (badge) {
            const count = res.openCount || 0;
            badge.textContent = count > 99 ? "99+" : count;
            badge.classList.toggle("d-none", count <= 0);
        }

        renderReportsTable();
    } catch (err) {
        toast(`Failed to load failure reports: ${err.message}`, "error");
        if (wrap) {
            wrap.innerHTML = `
                <div class="card shadow-xs border-0 text-center py-5">
                    <div class="text-danger mb-2"><i class="ti ti-alert-triangle fs-1"></i></div>
                    <div class="text-secondary small">Failed to load failure reports.</div>
                    <button class="btn btn-outline-primary btn-sm mx-auto mt-3" onclick="window.reloadReports()">Retry</button>
                </div>
            `;
        }
    } finally {
        reportsState.loading = false;
    }
}

window.reloadReports = () => loadAdminReports(true);

function getFilteredReports() {
    let list = [...reportsState.reports];
    if (reportsState.searchQuery) {
        const q = reportsState.searchQuery;
        list = list.filter((r) => {
            return (
                (r.service || "").toLowerCase().includes(q) ||
                (r.operation || "").toLowerCase().includes(q) ||
                (r.errorMessage || "").toLowerCase().includes(q) ||
                (r.errorType || "").toLowerCase().includes(q) ||
                (r.actorId || "").toLowerCase().includes(q) ||
                (r.resourceId || "").toLowerCase().includes(q) ||
                (r.failureId || r.id || "").toLowerCase().includes(q)
            );
        });
    }
    return list;
}

function updateBulkBar() {
    const bar = $("reports-bulk-bar");
    const countEl = $("reports-bulk-selected-count");
    const selectAllCheckbox = $("reports-select-all");
    const deleteBtn = $("reports-bulk-delete-btn");
    const count = reportsState.selectedIds.size;

    const resolvedSelectedCount = Array.from(reportsState.selectedIds).filter((id) => {
        const r = reportsState.reports.find((item) => (item.id || item.failureId) === id);
        return r && String(r.status || "open").toLowerCase() === "resolved";
    }).length;

    if (bar && countEl) {
        if (count > 0) {
            bar.classList.remove("d-none");
            countEl.textContent = `${count} issue${count > 1 ? "s" : ""} selected`;
        } else {
            bar.classList.add("d-none");
        }
    }

    if (deleteBtn) {
        deleteBtn.disabled = resolvedSelectedCount === 0;
        deleteBtn.title =
            resolvedSelectedCount === 0
                ? "Only resolved failure reports can be deleted"
                : `Delete ${resolvedSelectedCount} resolved report(s)`;
    }

    if (selectAllCheckbox) {
        const visible = getFilteredReports();
        selectAllCheckbox.checked = visible.length > 0 && visible.every((r) => reportsState.selectedIds.has(r.id || r.failureId));
        selectAllCheckbox.indeterminate = count > 0 && count < visible.length;
    }
}

function getSeverityBadge(sev) {
    const s = String(sev || "HIGH").toUpperCase();
    if (s === "CRITICAL") return `<span class="badge bg-red-lt text-red fw-bold"><i class="ti ti-flame me-1"></i>CRITICAL</span>`;
    if (s === "HIGH") return `<span class="badge bg-orange-lt text-orange fw-bold"><i class="ti ti-alert-circle me-1"></i>HIGH</span>`;
    if (s === "MEDIUM") return `<span class="badge bg-yellow-lt text-yellow fw-bold"><i class="ti ti-alert-triangle me-1"></i>MEDIUM</span>`;
    return `<span class="badge bg-blue-lt text-blue fw-bold"><i class="ti ti-info-circle me-1"></i>LOW</span>`;
}

function getStatusBadge(status) {
    const s = String(status || "open").toLowerCase();
    if (s === "resolved") return `<span class="badge bg-green-lt text-green fw-bold"><i class="ti ti-check me-1"></i>Resolved</span>`;
    if (s === "acknowledged") return `<span class="badge bg-azure-lt text-azure fw-bold"><i class="ti ti-eye me-1"></i>Acknowledged</span>`;
    return `<span class="badge bg-red text-white fw-bold"><i class="ti ti-alert-triangle me-1"></i>Open</span>`;
}

function formatDate(isoStr) {
    if (!isoStr) return "--";
    try {
        const d = new Date(isoStr);
        return d.toLocaleString("en-IN", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: true,
        });
    } catch {
        return isoStr;
    }
}

function renderReportsTable() {
    const wrap = $("admin-reports-table-wrap");
    if (!wrap) return;

    const reports = getFilteredReports();

    if (reports.length === 0) {
        wrap.innerHTML = `
            <div class="card shadow-xs border-0 text-center py-5">
                <div class="text-success mb-2"><i class="ti ti-circle-check fs-1"></i></div>
                <h3 class="h4 fw-bold mb-1">No Failure Reports Found</h3>
                <p class="text-secondary small mb-0">The backend failure reporting system currently has zero issues matching your filters.</p>
            </div>
        `;
        return;
    }

    const esc = (v) => String(v ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

    const rowsHtml = reports
        .map((r) => {
            const docId = r.id || r.failureId;
            const fid = esc(docId);
            const isSelected = reportsState.selectedIds.has(docId);
            const isResolved = (r.status || "").toLowerCase() === "resolved";
            const occCount = Number(r.occurrenceCount || 1);

            return `
            <tr class="${isSelected ? "table-active" : ""}" data-failure-id="${fid}">
                <td style="width: 40px;" onclick="event.stopPropagation();">
                    <input type="checkbox" class="form-check-input report-row-check" data-id="${fid}" ${isSelected ? "checked" : ""}>
                </td>
                <td>
                    ${getSeverityBadge(r.severity)}
                </td>
                <td>
                    <div class="fw-bold text-dark text-truncate" style="max-width: 200px;" title="${esc(r.service || "")} -> ${esc(r.operation || "")}">
                        ${esc(r.service || "--")}&nbsp;<span class="text-secondary">/</span>&nbsp;${esc(r.operation || "--")}
                    </div>
                    <div class="small text-secondary font-monospace text-truncate" style="max-width: 200px;">
                        ${esc(r.endpoint || (r.actorType ? `Actor: ${r.actorType}` : ""))}
                    </div>
                </td>
                <td>
                    <div class="fw-semibold text-danger text-truncate" style="max-width: 300px;" title="${esc(r.errorMessage || r.errorType || "")}">
                        ${esc(r.errorType || "Error")}: ${esc(r.errorMessage || "--")}
                    </div>
                    <div class="small text-secondary text-truncate" style="max-width: 300px;">
                        ${esc(r.recommendedAction || "Inspect logs")}
                    </div>
                </td>
                <td>
                    <span class="badge bg-secondary-lt text-dark fw-bold">
                        <i class="ti ti-repeat me-1"></i>${occCount}
                    </span>
                </td>
                <td>
                    <div class="small fw-semibold text-dark">${formatDate(r.lastSeenAt || r.timestamp)}</div>
                    <div class="text-secondary" style="font-size: 0.72rem;">First: ${formatDate(r.firstSeenAt || r.timestamp)}</div>
                </td>
                <td>
                    ${getStatusBadge(r.status)}
                </td>
                <td class="text-end" onclick="event.stopPropagation();">
                    <div class="d-flex justify-content-end gap-1">
                        <button type="button" class="btn btn-outline-primary btn-sm btn-icon report-view-btn" data-id="${fid}" title="View Details">
                            <i class="ti ti-eye"></i>
                        </button>
                        ${
                            isResolved
                                ? `<button type="button" class="btn btn-outline-warning btn-sm btn-icon report-reopen-btn" data-id="${fid}" title="Reopen Issue">
                                    <i class="ti ti-rotate-2"></i>
                                </button>`
                                : `<button type="button" class="btn btn-outline-success btn-sm btn-icon report-resolve-btn" data-id="${fid}" title="Mark Resolved">
                                    <i class="ti ti-check"></i>
                                </button>`
                        }
                        <button type="button" class="btn btn-outline-danger btn-sm btn-icon report-delete-btn" data-id="${fid}" title="${isResolved ? "Delete Record" : "Resolve issue before deleting"}" ${isResolved ? "" : "disabled"}>
                            <i class="ti ti-trash"></i>
                        </button>
                    </div>
                </td>
            </tr>
        `;
        })
        .join("");

    wrap.innerHTML = `
        <div class="card shadow-xs border-0">
            <div class="table-responsive">
                <table class="table table-vcenter table-hover card-table">
                    <thead>
                        <tr>
                            <th style="width: 40px;"></th>
                            <th>Severity</th>
                            <th>Service / Operation</th>
                            <th>Error Details</th>
                            <th>Occurrences</th>
                            <th>Last Seen</th>
                            <th>Status</th>
                            <th class="text-end">Actions</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rowsHtml}
                    </tbody>
                </table>
            </div>
        </div>
    `;

    // Bind row click & action events
    wrap.querySelectorAll(".report-row-check").forEach((cb) => {
        cb.addEventListener("change", (e) => {
            const fid = e.target.dataset.id;
            if (e.target.checked) {
                reportsState.selectedIds.add(fid);
            } else {
                reportsState.selectedIds.delete(fid);
            }
            updateBulkBar();
            renderReportsTable();
        });
    });

    wrap.querySelectorAll("tr[data-failure-id]").forEach((row) => {
        row.addEventListener("click", () => {
            const fid = row.dataset.failureId;
            openReportDetail(fid);
        });
    });

    wrap.querySelectorAll(".report-view-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            openReportDetail(btn.dataset.id);
        });
    });

    wrap.querySelectorAll(".report-resolve-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            resolveSingleReport(btn.dataset.id, btn);
        });
    });

    wrap.querySelectorAll(".report-reopen-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            reopenSingleReport(btn.dataset.id, btn);
        });
    });

    wrap.querySelectorAll(".report-delete-btn").forEach((btn) => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            deleteSingleReport(btn.dataset.id, btn);
        });
    });
}

function openReportDetail(failureId) {
    const report = reportsState.reports.find((r) => (r.id || r.failureId) === failureId || (r.failureId || r.id) === failureId);
    if (!report) return;

    reportsState.currentReport = report;
    const isResolved = (report.status || "").toLowerCase() === "resolved";
    const setText = (id, value) => {
        const el = $(id);
        if (el) el.textContent = value;
    };
    const setHtml = (id, value) => {
        const el = $(id);
        if (el) el.innerHTML = value;
    };

    setText("report-modal-failure-id", report.failureId || report.id);
    setText("report-modal-fingerprint", report.fingerprint || "--");
    setHtml("report-modal-severity", getSeverityBadge(report.severity));
    setHtml("report-modal-status", getStatusBadge(report.status));
    setText("report-modal-occurrences", report.occurrenceCount || 1);
    setText("report-modal-environment", report.environment || "production");
    setText("report-modal-first-seen", formatDate(report.firstSeenAt || report.timestamp));
    setText("report-modal-last-seen", formatDate(report.lastSeenAt || report.timestamp));

    setText("report-modal-service", report.service || "--");
    setText("report-modal-operation", report.operation || "--");
    setText("report-modal-endpoint", report.endpoint || "--");
    setText("report-modal-actor", report.actorType ? `${report.actorType} (${report.actorId || "anon"})` : "--");
    setText("report-modal-resource", report.resourceId || "--");

    setText("report-modal-error-type", report.errorType || "Error");
    setText("report-modal-error-code", report.errorCode || "500");
    setText("report-modal-error-message", report.errorMessage || `${report.errorType || "Error"} (no message recorded)`);
    setText("report-modal-recommended-action", report.recommendedAction || "Inspect server error logs and state machine transitions.");

    // Context formatting
    const contextEl = $("report-modal-context");
    if (contextEl) {
        if (report.context && Object.keys(report.context).length > 0) {
            contextEl.textContent = JSON.stringify(report.context, null, 2);
            $("report-modal-context-wrap")?.classList.remove("d-none");
        } else {
            $("report-modal-context-wrap")?.classList.add("d-none");
        }
    }

    // Stack Trace
    const stackEl = $("report-modal-stack-trace");
    if (stackEl) {
        if (report.stackTrace) {
            stackEl.textContent = report.stackTrace;
            $("report-modal-stack-wrap")?.classList.remove("d-none");
        } else {
            $("report-modal-stack-wrap")?.classList.add("d-none");
        }
    }

    // Toggle button texts
    const resolveBtn = $("report-detail-resolve-btn");
    if (resolveBtn) {
        if (isResolved) {
            resolveBtn.className = "btn btn-outline-warning";
            resolveBtn.innerHTML = `<i class="ti ti-rotate-2 me-1"></i>Reopen Issue`;
        } else {
            resolveBtn.className = "btn btn-success";
            resolveBtn.innerHTML = `<i class="ti ti-check me-1"></i>Mark as Resolved`;
        }
    }

    const deleteBtn = $("report-detail-delete-btn");
    if (deleteBtn) {
        deleteBtn.disabled = !isResolved;
        deleteBtn.title = isResolved ? "Delete Record" : "Resolve issue before deleting";
    }

    const modal = $("admin-report-detail-modal");
    if (modal) {
        modal.classList.remove("d-none");
        modal.classList.add("show");
        modal.style.display = "block";
        document.body.classList.add("modal-open");
    }
}

function closeReportModal() {
    const modal = $("admin-report-detail-modal");
    if (modal) {
        modal.classList.add("d-none");
        modal.classList.remove("show");
        modal.style.display = "none";
        document.body.classList.remove("modal-open");
    }
    reportsState.currentReport = null;
}

async function resolveSingleReport(failureId, btn) {
    await withButtonSpinner(btn, async () => {
        try {
            await adminPatch(`/failures/${failureId}`, { action: "resolve" });
            toast("Issue marked as resolved.", "success");
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to resolve issue: ${err.message}`, "error");
        }
    }, "Resolving...");
}

async function reopenSingleReport(failureId, btn) {
    await withButtonSpinner(btn, async () => {
        try {
            await adminPatch(`/failures/${failureId}`, { action: "reopen" });
            toast("Issue reopened.", "info");
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to reopen issue: ${err.message}`, "error");
        }
    }, "Reopening...");
}

async function deleteSingleReport(failureId, btn) {
    const report = reportsState.reports.find((r) => (r.id || r.failureId) === failureId || (r.failureId || r.id) === failureId);
    if (report && String(report.status || "open").toLowerCase() !== "resolved") {
        toast("Cannot delete an open or unresolved failure report. Resolve it first.", "warning");
        return;
    }

    const confirmed = await showTablerConfirm(
        "Are you sure you want to permanently delete this failure report record from the database?",
        {
            title: "Delete Failure Report",
            confirmText: "Delete Report",
            variant: "danger",
        }
    );
    if (!confirmed) return;

    await withButtonSpinner(btn, async () => {
        try {
            await adminDelete(`/failures/${failureId}`);
            toast("Failure report deleted successfully.", "success");
            reportsState.selectedIds.delete(failureId);
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to delete failure report: ${err.message}`, "error");
        }
    }, "");
}

async function handleModalResolve() {
    if (!reportsState.currentReport) return;
    const fid = reportsState.currentReport.id || reportsState.currentReport.failureId;
    const isResolved = (reportsState.currentReport.status || "").toLowerCase() === "resolved";
    const action = isResolved ? "reopen" : "resolve";
    const btn = $("report-detail-resolve-btn");

    await withButtonSpinner(btn, async () => {
        try {
            await adminPatch(`/failures/${fid}`, { action });
            toast(isResolved ? "Issue reopened." : "Issue marked as resolved.", "success");
            closeReportModal();
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to update issue: ${err.message}`, "error");
        }
    }, isResolved ? "Reopening..." : "Resolving...");
}

async function handleModalDelete() {
    if (!reportsState.currentReport) return;
    const fid = reportsState.currentReport.id || reportsState.currentReport.failureId;
    if (String(reportsState.currentReport.status || "open").toLowerCase() !== "resolved") {
        toast("Cannot delete an open or unresolved failure report. Resolve it first.", "warning");
        return;
    }

    const confirmed = await showTablerConfirm(
        "Are you sure you want to permanently delete this failure report record from the database?",
        {
            title: "Delete Failure Report",
            confirmText: "Delete Report",
            variant: "danger",
        }
    );
    if (!confirmed) return;

    const btn = $("report-detail-delete-btn");
    await withButtonSpinner(btn, async () => {
        try {
            await adminDelete(`/failures/${fid}`);
            toast("Failure report deleted.", "success");
            reportsState.selectedIds.delete(fid);
            closeReportModal();
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to delete report: ${err.message}`, "error");
        }
    }, "Deleting...");
}

async function handleBulkResolve() {
    const ids = Array.from(reportsState.selectedIds);
    if (ids.length === 0) return;

    const btn = $("reports-bulk-resolve-btn");
    await withButtonSpinner(btn, async () => {
        try {
            await adminPost("/failures/bulk", { action: "resolve", failureIds: ids });
            toast(`Successfully resolved ${ids.length} selected issue(s).`, "success");
            reportsState.selectedIds.clear();
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to resolve selected issues: ${err.message}`, "error");
        }
    }, "Resolving...");
}

async function handleBulkDelete() {
    const ids = Array.from(reportsState.selectedIds);
    if (ids.length === 0) return;

    const resolvedIds = ids.filter((id) => {
        const r = reportsState.reports.find((item) => (item.failureId || item.id) === id);
        return r && String(r.status || "open").toLowerCase() === "resolved";
    });
    const unresolvedCount = ids.length - resolvedIds.length;
    if (resolvedIds.length === 0) {
        toast("Only resolved failure reports can be deleted. Resolve selected open reports first.", "warning");
        return;
    }

    const confirmMsg =
        unresolvedCount > 0
            ? `Are you sure you want to permanently delete ${resolvedIds.length} resolved failure report(s)? (${unresolvedCount} open report(s) will be skipped until resolved.)`
            : `Are you sure you want to permanently delete ${resolvedIds.length} selected failure report(s) from the database? This action cannot be undone.`;

    const confirmed = await showTablerConfirm(confirmMsg, {
        title: `Delete ${resolvedIds.length} Failure Report${resolvedIds.length === 1 ? "" : "s"}`,
        confirmText: `Delete ${resolvedIds.length} Report${resolvedIds.length === 1 ? "" : "s"}`,
        variant: "danger",
    });
    if (!confirmed) return;

    const btn = $("reports-bulk-delete-btn");
    await withButtonSpinner(btn, async () => {
        try {
            await adminPost("/failures/bulk", { action: "delete", failureIds: resolvedIds });
            toast(
                unresolvedCount > 0
                    ? `Deleted ${resolvedIds.length} resolved report(s); skipped ${unresolvedCount} open report(s).`
                    : `Successfully deleted ${resolvedIds.length} selected report(s).`,
                "success"
            );
            resolvedIds.forEach((id) => reportsState.selectedIds.delete(id));
            await loadAdminReports();
        } catch (err) {
            toast(`Failed to delete selected reports: ${err.message}`, "error");
        }
    }, "Deleting...");
}

function handleCopyTrace() {
    if (!reportsState.currentReport || !reportsState.currentReport.stackTrace) return;
    navigator.clipboard
        .writeText(reportsState.currentReport.stackTrace)
        .then(() => toast("Stack trace copied to clipboard.", "success"))
        .catch(() => toast("Failed to copy stack trace.", "error"));
}
