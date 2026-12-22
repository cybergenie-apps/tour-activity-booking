import type {MetadataRoute} from "next";
import {admin} from "@/lib/database";
import {publicActivities} from "@/lib/public-catalog";
import {searchOrigin} from "@/lib/public-seo";

export const dynamic="force-dynamic";
export default async function sitemap():Promise<MetadataRoute.Sitemap> {
  const origin=searchOrigin();
  if(!origin)return [];
  const activities=await publicActivities(admin());
  return [{url:origin+"/"},{url:origin+"/trips"},...activities.map(row=>({url:origin+"/trips/"+row.id,lastModified:row.updated_at}))];
}
