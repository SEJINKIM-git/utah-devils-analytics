/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: false,

  eslint: {
    ignoreDuringBuilds: true,
  },

  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.supabase.co",
      },
    ],
  },

  // 상황 센터는 시그널 센터로 바뀌었다. 예전 주소는 영구 이동시킨다 (?season= 같은 쿼리는 그대로 따라간다).
  // 상황 화면과 API(app/api/situations/*)는 지웠다. 예전 화면 주소로 들어오는 링크만 받아 준다.
  async redirects() {
    return [
      { source: "/situations", destination: "/signals", permanent: true },
      { source: "/situations/:path*", destination: "/signals", permanent: true },
    ];
  },

  // ✅ experimental 밖으로 이동
  serverExternalPackages: ["@supabase/supabase-js"],

  // ❌ 이 블록 삭제
  // experimental: {
  //   serverComponentsExternalPackages: ["@supabase/supabase-js"],
  // },
};

module.exports = nextConfig;
