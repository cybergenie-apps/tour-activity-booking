import type { AppRecord } from "./model";
import { numberValue } from "./model";

export function acceptsTourBooking(
  activity:Pick<AppRecord,"status"|"data">,
  startsAt:string|null,
  clock:number,
) {
  const remaining = Date.parse(startsAt ?? "") - clock;
  const cutoff = numberValue(activity.data.booking_cutoff_minutes);
  const advance = numberValue(activity.data.booking_advance_days);
  return activity.status==="active" && remaining>0 && remaining>=cutoff*60000 &&
    (!advance || remaining<=advance*86400000);
}
