import { z } from "zod";
import { travelerLines } from "./traveler-pricing";
import { departureSeats } from "./tour-availability";
import { autoBalanceView } from "./tour-auto-balance";
import { tourWaivers,tourWaiverRevision } from "./tour-waivers";
import { bookingQuestions,validateBookingAnswers } from "./booking-questions";
import { acceptsTourBooking } from "./booking-window";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Intake, AppRecord, FieldValue, Profile, PublicOffer, PortalView, RecordData } from "./model";
import { availableAtLocation, locationScope, labelFor, numberValue, stringValue } from "./model";
import { admin, first, must, type AdminClient } from "./database";
import { assertOperator, assertReader, copiedValue, definition, entityFor, prepareRecord, recordById, writePrepared } from "./records";
import { AppError, e164, parse, uuid, type IntakeInput } from "./validation";
import { allowedPayments } from "./payment-rules";

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

function linkSecret() {
  const secret = process.env.APP_LINK_SECRET;
  if (!secret || secret.length < 32) throw new AppError("Configure APP_LINK_SECRET with at least 32 random characters.",503,"CONFIG");
  return secret;
}

export function modeFor(key: string) {
  const mode = definition.intake.find((item) => item.key === key);
  if (!mode) throw new AppError("This form is not available.",404,"NOT_FOUND");
  return mode;
}

function publicRow(row: AppRecord, mode: Intake) {
  return row.kind === mode.catalog && ["open","active"].includes(row.status) && row.data.public === true &&
    (!mode.futureOnly || !!row.starts_at && Date.parse(row.starts_at) > Date.now());
}

export async function publicCatalog(location?: string | null) {
  const db = admin();
  const catalog: Record<string,PublicOffer[]> = {};
  for (const mode of definition.intake) {
    if (!mode.catalog) continue;
    let query = db.from("app_records").select("*").eq("kind",mode.catalog).eq("data->>public","true")
      .in("status",["open","active"]).order("starts_at",{ascending:true,nullsFirst:false}).limit(250);
    if (mode.futureOnly) query = query.gt("starts_at",new Date().toISOString());
    if (mode.catalog === "departure" && location !== undefined) {
      query = location === null ? query.is("location_id",null) : query.eq("location_id",location);
    }
    const rows = must(await query) as AppRecord[];
    const counts = mode.catalog==="departure" ? await departureSeats(db,rows.map(row=>row.id)) : {};
    const activityIds = [...new Set(rows.map(row=>stringValue(row.data.activity)).filter(Boolean))];
    const activities = mode.catalog==="departure" && activityIds.length
      ? must(await db.from("app_records").select("*").in("id",activityIds)) as AppRecord[] : [];
    const byActivity = new Map(activities.map(row=>[row.id,row]));
    const clock = Date.now();
    const bookableRows = mode.catalog === "departure" ? rows.filter(row => {
      const activity = byActivity.get(stringValue(row.data.activity));
      return counts[row.id]!==undefined && !!activity && acceptsTourBooking(activity,row.starts_at,clock);
    }) : rows;
    catalog[mode.key] = bookableRows.map((row) => ({
      id:row.id,title:row.title,starts_at:row.starts_at,ends_at:row.ends_at,description:stringValue(row.data.description) || null,
      available:counts[row.id],
      amount_cents:row.amount_cents,detail:{...Object.fromEntries(
        [...mode.catalogFields ?? [],"activity","timezone"].filter((key) => row.data[key] !== undefined).map((key) => [key,row.data[key]]),
      ),location:row.location_id,pay_later:byActivity.get(stringValue(row.data.activity))?.data.allow_pay_later===true,
        waitlist_available:byActivity.get(stringValue(row.data.activity))?.data.auto_waitlist===true,
        booking_question_schema:JSON.stringify(bookingQuestions(byActivity.get(stringValue(row.data.activity))?.data.booking_questions))},
    }));
  }
  const options: {id:string; kind:string; activity:string; title:string; amount:number; location:string|null}[] = [];
  if (definition.slug === "tour-booking") {
    const rows = must(await db.from("app_records").select("*").in("kind",["ticket_tier","addon"])
      .eq("status","active").eq("data->>public","true").limit(400)) as AppRecord[];
    options.push(...rows.map((row) => ({
      id:row.id,kind:row.kind,title:row.title,activity:stringValue(row.data.activity),amount:row.amount_cents,location:row.location_id,
    })));
  }
  return {catalog,options};
}

export function guestBinding(row:AppRecord) {
  return {record_id:row.id,customer_id:row.customer_id,guest_revision:row.guest_revision??1};
}

export async function portalRecord(db: AdminClient, token: string) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new AppError("This link is missing or expired.",404,"NOT_FOUND");
  const link = must(await db.from("app_portal_links").select("record_id,customer_id,guest_revision").eq("token_hash",tokenHash(token))
    .gt("expires_at",new Date().toISOString()).maybeSingle()) as {record_id:string;customer_id:string|null;guest_revision:number|null}|null;
  if (!link) throw new AppError("This link is missing or expired. Ask the business for a new link.",404,"NOT_FOUND");
  const row=await recordById(db,link.record_id);
  if(link.guest_revision!==guestBinding(row).guest_revision || link.customer_id!==row.customer_id)
    throw new AppError("This link is missing or expired. Ask the business for a new link.",404,"NOT_FOUND");
  return row;
}

export async function createPortalLink(profile: Profile, id: string) {
  const db = admin();
  const row = await recordById(db,id);
  assertOperator(profile);
  assertReader(profile,row);
  if (entityFor(row.kind).section !== "operations") throw new AppError("Choose a workflow record to share.");
  const token = newToken();
  const expires = new Date(Date.now() + 30*86400000).toISOString();
  must(await db.from("app_portal_links").insert({token_hash:tokenHash(token),...guestBinding(row),expires_at:expires}));
  return {url:"/portal/" + token,expires};
}

function inputValue(value: unknown): FieldValue {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean" || Array.isArray(value)) return value as FieldValue;
  return null;
}

export async function submitIntake(input: IntakeInput, profile?:Profile|null) {
  const db = admin();
  const mode = modeFor(input.mode);
  const entity = entityFor(mode.kind);
  const fingerprint=createHmac("sha256",linkSecret()).update(input.email).digest("hex");
  const token=createHmac("sha256",linkSecret()).update(input.requestId+":"+fingerprint).digest("base64url");
  const prior=must(await db.rpc("app_check_intake_attempt",{p_key:input.requestId,p_bucket:fingerprint,p_offer:input.offer??null}));
  if(prior) {
    const saved=await portalRecord(db,token);
    return {portal:"/portal/"+token,status:saved.status,id:saved.id,replayed:true};
  }
  const phone=input.phone?e164(input.phone):"";
  if(input.phone&&!phone)throw new AppError("Enter a valid phone number with country code.");
  if(input.smsConsent&&!phone)throw new AppError("Enter a mobile number to receive text updates.");
  const data = Object.fromEntries(Object.entries(input.data).filter(([key]) => mode.fields.includes(key)));
  const selectedOptions=new Map<string,string>();
  if(mode.kind==="reservation") {
    const mix=travelerLines(data.tier_lines);
    const addons=parse(z.array(uuid).max(30),data.addons??[]).map(id=>id.toLowerCase());
    if(new Set(addons).size!==addons.length || addons.some(id=>mix.tiers.has(id)))throw new AppError("Select each option once.");
    const quantity=data.quantity===undefined?mix.count||1:parse(z.union([z.number(),z.string()]).transform(Number).pipe(z.number().int().min(1).max(50)),data.quantity);
    if(mix.count&&quantity!==mix.count)throw new AppError("The traveler mix must match the total guest count.");
    data.quantity=quantity;
    data.tier_lines=[...mix.tiers].map(([id,count])=>id+":"+count);
    data.addons=addons;
    for(const id of mix.tiers.keys())selectedOptions.set(id,"ticket_tier");
    for(const id of addons)selectedOptions.set(id,"addon");
  }
  let deferPayment=false;
  let allowWaitlist=false;
  let waiverRevision:string|undefined;
  let questions: {schema:string;answers:string}|undefined;
  const offer = input.offer ? await recordById(db,input.offer) : null;
  if (mode.catalog && (!offer || !publicRow(offer,mode))) {
    throw new AppError("Choose an available option from this list.",409,"OFFER");
  }
  if(profile?.role==="customer" && profile.customer_id && availableAtLocation(locationScope(profile),offer?.location_id??null)) {
    const {data:auth,error}=await db.auth.admin.getUserById(profile.id);
    if(!error && auth.user?.email_confirmed_at && auth.user.email?.toLowerCase()===input.email) {
      const contact=await recordById(db,profile.customer_id);
      if(contact.kind==="customer" && contact.status==="active" && stringValue(contact.data.email).toLowerCase()===input.email) data.customer=contact.id;
    }
  }
  if (offer && mode.catalogRef) data[mode.catalogRef] = offer.id;
  if (offer) {
    for (const [destination,source] of Object.entries(mode.copy ?? {})) {
      const value = offer.data[source];
      if (value !== undefined) data[destination] = copiedValue(entity,destination,value);
    }
  }

  if (mode.key === "package" && offer && Number(inputValue(data.guests)) > numberValue(offer.data.guest_capacity)) {
    throw new AppError("This package cannot fit that party size. Send an event inquiry instead.");
  }
  if (mode.kind === "reservation" && offer) {
    const activity = await recordById(db,stringValue(offer.data.activity));
    if(input.payLater && activity.data.allow_pay_later!==true) throw new AppError("Pay Later is unavailable for this trip.");
    deferPayment=input.payLater;
    allowWaitlist=activity.data.auto_waitlist===true;
    if (activity.kind!=="activity" || activity.status!=="active" || activity.data.public!==true) throw new AppError("This activity is no longer available.",409,"OFFER");
    const fields=bookingQuestions(activity.data.booking_questions);
    const schema=JSON.stringify(fields);
    if((fields.length||input.data.booking_question_schema!==undefined)&&input.data.booking_question_schema!==schema)
      throw new AppError("The trip questions changed. Review the current form.",409,"OFFER");
    if(fields.length)questions={schema,answers:JSON.stringify(validateBookingAnswers(fields,input.data.booking_answers))};
    if (activity.data.waiver) {
      const waiver = await recordById(db,stringValue(activity.data.waiver));
      if (waiver.kind === "waiver" && waiver.status === "active") {
        data.waiver_text = waiver.data.body;
        data.waiver_required = waiver.data.required === true;
        waiverRevision=waiver.id+":"+waiver.version;
      }
    }
    if (activity.data.terms) data.guest_notes = [data.guest_notes, activity.data.terms].filter(Boolean).join("\n\n");
    if(selectedOptions.size) {
      const options=must(await db.from("app_records").select("id,kind,status,data,location_id").in("id",[...selectedOptions.keys()])) as AppRecord[];
      if(options.length!==selectedOptions.size || options.some(item=>item.kind!==selectedOptions.get(item.id)||item.status!=="active"||
        item.data.public!==true||item.data.activity!==activity.id||!availableAtLocation(item.location_id,offer.location_id))) {
        throw new AppError("A selected ticket or add-on is unavailable.");
      }
    }
  }
  if (mode.kind === "pass" && offer?.data.period === "once") {
    data.expires_on = new Date(Date.now() + numberValue(offer.data.duration) * 86400000).toISOString().slice(0,10);
  }
  if (mode.kind === "ticket" && offer?.location_id) {
    const property = await recordById(db,offer.location_id);
    if (data.priority === "Emergency" && (property.data.emergency_notes || property.data.after_hours_phone)) {
      data.public_update = stringValue(property.data.emergency_notes) + (property.data.after_hours_phone
        ? " Call " + stringValue(property.data.after_hours_phone) + "." : "");
    }
    if (!stringValue(data.description)) throw new AppError("Describe the maintenance issue.");
  }

  const verified=!!data.customer;
  let status = deferPayment?(verified?"confirmed":"requested"):mode.status;
  if (mode.pass && input.passToken) {
    const pass = await portalRecord(db,input.passToken);
    if (pass.kind !== "pass" || pass.status !== "active" || !pass.customer_id) throw new AppError("This pass is not active.");
    const linked = await recordById(db,pass.customer_id);
    if (stringValue(linked.data.email).toLowerCase() !== input.email) {
      throw new AppError("Use the email on the pass.",403);
    }
    data.pass = pass.id;
    data.customer = pass.customer_id;
    data.amount = "0";
  }
  if (mode.kind === "enrollment" && offer && !data.pass && offer.amount_cents > 0) status = "payment_due";
  if (mode.kind === "pass" && offer?.amount_cents === 0) status = "active";
  const rawTitle = input.title || (offer ? (mode.title ?? entity.label) + " · " + offer.title : entity.label + " from " + input.name);
  const title = rawTitle.slice(0,180);
  let replayed=false;
  const run = async (nextStatus: string) => {
    let prepared = await prepareRecord(db,{id:randomUUID(),kind:mode.kind,title,status:nextStatus,data});
    if(mode.kind==="reservation" && !prepared.row.amount_cents && nextStatus==="pending")
      prepared=await prepareRecord(db,{id:prepared.row.id,kind:mode.kind,title,status:verified?"confirmed":"requested",data});
    if(mode.kind==="reservation")prepared.row.data.intake_verified=verified;
    if(waiverRevision) prepared.row.data.waiver_template=waiverRevision;
    if(questions) {
      prepared.row.data.booking_question_schema=questions.schema;
      prepared.row.data.booking_answers=questions.answers;
    }
    const saved=first(must(await db.rpc("app_create_intake",{
      p_key:input.requestId,p_bucket:fingerprint,p_contact:{name:input.name,email:input.email,phone,sms_consent:input.smsConsent},
      p_row:prepared.row,p_resources:prepared.resources,p_quantity:prepared.quantity,p_credit:prepared.credit,
      p_token_hash:tokenHash(token),p_token_expires:new Date(Date.now()+30*86400000).toISOString(),
    })) as AppRecord | AppRecord[]);
    replayed=saved.id!==prepared.row.id;
    return saved;
  };
  let row: AppRecord;
  try {
    row = await run(status);
  } catch (error) {
    if (mode.waitlist && allowWaitlist && input.waitlist && error instanceof AppError && error.code === "CAPACITY") {
      row = await run("waitlisted");
    } else throw error;
  }
  if(replayed) await portalRecord(db,token);
  return {portal:"/portal/"+token,status:row.status,id:row.id,replayed};
}

export async function portalView(db: AdminClient, row: AppRecord): Promise<PortalView> {
  const entity = entityFor(row.kind);
  const expired = row.hold_until && Date.parse(row.hold_until) <= Date.now();
  const data: RecordData = {};
  for (const key of entity.expose ?? []) {
    let value = row.data[key];
    const field = entity.fields.find((item) => item.key === key);
    if (field?.type === "reference" && typeof value === "string") {
      const record = await recordById(db,value).catch(() => null);
      value = record?.title ?? null;
    }
    if (field?.type === "references" && Array.isArray(value)) {
      const titles = await Promise.all(value.filter((id):id is string => typeof id === "string")
        .map((id) => recordById(db,id).then((link) => link.title).catch(() => "")));
      value = titles.filter(Boolean);
    }
    data[key] = value ?? null;
  }
  data.timezone = row.data.timezone ?? null;
  data.payment_status = row.data.payment_status ?? null;
  data.balance_due_at = row.data.balance_due_at ?? null;
  if (row.kind==="reservation") data.traveler_summary=row.data.traveler_summary ?? [];
  return {
    id:row.id,kind:row.kind,title:row.title,status:expired ? "expired" : row.status,amount_cents:row.amount_cents,
    paid_cents:numberValue(row.data.paid_cents),hold_until:row.hold_until,starts_at:row.starts_at,ends_at:row.ends_at,data,
    signature:stringValue(row.data.signed_name) || undefined,
    canAccept:!expired && entity.guestAccept?.from === row.status &&
      (!row.data.valid_until || stringValue(row.data.valid_until) >= new Date().toISOString().slice(0,10)),
    canCancel:!expired && !!entity.guestCancel?.includes(row.status),
    canMessage:["reservation","ticket","event","inquiry","enquiry","request","enrollment"].includes(row.kind) &&
      !["cancelled","refunded","closed","completed","expired"].includes(row.status),
    canWaive:false,
    participants:await tourWaivers(db,row),waiverRevision:tourWaiverRevision(row),
    autoBalance:await autoBalanceView(row),
    payments:expired ? [] : allowedPayments(entity,row).map(({purpose,label,amount}) => ({purpose,label,amount})),
  };
}

export async function portalAction(token: string, command: "accept"|"cancel"|"message", text: string) {
  const db = admin();
  const row = await portalRecord(db,token);
  const entity = entityFor(row.kind);
  const view = await portalView(db,row);
  if (command === "message" && view.canMessage && text.trim()) {
    const prepared=row.kind==="reservation" ? await prepareRecord(db,{kind:"change_request",title:"Guest change · "+row.title.slice(0,150),
      data:{reservation:row.id,customer:row.customer_id,location:row.location_id,details:text}}) : null;
    must(await db.rpc("app_save_guest_message",{p_record:row.id,p_revision:guestBinding(row).guest_revision,p_text:text,p_row:prepared?.row??null}));
    return {message:"Your message was shared."};
  }
  if (command === "accept" && view.canAccept && text.trim()) {
    const prepared = await prepareRecord(db,{kind:row.kind,title:row.title,
      status:entity.guestAccept!.to,version:row.version},row);
    prepared.row.data.signed_name = text;
    prepared.row.data.signed_at = new Date().toISOString();
    await writePrepared(db,prepared,undefined,{origin:"guest",signature:text});
    return {message:labelFor(entity.guestAccept!.to) + "."};
  }
  if (command === "cancel" && view.canCancel) {
    const status = entity.states.includes("cancelled") ? "cancelled" : "archived";
    const prepared = await prepareRecord(db,{kind:row.kind,title:row.title,status,version:row.version},row);
    await writePrepared(db,prepared,undefined,{origin:"guest",note:text});
    return {message:"Cancellation recorded. Any refund will be handled by the business."};
  }
  throw new AppError("This action is no longer available.",409,"STATUS");
}
