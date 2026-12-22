import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import { PublicHeader } from "@/components/branding";

import { listPublicTrips } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";
const money=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});

export default async function TripPage({params}:{params:Promise<{id:string}>}) {
  const {id}=await params;
  const trip=(await listPublicTrips()).find(row=>row.id===id);
  if(!trip) notFound();
  return <><PublicHeader/><main className="public-frame trip-index">
    <Link className="back-link" href="/trips">← All trips</Link>
    <p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p>
    <h1>{trip.title}</h1><p className="lede">{trip.description}</p>
    {trip.photos.length?<div className="trip-grid">{trip.photos.map(photo=><div className="trip-media panel" key={photo.src}>
      <Image src={photo.src} alt={photo.alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>)}</div>:null}
    {trip.itinerary?<section className="panel feed-panel panel-gap"><h2>Itinerary</h2><p className="trip-itinerary">{trip.itinerary}</p></section>:null}
    <section className="panel feed-panel panel-gap"><h2>Upcoming departures</h2>
      {!trip.departures.length?<p className="empty-inline">No dates are open. Ask about this trip below.</p>:null}
      {trip.departures.map(row=><div key={row.id} className="feed-item trip-departure">
        <span><strong>{row.title}</strong><small>{row.starts_at?new Intl.DateTimeFormat("en-US",{dateStyle:"medium",timeStyle:"short",timeZone:String(row.detail.timezone||"America/Los_Angeles")}).format(new Date(row.starts_at)):""}
          {typeof row.available==="number"?" · "+(row.available?row.available+" spots":"Full"):""}</small></span>
        <span>{row.amount_cents?money.format(row.amount_cents/100):null}</span>
        {row.available!==0||row.detail.waitlist_available===true?
          <Link className="button primary small" href={"/request?offer="+row.id}>{row.available===0?"Join waitlist":"Book"}</Link>:null}
      </div>)}
      <Link className="button subtle panel-gap" href={"/request?mode=enquiry&offer="+trip.id}>Ask about this trip</Link>
    </section>
  </main></>;
}
