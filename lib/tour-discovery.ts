import { admin } from "./database";
import { publicActivities,publicActivity,publicDepartures } from "./public-catalog";
import { numberValue,stringValue,type AppRecord,type PublicOffer } from "./model";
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

function tripView(row:AppRecord,departures:PublicOffer[]) {
  let photos:ReturnType<typeof tourPhotos>=[];
  try {photos=tourPhotos(row.data.photos);}catch{}
  return {id:row.id,title:row.title,type:stringValue(row.data.type),destination:stringValue(row.data.destination),
    description:stringValue(row.data.description),itinerary:stringValue(row.data.itinerary),terms:stringValue(row.data.terms),
    duration:numberValue(row.data.duration),photos,departures:departures.filter(slot=>slot.detail.activity===row.id)};
}

export async function getPublicTrip(id:string) {
  const db=admin();
  const activity=await publicActivity(db,id);
  return activity?tripView(activity,await publicDepartures(db,[activity])):null;
}

export async function listPublicTrips(filters:{destination?:string;type?:string;page?:number}={}) {
  const db=admin();
  const activities=await publicActivities(db);
  const destinations=[...new Set(activities.map(row=>stringValue(row.data.destination)).filter(Boolean))].sort();
  const types=[...new Set(activities.map(row=>stringValue(row.data.type)).filter(Boolean))].sort();
  const matching=activities.filter(row=>(!filters.destination||row.data.destination===filters.destination)&&
    (!filters.type||row.data.type===filters.type));
  const perPage=24;
  const pages=Math.max(1,Math.ceil(matching.length/perPage));
  const page=Math.min(pages,Math.max(1,filters.page||1));
  const visible=matching.slice((page-1)*perPage,page*perPage);
  const departures=await publicDepartures(db,visible);
  return {trips:visible.map(row=>tripView(row,departures)),destinations,types,pages,page};
}
