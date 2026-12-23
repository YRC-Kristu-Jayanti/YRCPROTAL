import React from 'react';

export function MaintenanceFallbackArt({
  reducedMotion,
  onPulse,
}: {
  reducedMotion: boolean;
  onPulse?: () => void;
}) {
  return (
    <div
      role="img"
      aria-label="Humanitarian heart and protective shield emblem"
      onClick={onPulse}
      className="relative flex h-full w-full items-center justify-center select-none"
    >
      {/* Ambient radial glow */}
      <div
        className={`pointer-events-none absolute h-64 w-64 rounded-full bg-[#C8102E]/25 blur-[70px] ${
          reducedMotion ? '' : 'animate-pulse'
        }`}
      />
      <div className="pointer-events-none absolute h-44 w-44 rounded-full bg-[#F59E0B]/10 blur-[50px]" />

      {/* Outer orbital rings */}
      <div
        className={`relative flex h-56 w-56 sm:h-64 sm:w-64 items-center justify-center rounded-full border border-[#F59E0B]/30 bg-gradient-to-br from-white/[0.04] to-transparent shadow-[0_0_60px_-18px_rgba(200,16,46,0.55)]`}
      >
        <div className="absolute inset-3 rounded-full border border-[#E11D48]/35" />

        {/* Original Humanitarian Shield + Metallic Heart SVG */}
        <svg
          viewBox="0 0 160 176"
          className="relative z-10 h-36 w-36 sm:h-40 sm:w-40 drop-shadow-[0_12px_28px_rgba(200,16,46,0.45)]"
          fill="none"
        >
          <defs>
            <linearGradient id="yrc-shield-metal" x1="20" y1="10" x2="140" y2="165" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#2A2F42" />
              <stop offset="50%" stopColor="#141722" />
              <stop offset="100%" stopColor="#0C0D14" />
            </linearGradient>
            <linearGradient id="yrc-gold-rim" x1="24" y1="12" x2="136" y2="160" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#F59E0B" stopOpacity="0.9" />
              <stop offset="50%" stopColor="#FDE68A" stopOpacity="0.45" />
              <stop offset="100%" stopColor="#D97706" stopOpacity="0.85" />
            </linearGradient>
            <linearGradient id="yrc-heart-metal" x1="50" y1="48" x2="115" y2="122" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#FB7185" />
              <stop offset="40%" stopColor="#C8102E" />
              <stop offset="100%" stopColor="#7F091C" />
            </linearGradient>
          </defs>

          {/* Protective Shield */}
          <path
            d="M80 12L138 34V84C138 122 113 151 80 164C47 151 22 122 22 84V34L80 12Z"
            fill="url(#yrc-shield-metal)"
            stroke="url(#yrc-gold-rim)"
            strokeWidth="2.5"
          />
          <path
            d="M80 23L127 41V83C127 114 107 139 80 151C53 139 33 114 33 83V41L80 23Z"
            stroke="#E11D48"
            strokeOpacity="0.55"
            strokeWidth="1.5"
          />

          {/* Metallic Humanitarian Heart */}
          <path
            d="M80 116C80 116 49 95.5 49 72.5C49 62.3 56.8 54.5 66.2 54.5C72.2 54.5 77.4 57.6 80 62.3C82.6 57.6 87.8 54.5 93.8 54.5C103.2 54.5 111 62.3 111 72.5C111 95.5 80 116 80 116Z"
            fill="url(#yrc-heart-metal)"
            stroke="#FDA4AF"
            strokeOpacity="0.65"
            strokeWidth="1.4"
          />
        </svg>
      </div>
    </div>
  );
}
