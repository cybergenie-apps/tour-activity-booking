import { admin,must } from "./database";
import { publicCatalog } from "./intake";
import { stringValue,type AppRecord } from "./model";
import { AppError } from "./validation";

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

export async function listPublicTrips() {
  const db=admin();
  const [source,catalog]=await Promise.all([
    db.from("app_records").select("*").eq("kind","activity").eq("status","active").eq("data->>public","true").order("title").limit(200).then(must),
    publicCatalog(),
  ]);
  return (source as AppRecord[]).map(row=>({
    id:row.id,title:row.title,type:stringValue(row.data.type),destination:stringValue(row.data.destination),
    description:stringValue(row.data.description),itinerary:stringValue(row.data.itinerary),
    photos:tourPhotos(row.data.photos),
    departures:(catalog.catalog.reservation??[]).filter(slot=>slot.detail.activity===row.id),
  }));
}
