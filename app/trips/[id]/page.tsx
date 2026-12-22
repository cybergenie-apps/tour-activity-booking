import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import { PublicHeader } from "@/components/branding";

import { cache } from "react";
import { publicPageMetadata,searchOrigin } from "@/lib/public-seo";
import { getPublicTrip } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";
const money=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
const loadTrip=cache(getPublicTrip);
export async function generateMetadata({params}:{params:Promise<{id:string}>}) {
  const {id}=await params;
  const trip=await loadTrip(id);
  if(!trip)return {title:"Trip unavailable | Tour Booking",robots:{index:false,follow:false}};
  return publicPageMetadata("/trips/"+trip.id,trip.title+" | Tour Booking",
    trip.description||"Explore "+trip.title+(trip.destination?" in "+trip.destination:"")+" and view upcoming departures.",trip.photos[0]);
}

export default async function TripPage({params}:{params:Promise<{id:string}>}) {
  const {id}=await params;
  const trip=await loadTrip(id);
  if(!trip) notFound();
  const origin=searchOrigin();
  const breadcrumbs=origin?{"@context":"https://schema.org","@type":"BreadcrumbList",itemListElement:[
    {"@type":"ListItem",position:1,name:"Tour Booking",item:origin+"/"},
    {"@type":"ListItem",position:2,name:"Tours and rentals",item:origin+"/trips"},
    {"@type":"ListItem",position:3,name:trip.title,item:origin+"/trips/"+trip.id},
  ]}:null;
  return <><PublicHeader/><main className="public-frame trip-index">
    <Link className="back-link" href="/trips">← All trips</Link>
    <p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p>
    <h1>{trip.title}</h1>{trip.description?<p className="lede">{trip.description}</p>:null}
    {trip.duration>0?<p>Typical duration: {trip.duration} minutes.</p>:null}
    {breadcrumbs?<script type="application/ld+json" dangerouslySetInnerHTML={{__html:JSON.stringify(breadcrumbs).replace(/</g,"\\u003c")}}/>:null}
    {trip.photos.length?<div className="trip-grid">{trip.photos.map(photo=><div className="trip-media panel" key={photo.src}>
      <Image src={photo.src} alt={photo.alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>)}</div>:null}
    {trip.itinerary?<section className="panel feed-panel panel-gap"><h2>Itinerary</h2><p className="trip-itinerary">{trip.itinerary}</p></section>:null}
    <section className="panel feed-panel panel-gap"><h2>Upcoming departures</h2>
      {!trip.departures.length?<p className="empty-inline">No dates are open. Ask about this trip below.</p>:null}
      {trip.departures.map(row=><div key={row.id} className="feed-item trip-departure">
        <span><strong>{row.title}</strong><small>{row.starts_at?<time dateTime={row.starts_at}>{new Intl.DateTimeFormat("en-US",{dateStyle:"medium",timeStyle:"short",timeZone:String(row.detail.timezone||"America/Los_Angeles")}).format(new Date(row.starts_at))}</time>:null}
          {typeof row.available==="number"?" · "+(row.available?row.available+" spots":"Full"):""}</small></span>
        <span>{money.format(row.amount_cents/100)}<small>Standard single-guest price</small></span>
        {row.available!==0||row.detail.waitlist_available===true?
          <Link className="button primary small" href={"/request?offer="+row.id}>{row.available===0?"Join waitlist":"Book"}</Link>:null}
      </div>)}
      <Link className="button subtle panel-gap" href={"/request?mode=enquiry&offer="+trip.id}>Ask about this trip</Link>
      <p className="muted">The final total depends on party size, selected options and applicable adjustments.</p>
    </section>
    {trip.terms?<section className="panel feed-panel panel-gap"><h2>Booking and cancellation terms</h2><p className="trip-itinerary">{trip.terms}</p></section>:null}
  </main></>;
}
