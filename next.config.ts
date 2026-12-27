import type { NextConfig } from "next";
import { SHIFTUP_FRAME_ANCESTORS } from "./lib/embed/shiftup";

const nextConfig: NextConfig = {
  // Allow SHIFTUP to iframe The XI. CSP frame-ancestors replaces any
  // X-Frame-Options DENY/SAMEORIGIN; we do not emit X-Frame-Options.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value: SHIFTUP_FRAME_ANCESTORS,
          },
        ],
      },
    ]
  },

  // ── Temporarily hidden routes ──────────────────────────────────────────────
  // To re-enable contests: remove the redirects block below and uncomment the
  // Contests nav link in components/nav/Navbar.tsx
  async redirects() {
    return [
      {
        source:      '/clubs/:slug/contests',
        destination: '/clubs/:slug/dashboard',
        permanent:   false,
      },
      {
        source:      '/clubs/:slug/contests/:path*',
        destination: '/clubs/:slug/dashboard',
        permanent:   false,
      },
    ]
  },
};

export default nextConfig;
