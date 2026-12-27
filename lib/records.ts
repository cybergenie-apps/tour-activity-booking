import { renderTourTemplate,tourMessageVariables } from "./tour-message-template";
import { randomUUID } from "node:crypto";
import { acceptsTourBooking } from "./booking-window";
import { tourPhotos } from "./tour-discovery";
import { travelerLines } from "./traveler-pricing";
import { definition as appDefinition } from "./definition";
import { admin, first, must, type AdminClient } from "./database";
import type { AppDefinition, AppRecord, Entity, FieldValue, Profile, RecordData, RecordDraft } from "./model";
import { allowedStates, availableAtLocation, scopedLocation, sharedReferenceKinds, canView, closedStates, guestFieldVisible, isOperator, numberValue, stringValue, valueArray } from "./model";
import { AppError, assertZone, fieldToDraft, normalizeDraft, parse, totalAmount, uuid } from "./validation";
import { bookingQuestions } from "./booking-questions";

export const definition: AppDefinition = appDefinition;
const entities = new Map(definition.entities.map((entity) => [entity.key, entity]));
export const defaultZone = process.env.APP_TIMEZONE ?? "America/Los_Angeles";

export function entityFor(kind: string): Entity {
  const entity = entities.get(kind);
  if (!entity) throw new AppError("This record type is not supported.",404,"NOT_FOUND");
  return entity;
}

export async function recordById(db: AdminClient, id: string) {
  parse(uuid,id);
  return first(must(await db.from("app_records").select("*").eq("id",id).maybeSingle()) as AppRecord | null);
}

export function assertReader(profile: Profile, record: AppRecord) {
  if (!canView(profile,record)) {
    throw new AppError("This record could not be found.",404,"NOT_FOUND");
  }
}

export function assertOperator(profile: Profile) {
  if (!isOperator(profile)) throw new AppError("This action requires a staff account.",403,"ACCESS");
}

export function assertManager(profile: Profile) {
  if (profile.role !== "owner" && profile.role !== "manager") throw new AppError("This action requires a manager.",403,"ACCESS");
}

export const vendorFields = new Set(["starts_at","ends_at","resolution"]);
export const vendorStatuses = new Set(["scheduled","in_progress","completed"]);

type Prepared = {
  row: Omit<AppRecord,"created_at"|"updated_at"|"guest_authority">;
  resources: string[];
  quantity: number;
  credit: string | null;
};

function referenceId(value: unknown) {
  return typeof value === "string" && value ? parse(uuid,value) : null;
}

async function referenceRecords(db: AdminClient, entity: Entity, data: RecordData) {
  const linked = entity.fields.flatMap((field) => {
    if (!field.target) return [];
    const ids = field.type==="tiers" ? [...travelerLines(data[field.key]).tiers.keys()] : field.type === "references" ? valueArray(data[field.key]) : [referenceId(data[field.key])].filter((id):id is string => !!id);
    return ids.map((id) => ({id,kind:field.target!}));
  });
  const ids = [...new Set(linked.map((link) => link.id))];
  if (!ids.length) return new Map<string, AppRecord>();
  const rows = must(await db.from("app_records").select("*").in("id",ids)) as AppRecord[];
  const byId = new Map(rows.map((row) => [row.id,row]));
  if (linked.some(({id,kind}) => byId.get(id)?.kind !== kind)) {
    throw new AppError("A selected item is missing or is the wrong type.");
  }
  return byId;
}

async function timezoneFor(db: AdminClient, entity: Entity, draft: RecordDraft, previous?: AppRecord) {
  const location = referenceId(draft.data?.location ?? previous?.data.location);
  if (location) {
    const row = await recordById(db,location);
    if (row.kind !== "location") throw new AppError("Select a valid location.");
    return assertZone(stringValue(row.data.timezone) || defaultZone);
  }
  const reserve = entity.reserve;
  const occurrence = reserve?.occurrence && referenceId(draft.data?.[reserve.occurrence] ?? previous?.data[reserve.occurrence]);
  if (occurrence) {
    const row = await recordById(db,occurrence);
    return assertZone(stringValue(row.data.timezone) || defaultZone);
  }
  return assertZone(stringValue(previous?.data.timezone) || defaultZone);
}

function validScheduledTime(start: string | null, end: string | null) {
  if (!start || !end || Date.parse(end) <= Date.parse(start)) {
    throw new AppError("Enter a start and an end time in the correct order.");
  }
}

async function tourPrice(db: AdminClient, data: RecordData, departure: AppRecord, refs: Map<string,AppRecord>) {
  const activityId = stringValue(departure.data.activity);
  const mix=travelerLines(data.tier_lines);
  const tiers=[...mix.tiers.entries()].map(([id,quantity])=>({tier:refs.get(id)!,quantity}));
  const addons = valueArray(data.addons).map((id) => refs.get(id)!);
  if ([...tiers.map(row=>row.tier),...addons].some(item=>!item || item.status!=="active" ||
    item.data.activity!==activityId || !availableAtLocation(departure.location_id,item.location_id))) {
    throw new AppError("Select ticket tiers and add-ons for this departure.");
  }
  data.traveler_summary=tiers.map(row=>row.quantity+" × "+row.tier.title);
  const tickets=tiers.length?tiers.reduce((sum,{tier,quantity})=>sum+numberValue(tier.data.amount)*quantity,0):
    numberValue(departure.data.amount)*numberValue(data.quantity);
  const subtotal = tickets + addons.reduce((sum,item) => sum + numberValue(item.data.amount),0);
  const code = stringValue(data.coupon).trim().toUpperCase();
  data.coupon_id=null;
  data.discount=0;
  if (code) {
    let query = db.from("app_records").select("*").eq("kind","coupon").eq("status","active").eq("data->>code",code);
    query = departure.location_id ? query.or("location_id.eq."+departure.location_id+",location_id.is.null") : query.is("location_id",null);
    const candidates = must(await query.order("location_id",{nullsFirst:false}).limit(20)) as AppRecord[];
    const today = new Date().toISOString().slice(0,10);
    const coupon = candidates.find((item) => (!item.data.activity || item.data.activity === activityId) &&
      (!item.data.starts_on || stringValue(item.data.starts_on)<=today) &&
      (!item.data.expires_on || stringValue(item.data.expires_on) >= today));
    if (!coupon) throw new AppError("This coupon is unavailable for the departure.");
    data.coupon_id=coupon.id;
    data.discount = Math.round(subtotal * numberValue(coupon.data.percent) / 100) + numberValue(coupon.data.amount);
  }
  data.tax_percent = numberValue(departure.data.tax_percent);
  data.fees = numberValue(departure.data.fees);
  return totalAmount(data,subtotal);
}

function selectedResources(data: RecordData, key?: string) {
  if (!key) return [];
  const single = data[key];
  return typeof single === "string" ? [single] : valueArray(single);
}

export async function prepareRecord(
  db: AdminClient,
  draft: RecordDraft,
  previous?: AppRecord,
  profile?: Profile,
): Promise<Prepared> {
  if (profile && previous) assertReader(profile,previous);
  const entity = entityFor(draft.kind);
  const status = draft.status ?? previous?.status ?? entity.states[0];
  if (!entity.states.includes(status) || (previous && !allowedStates(entity,previous.status).includes(status))) {
    throw new AppError("This status change is not available.",409,"STATUS");
  }
  if (profile) {
    if (profile.role === "vendor") {
      if (!previous || previous.kind !== "ticket" || !vendorStatuses.has(status) ||
        Object.keys(draft.data ?? {}).some((key) => !vendorFields.has(key)) || draft.title !== previous.title) {
        throw new AppError("Vendors can update scheduling and completion on assigned work orders.",403,"ACCESS");
      }
    } else assertOperator(profile);
    if (entity.key === "ticket" && previous?.status !== status && status === "approved") assertManager(profile);
  }
  if (profile && previous?.kind === "pass" && previous.status !== status && ["active","paused","ended"].includes(status)) {
    const subscription = must(await db.from("app_payments").select("id").eq("record_id",previous.id)
      .not("provider_subscription","is",null).eq("status","paid").limit(1));
    if (subscription?.length) throw new AppError("Use the subscription controls for a Stripe-managed membership.",409,"PAYMENT");
  }
  const input: RecordDraft = { ...draft, data: { ...draft.data } };
  if (previous) {
    for (const key of ["guest_notes","question"]) {
      if (!guestFieldVisible(previous,key) && !stringValue(input.data?.[key]).trim()) delete input.data?.[key];
    }
  }
  const profileLocation = profile ? scopedLocation(profile) : null;
  if (profileLocation && !previous && entity.fields.some((field) => field.key === "location") && !input.data?.location) {
    input.data = {...input.data, location:profileLocation};
  }
  const zone = await timezoneFor(db,entity,input,previous);
  const data = normalizeDraft(entity,input,zone,previous);
  if(entity.key==="activity")bookingQuestions(data.booking_questions);
  if(entity.key==="tour_template") {
    const subject=renderTourTemplate(stringValue(data.subject),tourMessageVariables);
    const body=renderTourTemplate(stringValue(data.body),tourMessageVariables);
    if(subject.length>180 || /[\r\n]/.test(subject) || body.length>3200)
      throw new AppError("Keep the email subject and body within the message limits.");
  }
  if(entity.key==="activity") {
    tourPhotos(data.photos);
    if(numberValue(data.deposit_fixed)>0 && numberValue(data.deposit_percent)>0)
      throw new AppError("Choose a fixed or percentage deposit.");
  }
  if (entity.key === "coupon" && data.code) data.code = stringValue(data.code).trim().toUpperCase();
  if (entity.key==="schedule_rule" && stringValue(data.blackouts).split(/\s+/).filter(Boolean)
    .some(day => !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      new Date(day+"T00:00:00Z").toISOString().slice(0,10)!==day)) {
    throw new AppError("Enter blackout dates as YYYY-MM-DD.");
  }
  if (entity.key==="reservation") {
    let mix;
    try {mix=travelerLines(data.tier_lines);}
    catch(error) {throw new AppError(error instanceof Error ? error.message:"Choose valid traveler quantities.");}
    if (mix.count) data.quantity=mix.count;
  }
  const changedTerms = !previous || ["quantity","departure","tier_lines","addons","coupon"].some((key) =>
    JSON.stringify(previous.data[key]) !== JSON.stringify(data[key]));
  const reserveStates = entity.reserve?.states ?? [];
  const keepsReservation = previous?.kind === "reservation" && !changedTerms &&
    (!reserveStates.includes(status) || reserveStates.includes(previous.status));
  const references = await referenceRecords(db,entity,data);
  const previousRefIds = new Set(Object.values(previous?.data ?? {}).flatMap((value) =>
    typeof value === "string" ? [value] : valueArray(value)));
  const opensDeparture = status === "open" && (previous?.status !== "open" ||
    (data.public === true && previous.data.public !== true));
  for (const link of references.values()) {
    if (link.kind === "customer" && link.id === previous?.customer_id) continue;
    if (link.kind === "activity" && previous?.kind === "departure" && link.id === previous.data.activity && !opensDeparture) continue;
    if (keepsReservation && (link.kind === "ticket_tier" || link.kind === "addon" ||
      (link.id === previous?.parent_id && link.kind === "departure" && link.location_id === null))) continue;
    if (link.status === "archived" && !previousRefIds.has(link.id)) throw new AppError("A selected item is archived.");
    const linkLocation = link.kind === "location" ? link.id : link.location_id;
    if (profileLocation && linkLocation !== profileLocation &&
      (linkLocation || !sharedReferenceKinds.includes(link.kind))) {
      if (entity.key === "reservation" && link.kind === "customer" && !linkLocation) {
        const localBookings = must(await db.from("app_records").select("id")
          .eq("location_id",profileLocation).eq("customer_id",link.id).in("kind",["enquiry","reservation"]).limit(1));
        if (localBookings?.length) continue;
      }
      throw new AppError("Choose records at your assigned location.",403,"ACCESS");
    }
  }

  const reserve = entity.reserve;
  const occurrence = reserve?.occurrence ? references.get(stringValue(data[reserve.occurrence])) : undefined;
  const parentId = entity.parent ? referenceId(data[entity.parent]) : null;
  const parent = parentId ? references.get(parentId) : undefined;
  const storedLocation = entity.fields.some((field) => field.key === "location") ? null : previous?.location_id;
  const location = entity.key === "location" ? null :
    entity.key === "tour_template" ? referenceId(data.location) ?? profileLocation :
    occurrence?.location_id ?? referenceId(data.location) ?? parent?.location_id ?? storedLocation ?? profileLocation;
  const customer = referenceId(data.customer) ?? parent?.customer_id ?? (entity.key === "customer" ? null : previous?.customer_id ?? null);
  const recordLocation = entity.key === "location" ? previous?.id : location;
  if (profileLocation && recordLocation !== profileLocation) {
    throw new AppError("Choose your assigned location.",403,"ACCESS");
  }
  if (location && entity.fields.some((field) => field.key === "location")) {
    data.location = location;
    if (zone === defaultZone && occurrence?.data.timezone) data.timezone = occurrence.data.timezone;
  }
  if (customer && entity.fields.some((field) => field.key === "customer")) data.customer = customer;
  const enquiryId = profile && !previous && entity.key === "reservation" ? referenceId(draft.data?.intake_enquiry_id) : null;
  if (enquiryId && profile) {
    const enquiry = await recordById(db,enquiryId);
    assertReader(profile,enquiry);
    if (enquiry.kind !== "enquiry") throw new AppError("Choose an enquiry to convert.");
    if (customer && enquiry.customer_id === customer && guestFieldVisible(enquiry,"question") && !data.guest_notes) {
      data.guest_notes = enquiry.data.question;
    }
    if (enquiry.data.intake_contact_state && enquiry.customer_id !== customer) {
      data.intake_contact_state = "review";
    } else if (customer) {
      Object.assign(data,Object.fromEntries(Object.entries(enquiry.data).filter(([key]) => key.startsWith("intake_contact_"))));
    }
  }
  if (previous?.data.intake_contact_state && customer !== previous.customer_id) data.intake_contact_sms = false;
  if (profile && previous?.data.intake_contact_state) {
    if (draft.data?.confirm_intake_contact === true) {
      assertOperator(profile);
      if (entity.key === "change_request" && (parent?.data.intake_contact_state === "review" || parent?.customer_id !== customer)) {
        throw new AppError("Use the linked booking's verified guest contact.",409,"CONTACT");
      }
      if (!customer) throw new AppError("Choose the verified guest contact first.");
      const contact = await recordById(db,customer);
      assertReader(profile,contact);
      data.intake_contact_state = "confirmed";
      delete data.intake_contact_name;
      delete data.intake_contact_email;
    } else if (customer !== previous.customer_id) data.intake_contact_state = "review";
  }
  if (entity.key === "change_request" && parent?.data.intake_contact_state === "review") data.intake_contact_state = "review";
  const guestTextKey = entity.key === "reservation" ? "guest_notes" : entity.key === "enquiry" ? "question" : null;
  if (profile && previous && guestTextKey && (customer !== previous.customer_id ||
    previous.data.intake_contact_state === "review" && data.intake_contact_state === "confirmed")) {
    const text = stringValue(draft.data?.[guestTextKey]).trim();
    if (text && text !== stringValue(previous.data[guestTextKey]).trim()) {
      throw new AppError("Save the guest change or confirmation before writing new guest text.",409,"CONTACT");
    }
  }

  const assignee = referenceId(data.assignee);
  if (assignee) {
    const assigneeProfile = must(await db.from("app_profiles").select("role,active,location_id").eq("id",assignee).maybeSingle()) as
      Pick<Profile,"role"|"active"|"location_id"> | null;
    const assigneeLocation = assigneeProfile ? scopedLocation(assigneeProfile) : null;
    const retainsAssignee = previous?.assignee_id === assignee && previous.location_id === location;
    if (!assigneeProfile?.active || assigneeProfile.role === "customer" ||
      (assigneeLocation && assigneeLocation !== location && (profile || location) && !retainsAssignee)) {
      throw new AppError("Select an active team member who can access this location.");
    }
  }

  if (entity.key === "ticket" && status === "approved" && previous?.status !== "approved") {
    data.approved_at = new Date().toISOString();
    data.approved_by = profile?.name ?? "Operator";
    data.approved_amount_cents = numberValue(data.estimate);
  }
  if (entity.key === "ticket" && ["scheduled","in_progress","completed","closed"].includes(status) &&
    numberValue(data.estimate) > 0 && numberValue(data.approved_amount_cents) < numberValue(data.estimate)) {
    throw new AppError("Approve the estimate before scheduling or completing this work.",409,"APPROVAL");
  }
  if (previous?.status !== status && ["closed","completed","complete"].includes(status)) data.completed_at = new Date().toISOString();

  const approvingRequest = previous?.status === "requested" && status === "confirmed";
  if (entity.key==="reservation" && occurrence && (!previous || previous.parent_id!==occurrence.id || previous.status==="waitlisted" || approvingRequest)) {
    const activity = await recordById(db,stringValue(occurrence.data.activity));
    if (!acceptsTourBooking(activity,occurrence.starts_at,Date.now())) {
      throw new AppError("The booking window is closed for this departure.",409,"SCHEDULE");
    }
  }
  const start = occurrence?.starts_at ?? (stringValue(data.starts_at) || null);
  const end = occurrence?.ends_at ?? (stringValue(data.ends_at) || null);
  if (end) validScheduledTime(start,end);
  const reserves = reserveStates.includes(status);
  const requestedResources = [
    ...selectedResources(data,reserve?.resources),
    ...selectedResources(data,reserve?.resource),
    ...selectedResources(occurrence?.data ?? {},reserve?.inheritResources),
    ...(occurrence ? [occurrence.id] : []),
  ];
  const resources = reserves ? [...new Set(requestedResources)] : [];
  const qty = reserve?.quantity ? numberValue(data[reserve.quantity]) : 1;
  if (reserves || ["departure","session"].includes(entity.key) && status === "open" ||
    entity.key === "ticket" && status === "scheduled") validScheduledTime(start,end);
  if (reserves && entity.key === "event" && !resources.length) {
    throw new AppError("Choose at least one venue space to hold this date.");
  }
  if (reserves && entity.key === "job" && !resources.length && !assignee) {
    throw new AppError("Choose a technician or team member to schedule this job.");
  }
  if (reserves && occurrence && occurrence.status !== "open" &&
    (!previous || previous.parent_id !== occurrence.id || closedStates.has(previous.status) || previous.status === "waitlisted" || approvingRequest)) {
    throw new AppError("This session or departure is closed to new bookings.");
  }
  if (reserves && occurrence && (!previous || previous.status === "waitlisted" || approvingRequest) && start && Date.parse(start) <= Date.now()) {
    throw new AppError("Choose a future time.");
  }
  if (entity.key === "event" && resources.length) {
    const guests = numberValue(data.guests);
    const roomLimit = resources.reduce((sum,id) => sum + numberValue(references.get(id)?.data.guest_capacity),0);
    if (roomLimit && guests > roomLimit) throw new AppError("The selected spaces do not fit this group.");
  }
  if (entity.key === "session" && data.room &&
    numberValue(references.get(stringValue(data.room))?.data.guest_capacity) < numberValue(data.capacity)) {
    throw new AppError("The session capacity exceeds the room limit.");
  }
  if(previous?.kind==="reservation" && previous.data.waiver_text && previous.data.quantity!==data.quantity) {
    const signature=must(await db.from("app_tour_waivers").select("position").eq("reservation_id",previous.id).limit(1));
    if(signature?.length) throw new AppError("This party has signed waivers. Book extra places separately.",409,"WAIVER");
  }

  let amount = totalAmount(data);
  if (entity.key === "reservation" && occurrence && numberValue(data.amount) === 0) {
    amount = changedTerms ? await tourPrice(db,data,occurrence,references) : previous!.amount_cents;
  }
  if(entity.key==="reservation" && occurrence && (!previous || occurrence.id!==previous.parent_id)) {
    const activity=await recordById(db,stringValue(occurrence.data.activity));
    const deposit=numberValue(activity.data.deposit_fixed)||Math.round(amount*numberValue(activity.data.deposit_percent)/100);
    data.booking_deposit=previous?.data.booking_deposit??Math.min(deposit,amount);
    data.sales_deadline=start?new Date(Date.parse(start)-numberValue(activity.data.booking_cutoff_minutes)*60000).toISOString():null;
    data.auto_balance_offer=activity.data.auto_charge_balance===true && numberValue(activity.data.payment_days)>0 && deposit>0 && deposit<amount;
    data.balance_due_at=start?new Date(Math.max(Date.now(),Date.parse(start)-numberValue(activity.data.payment_days)*86400000)).toISOString():null;
  }
  if (entity.key === "enrollment" && occurrence && !data.pass && numberValue(data.amount) === 0) amount = occurrence.amount_cents;
  if (numberValue(data.deposit) > amount) throw new AppError("The deposit cannot exceed the total.");

  if (previous?.data.signed_name &&
    ["amount","line_items","tax_percent","fees","discount","deposit","contract","notes","starts_at","ends_at","guests","spaces","menus","package"]
      .some((key) => JSON.stringify(data[key]) !== JSON.stringify(previous.data[key]))) {
    throw new AppError("The terms of an accepted proposal are locked. Create a revised copy for new terms.",409,"SIGNATURE");
  }
  if (previous && amount !== previous.amount_cents) {
    const charge = must(await db.from("app_payments").select("id").eq("record_id",previous.id)
      .in("status",["open","paid","issue"]).limit(1)) as {id:string}[];
    if (charge.length) throw new AppError("Resolve the existing payment before changing this total.",409,"PAYMENT");
  }
  const holding = !!reserve?.holding?.includes(status);
  const holdDeadline=entity.key==="reservation"?Date.parse(stringValue(data.sales_deadline)):Number.NaN;
  const holdLimit=Date.now()+(reserve?.minutes??30)*60000;
  const holdUntil=holding ? (previous?.hold_until??new Date(Number.isFinite(holdDeadline)?Math.min(holdDeadline,holdLimit):holdLimit).toISOString()) : null;

  return {
    row: {
      id: previous?.id ?? draft.id ?? randomUUID(),kind:entity.key,title:draft.title,status,data,
      customer_id:customer,location_id:location,parent_id:parentId,assignee_id:assignee,
      starts_at:start,ends_at:end,hold_until:holdUntil,amount_cents:amount,version:draft.version ?? (previous?.version ?? 0),
    },
    resources,quantity:qty,credit:entity.key === "enrollment" && reserves && customer && data.pass
      ? referenceId(data.pass) : null,
  };
}

export async function writePrepared(db: AdminClient, prepared: Prepared, profile?: Profile, event: RecordData = {}) {
  return first(must(await db.rpc("app_save_record",{
    p_actor:profile?.id ?? null,p_row:prepared.row,p_resources:prepared.resources,
    p_quantity:prepared.quantity,p_credit:prepared.credit,p_event:event,
  })) as AppRecord | AppRecord[]);
}

export async function saveRecord(draft: RecordDraft, profile: Profile) {
  const db = admin();
  const previous = draft.id ? await recordById(db,draft.id) : undefined;
  if (previous) assertReader(profile,previous);
  if (previous && previous.kind !== draft.kind) throw new AppError("This record type cannot change.");
  if (previous && draft.version === undefined) throw new AppError("Refresh this record before changing it.",409,"STALE");
  const prepared = await prepareRecord(db,draft,previous,profile);
  return writePrepared(db,prepared,profile);
}

export async function listWorkspace(profile: Profile) {
  const db = admin();
  let query = db.from("app_records").select("*").order("created_at",{ascending:false}).limit(1000);
  if (profile.role === "vendor") query = query.eq("assignee_id",profile.id);
  if (profile.role === "customer") {
    if (!profile.customer_id) return [];
    query = query.or("customer_id.eq." + profile.customer_id + ",id.eq." + profile.customer_id);
  }
  const location = scopedLocation(profile);
  if (location) {
    query = profile.role === "customer" ? query.eq("location_id",location) :
      query.or("location_id.eq." + location + ",id.eq." + location);
  }
  const rows = must(await query) as AppRecord[];
  return rows.filter((row) => canView(profile,row)).map((row) => visibleRecord(profile,row));
}

export function visibleRecord(profile: Profile,row:AppRecord):Omit<AppRecord,"guest_authority"> {
  if (isOperator(profile)) return row;
  const fields = profile.role === "vendor" ? new Set([
    ...entityFor(row.kind).expose ?? [],"entry_notes","availability","resolution","timezone",
  ]) : new Set([...entityFor(row.kind).expose ?? [],"payment_status","paid_cents","timezone"]);
  if (row.kind === "customer") fields.add("email");
  const visible: Omit<AppRecord,"guest_authority"> & {guest_authority?:number} = {...row};
  delete visible.guest_authority;
  return {...visible, data:Object.fromEntries(Object.entries(row.data).filter(([key]) => fields.has(key) && guestFieldVisible(row,key)))};
}

export function draftFor(entity: Entity, kind: string, data: Record<string, FieldValue>, title: string): RecordDraft {
  return {kind,title,data:Object.fromEntries(
    entity.fields.filter((field) => data[field.key] !== undefined)
      .map((field) => [field.key,fieldToDraft(field,data[field.key])]),
  )};
}

export function copiedValue(target: Entity, destination: string, value: FieldValue): FieldValue | unknown {
  const field = target.fields.find((candidate) => candidate.key === destination);
  return field ? fieldToDraft(field,field.type === "references" && typeof value === "string" ? [value] : value) : value;
}
