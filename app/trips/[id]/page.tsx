import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import { PublicHeader } from "@/components/branding";

import { getPublicTrip } from "@/lib/tour-discovery";
import { publicCatalog } from "@/lib/intake";
import { publicMetadata,searchOrigin } from "@/lib/public-search";
import { numberValue,stringValue } from "@/lib/model";
import { defaultZone } from "@/lib/records";

export const dynamic="force-dynamic";
const money=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
type TripPageProps={params:Promise<{id:string}>};

export async function generateMetadata({params}:TripPageProps) {
  const trip=await getPublicTrip((await params).id);
  if (!trip) notFound();
  const description=trip.description.replace(/\s+/g," ").trim().slice(0,160) ||
    `See upcoming departures and booking options for ${trip.title}.`;
  return publicMetadata({title:trip.title+" | Tour Booking",description,path:"/trips/"+trip.id,image:trip.photos[0]});
}

export default async function TripPage({params}:TripPageProps) {
  const trip=await getPublicTrip((await params).id);
  if(!trip) notFound();
  const {catalog}=await publicCatalog({activity:trip.id});
  const departures=catalog.reservation??[];
  const origin=searchOrigin();
  const structured=origin ? JSON.stringify({"@context":"https://schema.org","@type":"WebPage",name:trip.title,
    url:origin+"/trips/"+trip.id,description:trip.description||undefined,image:trip.photos[0]?.src}).replace(/</g,"\\u003c") : null;
  return <><PublicHeader/><main className="public-frame trip-index">
    {structured?<script type="application/ld+json" dangerouslySetInnerHTML={{__html:structured}}/>:null}
    <Link className="back-link" href="/trips">← All trips</Link>
    <p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p>
    <h1>{trip.title}</h1><p className="lede">{trip.description}</p>
    {trip.photos.length?<div className="trip-grid">{trip.photos.map(photo=><div className="trip-media panel" key={photo.src}>
      <Image src={photo.src} alt={photo.alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>)}</div>:null}
    {trip.itinerary?<section className="panel feed-panel panel-gap"><h2>Itinerary</h2><p className="trip-itinerary">{trip.itinerary}</p></section>:null}
    <section className="panel feed-panel panel-gap"><h2>Upcoming departures</h2>
      {!departures.length?<p className="empty-inline">No dates are open. Ask about this trip below.</p>:null}
      {departures.map(row=><div key={row.id} className="feed-item trip-departure">
        <span><strong>{row.title}</strong><small>{row.starts_at?new Intl.DateTimeFormat("en-US",{dateStyle:"medium",timeStyle:"short",timeZone:stringValue(row.detail.timezone)||defaultZone}).format(new Date(row.starts_at)):""}
          {typeof row.available==="number"?" · "+(row.available?row.available+" spots":"Full"):""}</small></span>
        <span>{money.format(numberValue(row.detail.base_amount_cents)/100)}<small>Base fare per guest</small></span>
        {row.available!==0||row.detail.waitlist_available===true?
          <Link className="button primary small" href={"/request?mode=reservation&offer="+row.id}>{row.available===0?"Join waitlist":"Book"}</Link>:null}
      </div>)}
      <Link className="button subtle panel-gap" href={"/request?mode=enquiry&offer="+trip.id}>Ask about this trip</Link>
    </section>
  </main></>;
}
