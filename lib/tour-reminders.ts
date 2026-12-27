import { AppError } from "./validation";
import { admin,must,type AdminClient } from "./database";
import { messageContact,queueMessage } from "./messages";
import type { AppRecord,MessageRow } from "./model";
import { numberValue,stringValue } from "./model";
import { defaultZone,recordById } from "./records";
import { renderTourTemplate,type TourVariables } from "./tour-message-template";

const money=new Intl.NumberFormat("en-US",{style:"currency",currency:"USD"});
const defaults={
  Reminder:{subject:"Your upcoming departure",body:"{{trip}} starts {{departure}}.\n\n{{meeting}}"},
  Balance:{subject:"Your booking balance is due",body:"{{brand}} · {{trip}} has a balance of {{balance}}."},
  Confirmation:{subject:"Your booking is confirmed",body:"{{brand}} confirmed {{guest}} for {{trip}}.\n\n{{departure}}\n{{meeting}}"},
  Cancellation:{subject:"Your booking was canceled",body:"{{brand}} has canceled your booking for {{trip}}. Contact the operator if you have questions."},
};
type Purpose=keyof typeof defaults;
const types:Record<Purpose,MessageRow["message_type"]>={
  Reminder:"reminder",Balance:"balance",Confirmation:"confirmation",Cancellation:"cancellation",
};
async function scheduleNotice(db:AdminClient,row:AppRecord,departure:AppRecord,activity:AppRecord,purpose:Purpose,suffix:string,channel:"email"|"sms"="email") {
  if(!row.customer_id || !row.starts_at) return false;
  const person=await messageContact(db,row);
  if(!person || (channel==="email" ? !person.email : !person.phone || !person.sms)) return false;
  const stamp=new Intl.DateTimeFormat("en-US",{dateStyle:"full",timeStyle:"short",timeZone:stringValue(row.data.timezone)||defaultZone})
    .format(new Date(row.starts_at));
  const vars:TourVariables={guest:person.name,trip:departure.title,departure:stamp,meeting:stringValue(departure.data.meeting||row.data.meeting),
    brand:stringValue(activity.data.mail_brand)||"Tour Booking",balance:money.format(Math.max(0,row.amount_cents-numberValue(row.data.paid_cents))/100)};
  let query=db.from("app_records").select("*").eq("kind","tour_template").eq("status","published")
    .eq("data->>activity",activity.id).eq("data->>purpose",purpose);
  query=row.location_id ? query.or("location_id.eq."+row.location_id+",location_id.is.null") : query.is("location_id",null);
  const templates=must(await query.order("location_id",{nullsFirst:false})
    .order("updated_at",{ascending:false}).limit(1)) as AppRecord[];
  const template=templates[0];
  try { const scheduled=await queueMessage(row,{
    channel,subject:renderTourTemplate(stringValue(template?.data.subject)||defaults[purpose].subject,vars),
    body:renderTourTemplate(stringValue(template?.data.body)||defaults[purpose].body,vars),link:true,
    expectedStart:row.starts_at,dedup:"tour-"+types[purpose]+":"+row.id+":"+suffix+":"+channel,messageType:types[purpose],
    templateRevision:template?template.id+":"+template.version:"default:1",
  });
    return scheduled.status==="queued";
  }catch(error) {
    if(error instanceof AppError&&error.code==="CONSENT")return false;
    throw error;
  }
}
export async function queueUpcomingTourReminders() {
  const db=admin();
  const now=Date.now();
  const rows=must(await db.from("app_records").select("*").eq("kind","reservation")
    .in("status",["confirmed","cancelled"]).not("customer_id","is",null)
    .not("data","cs",JSON.stringify({intake_contact_state:"review"}))
    .gte("starts_at",new Date(now).toISOString())
    .or("starts_at.lte."+new Date(now+7*86400000).toISOString()+",updated_at.gte."+new Date(now-2*86400000).toISOString()+
      ",data->>balance_due_at.lte."+new Date(now).toISOString())
    .order("starts_at").limit(350)) as AppRecord[];
  let queued=0;
  for(const row of rows) {
    if(!row.parent_id||!row.starts_at||!row.customer_id)continue;
    const departure=await recordById(db,row.parent_id);
    const activity=await recordById(db,stringValue(departure.data.activity));
    if(row.status==="cancelled") {
      if(activity.data.send_booking_notices===true && await scheduleNotice(db,row,departure,activity,"Cancellation",row.starts_at)) queued++;
      continue;
    }
    if(departure.status==="cancelled")continue;
    if(activity.data.send_booking_notices===true && await scheduleNotice(db,row,departure,activity,"Confirmation",row.id)) queued++;
    const due=stringValue(row.data.balance_due_at);
    if(activity.data.balance_reminders===true && due && Date.parse(due)<=now && row.amount_cents>numberValue(row.data.paid_cents) &&
      await scheduleNotice(db,row,departure,activity,"Balance",due))queued++;
    if(Date.parse(row.starts_at)-now<=numberValue(activity.data.reminder_hours)*3600000) {
      if(activity.data.departure_reminders===true&&await scheduleNotice(db,row,departure,activity,"Reminder",row.starts_at))queued++;
      if(activity.data.departure_sms===true&&await scheduleNotice(db,row,departure,activity,"Reminder",row.starts_at,"sms"))queued++;
    }
  }
  return queued;
}
