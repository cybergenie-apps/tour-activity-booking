import type { MetadataRoute } from "next";
import { searchOrigin } from "@/lib/public-search";

export const dynamic="force-dynamic";

export default function robots():MetadataRoute.Robots {
  const origin=searchOrigin();
  return {rules:{userAgent:"*",allow:"/"},sitemap:origin?origin+"/sitemap.xml":undefined};
}
