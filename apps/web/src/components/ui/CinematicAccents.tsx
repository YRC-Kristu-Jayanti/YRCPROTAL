import React from 'react';

/** Crimson diagonal geometry shared by the YRC public identity surfaces. */
export function CinematicAccents({ className = '' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      viewBox="0 0 1536 1024"
      preserveAspectRatio="none"
      className={`pointer-events-none absolute inset-0 h-full w-full ${className}`}
    >
      <path d="M0 0h235L0 151z" fill="#24050a" fillOpacity=".62" />
      <path d="M0 0h104L0 65z" fill="#9c0822" fillOpacity=".3" />
      <path d="M0 72 180 167 0 270z" fill="#75091d" fillOpacity=".32" />
      <path d="M0 157 152 236M0 268 226 133M0 61 103 0" fill="none" stroke="#e31837" strokeOpacity=".55" strokeWidth="2" />

      <path d="M0 919 166 1024H0z" fill="#650716" fillOpacity=".36" />
      <path d="M0 938 148 1024M0 1024 866 1024 1017 912" fill="none" stroke="#e31837" strokeOpacity=".62" strokeWidth="2" />
      <path d="M0 1024 0 995 246 1024z" fill="#8a0b20" fillOpacity=".18" />

      <path d="M1536 765 1418 842 1536 916z" fill="#85091f" fillOpacity=".25" />
      <path d="M1536 740 1401 831 1536 916" fill="none" stroke="#e31837" strokeOpacity=".58" strokeWidth="2" />
    </svg>
  );
}
