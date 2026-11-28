"use client";

import { useState } from "react";
import type { AppRecord } from "@/lib/model";
import { closedStates,stringValue } from "@/lib/model";
import { DepartureSeatFilter,matchesDepartureSeats,type SeatFilter } from "./departure-seat-filter";
import { displayDate,Glyph,Status } from "./ui";

const views=["Day","Week","Month"] as const;
type View=typeof views[number];

function dayKey(date:Date,zone:string) {
  return new Intl.DateTimeFormat("sv-SE",{timeZone:zone,dateStyle:"short"}).format(date);
}

function shift(day:string,offset:number) {
  const start=new Date(day+"T12:00:00Z");
  start.setUTCDate(start.getUTCDate()+offset);
  return start.toISOString().slice(0,10);
}

function period(day:string,view:View) {
  if (view==="Day") return [day];
  if (view==="Week") {
    const first=shift(day,-((new Date(day+"T12:00Z").getUTCDay()+6)%7));
    return Array.from({length:7},(_,index)=>shift(first,index));
  }
  const [year,month]=day.split("-").map(Number);
  const first=day.slice(0,7)+"-01";
  const count=new Date(Date.UTC(year,month,0)).getUTCDate();
  return Array.from({length:count},(_,index)=>shift(first,index));
}

export function OperationsCalendar({records,seats,zone,onOpen,refresh}:{
  records:AppRecord[];seats:Record<string,number>;zone:string;onOpen:(row:AppRecord)=>void;refresh:()=>Promise<unknown>;
}) {
  const [view,setView]=useState<View>("Week");
  const [anchor,setAnchor]=useState(()=>dayKey(new Date(),zone));
  const [location,setLocation]=useState("");
  const [filter,setFilter]=useState("");
  const [status,setStatus]=useState("");
  const [availability,setAvailability]=useState<SeatFilter>("");
  const locations=records.filter(row=>row.kind==="location");
  const shownZone=stringValue(locations.find(row=>row.id===location)?.data.timezone)||zone;
  const days=period(anchor,view);
  const entries=new Map<string,AppRecord[]>();
  const activities=records.filter(row=>row.kind==="activity");
  const format=new Intl.DateTimeFormat("sv-SE",{timeZone:shownZone,dateStyle:"short"});
  for (const row of records) {
    if (!row.starts_at || row.kind!=="departure" || closedStates.has(row.status) || (location && row.location_id!==location)
      || (status && row.status!==status) || (filter && row.data.activity!==filter) ||
      !matchesDepartureSeats(seats[row.id],availability)) continue;
    const key=format.format(Date.parse(row.starts_at));
    if (!entries.has(key)) entries.set(key,[]);
    entries.get(key)!.push(row);
  }

  function move(direction:number) {
    if (view==="Month") {
      const date=new Date(anchor.slice(0,7)+"-01T12:00:00Z");
      date.setUTCMonth(date.getUTCMonth()+direction);
      setAnchor(date.toISOString().slice(0,10));
    } else setAnchor(shift(anchor,direction*(view==="Week"?7:1)));
  }

  return <>
    <div className="view-heading"><div><h1>Calendar</h1>
      <p>Review departures with the same shared capacity customers see.</p></div>
      <div className="actions">{views.map(item=><button type="button" key={item} aria-pressed={view===item}
        className={"button "+(view===item?"primary":"subtle")} onClick={()=>setView(item)}>{item}</button>)}</div></div>
    <section className="panel feed-panel calendar-panel">
      <div className="panel-heading">
        <div><h2>{displayDate(days[0]+"T12:00:00Z","UTC",false)}
          {days.length>1?" – "+displayDate(days.at(-1)+"T12:00:00Z","UTC",false):""}</h2>
          <p>{shownZone.replaceAll("_"," ")}</p></div>
        <div className="actions">
          <button className="button subtle icon" type="button" onClick={()=>move(-1)} aria-label={"Previous "+view.toLowerCase()}><Glyph name="left"/></button>
          <button className="button subtle" type="button" onClick={()=>setAnchor(dayKey(new Date(),shownZone))}>Today</button>
          <button className="button subtle icon" type="button" onClick={()=>move(1)} aria-label={"Next "+view.toLowerCase()}><Glyph name="right"/></button>
        </div>
      </div>
      <div className="v1-calendar-controls">
        <label className="field"><span>Date</span><input type="date" required value={anchor} onChange={event=>{if(event.target.value)setAnchor(event.target.value);}}/></label>
        <label className="field"><span>Location</span><select value={location} onChange={event=>setLocation(event.target.value)}>
          <option value="">All locations</option>{locations.map(row=><option key={row.id} value={row.id}>{row.title}</option>)}
        </select></label>
        <label className="field"><span>Activity</span><select value={filter} onChange={event=>setFilter(event.target.value)}>
          <option value="">All</option>{activities.map(row=><option key={row.id} value={row.id}>{row.title}</option>)}</select></label>
        <label className="field"><span>Status</span><select value={status} onChange={event=>setStatus(event.target.value)}>
          <option value="">All active statuses</option>{["draft","open","closed"]
            .map(item=><option key={item} value={item}>{item.replace(/^./,character=>character.toUpperCase())}</option>)}</select></label>
        <DepartureSeatFilter value={availability} onChange={setAvailability} refresh={refresh}/>
      </div>
      <div className={"v1-calendar-days "+view.toLowerCase()}>
        {days.map(day=><section key={day}><h3>{displayDate(day+"T12:00:00Z","UTC",false)}</h3>
          {entries.get(day)?.sort((a,b)=>a.starts_at!.localeCompare(b.starts_at!)).map(row=><button type="button"
            className="v1-calendar-event" key={row.id} onClick={()=>onOpen(row)}>
            <strong>{row.title}</strong><small>{displayDate(row.starts_at,shownZone)}</small>
            {seats[row.id]!==undefined?<small>{seats[row.id]===0?"Full":seats[row.id]+" seats left"}</small>:null}
            <Status value={row.status}/>
          </button>)??<p className="muted">No items</p>}
        </section>)}
      </div>
    </section>
  </>;
}
