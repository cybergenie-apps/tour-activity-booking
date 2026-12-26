import { cache } from "react";
import { admin,must } from "./database";
import { publishedCatalogRows } from "./intake";
import { stringValue,type AppRecord } from "./model";
import { AppError,uuid } from "./validation";

export function tourPhotos(value:unknown) {
  return stringValue(value).split("\n").map(line=>line.trim()).filter(Boolean).slice(0,8).map(line=>{
    const divider=line.indexOf("|");
    const href=line.slice(0,divider<0?undefined:divider).trim();
    const alt=divider<0?"":line.slice(divider+1).trim();
    try {
      const url=new URL(href);
      if(url.protocol==="https:" && !url.username && !url.password && alt) return {src:url.href,alt};
    } catch{}
    throw new AppError("Enter each trip photo as an HTTPS URL followed by | and a description.");
  });
}

function tripSummary(row:AppRecord) {
  let photos:ReturnType<typeof tourPhotos> = [];
  try { photos=tourPhotos(row.data.photos); } catch (error) { if (!(error instanceof AppError)) throw error; }
  return {
    id:row.id,title:row.title,type:stringValue(row.data.type),destination:stringValue(row.data.destination),
    description:stringValue(row.data.description),itinerary:stringValue(row.data.itinerary),
    photos,
  };
}

export const getPublicTrip=cache(async (id:string) => {
  if (!uuid.safeParse(id).success) return null;
  const row=must(await publishedCatalogRows(admin(),"activity").eq("id",id).maybeSingle()) as unknown as AppRecord|null;
  return row ? tripSummary(row) : null;
});

const pageSize=24;
export type TripFilters = {destination?:string;type?:string;page?:string};

export function tripFilters(params:TripFilters) {
  const text=(value:unknown) => typeof value==="string" ? value.trim().slice(0,300) : "";
  const requested=Number(text(params.page));
  const page=Number.isSafeInteger(requested) && requested>0 && requested<=100000 ? requested : 1;
  return {destination:text(params.destination),type:text(params.type),page};
}

export async function listPublicTrips({destination,type,page}:ReturnType<typeof tripFilters>) {
  const db=admin();
  let query=publishedCatalogRows(db,"activity").order("title").order("id");
  if (destination) query=query.eq("data->>destination",destination);
  if (type) query=query.eq("data->>type",type);
  const start=(page-1)*pageSize;
  const [rows,destinations]=await Promise.all([
    query.range(start,start+pageSize).then(must),
    db.rpc("app_public_trip_destinations").then(must),
  ]);
  const trips=(rows as unknown as AppRecord[]).slice(0,pageSize).map(tripSummary);
  return {trips,destinations:(destinations??[]) as string[],next:(rows?.length??0)>pageSize};
}

export async function publicTripIds() {
  const db=admin();
  const ids:string[]=[];
  const size=250;
  let cursor:string|undefined;
  for (;;) {
    let query=publishedCatalogRows(db,"activity","id").order("id").limit(size);
    if (cursor) query=query.gt("id",cursor);
    const batch=must(await query) as unknown as {id:string}[];
    ids.push(...batch.map(row=>row.id));
    if(batch.length<size) return ids;
    cursor=batch.at(-1)?.id;
  }
}
