import { departureSeats } from "./tour-availability";
import { autoBalanceView } from "./tour-auto-balance";
import { tourWaivers, waiverConsent } from "./tour-waivers";
import { bookingQuestions,validateBookingAnswers } from "./booking-questions";
import { acceptsTourBooking,tourBookingBounds } from "./booking-window";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Intake, AppRecord, FieldValue, Profile, PublicOffer, PortalView, RecordData } from "./model";
import { availableAtLocation, guestFieldVisible, labelFor, numberValue, stringValue } from "./model";
import { admin, must, type AdminClient } from "./database";
import { assertOperator, assertReader, copiedValue, definition, entityFor, prepareRecord, recordById, writePrepared } from "./records";
import { AppError, e164, type IntakeInput } from "./validation";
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

const publishedStatus = (kind:string) => kind === "departure" ? "open" : "active";

function publicRow(row: AppRecord, mode: Intake) {
  return row.kind === mode.catalog && row.status === publishedStatus(row.kind) && row.data.public === true &&
    (!mode.futureOnly || !!row.starts_at && Date.parse(row.starts_at) > Date.now());
}

export const publishedCatalogRows = (db:AdminClient,kind:string,columns="*") => db.from("app_records").select(columns)
  .eq("kind",kind).eq("status",publishedStatus(kind)).eq("data->>public","true");

type CatalogQuery = {location?:string|null;activity?:string;bookedActivity?:AppRecord;selection?:{mode:string;id:string}};
const idBatches = (ids:string[]) => Array.from({length:Math.ceil(ids.length/100)},(_,index)=>ids.slice(index*100,(index+1)*100));

export async function publicCatalog({location,activity,bookedActivity,selection}:CatalogQuery={}) {
  const db = admin();
  const catalog: Record<string,PublicOffer[]> = {};
  const activityFilter = bookedActivity?.id ?? activity;
  const scopedActivity = bookedActivity ?? (activity ?
    must(await publishedCatalogRows(db,"activity").eq("id",activity).maybeSingle()) as unknown as AppRecord|null : null);
  if (activityFilter && !scopedActivity) return {catalog,options:[]};
  const clock=Date.now();
  for (const mode of definition.intake) {
    const kind = mode.catalog;
    if (!kind || activityFilter && kind!=="departure") continue;
    const buildQuery = () => {
      let query = publishedCatalogRows(db,kind);
      if (mode.futureOnly) query = query.gt("starts_at",new Date(clock).toISOString());
      if (kind === "departure") {
        if (location !== undefined) query = location ? query.eq("location_id",location) : query.is("location_id",null);
        if (activityFilter) query = query.eq("data->>activity",activityFilter);
        if (scopedActivity) {
          const {from,until}=tourBookingBounds(scopedActivity,clock);
          query=query.gte("starts_at",new Date(from).toISOString());
          if (until!==null) query=query.lte("starts_at",new Date(until).toISOString());
        }
      }
      return query;
    };
    const rows = must(await buildQuery().order(kind==="departure"?"starts_at":"title").order("id").limit(250)) as unknown as AppRecord[];
    if (selection?.mode === mode.key && !rows.some(row => row.id===selection.id)) {
      const picked = must(await buildQuery().eq("id",selection.id).maybeSingle()) as unknown as AppRecord|null;
      if (picked) rows.unshift(picked);
    }
    const counts = mode.catalog==="departure" ? await departureSeats(db,rows.map(row=>row.id)) : {};
    const activityIds = [...new Set(rows.map(row=>stringValue(row.data.activity)).filter(Boolean))];
    const activities = scopedActivity ? [scopedActivity] : mode.catalog==="departure" ? (await Promise.all(idBatches(activityIds).map(async ids =>
      must(await publishedCatalogRows(db,"activity").in("id",ids)) as unknown as AppRecord[]))).flat() : [];
    const byActivity = new Map(activities.map(row=>[row.id,row]));
    const bookableRows = mode.catalog === "departure" ? rows.filter(row => {
      const activity = byActivity.get(stringValue(row.data.activity));
      return counts[row.id]!==undefined && !!activity && acceptsTourBooking(activity,row.starts_at,clock);
    }) : rows;
    catalog[mode.key] = bookableRows.map((row) => ({
      id:row.id,title:row.title,starts_at:row.starts_at,ends_at:row.ends_at,description:stringValue(row.data.description) || null,
      available:counts[row.id],
      amount_cents:row.amount_cents,detail:{...Object.fromEntries(
        [...mode.catalogFields ?? [],"activity","timezone"].filter((key) => row.data[key] !== undefined).map((key) => [key,row.data[key]]),
      ),...(mode.catalog === "departure" ? {location_id:row.location_id,base_amount_cents:numberValue(row.data.amount)} : {}),
        pay_later:byActivity.get(stringValue(row.data.activity))?.data.allow_pay_later===true,
        waitlist_available:byActivity.get(stringValue(row.data.activity))?.data.auto_waitlist===true,
        booking_question_schema:JSON.stringify(bookingQuestions(byActivity.get(stringValue(row.data.activity))?.data.booking_questions))},
    }));
  }
  const options: {id:string; kind:string; activity:string; title:string; amount:number; location_id:string|null}[] = [];
  const selected = selection?.mode === "reservation" ? catalog.reservation?.find(item => item.id === selection.id) : null;
  if (selected) {
    const optionLocation=stringValue(selected.detail.location_id);
    const query=db.from("app_records").select("*").in("kind",["ticket_tier","addon"])
      .eq("status","active").eq("data->>public","true").eq("data->>activity",stringValue(selected.detail.activity));
    const scoped=optionLocation ? query.or("location_id.is.null,location_id.eq."+optionLocation) : query.is("location_id",null);
    const rows=must(await scoped.order("id").limit(400)) as AppRecord[];
    options.push(...rows.map((row) => ({
      id:row.id,kind:row.kind,title:row.title,activity:stringValue(row.data.activity),amount:numberValue(row.data.amount),location_id:row.location_id,
    })));
  }
  return {catalog,options};
}

export async function portalRecord(db: AdminClient, token: string) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw new AppError("This link is missing or expired.",404,"NOT_FOUND");
  const link = must(await db.from("app_portal_links").select("guest_authority,record:app_records(*)")
    .eq("token_hash",tokenHash(token)).gt("expires_at",new Date().toISOString()).maybeSingle()) as unknown as
    {guest_authority:number;record:AppRecord|null}|null;
  if (!link?.record || link.guest_authority !== link.record.guest_authority) {
    throw new AppError("This link is missing or expired. Ask the business for a new link.",404,"NOT_FOUND");
  }
  return link.record;
}

export async function storePortalLink(db:AdminClient,row:AppRecord,token:string,expires:string) {
  must(await db.from("app_portal_links").insert({token_hash:tokenHash(token),record_id:row.id,
    guest_authority:row.guest_authority,expires_at:expires}));
}

export async function createPortalLink(profile: Profile, id: string, expectedAuthority?:number) {
  const db = admin();
  const row = await recordById(db,id);
  assertOperator(profile);
  assertReader(profile,row);
  if (expectedAuthority !== undefined && expectedAuthority !== row.guest_authority) {
    throw new AppError("The guest contact changed. Refresh the booking before creating a link.",409,"STALE");
  }
  if (row.data.intake_contact_state === "review") throw new AppError("Verify the guest contact before sharing a link.",409,"CONTACT");
  if (!row.customer_id && ["reservation","enquiry","change_request"].includes(row.kind)) {
    throw new AppError("Choose the guest contact before sharing a link.",409,"CONTACT");
  }
  if (entityFor(row.kind).section !== "operations") throw new AppError("Choose a workflow record to share.");
  const token = newToken();
  const expires = new Date(Date.now() + 30*86400000).toISOString();
  await storePortalLink(db,row,token,expires);
  return {url:"/portal/" + token,expires};
}

function inputValue(value: unknown): FieldValue {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean" || Array.isArray(value)) return value as FieldValue;
  return null;
}

export async function submitIntake(input: IntakeInput, profile?:Profile|null) {
  const db = admin();
  const mode = modeFor(input.mode);
  const secret = linkSecret();
  const fingerprint = createHmac("sha256",secret).update(input.email).digest("hex");
  const requesterHash = profile?.role === "customer"
    ? createHmac("sha256",secret).update("intake-account:"+profile.id).digest("hex") : null;
  const token = createHmac("sha256",secret).update(input.requestId + ":" + fingerprint).digest("base64url");
  const receipt = async () => {
    const record = await portalRecord(db,token);
    return {portal:"/portal/"+token,status:record.status,id:record.id,record};
  };
  const previous = must(await db.from("app_intake").select("id").eq("id",input.requestId).eq("bucket",fingerprint).maybeSingle());
  if (previous) return receipt();
  const entity = entityFor(mode.kind);
  const data = Object.fromEntries(Object.entries(input.data).filter(([key]) => mode.fields.includes(key)));
  let deferPayment=false;
  let allowWaitlist=false;
  let waiverRevision:string|undefined;
  let questions: {schema:string;answers:string}|undefined;
  const offer = input.offer ? await recordById(db,input.offer) : null;
  if (mode.catalog && (!offer || !publicRow(offer,mode))) {
    throw new AppError("Choose an available option from this list.",409,"OFFER");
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
    if(input.payLater && activity.data.allow_pay_later!==true) throw new AppError("Pay Later is unavailable for this trip.",409,"OFFER");
    deferPayment=input.payLater;
    allowWaitlist=activity.data.auto_waitlist===true;
    if (activity.kind !== "activity" || activity.status !== "active" || activity.data.public !== true)
      throw new AppError("This activity is no longer available.",409,"OFFER");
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
    const tierIds = ((data.tier_lines ?? []) as string[]).map(value => value.split(":")[0]);
    const addonIds = (data.addons ?? []) as string[];
    const optionIds = [...tierIds,...addonIds];
    if (optionIds.length) {
      const options = must(await db.from("app_records").select("id,kind,status,data,location_id").in("id",optionIds)) ?? [];
      if (options.length !== optionIds.length || options.some(item =>
        item.kind !== (tierIds.includes(item.id) ? "ticket_tier" : "addon") ||
        item.status !== "active" || item.data.public !== true || item.data.activity !== activity.id ||
        !availableAtLocation(offer.location_id,item.location_id))) {
        throw new AppError("A selected ticket or add-on is unavailable.",409,"OFFER");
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

  let status = deferPayment?"confirmed":mode.status;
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
  const phone = input.phone ? e164(input.phone) : "";
  if (input.phone && !phone) throw new AppError("Enter a valid phone number with country code.");
  if (input.smsConsent && !phone) throw new AppError("Enter a mobile number to receive text updates.");
  const run = async (nextStatus: string) => {
    let prepared = await prepareRecord(db,{id:randomUUID(),kind:mode.kind,title,status:nextStatus,data});
    if(mode.kind==="reservation" && !prepared.row.amount_cents && nextStatus==="pending")
      prepared=await prepareRecord(db,{id:prepared.row.id,kind:mode.kind,title,status:"confirmed",data});
    if(waiverRevision) prepared.row.data.waiver_template=waiverRevision;
    if(questions) {
      prepared.row.data.booking_question_schema=questions.schema;
      prepared.row.data.booking_answers=questions.answers;
    }
    must(await db.rpc("app_create_intake",{
      p_key:input.requestId,p_bucket:fingerprint,p_contact:{name:input.name,email:input.email,phone,sms_consent:input.smsConsent,
        verified_profile_id:profile?.role === "customer" ? profile.id : null},
      p_row:{...prepared.row,requester_hash:requesterHash},p_resources:prepared.resources,p_quantity:prepared.quantity,p_credit:prepared.credit,
      p_token_hash:tokenHash(token),p_token_expires:new Date(Date.now()+30*86400000).toISOString(),
    }));
  };
  try {
    await run(status);
  } catch (error) {
    if (!(mode.waitlist && allowWaitlist && input.waitlist && error instanceof AppError && error.code === "CAPACITY")) throw error;
    await run("waitlisted");
  }
  return receipt();
}

export async function portalView(db: AdminClient, row: AppRecord): Promise<PortalView> {
  const entity = entityFor(row.kind);
  const expired = row.hold_until && Date.parse(row.hold_until) <= Date.now();
  const data: RecordData = {};
  for (const key of entity.expose ?? []) {
    if (!guestFieldVisible(row,key)) continue;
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
    waiverConsent:waiverConsent(row),
    participants:await tourWaivers(db,row),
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
    const request = row.kind === "reservation" ? await prepareRecord(db,{kind:"change_request",title:"Guest change · " + row.title.slice(0,150),
      data:{reservation:row.id,customer:row.customer_id,location:row.location_id,details:text}}) : null;
    must(await db.rpc("app_add_guest_message",{p_record:row.id,p_authority:row.guest_authority,p_text:text,p_request:request?.row ?? null}));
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
