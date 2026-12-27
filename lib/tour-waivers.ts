import { createHash } from "node:crypto";
import { z } from "zod";
import { admin,must,type AdminClient } from "./database";
import { portalRecord } from "./intake";
import { numberValue,stringValue,type AppRecord } from "./model";
import { AppError,parse } from "./validation";

function waiverTerms(booking:AppRecord) {
  const revision = stringValue(booking.data.waiver_template) || "booking terms";
  const text = stringValue(booking.data.waiver_text);
  const digest = createHash("sha256").update(revision+"\n"+text).digest("hex");
  const consent = createHash("sha256").update(JSON.stringify([digest,booking.data.quantity,booking.data.waiver_required===true])).digest("hex");
  return {revision,digest,consent};
}

export function waiverConsent(booking:AppRecord) {
  return booking.kind==="reservation" && booking.data.waiver_text ? waiverTerms(booking).consent : undefined;
}

export async function tourWaivers(db:AdminClient,booking:AppRecord) {
  if(booking.kind!=="reservation" || !booking.data.waiver_text) return [];
  const signatures=must(await db.from("app_tour_waivers").select("position,participant,signer,signed_at")
    .eq("reservation_id",booking.id).eq("guest_authority",booking.guest_authority).order("position"))??[];
  const byPosition=new Map(signatures.map(signature=>[signature.position,signature]));
  return Array.from({length:numberValue(booking.data.quantity)},(_,offset)=>{
    const position=offset+1;
    const sign=byPosition.get(position);
    return {position,participant:sign?.participant??null,signer:sign?.signer??null,signedAt:sign?.signed_at??null};
  });
}

export async function signTourWaiver(input:unknown) {
  const form=parse(z.object({
    token:z.string().min(32).max(128),position:z.number().int().min(1).max(50),
    consent:z.string().regex(/^[a-f0-9]{64}$/),
    participant:z.string().trim().min(2).max(120),signer:z.string().trim().min(2).max(120),agree:z.literal(true),
  }),input);
  const db=admin();
  const booking=await portalRecord(db,form.token);
  if(booking.kind!=="reservation"||!booking.data.waiver_text||!["pending","confirmed"].includes(booking.status)) {
    throw new AppError("This booking no longer accepts signatures.",409);
  }
  const terms = waiverTerms(booking);
  if (form.consent!==terms.consent) throw new AppError("The waiver changed. Review the updated waiver before signing.",409,"STALE");
  const result=must(await db.rpc("app_sign_tour_waiver",{
    p_booking:booking.id,p_version:booking.version,p_slot:form.position,p_participant:form.participant,p_signer:form.signer,
    p_revision:terms.revision,p_digest:terms.digest,
  }));
  if(result==="different") throw new AppError("A signature is already on file for this participant. Please contact the operator.",409);
  return {status:"signed"};
}
