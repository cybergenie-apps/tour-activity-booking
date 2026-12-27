import { admin,must } from "./database";
import { scopedLocation,stringValue,type Profile } from "./model";
import { assertOperator,assertReader,defaultZone,recordById } from "./records";
import { z } from "zod";
import { AppError,parse,toInstant,uuid } from "./validation";

type Measures={bookings:number;seats:number;capacity:number;booked:number;receipts:number;refunds:number};
type Fact=Measures & {event_key:string;record_id:string;title:string;state:string;occurred_at:string;basis:string;
  activity_id:string|null;trip:string;destination:string;coupon:string};
type Detail=Fact & {date:string};
type Trend=Measures & {period:string;group:string};
const emptyMeasures={bookings:0,seats:0,capacity:0,booked:0,receipts:0,refunds:0};
const measureKeys=Object.keys(emptyMeasures) as (keyof Measures)[];

export async function businessReport(profile:Profile,query:URLSearchParams) {
  assertOperator(profile);
  const params=parse(z.object({from:z.iso.date(),through:z.iso.date(),location:uuid.or(z.literal("")).default(""),
    detail:z.string().max(180).default(""),group:z.enum(["trip","destination"]).default("trip"),
    bucket:z.enum(["day","month"]).default("day")}),Object.fromEntries(query));
  if(params.through<params.from || Date.parse(params.through)-Date.parse(params.from)>366*86400000)
    throw new AppError("Choose a range of up to 367 calendar days.");
  const locationScope=scopedLocation(profile);
  if (locationScope && params.location && params.location!==locationScope) {
    throw new AppError("Choose your assigned location.",403,"ACCESS");
  }
  const scope=locationScope ?? params.location;
  const db=admin();
  let zone=defaultZone;
  if(scope) {
    const location=await recordById(db,scope);
    assertReader(profile,location);
    if(location.kind!=="location")throw new AppError("Choose a location.");
    zone=stringValue(location.data.timezone)||zone;
  }
  const format=new Intl.DateTimeFormat("sv-SE",{timeZone:zone,dateStyle:"short"});
  const from=toInstant(params.from+"T00:00",zone);
  const nextDay=new Date(Date.parse(params.through+"T00:00Z")+86400000).toISOString().slice(0,10);
  const through=toInstant(nextDay+"T00:00",zone);
  const reportCash=["owner","manager"].includes(profile.role);
  const rows:Detail[]=[];
  const totals={...emptyMeasures};
  const trends=new Map<string,Trend>();
  const coupons=new Map<string,number>();
  const filter=params.detail.trim().toLowerCase();
  for(let offset=0;;offset+=500) {
    const facts=must(await db.rpc("app_tour_report_rows",{p_location:scope||null,p_from:from,p_through:through,p_cash:reportCash,p_scope:locationScope})
      .range(offset,offset+499)) as Fact[];
    for(const fact of facts) {
      if(filter && ![fact.trip,fact.destination].some(value=>value.toLowerCase().includes(filter)))continue;
      const date=format.format(Date.parse(fact.occurred_at));
      const period=params.bucket==="month"?date.slice(0,7):date;
      const group=params.group==="trip"?fact.trip:fact.destination;
      const groupId=params.group==="trip"?fact.activity_id||fact.trip:fact.destination;
      const key=period+"|"+groupId;
      const trend=trends.get(key)??{...emptyMeasures,period,group};
      for(const measure of measureKeys) {
        totals[measure]+=fact[measure];
        trend[measure]+=fact[measure];
      }
      trends.set(key,trend);
      if(fact.bookings&&fact.coupon)coupons.set(fact.coupon,(coupons.get(fact.coupon)??0)+1);
      rows.push({...fact,date});
    }
    if(facts.length<500)break;
  }
  const metrics:{label:string;value:number;money?:boolean}[]=[
    {label:"Confirmed bookings",value:totals.bookings},{label:"Seats booked",value:totals.seats},
    {label:"Seats offered",value:totals.capacity},{label:"Booked value",value:totals.booked,money:true},
  ];
  if(reportCash)metrics.push({label:"Receipts",value:totals.receipts,money:true},{label:"Refunds",value:totals.refunds,money:true},
    {label:"Net receipts",value:totals.receipts-totals.refunds,money:true});
  for(const [code,used] of coupons)metrics.push({label:"Coupon "+code+" redemptions",value:used});
  return {rows:rows.reverse(),metrics,trends:[...trends.values()].sort((a,b)=>a.period.localeCompare(b.period)||a.group.localeCompare(b.group)),
    reportCash,group:params.group,zone};
}
export type TourBusinessReport=Awaited<ReturnType<typeof businessReport>>;
