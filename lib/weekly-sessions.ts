import { localInput, toInstant } from "./validation";

export type WeeklySlot = {day:string;startsAt:string;endsAt:string;issue?:string};
export type SeriesResult = {day:string;state:"created"|"already_scheduled"|"conflict"|"unavailable";detail?:string};

function dateAt(day:string,offset=0) {
  const value = new Date(day+"T00:00:00Z");
  value.setUTCDate(value.getUTCDate()+offset);
  return value;
}

function localSlot(start:string,end:string,zone:string,day:string):WeeklySlot {
  const span = Math.round((Date.parse(end.slice(0,10))-Date.parse(start.slice(0,10)))/86400000);
  const endDay = dateAt(day,span).toISOString().slice(0,10);
  try {
    const startsAt = toInstant(day+start.slice(10),zone);
    const endsAt = toInstant(endDay+end.slice(10),zone);
    if (Date.parse(endsAt)>Date.parse(startsAt)) return {day,startsAt,endsAt};
    return {day,startsAt:"",endsAt:"",issue:"This local time range is unavailable."};
  } catch {
    return {day,startsAt:"",endsAt:"",issue:"This local time is skipped by a clock change."};
  }
}

export function weeklySlots(start:string,end:string,zone:string,count:number):WeeklySlot[] {
  const first = localInput(start,zone);
  const last = localInput(end,zone);
  if (!first || !last) return [];
  return Array.from({length:count},(_,index)=>localSlot(first,last,zone,dateAt(first.slice(0,10),7*(index+1)).toISOString().slice(0,10)));
}

export function rollingSlots(input:{
  start:string;end:string;zone:string;today:string;from:string;days:number;cadence:"weekly"|"monthly";blackouts:string[];
}):WeeklySlot[] {
  const first = localInput(input.start,input.zone);
  const last = localInput(input.end,input.zone);
  if (!first || !last) return [];
  const anchor = dateAt(first.slice(0,10));
  const blackout = new Set(input.blackouts);
  const results:WeeklySlot[] = [];
  for (let offset=0;offset<input.days;offset++) {
    const date = dateAt(input.today,offset);
    const day = date.toISOString().slice(0,10);
    if (date<=anchor || day<input.from || blackout.has(day)) continue;
    const matches = input.cadence==="monthly" ? date.getUTCDate()===anchor.getUTCDate()
      : Math.round((date.getTime()-anchor.getTime())/86400000)%7===0;
    if (matches) results.push(localSlot(first,last,input.zone,day));
  }
  return results;
}
