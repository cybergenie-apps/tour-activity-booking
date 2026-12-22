import Link from "next/link";
import Image from "next/image";
import { PublicHeader } from "@/components/branding";
import { publicPageMetadata } from "@/lib/public-seo";
import { listPublicTrips } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";

export function generateMetadata() {
  return publicPageMetadata("/trips","Explore tours and rentals | Tour Booking","Browse published tours and rentals, filter by destination and activity type, and check upcoming departures.");
}

export default async function Trips({searchParams}:{searchParams:Promise<{destination?:string;type?:string;page?:string}>}) {
  const options=await searchParams;
  const requestedPage=Number(options.page);
  const {trips,destinations,types,page,pages}=await listPublicTrips({destination:options.destination,type:options.type,
    page:Number.isSafeInteger(requestedPage)&&requestedPage>0?requestedPage:1});
  const link=(next:number)=>"/trips?"+new URLSearchParams({...(options.destination?{destination:options.destination}:{}),
    ...(options.type?{type:options.type}:{}),page:String(next)});
  return <><PublicHeader/><main className="public-frame trip-index">
    <h1>Explore tours and rentals</h1>
    <form className="panel request-form trip-filter">
      <label className="field"><span>Destination</span><select name="destination" defaultValue={options.destination||""}>
        <option value="">All destinations</option>{destinations.map(item=><option key={item}>{item}</option>)}</select></label>
      <label className="field"><span>Activity type</span><select name="type" defaultValue={options.type||""}>
        <option value="">All activities</option>{types.map(item=><option key={item}>{item}</option>)}</select></label>
      <button className="button primary">Find trips</button></form>
    <div className="trip-grid">
      {trips.map(trip=><article key={trip.id} className="panel trip-card">
        {trip.photos[0]?<div className="trip-media"><Image src={trip.photos[0].src} alt={trip.photos[0].alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>:null}
        <div><p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p><h2><Link href={"/trips/"+trip.id}>{trip.title}</Link></h2>
          <p>{trip.description}</p><small>{trip.departures.length} upcoming {trip.departures.length===1?"departure":"departures"}</small></div>
      </article>)}
    </div>
    {!trips.length?<p className="empty-inline">No published trips match these filters.</p>:null}
    {pages>1?<nav className="actions panel-gap" aria-label="Trip catalogue pages">
      {page>1?<Link className="button subtle" href={link(page-1)}>Previous</Link>:null}
      <span>Page {page} of {pages}</span>
      {page<pages?<Link className="button subtle" href={link(page+1)}>Next</Link>:null}
    </nav>:null}
  </main></>;
}
