import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
      {
        source:"/:path((?!embed(?:/|$)).*)",
        headers:[{key:"Content-Security-Policy",value:"frame-ancestors 'none'"},{key:"X-Frame-Options",value:"DENY"}],
      },
      ...["/request","/sign-in","/workspace/:path*","/portal/:path*","/auth/:path*","/api/:path*","/embed"].map(source=>({
        source,headers:[{key:"X-Robots-Tag",value:"noindex, nofollow"}],
      })),
    ];
  },
};

export default config;
