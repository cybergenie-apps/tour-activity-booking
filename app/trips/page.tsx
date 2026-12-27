import Link from "next/link";
import Image from "next/image";
import { notFound } from "next/navigation";
import { PublicHeader } from "@/components/branding";
import { entityFor } from "@/lib/records";
import { publicMetadata } from "@/lib/public-search";
import { listPublicTrips, tripFilters, type TripFilters } from "@/lib/tour-discovery";

export const dynamic="force-dynamic";

export async function generateMetadata({searchParams}:{searchParams:Promise<TripFilters>}) {
  const {destination,type,page}=tripFilters(await searchParams);
  return publicMetadata({title:page===1?"Explore tours and rentals | Tour Booking":`Tours and rentals, page ${page} | Tour Booking`,
    description:"Browse available tour and rental listings by destination and activity type.",
    path:page===1?"/trips":"/trips?page="+page,index:!destination&&!type});
}

export default async function Trips({searchParams}:{searchParams:Promise<TripFilters>}) {
  const filters=tripFilters(await searchParams);
  const {destination,type,page}=filters;
  const {trips,destinations,next}=await listPublicTrips(filters);
  if (page>1&&!trips.length) notFound();
  const types=entityFor("activity").fields.find(field=>field.key==="type")?.choices??[];
  const pageLink=(index:number) => ({pathname:"/trips",query:{...(destination?{destination}:{}),...(type?{type}:{}),...(index>1?{page:index}:{})}});
  return <><PublicHeader/><main className="public-frame trip-index">
    <h1>Explore tours and rentals</h1>
    <form className="panel request-form trip-filter">
      <label className="field"><span>Destination</span><select name="destination" defaultValue={destination}>
        <option value="">All destinations</option>{destinations.map(item=><option key={item}>{item}</option>)}</select></label>
      <label className="field"><span>Activity type</span><select name="type" defaultValue={type}>
        <option value="">All activities</option>{types.map(item=><option key={item}>{item}</option>)}</select></label>
      <button className="button primary">Find trips</button></form>
    <div className="trip-grid">
      {trips.map(trip=><article key={trip.id} className="panel trip-card">
        {trip.photos[0]?<div className="trip-media"><Image src={trip.photos[0].src} alt={trip.photos[0].alt} unoptimized fill sizes="(max-width:640px) 100vw, 33vw"/></div>:null}
        <div><p className="eyebrow">{[trip.destination,trip.type].filter(Boolean).join(" · ")}</p><h2><Link href={"/trips/"+trip.id}>{trip.title}</Link></h2>
          {trip.description?<p>{trip.description}</p>:null}</div>
      </article>)}
    </div>
    {!trips.length?<p className="empty-inline">No published trips match these filters.</p>:null}
    {page>1||next?<nav aria-label="Trip pages" className="actions panel-gap">
      {page>1?<Link className="button subtle" href={pageLink(page-1)}>Previous page</Link>:null}
      {next?<Link className="button subtle" href={pageLink(page+1)}>Next page</Link>:null}
    </nav>:null}
  </main></>;
}
