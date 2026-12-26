import type { MetadataRoute } from "next";
import { searchOrigin } from "@/lib/public-search";
import { publicTripIds } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";

export default async function sitemap():Promise<MetadataRoute.Sitemap> {
  const origin=searchOrigin();
  if (!origin) return [];
  const ids=await publicTripIds();
  return ["/","/trips",...ids.map(id=>"/trips/"+id)].map(path=>({url:origin+path}));
}
