"use client";

import { useState } from "react";
import { Failure,messageOf } from "./ui";

export type SeatFilter=""|"open"|"full";
export function matchesDepartureSeats(count:number|undefined,filter:SeatFilter) {
  return !filter || count!==undefined && (filter==="full"?count===0:count>0);
}

export function DepartureSeatFilter({value,onChange,refresh}:{
  value:SeatFilter;onChange:(value:SeatFilter)=>void;refresh:()=>Promise<unknown>;
}) {
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function reload() {
    setBusy(true);setError("");
    try {await refresh();}catch(error){setError(messageOf(error));}finally{setBusy(false);}
  }
  return <>
    <label className="field"><span>Departure seats</span><select value={value} onChange={event=>onChange(event.target.value as SeatFilter)}>
      <option value="">Any</option><option value="open">With seats</option><option value="full">Full</option>
    </select></label>
    <div className="actions"><button type="button" className="button subtle" disabled={busy} onClick={()=>void reload()}>
      {busy?"Refreshing…":"Refresh seat counts"}
    </button></div>
    {error?<Failure>{error}</Failure>:null}
  </>;
}
