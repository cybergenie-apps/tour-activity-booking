"use client";

import { useState } from "react";
import type { AppRecord,PublicOffer } from "@/lib/model";
import { displayDate,Failure,Glyph,messageOf,Money,requestJson,Status } from "./ui";

export function TourGuestHome({records,zone,reload}:{records:AppRecord[];zone:string;reload:()=>Promise<unknown>}) {
  const [now]=useState(Date.now);
  const [move,setMove]=useState<{row:AppRecord;slots:PublicOffer[]}|null>(null);
  const [destination,setDestination]=useState("");
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  async function work(action:()=>Promise<void>) {
    setError("");setNotice("");setBusy(true);
    try{await action();}catch(error){setError(messageOf(error));}finally{setBusy(false);}
  }
  const rows=records.filter(row=>row.kind==="reservation");
  return <>
    <div className="view-heading"><div><h1>Overview</h1><p>Open a booking to view its voucher, waiver or balance.</p></div></div>
    {error?<Failure>{error}</Failure>:null}{notice?<p className="notice" role="status">{notice}</p>:null}
    {move?<section className="panel feed-panel panel-gap">
      <h2>Choose a new departure</h2>
      <label className="field"><span>Departure</span><select value={destination} onChange={event=>setDestination(event.target.value)}>
        <option value="">Choose a date</option>{move.slots.map(slot=><option value={slot.id} key={slot.id}>
          {slot.title}{slot.starts_at?" · "+displayDate(slot.starts_at,String(slot.detail.timezone||zone)):""}</option>)}</select></label>
      {!move.slots.length?<p>No other currently available departures. Open your booking to request a change.</p>:null}
      <div className="actions panel-gap"><button type="button" className="button primary" disabled={!destination||busy} onClick={()=>void work(async()=>{
        await requestJson("tour/guest/move",{id:move.row.id,version:move.row.version,departure:destination});
        await reload();setMove(null);setNotice("Your booking was moved.");
      })}>Confirm new departure</button><button type="button" className="button subtle" onClick={()=>setMove(null)}>Cancel</button></div>
    </section>:null}
    {[true,false].map(upcoming=>{
      const title=upcoming?"Upcoming bookings":"Booking history";
      const group=rows.filter(row=>(!!row.starts_at && Date.parse(row.starts_at)>=now &&
        ["pending","requested","confirmed","waitlisted"].includes(row.status))===upcoming);
      return <section className="panel feed-panel panel-gap" key={title}><h2>{title}</h2>
        {group.map(row=><div className="feed-item" key={row.id}>
          <span><strong>{row.title}</strong><small>{row.starts_at?displayDate(row.starts_at,String(row.data.timezone||zone)):""}
            {row.amount_cents?" · "+Money(row.amount_cents):""}</small></span>
          <Status value={row.status}/>
          <div className="actions"><button type="button" className="button subtle small" disabled={busy} onClick={()=>void work(async()=>{
            const result=await requestJson<{url:string}>("tour/guest/item",{id:row.id});window.location.assign(result.url);
          })}>Open booking <Glyph name="right" size={14}/></button>
          {upcoming&&row.status==="confirmed"?<button type="button" className="button subtle small" disabled={busy} onClick={()=>void work(async()=>{
            const slots=await requestJson<PublicOffer[]>("tour/guest/move?id="+row.id);
            setDestination("");setMove({row,slots});
          })}>Move booking</button>:null}</div>
        </div>)}
        {!group.length?<p className="empty-inline">No {title.toLowerCase()}.</p>:null}
      </section>;
    })}
  </>;
}
