import type { AdminClient } from "./database";
import { must } from "./database";
import type { Profile } from "./model";

export async function tourManifest(db:AdminClient,departure:string,profile:Profile) {
  let query=db.from("app_records").select("id").eq("kind","reservation").eq("parent_id",departure).limit(500);
  if(profile.role==="staff"&&profile.location_id)query=query.eq("location_id",profile.location_id);
  const rows=must(await query)??[];
  if(!rows.length)return [];
  return (must(await db.from("app_tour_waivers").select("reservation_id,position,participant,signer,signed_at")
    .in("reservation_id",rows.map(row=>row.id)).order("position").limit(1000))??[]) as
    {reservation_id:string;position:number;participant:string;signer:string;signed_at:string}[];
}
