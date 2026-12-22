import {guestContact} from "./guest-contact";
import {departureSeats} from "./tour-availability";
import { z } from "zod";
import { isPublicDeparture } from "./public-catalog";
import { admin,must } from "./database";
import { guestBinding,newToken,publicCatalog,tokenHash } from "./intake";
import { queueMessage,queueUpdate } from "./messages";
import { numberValue,stringValue,type AppRecord,type Profile } from "./model";
import { assertReader,prepareRecord,recordById,writePrepared } from "./records";
import { AppError,parse,uuid } from "./validation";

async function guestBooking(profile:Profile,id:string) {
  if(profile.role!=="customer"||!profile.customer_id) throw new AppError("Sign in to the guest account.",403);
  const row=await recordById(admin(),id);
  assertReader(profile,row);
  if(row.kind!=="reservation"||profile.customer_id!==row.customer_id) throw new AppError("This booking is unavailable.",404);
  return row;
}
export async function guestBookingLink(profile:Profile,id:string) {
  const row=await guestBooking(profile,id);
  const token=newToken();
  must(await admin().from("app_portal_links").insert({token_hash:tokenHash(token),...guestBinding(row),
    expires_at:new Date(Date.now()+20*60000).toISOString()}));
  return {url:"/portal/"+token};
}
async function moveContext(profile:Profile,id:string) {
  const db=admin();
  const booking=await guestBooking(profile,id);
  if(!booking.parent_id||!booking.starts_at||booking.status!=="confirmed") throw new AppError("This booking needs operator approval to move.",409);
  const departure=await recordById(db,booking.parent_id);
  const activity=await recordById(db,stringValue(departure.data.activity));
  if(activity.data.allow_guest_moves!==true || Date.parse(booking.starts_at)-Date.now()<numberValue(activity.data.move_hours)*3600000) {
    throw new AppError("This booking needs operator approval to move. Use Request a change on its booking page.",409);
  }
  return {db,booking,departure,activity};
}
export async function guestMoveChoices(profile:Profile,id:string) {
  const {booking,departure,activity}=await moveContext(profile,id);
  const catalog=await publicCatalog(departure.location_id);
  return (catalog.catalog.reservation??[]).filter(row=>row.id!==departure.id && row.detail.activity===activity.id &&
    (row.available??0)>=numberValue(booking.data.quantity));
}
export async function guestMove(profile:Profile,input:unknown) {
  const form=parse(z.object({id:uuid,departure:uuid,version:z.number().int().min(1)}),input);
  const {db,booking,activity,departure}=await moveContext(profile,form.id);
  if(form.version!==booking.version)throw new AppError("This booking changed. Refresh it before moving.",409,"STALE");
  if(form.departure===booking.parent_id) return {status:"moved"};
  const destination=await recordById(db,form.departure);
  if(!isPublicDeparture(destination,activity)||destination.location_id!==departure.location_id) throw new AppError("Choose an available departure on this trip.");
  const prepared=await prepareRecord(db,{id:booking.id,kind:booking.kind,title:booking.title,version:booking.version,data:{
    departure:destination.id,meeting:destination.data.meeting||"",location:destination.location_id,
  }},booking);
  if(prepared.row.amount_cents!==booking.amount_cents) throw new AppError("This date changes the price. Request an operator review.",409);
  const saved=await writePrepared(db,prepared,undefined,{origin:"guest_move",guest_revision:booking.guest_revision??1});
  if(saved.customer_id && saved.starts_at) {
    const contact=await guestContact(db,saved);
    if(contact?.email) {
      await queueMessage(saved,{channel:"email",subject:"Your departure has moved",body:"Your booking now uses "+destination.title+".",
        link:true,dedup:"tour-move:"+saved.id+":"+saved.version,expectedStart:saved.starts_at,messageType:"move"});
    }
  }
  return {status:"moved"};
}

export async function processTourWaitlist() {
  const db=admin();
  const rows=must(await db.from("app_records").select("*").eq("kind","reservation").eq("status","waitlisted")
    .order("created_at").order("id").limit(80)) as AppRecord[];
  let offered=0;
  for(const row of rows) {
    if(!row.parent_id || !row.starts_at || Date.parse(row.starts_at)<=Date.now()) continue;
    const departure=await recordById(db,row.parent_id);
    const activity=await recordById(db,stringValue(departure.data.activity));
    if(departure.status!=="open"||activity.data.auto_waitlist!==true) continue;
    try {
      const customer=row.customer_id?await recordById(db,row.customer_id):null;
      const verified=row.data.legacy_guest_review!==true&&(row.data.intake_verified===true&&row.data.intake_contact_id===row.customer_id||customer?.data.contact_verified===true);
      const unpaid=!row.amount_cents||row.data.intake_pay_later===true;
      const status=unpaid?(verified?"confirmed":"requested"):"pending";
      if(status==="requested"&&((await departureSeats(db,[departure.id]))[departure.id]??0)<numberValue(row.data.quantity))continue;
      const prepared=await prepareRecord(db,{kind:row.kind,title:row.title,version:row.version,status},row);
      const saved=await writePrepared(db,prepared,undefined,{origin:"waitlist_offer"});
      if(status==="requested") {await queueUpdate(saved,"operator-review");continue;}
      if(saved.customer_id && saved.starts_at) {
        const contact=await guestContact(db,saved);
        if(contact?.email) await queueMessage(saved,{
          channel:"email",subject:"A spot opened for your departure",body:status==="pending"?
            "Open your booking and pay within 30 minutes to keep your places.":"Your places are now reserved.",
          link:true,dedup:"tour-waitlist:"+saved.id+":"+saved.version,expectedStart:saved.starts_at,messageType:"waitlist",
        });
      }
      offered++;
    } catch(error) {
      if (!(error instanceof AppError && ["STALE","CAPACITY","SCHEDULE","HOLD_EXPIRED"].includes(error.code))) throw error;
    }
  }
  return offered;
}
