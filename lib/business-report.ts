import { admin,must } from "./database";
import { numberValue,stringValue,type AppRecord,type Profile } from "./model";
import { assertOperator,defaultZone } from "./records";
import { z } from "zod";
import { AppError,parse,toInstant,uuid } from "./validation";

type Row={id:string;title:string;group:string;date:string;status:string;count:number|null;capacity:number|null;value:number;cash:number};
type Metrics={label:string;value:number;money?:boolean}[];
const kinds=["departure","reservation","coupon"];
const paymentReport=true;
export async function businessReport(profile:Profile,query:URLSearchParams) {
  assertOperator(profile);
  const params=parse(z.object({from:z.iso.date(),through:z.iso.date(),location:uuid.or(z.literal("")).default(""),
    detail:z.string().max(180).default("")}),Object.fromEntries(query));
  if(params.through<params.from || Date.parse(params.through)-Date.parse(params.from)>366*86400000)
    throw new AppError("Choose a range of up to 367 calendar days.");
  const date=new Intl.DateTimeFormat("sv-SE",{timeZone:defaultZone,dateStyle:"short"});
  const from=toInstant(params.from+"T00:00",defaultZone);
  const end=new Date(Date.parse(params.through+"T00:00:00Z")+86400000).toISOString().slice(0,10);
  const through=toInstant(end+"T00:00",defaultZone);
  const scope=profile.role==="staff" && profile.location_id ? profile.location_id : params.location;
  const db=admin();
  let select=db.from("app_records").select("*").in("kind",kinds)
    .or("and(starts_at.gte."+from+",starts_at.lt."+through+"),and(created_at.gte."+from+",created_at.lt."+through+"),and(updated_at.gte."+from+",updated_at.lt."+through+")")
    .limit(1000);
  if(scope) select=select.eq("location_id",scope);
  const records=must(await select) as AppRecord[];
  const ids=[...new Set(records.flatMap(row=>[row.parent_id,row.assignee_id,stringValue(row.data.activity),stringValue(row.data.instructor)].filter((id):id is string=>!!id)))];
  const [settings]=await Promise.all([
    ids.length?db.from("app_records").select("id,title,kind,data").in("kind",["activity","instructor","departure","session"]).in("id",ids).then(must):[],
    ids.length?db.from("app_profiles").select("id,name").in("id",ids).then(must):[],
  ]);
  const recordIndex=new Map(records.map(row=>[row.id,row]));
  const settingsIndex=new Map((settings??[]).map(row=>[row.id,row]));
  const balances=new Map<string,number>();
  const inside=(stamp:string|null)=>!!stamp && Date.parse(stamp)>=Date.parse(from) && Date.parse(stamp)<Date.parse(through);
  const reportCash=paymentReport && ["owner","manager"].includes(profile.role);
  if(reportCash) {
    const paymentRows=must(await db.from("app_payments").select("record_id,amount,refunded").in("status",["paid","refunded"])
      .gte("paid_at",from).lt("paid_at",through).limit(1000))??[];
    const additionalIds=[...new Set(paymentRows.map(row=>row.record_id).filter(id=>!recordIndex.has(id)))];
    for(let index=0;index<additionalIds.length;index+=125){
      let query=db.from("app_records").select("*").in("id",additionalIds.slice(index,index+125)).in("kind",kinds);
      if(scope) query=query.eq("location_id",scope);
      for(const row of (must(await query)??[]) as AppRecord[]) recordIndex.set(row.id,row);
    }
    for(const row of paymentRows) if(recordIndex.has(row.record_id)) balances.set(row.record_id,(balances.get(row.record_id)??0)+row.amount-row.refunded);
  }
  const rows:Row[]=[];
  const metrics:Metrics=[];
  const detail=params.detail.trim().toLowerCase();
  const matches=(values:unknown[])=>!detail || values.some(value=>stringValue(value).toLowerCase().includes(detail));
  const metricsSource=Array.from(recordIndex.values());
  let sales=0,pax=0,capacity=0,cash=0,orders=0;
  const coupons=new Map<string,number>();
  for(const row of metricsSource) {
    if(row.kind==="coupon")continue;
    const source=row.kind==="departure"?row:recordIndex.get(row.parent_id??"")??settingsIndex.get(row.parent_id??"");
    const activity=settingsIndex.get(stringValue(source?.data.activity));
    if(!matches([activity?.title,activity?.data.destination]))continue;
    const receipt=balances.get(row.id)??0;
    const travel=inside(row.starts_at) && !["draft","cancelled","archived","expired","pending","refunded","waitlisted"].includes(row.status);
    if(!travel && !receipt)continue;
    const count=row.kind==="reservation"&&travel?numberValue(row.data.quantity):null;
    const slots=row.kind==="departure"&&travel?numberValue(row.data.capacity):null;
    const value=row.kind==="reservation"&&travel?row.amount_cents:0;
    if(count!==null) {
      orders++;
      const code=stringValue(row.data.coupon);
      if(code)coupons.set(code,(coupons.get(code)??0)+1);
    }
    sales+=value;pax+=count??0;capacity+=slots??0;cash+=receipt;
    rows.push({id:row.id,title:row.title,date:date.format(new Date(row.starts_at??row.created_at)),status:row.status,
      group:[activity?.title,activity?.data.destination,row.kind==="reservation"&&row.data.coupon?"Coupon "+row.data.coupon:null].filter(Boolean).join(" · "),count,capacity:slots,value,cash:receipt});
  }
  metrics.push({label:"Confirmed bookings",value:orders},{label:"Seats booked",value:pax},{label:"Seats offered",value:capacity},
    {label:"Booked value",value:sales,money:true});
  for(const [code,used] of coupons)metrics.push({label:"Coupon "+code+" redemptions",value:used});
  if(reportCash)metrics.push({label:"Net receipts",value:cash,money:true});
  rows.sort((a,b)=>b.date.localeCompare(a.date)||a.title.localeCompare(b.title));
  return {rows,metrics,scopeLimited:records.length>=1000,reportCash};
}
