import { admin, appOrigin, integrationsMode, must, type AdminClient } from "./database";
import { newToken, storePortalLink } from "./intake";
import type { AppRecord, MessageRow, Profile } from "./model";
import { labelFor, stringValue } from "./model";
import { assertOperator, assertReader, definition, recordById } from "./records";
import { isTwilioMessageSid, prepareTwilioSms, readTwilioWebhook, smsBodyLimit, submitTwilioSms, twilioInboundMessageTime, twilioXml, unconfirmedSmsNote } from "./twilio";
import { AppError, e164, parse, uuid } from "./validation";

export async function messageContact(db:AdminClient,row: AppRecord) {
  const state = row.data.intake_contact_state;
  if (state === "review" || !row.customer_id) return null;
  if (state === "submitted") {
    const phone = e164(stringValue(row.data.intake_contact_phone));
    let sms = !!phone && row.data.intake_contact_sms === true;
    if (sms && row.data.intake_contact_account !== true) {
      const contact = await recordById(db,row.customer_id);
      sms = phone === e164(stringValue(contact.data.phone)) && contact.data.sms_consent === true;
    }
    return {name:stringValue(row.data.intake_contact_name),email:stringValue(row.data.intake_contact_email),phone,sms};
  }
  const contact = await recordById(db,row.customer_id);
  const phone = e164(stringValue(contact.data.phone));
  const requestConsent = state !== "confirmed" ||
    row.data.intake_contact_sms === true && phone === e164(stringValue(row.data.intake_contact_phone));
  return {name:contact.title,email:stringValue(contact.data.email),phone,sms:contact.data.sms_consent === true && requestConsent};
}

export async function queueMessage(
  row: AppRecord,
  input: {channel:"email"|"sms";subject:string;body:string;due?:string;link?:boolean;guestAuthority?:number;dedup?:string;expectedStart?:string;messageType?:MessageRow["message_type"];templateRevision?:string},
  profile?:Profile,
) {
  if (profile) {
    assertOperator(profile);
    assertReader(profile,row);
    if (input.guestAuthority !== undefined && input.guestAuthority !== row.guest_authority) {
      throw new AppError("The guest contact changed. Refresh the booking before sending a message.",409,"STALE");
    }
  }
  const db = admin();
  const contact = await messageContact(db,row);
  if (!contact) throw new AppError(row.customer_id ? "Verify the guest contact before sending a message." : "Add a customer to send a message.",409,"CONTACT");
  const {email,phone} = contact;
  const recipient = input.channel === "email" ? email : phone;
  if (!recipient) throw new AppError("This contact has no " + (input.channel === "email" ? "email." : "mobile number."));
  if (input.channel === "sms") {
    if (!contact.sms) throw new AppError("Record the customer’s SMS opt-in first.",409,"CONSENT");
    const blocked = must(await db.from("app_sms_opt_out").select("phone").eq("phone",phone).eq("active",true).maybeSingle());
    if (blocked) throw new AppError("This number opted out of SMS.",409,"CONSENT");
  }
  let dedup = input.dedup && (row.guest_authority===1 ? input.dedup : input.dedup+":guest:"+row.guest_authority);
  if(dedup) {
    const existing=must(await db.from("app_messages").select("guest_authority,recipient").eq("dedup_key",dedup).maybeSingle());
    if (existing?.guest_authority === 0 && existing.recipient !== recipient) {
      dedup += ":current-guest";
      const replacement=must(await db.from("app_messages").select("id").eq("dedup_key",dedup).maybeSingle());
      if (replacement) return {status:"already_queued"};
    } else if (existing) return {status:"already_queued"};
  }
  const token = input.link ? newToken() : null;
  let body = input.body;
  if (token) body += "\n\nView and manage this item: " + appOrigin() + "/portal/" + token;
  if (input.channel === "sms") {
    body += "\nReply STOP to opt out.";
    if (body.length > smsBodyLimit) {
      throw new AppError("SMS can contain up to 1,600 characters including the customer link and opt-out text.");
    }
  }
  if (token) {
    await storePortalLink(db,row,token,new Date(Date.now() + 30 * 86400000).toISOString());
  }
  const fields = {record_id:row.id,guest_authority:row.guest_authority,channel:input.channel,recipient,subject:input.subject,body:body.slice(0,4000),
    due_at:input.due ?? new Date().toISOString(),dedup_key:dedup ?? null,expected_start:input.expectedStart ?? null,message_type:input.messageType??null,template_revision:input.templateRevision??null};
  if (dedup) must(await db.from("app_messages").upsert(fields,{onConflict:"dedup_key",ignoreDuplicates:true}));
  else must(await db.from("app_messages").insert(fields));
  return {status:"queued"};
}

export async function queueUpdate(row:AppRecord,reason:string) {
  const contact = await messageContact(admin(),row);
  if (!contact?.email) return;
  const version = reason === "public-intake" ? 1 : row.version;
  await queueMessage(row,{
    channel:"email",subject:definition.title + " update",
    body:row.title + " is now " + labelFor(row.status).toLowerCase() + ".",link:true,
    dedup:"status:"+row.id+":"+version+":"+reason,
  });
}

export async function queueMaintenanceAlert(row:AppRecord) {
  if (row.kind !== "ticket" || !row.location_id || !["Emergency","Urgent"].includes(stringValue(row.data.priority))) return;
  const db = admin();
  const site = await recordById(db,row.location_id);
  const timezone = stringValue(site.data.timezone) || "America/Los_Angeles";
  const now = new Date();
  const weekday = new Intl.DateTimeFormat("en-US",{timeZone:timezone,weekday:"short"}).format(now);
  const hour = Number(new Intl.DateTimeFormat("en-US",{timeZone:timezone,hour:"numeric",hourCycle:"h23"}).format(now));
  const outsideHours = ["Sat","Sun"].includes(weekday) || hour < 8 || hour >= 18;
  const recipient = stringValue((outsideHours || row.data.priority === "Emergency")
    ? site.data.after_hours_email || site.data.email : site.data.email);
  if (!recipient) return;
  must(await db.from("app_messages").upsert({
    record_id:row.id,channel:"email",recipient,subject:row.data.priority + " maintenance request",
    body:row.title + " at " + site.title + ". Open the maintenance workspace to review it: " +
      appOrigin() + "/workspace?record=" + row.id,
    dedup_key:"alert:"+row.id+":"+row.data.priority,
  },{onConflict:"dedup_key",ignoreDuplicates:true}));
}

type Delivery = {
  status: "sent" | "suppressed" | "simulated" | "retry" | "failed" | "unconfirmed";
  id: string | null;
  error?: string | null;
  expectedStatus?: "unconfirmed";
};

async function deliver(job: MessageRow): Promise<Delivery | null> {
  const db = admin();
  const record = await recordById(db,job.record_id);
  if (job.guest_authority !== record.guest_authority || record.data.intake_contact_state === "review") {
    return {status:"suppressed",id:null};
  }
  const contact = job.expected_start || job.channel === "sms" || record.data.intake_contact_state
    ? await messageContact(db,record) : null;
  if (record.data.intake_contact_state && (job.channel === "email" ? contact?.email : contact?.phone) !== job.recipient) {
    return {status:"suppressed",id:null};
  }
  if (job.expected_start) {
    const booking = record;
    const isOffer=job.message_type==="waitlist" && ["pending","confirmed"].includes(booking.status) &&
      (!booking.hold_until||Date.parse(booking.hold_until)>Date.now());
    const eligible=job.message_type==="cancellation"?booking.status==="cancelled":isOffer||booking.status==="confirmed";
    if ((!eligible) || !booking.starts_at ||
       Date.parse(booking.starts_at)!==Date.parse(job.expected_start) ||
       Date.parse(job.expected_start)<=Date.now() || !booking.parent_id || !booking.customer_id) {
      return {status:"suppressed",id:null};
    }
    const departure = await recordById(db,booking.parent_id);
    const activity = await recordById(db,stringValue(departure.data.activity));
    if ((departure.status==="cancelled" && job.message_type!=="cancellation") || (job.channel==="email"&&contact?.email!==job.recipient) ||
      (["confirmation","cancellation"].includes(job.message_type??"") && activity.data.send_booking_notices!==true) ||
      (job.message_type==="balance" && activity.data.balance_reminders!==true) ||
      ((!job.message_type||job.message_type==="reminder") &&
        (job.channel==="sms"?activity.data.departure_sms!==true:activity.data.departure_reminders!==true)) ||
      (job.message_type==="balance" && booking.amount_cents<=Number(booking.data.paid_cents??0))) {
      return {status:"suppressed",id:null};
    }
  }
  if (job.channel === "sms") {
    const blocked = must(await db.from("app_sms_opt_out").select("phone").eq("phone",job.recipient).eq("active",true).maybeSingle());
    if (blocked || !contact?.sms || contact.phone !== job.recipient) {
      return {status:"suppressed",id:null};
    }
  }
  const mode = integrationsMode();
  async function beginDelivery(unconfirmedNote?:string) {
    return must(await db.rpc("app_begin_message_delivery",{p_message:job.id,p_attempt:job.attempts,p_unconfirmed_note:unconfirmedNote ?? null}));
  }
  if (mode === "demo") return await beginDelivery() ? {status:"simulated",id:"local-"+job.id} : null;
  if (mode !== "live") return {status:"suppressed",id:null};
  if (job.channel === "email") {
    const key = process.env.RESEND_API_KEY;
    const from = process.env.RESEND_FROM;
    if (!key || !from) throw new AppError("Configure Resend before sending email.",503,"CONFIG");
    if (!await beginDelivery()) return null;
    const response = await fetch("https://api.resend.com/emails",{
      method:"POST",headers:{"Authorization":"Bearer "+key,"Content-Type":"application/json","Idempotency-Key":job.id},
      body:JSON.stringify({from,to:[job.recipient],subject:job.subject,text:job.body}),
      signal:AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new AppError("Resend returned status " + response.status + ".",502,"PROVIDER");
    const result = await response.json() as {id?:string};
    return {status:"sent",id:result.id ?? null};
  }
  const message = prepareTwilioSms(job);
  // Reserve the provider submission before sending. A network failure can leave
  // acceptance unknown, and a second submission could send a duplicate text.
  if (!await beginDelivery(unconfirmedSmsNote)) return null;
  return { ...await submitTwilioSms(message), expectedStatus: "unconfirmed" };
}

export async function processMessages() {
  const db = admin();
  const jobs = must(await db.rpc("app_claim_messages", { p_limit: 12 })) as MessageRow[];
  let processed = 0;
  await Promise.all(jobs.map(async (job) => {
    const retryAt = new Date(Date.now() + 2 ** job.attempts * 60000).toISOString();
    try {
      const delivery = await deliver(job);
      if (!delivery) return;
      const retry = delivery.status === "retry" && job.attempts < 5;
      must(await db.from("app_messages").update({
        status: delivery.status === "retry" && !retry ? "failed" : delivery.status,
        provider_id: delivery.id,
        last_error: delivery.error ?? null,
        leased_at: null,
        ...(retry ? { due_at: retryAt } : {}),
      }).eq("id", job.id).eq("attempts", job.attempts).eq("status", delivery.expectedStatus ?? "sending"));
      processed++;
    } catch (error) {
      const reason = error instanceof AppError ? error.message : "The provider could not be reached.";
      must(await db.from("app_messages").update({
        status: job.attempts >= 5 ? "failed" : "retry",
        due_at: retryAt,
        last_error: reason,
        leased_at: null,
      }).eq("id", job.id).eq("attempts", job.attempts).eq("status", "sending"));
    }
  }));
  return { processed, claimed: jobs.length };
}

export async function handleTwilioSms(request: Request) {
  const { fields, phone: line } = await readTwilioWebhook(request);
  if (fields.To !== line || !isTwilioMessageSid(fields.MessageSid)) {
    throw new AppError("Unexpected Twilio inbound message.", 400);
  }

  const phone = e164(fields.From ?? "");
  const body = fields.Body ?? "";
  if (!phone) return twilioXml("<Response/>");
  const optedOut = fields.OptOutType === "STOP" || /^(STOP|STOPALL|UNSUBSCRIBE|CANCEL|END|QUIT|REVOKE|OPTOUT)$/i.test(body.trim());
  const optedBackIn = !optedOut && fields.OptOutType === "START";
  if (!body.trim() && !optedOut && !optedBackIn) return twilioXml("<Response/>");

  const db = admin();
  if (optedOut || optedBackIn) {
    const occurredAt = await twilioInboundMessageTime(fields.MessageSid, phone);
    if (optedBackIn && !occurredAt) {
      throw new AppError("Could not verify the Twilio opt-in. Check the message read permission and retry delivery.", 503, "PROVIDER");
    }
    must(await db.rpc("app_apply_twilio_sms_consent", {
      p_phone: phone, p_message_sid: fields.MessageSid, p_active: optedOut, p_occurred_at: occurredAt,
    }));
  }
  if (body.trim()) {
    const match = must(await db.from("app_messages").select("record_id")
      .eq("channel", "sms").eq("recipient", phone).in("status", ["sent", "delivered"])
      .order("created_at", { ascending: false }).limit(1).maybeSingle());
    if (match) {
      must(await db.from("app_messages").upsert({
        record_id: match.record_id,
        channel: "sms",
        recipient: phone,
        subject: optedOut ? "SMS opt-out" : optedBackIn ? "SMS re-opt-in" : "Text reply",
        body: body.slice(0, smsBodyLimit),
        status: "received",
        provider_id: fields.MessageSid,
        dedup_key: "twilio:" + fields.MessageSid,
      }, { onConflict: "dedup_key", ignoreDuplicates: true }));
    }
  }
  return twilioXml("<Response/>");
}

export async function handleTwilioStatus(request: Request) {
  const { fields, phone, url } = await readTwilioWebhook(request);
  const providerId = fields.MessageSid;
  if (!isTwilioMessageSid(providerId) || (fields.From && fields.From !== phone)) {
    throw new AppError("Unexpected Twilio message status.", 400);
  }
  const jobId = parse(uuid, url.searchParams.get("job"));
  const providerStatus = fields.MessageStatus;
  const failed = ["failed", "undelivered", "canceled"].includes(providerStatus);
  if (!failed && providerStatus !== "sent" && providerStatus !== "delivered") return new Response(null, { status: 204 });

  const code = /^\d{5}$/.test(fields.ErrorCode ?? "") ? " (" + fields.ErrorCode + ")" : "";
  let update = admin().from("app_messages").update({
    provider_id: providerId,
    status: failed ? "failed" : providerStatus,
    leased_at: null,
    last_error: failed ? "Twilio reported " + providerStatus + code + "." : null,
  }).eq("id", jobId).eq("channel", "sms")
    .in("status", providerStatus === "sent" ? ["unconfirmed"] : ["sent", "unconfirmed"])
    .or("provider_id.is.null,provider_id.eq." + providerId);
  if (fields.To) update = update.eq("recipient", fields.To);
  must(await update);
  return new Response(null, { status: 204 });
}
