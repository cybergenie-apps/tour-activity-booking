import {bookingQuestions} from "./booking-questions";
import {acceptsTourBooking} from "./booking-window";
import {admin,must,type AdminClient} from "./database";
import {availableAtLocation,stringValue,type AppRecord,type PublicOffer} from "./model";
import {departureSeats} from "./tour-availability";
import {uuid} from "./validation";

const pageSize=200;
async function allRows(fetchPage:(from:number,to:number)=>PromiseLike<{data:AppRecord[]|null;error:{message:string;code?:string}|null}>) {
  const rows:AppRecord[]=[];
  for(let offset=0;;offset+=pageSize) {
    const batch=must(await fetchPage(offset,offset+pageSize-1))??[];
    rows.push(...batch);
    if(batch.length<pageSize)return rows;
  }
}
function publishedActivities(db:AdminClient) {
  return db.from("app_records").select("*").eq("kind","activity").eq("status","active").eq("data->>public","true");
}

export async function publicActivities(db:AdminClient) {
  return allRows((from,to)=>publishedActivities(db).order("title").order("id").range(from,to));
}
export async function publicActivity(db:AdminClient,id:string) {
  if(!uuid.safeParse(id).success)return null;
  return must(await publishedActivities(db).eq("id",id).maybeSingle()) as AppRecord|null;
}

export function isPublicDeparture(row:AppRecord,activity:AppRecord,clock=Date.now()) {
  return row.kind==="departure"&&row.status==="open"&&row.data.public===true&&
    activity.kind==="activity"&&activity.data.public===true&&row.data.activity===activity.id&&
    availableAtLocation(activity.location_id,row.location_id)&&acceptsTourBooking(activity,row.starts_at,clock);
}

export async function publicDepartures(db:AdminClient,activities:AppRecord[],location?:string|null) {
  const rows:AppRecord[]=[];
  const clock=Date.now();
  const byActivity=new Map(activities.map(row=>[row.id,row]));
  for(let offset=0;offset<activities.length;offset+=100) {
    const ids=activities.slice(offset,offset+100).map(row=>row.id);
    rows.push(...await allRows((from,to)=>{
      let query=db.from("app_records").select("*").eq("kind","departure").eq("status","open")
        .eq("data->>public","true").in("data->>activity",ids).gt("starts_at",new Date(clock).toISOString());
      if(location!==undefined)query=location===null?query.is("location_id",null):query.eq("location_id",location);
      return query.order("starts_at").order("id").range(from,to);
    }));
  }
  const eligible=rows.filter(row=>{
    const activity=byActivity.get(stringValue(row.data.activity));
    return activity&&isPublicDeparture(row,activity,clock);
  });
  const counts=await departureSeats(db,eligible.map(row=>row.id));
  return eligible.filter(row=>counts[row.id]!==undefined).sort((a,b)=>
    Date.parse(a.starts_at!)-Date.parse(b.starts_at!)||a.id.localeCompare(b.id)).map(row=>{
    const activity=byActivity.get(stringValue(row.data.activity))!;
    return {...publicOffer(row),available:counts[row.id],detail:{
      activity:activity.id,timezone:row.data.timezone??null,location:row.location_id,
      pay_later:activity.data.allow_pay_later===true,waitlist_available:activity.data.auto_waitlist===true,
      booking_question_schema:JSON.stringify(bookingQuestions(activity.data.booking_questions)),
    }};
  });
}

function publicOffer(row:AppRecord):PublicOffer {
  return {id:row.id,title:row.title,starts_at:row.starts_at,ends_at:row.ends_at,
    description:stringValue(row.data.description)||null,amount_cents:row.amount_cents,
    detail:{location:row.location_id,timezone:row.data.timezone??null}};
}

export async function publicCatalog(location?:string|null) {
  const db=admin();
  const activities=await publicActivities(db);
  const departures=await publicDepartures(db,activities,location);
  const locations=new Map<string,Set<string|null>>();
  for(const row of departures){
    const activity=stringValue(row.detail.activity);
    if(!locations.has(activity))locations.set(activity,new Set());
    locations.get(activity)!.add(stringValue(row.detail.location)||null);
  }
  const ids=[...locations.keys()];
  const rows:AppRecord[]=[];
  for(let offset=0;offset<ids.length;offset+=100) {
    rows.push(...await allRows((from,to)=>db.from("app_records").select("*").in("kind",["ticket_tier","addon"])
      .eq("status","active").eq("data->>public","true").in("data->>activity",ids.slice(offset,offset+100))
      .order("title").order("id").range(from,to)));
  }
  const options=rows.filter(row=>row.location_id===null||locations.get(stringValue(row.data.activity))?.has(row.location_id)).map(row=>({
      id:row.id,kind:row.kind,title:row.title,activity:stringValue(row.data.activity),amount:row.amount_cents,location:row.location_id,
    }));
  return {catalog:{reservation:departures,enquiry:activities.filter(row=>location===undefined||row.location_id===location).map(publicOffer)},options};
}
