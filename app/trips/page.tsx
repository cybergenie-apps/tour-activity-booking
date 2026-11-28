import Link from "next/link";
import Image from "next/image";
import { PublicHeader } from "@/components/branding";
import { listPublicTrips } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";

export default async function Trips({searchParams}:{searchParams:Promise<{destination?:string;type?:string}>}) {
  const options=await searchParams;
  const trips=await listPublicTrips();
  const destinations=[...new Set(trips.map(row=>row.destination).filter(Boolean))].sort();
  const types=[...new Set(trips.map(row=>row.type).filter(Boolean))].sort();
  const visible=trips.filter(row=>(!options.destination||row.destination===options.destination)&&(!options.type||row.type===options.type));
  return <><PublicHeader/><main className="public-frame trip-index">
    <h1>Explore tours and rentals</h1>
    <form className="panel request-form trip-filter">
      <label className="field"><span>Destination</span><select name="destination" defaultValue={options.destination||""}>
        <option value="">All destinations</option>{destinations.map(item=><option key={item}>{item}</option>)}</select></label>
      <label className="field"><span>Activity type</span><select name="type" defaultValue={options.type||""}>
        <option value="">All activities</option>{types.map(item=><option key={item}>{item}</option>)}</select></label>
      <button className="button primary">Find trips</button></form>
    <div className="trip-grid">
      {visible.map(trip=><article key={trip.id} className="panel trip-card">
        {trip.photos[0]?<div className="trip-media"><Image src={trip.photos[0].src} alt={trip.photos[0].alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>:null}
        <div><p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p><h2><Link href={"/trips/"+trip.id}>{trip.title}</Link></h2>
          <p>{trip.description}</p><small>{trip.departures.length} upcoming {trip.departures.length===1?"departure":"departures"}</small></div>
      </article>)}
    </div>
    {!visible.length?<p className="empty-inline">No published trips match these filters.</p>:null}
  </main></>;
}
