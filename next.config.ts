import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:section(api|auth|embed|portal|request|sign-in|workspace)/:path*", headers: [{key:"X-Robots-Tag",value:"noindex, nofollow"}] },
      { source: "/portal/:path*", headers: [{ key: "Cache-Control", value: "private, no-store" }] },
      { source: "/:path((?!embed/?$).*)", headers: [{key:"Content-Security-Policy",value:"frame-ancestors 'none'"}] },
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default config;
