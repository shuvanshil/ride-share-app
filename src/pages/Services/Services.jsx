import React from 'react';

export default function Services() {
  return <section className="services-hero">
    <div className="book-ride-header">
      <div className="car-graphic-badge">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5 11l1.5-4.5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5L19 11M3 11h18a2 2 0 0 1 2 2v5a1 1 0 0 1-1 1h-2a2 2 0 0 1-2-2v-1H6v1a2 2 0 0 1-2 2H2a1 1 0 0 1-1-1v-5a2 2 0 0 1 2-2z" stroke="rgb(26, 122, 46)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="6.5" cy="14.5" r="1.5" fill="rgb(26, 122, 46)" />
          <circle cx="17.5" cy="14.5" r="1.5" fill="rgb(26, 122, 46)" />
        </svg>
      </div>
      <div className="title-text-group">
        <h1 className="book-ride-title" data-i18n="services.booking_title">Book Your Ride</h1>
        <p className="book-ride-subtitle" data-i18n="services.booking_sub">Fast, safe and reliable rides to your destination</p>
      </div>
    </div>
  </section>;
}
