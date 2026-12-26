import type { AppRecord } from "./model";
import { numberValue } from "./model";

export function tourBookingBounds(activity:Pick<AppRecord,"data">,clock:number) {
  const cutoff=numberValue(activity.data.booking_cutoff_minutes);
  const advance=numberValue(activity.data.booking_advance_days);
  return {from:clock+Math.max(1,cutoff*60000),until:advance ? clock+advance*86400000 : null};
}

export function acceptsTourBooking(
  activity:Pick<AppRecord,"status"|"data">,
  startsAt:string|null,
  clock:number,
) {
  const starts=Date.parse(startsAt??"");
  const {from,until}=tourBookingBounds(activity,clock);
  return activity.status==="active" && starts>=from && (until===null || starts<=until);
}
