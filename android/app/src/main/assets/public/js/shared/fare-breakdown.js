/**
 * fare-breakdown.js
 * Single source of truth for ride fare calculations, currency formatting,
 * and safe HTML escaping across passenger and driver UIs.
 */

export function escHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[c]));
}

export function formatFareInr(amount, { alwaysShowDecimals = false } = {}) {
    const num = Math.max(0, Number(amount) || 0);
    const hasFraction = Math.abs(num - Math.round(num)) >= 0.005;
    if (alwaysShowDecimals || hasFraction) {
        return num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    return Math.round(num).toLocaleString('en-IN');
}

export function computeRideFareBreakdown(ride = {}) {
    const r = ride || {};
    const totalFarePaise = (r.farePaise !== undefined && r.farePaise !== null)
        ? Math.max(0, Math.round(Number(r.farePaise) || 0))
        : Math.max(0, Math.round(parseFloat(r.fare || 0) * 100));

    const walletPaidPaise = (r.walletPaidAmountPaise !== undefined && r.walletPaidAmountPaise !== null)
        ? Math.max(0, Math.round(Number(r.walletPaidAmountPaise) || 0))
        : Math.max(0, Math.round(parseFloat(r.wallet_paid_amount || 0) * 100));

    const cashPaidPaise = (r.cashPaidAmountPaise !== undefined && r.cashPaidAmountPaise !== null)
        ? Math.max(0, Math.round(Number(r.cashPaidAmountPaise) || 0))
        : Math.max(0, Math.round(parseFloat(r.cash_paid_amount || 0) * 100));

    const couponApplied = r.couponApplied || null;
    const couponDiscountPaise = Math.max(
        0,
        Math.round(
            Number(
                (couponApplied && couponApplied.discountPaise !== undefined && couponApplied.discountPaise !== null)
                    ? couponApplied.discountPaise
                    : (r.couponDiscountAmountPaise !== undefined && r.couponDiscountAmountPaise !== null)
                        ? r.couponDiscountAmountPaise
                        : (couponApplied && couponApplied.discountAmount !== undefined && couponApplied.discountAmount !== null)
                            ? Number(couponApplied.discountAmount) * 100
                            : 0
            ) || 0
        )
    );

    const remainingFarePaise = (r.remainingFarePaise !== undefined && r.remainingFarePaise !== null)
        ? Math.max(0, Math.round(Number(r.remainingFarePaise) || 0))
        : (r.remaining_fare !== undefined && r.remaining_fare !== null)
            ? Math.max(0, Math.round(Number(r.remaining_fare) * 100))
            : Math.max(0, totalFarePaise - (walletPaidPaise + cashPaidPaise + couponDiscountPaise));

    const subsidyPaidPaise = walletPaidPaise + couponDiscountPaise;
    const overpaidAmountPaise = Math.max(0, (walletPaidPaise + cashPaidPaise + couponDiscountPaise) - totalFarePaise);

    return {
        totalFarePaise,
        walletPaidPaise,
        cashPaidPaise,
        couponDiscountPaise,
        subsidyPaidPaise,
        remainingFarePaise,
        overpaidAmountPaise,
        couponCode: couponApplied?.code || '',
        totalFare: totalFarePaise / 100,
        walletPaidAmount: walletPaidPaise / 100,
        cashPaidAmount: cashPaidPaise / 100,
        couponDiscountAmount: couponDiscountPaise / 100,
        subsidyPaidAmount: subsidyPaidPaise / 100,
        remainingFare: remainingFarePaise / 100,
        overpaidAmount: overpaidAmountPaise / 100,
    };
}
