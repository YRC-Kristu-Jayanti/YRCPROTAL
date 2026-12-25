import React from 'react';

/** Decorative crimson geometry used by the public YRC identity surfaces. */
export function CinematicAccents({ className = '' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 1440 900"
      preserveAspectRatio="none"
      className={`pointer-events-none absolute inset-0 h-full w-full ${className}`}
    >
      <path d="M0 0h230L0 150z" fill="#C8102E" fillOpacity=".2" />
      <path d="M0 70 126 0M0 148 244 0" fill="none" stroke="#E31837" strokeOpacity=".46" strokeWidth="2" />
      <path d="M0 812 150 900M0 900 870 900 1015 829" fill="none" stroke="#E31837" strokeOpacity=".5" strokeWidth="2" />
      <path d="M1440 716 1344 783 1440 850z" fill="#C8102E" fillOpacity=".2" />
      <path d="M1440 692 1358 750 1440 808" fill="none" stroke="#E31837" strokeOpacity=".48" strokeWidth="2" />
    </svg>
  );
}
