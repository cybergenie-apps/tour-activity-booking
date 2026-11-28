import { must,type AdminClient } from "./database";

export async function departureSeats(db:AdminClient,ids:string[]) {
  const chunks=Array.from({length:Math.ceil(ids.length/250)},(_,index)=>ids.slice(index*250,(index+1)*250));
  const counts=await Promise.all(chunks.map(async batch=>
    must(await db.rpc("app_departure_availability",{p_departures:batch})) as {id:string;available:number}[]));
  return Object.fromEntries(counts.flat().map(row=>[row.id,row.available])) as Record<string,number>;
}
