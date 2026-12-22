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
      ...["/request","/sign-in","/workspace/:path*","/portal/:path*","/auth/:path*","/api/:path*","/embed"].map(source=>({
        source,headers:[{key:"X-Robots-Tag",value:"noindex, nofollow"}],
      })),
    ];
  },
};

export default config;
